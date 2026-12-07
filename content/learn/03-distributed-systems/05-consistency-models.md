---
title: "Consistency models"
description: "Strong (linearizable), read-your-writes, monotonic reads, causal and eventual consistency with an app example of each, and handling conflicts: why last-write-wins loses data, optimistic concurrency with a version column, ETag and If-Match with 412, and CRDTs."
level: scale
---

## What it is

A **consistency model** is the promise a data store makes about what a read can return when writes are happening elsewhere: the newest value, your own last write, or something that's merely on its way. A **conflict** is two writes to the same thing that neither knew about, like two people saving the same form. A consistency model tells you how stale a read may be; a conflict rule tells you which write survives. Think of a shared document: the model decides whether you see your colleague's last edit, and the conflict rule decides what happens when you both typed in the same paragraph.

## Why it matters

As soon as data has copies, in a [read replica](../02-scaling/04-replication-and-read-replicas.md), a cache, an [edge store](./04-cap-and-pacelc.md) or a phone that works offline, "the current value" stops being one thing. Pick the wrong model and users see their own changes vanish, or a ban that hasn't arrived yet. Ignore conflicts and the second save silently erases the first, with no error anywhere.

## How it works

From strongest to weakest, with what each means in an app:

- **Strong (linearizable).** Every read returns the latest completed write, as if there were one copy. *Example:* a single Postgres primary. Checking a balance or a role needs this.
- **Read-your-writes.** You always see your own changes; others may see them later. *Example:* you rename a project and the next page shows the new name. Breaks when the next page reads a lagging replica.
- **Monotonic reads.** Once you've seen a value, you never see an older one. *Example:* refreshing a feed never makes a comment disappear and come back. Breaks when each refresh hits a different replica.
- **Causal.** If one write caused another, everyone sees them in that order. *Example:* nobody sees a reply before the question it answers.
- **Eventual.** If writes stop, every copy ends up the same, with no promise about when. *Example:* a like counter or a CDN-cached page.

Jepsen's map of consistency models lays these out precisely, and Werner Vogels describes read-your-writes and monotonic reads as practical guarantees you can add on top of eventual consistency.

**Conflicts.** When two writes to one record overlap, something has to decide:

- **Last write wins (LWW).** The later save replaces the earlier one. The first save's changes are lost, and nobody is told. If "later" is decided by timestamps from different machines, it's worse: a server whose clock runs a few seconds fast wins every argument ([Time, clocks and ordering](./08-time-clocks-and-ordering.md)).
- **Optimistic concurrency.** Each row carries a `version`. A save says "change this, *if* it's still version 7". If someone saved first, zero rows match, and you show a conflict instead of overwriting.
- **Merge.** Let both changes survive. A **CRDT** (conflict-free replicated data type) is a data structure designed so copies edited separately can always be merged automatically into the same result. Counters, sets and shared text editors use them. They suit offline and collaborative editing, and need a library built for it; a normal form doesn't.

```text
  Tab A loads v1 ......... saves name ---------> v2 (ok)
  Tab B loads v1 ................ saves notes --> "where version = 1": 0 rows -> conflict, reload
```

**Over HTTP**, the same check uses headers ([HTTP](../00-foundations/06-http.md)). The server sends an `ETag`, a label for the version it returned (`ETag: "7"`). The client saves with `If-Match: "7"`. If the record has moved on, the server answers `412 Precondition Failed` and changes nothing. RFC 9110 requires a *strong* comparison here, so a weak tag like `W/"7"` never matches. A server can also refuse saves without `If-Match`, with `428 Precondition Required` (RFC 6585), so no client skips the check.

## Trade-offs

| Approach | Data lost on overlap | Cost |
|---|---|---|
| Last write wins | The earlier save, silently | Nothing; it's the default |
| Version column | None: the second save is refused | One column; a "someone changed this" screen |
| ETag / If-Match | None, over HTTP | Headers to send and check; proxies may weaken ETags |
| CRDT merge | None, if the data fits a CRDT | A specialised library and data shape |

## Numbers to remember

- Zero rows updated means someone else saved first. Never ignore it.
- `412` means "your version is stale"; `428` means "send a version".
- In a local test from [Replication and read replicas](../02-scaling/04-replication-and-read-replicas.md), 45% of reads straight after a write returned the old value from a replica.

## Where it bites a vibe-coded app

The AI's edit form saves the whole record, by ID:

```ts
const { error } = await supabase.from("projects").update({ name, notes }).eq("id", projectId);
```

Two teammates open the same project. One renames it; the other fixes the notes and saves a minute later, sending the *old* name back. We ran it on Postgres 17: after both saves the row read `Launch plan | notes edited by B`, and the rename was gone.

The fix: a version column, and every save conditional on it:

```sql
alter table public.projects add column version integer not null default 1;

-- Backstop: any update must move the version forward by exactly one.
create function public.require_next_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.version <> old.version + 1 then
    raise exception 'stale or missing version: expected %, got %', old.version + 1, new.version
      using errcode = '40001';
  end if;
  return new;
end;
$$;
create trigger projects_require_next_version before update on public.projects
  for each row execute function public.require_next_version();
```

```ts
// Save only if nobody else has since this form loaded version `loadedVersion`.
const { data, error } = await supabase
  .from("projects")
  .update({ name, notes, version: loadedVersion + 1 })
  .eq("id", projectId)
  .eq("version", loadedVersion)
  .select("version");
if (error) return { error: "Couldn't save" };
if (data.length === 0) return { conflict: true }; // someone saved first: show their version, don't overwrite
```

`.select()` matters: Supabase's `update()` returns no rows without it, so you couldn't tell a conflict from a success. On Postgres 17, with two sessions, the second save updated 0 rows. With both saves at the same instant, the second waited for the first's row lock, re-checked `version = 1` and updated 0 rows. The trigger refused an update that left the version unchanged or jumped to 99. It doesn't catch code that blindly writes `version = version + 1` without the `where`; only the `where` does that, so keep every save on one code path. Every other function that updates the table must bump the version too: [Data modeling](../01-building-blocks/06-data-modeling.md)'s `soft_delete_project` needs `version = version + 1` added, or the trigger refuses it.

Over HTTP, the same check in a route handler (Next.js 16):

```ts
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ifMatch = req.headers.get("if-match");
  if (!ifMatch) return new Response("Send If-Match", { status: 428 });
  // A proxy may have weakened the ETag, so compare the number, not the raw header.
  const expected = Number(ifMatch.replace(/^W\//, "").replaceAll('"', ""));
  if (!Number.isInteger(expected)) return new Response("Bad If-Match", { status: 400 });

  const { name, notes } = (await req.json()) as { name: string; notes: string }; // validate properly too
  const { data, error } = await supabase
    .from("projects")
    .update({ name, notes, version: expected + 1 })
    .eq("id", id)
    .eq("version", expected)
    .select("version")
    .maybeSingle();
  if (error) return new Response("Couldn't save", { status: 500 });
  if (!data) return new Response("Changed by someone else", { status: 412 });
  return new Response(null, { status: 204, headers: { ETag: `"${data.version}"` } });
}
```

Cloudflare's docs say it sometimes converts strong ETags to weak ones, which would make a strict `If-Match` check fail on every save; comparing the number yourself avoids that.

## Tell your AI

```text
Find every place this app updates a record that a person edits in a form or that two people or devices could change: projects, documents, settings, profiles, orders.
For each:
1. Does the save send the whole record by ID with no version check? Then two editors overwrite each other.
2. Add a `version integer not null default 1` column. Make every save `update ... set ..., version = version + 1 where id = $1 and version = $2`, read the returned rows, and treat 0 rows as a conflict: show the latest version, never overwrite.
3. With supabase-js, add .eq("version", v).select() so the result tells success from conflict.
4. For HTTP APIs, return ETag with the version, require If-Match (428 without it, 412 on mismatch), and compare the number, ignoring a W/ prefix.
5. Add a trigger that refuses any update not moving the version forward by one.
Also list every read that comes from a replica, cache or edge store, and say whether the screen needs read-your-writes.
Don't change any code yet.
```

## Check your code

- [ ] Every editable record has a `version` column, and saves include `where version = $expected`.
- [ ] Zero rows updated is shown as a conflict, never ignored.
- [ ] supabase-js saves chain `.select()` so a conflict is visible.
- [ ] APIs send `ETag`, require `If-Match`, and answer `412` or `428`.
- [ ] A trigger refuses updates that don't move the version forward by one.
- [ ] Nothing decides "latest" by comparing timestamps from different machines.

## Check yourself

1. Two tabs save the same project a minute apart. Which consistency model would stop the first save being lost?
2. Why does `update().eq("id", id).eq("version", v)` need `.select()` on Supabase?
3. When is a CRDT worth it?

**Answers**

1. None: it's a conflict, not a staleness problem. A conditional save on a version column stops it; even a perfectly consistent single database loses the update without one.
2. Without it, `update()` returns no rows, so a save that matched nothing looks exactly like one that worked.
3. When people edit the same data separately and both edits must survive, such as offline apps and live collaborative editors, and the data fits a CRDT type.

## Go deeper

- [Consistency models](https://jepsen.io/consistency) (Jepsen): a map of models from linearizable to eventual, with precise definitions.
- [Eventually consistent, revisited](https://www.allthingsdistributed.com/2008/12/eventually_consistent.html) (Werner Vogels): read-your-writes, monotonic reads and causal consistency in practice.
- [If-Match](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/If-Match) (MDN): conditional saves, the lost update problem and 412.
