---
title: "Data pipelines"
description: "Batch versus streaming, ETL versus ELT, why an updated_at watermark silently skips rows, overlap windows with idempotent upserts and backfills, change data capture with logical replication, and making deletion requests reach every copy of personal data."
level: builder
---

## What it is

A **data pipeline** copies data from your app's database to somewhere else: a CRM, an email tool, a warehouse, a search index. **Batch** pipelines run on a schedule and copy what changed since last time; **streaming** ones send each change as it happens. **ETL** (extract, transform, load) reshapes data before loading it; **ELT** loads it raw and reshapes it in the destination. A **watermark** records how far the last run got, and a **backfill** re-sends a past range on purpose. **Change data capture** (CDC) reads the database's own log of changes instead of querying tables.

## Why it matters

Pipelines fail quietly. A row that never reaches the CRM raises no error: the customer just never gets the onboarding emails, or finance's numbers are slightly off, for good. And every pipeline makes another copy of personal data, with its own access rules and its own place a deletion request has to reach.

## How it works

**The incremental sync.** Each run reads rows with `updated_at` after the watermark, sends them, and moves the watermark forward. It looks airtight. It isn't, because `updated_at = now()` is the time the writing *transaction started*, not when it committed ([Time, clocks and ordering](../03-distributed-systems/08-time-clocks-and-ordering.md)), and other sessions can't see the row until it commits. On Postgres 17, with three real sessions:

```text
  06:41:49  session A: begins, updates customer 1 to "pro"  -> updated_at 06:41:49, not committed
  06:41:50  session C: updates customer 2, commits          -> updated_at 06:41:50
  06:41:52  sync run 1: copied 1 row (customer 2); watermark 05:41:41 -> 06:41:50
  06:41:53  session A: commits
  06:41:55  sync run 2: copied 0 rows; watermark stays 06:41:50

  customer 1: "pro" in the database, "free" in the CRM. No later run looks for it.
```

Moving the watermark to the job's own start time fails the same way.

**Fix 1: an overlap window plus idempotent loads.** Each run re-reads a window *behind* the watermark, say 10 minutes, and writes with an **upsert**: insert, or update if the ID exists. Re-sending a row then changes nothing, so the overlap is harmless. Rerun the same job over a wider window and you have your backfill. Two more things the tests turned up:

- `updated_at` can go backwards on one row. A transaction that began at 13.452 s updated a row after another had stamped it 13.963 s. The row's final version carried the older time. To decide which copy is newer, use a `version` column a trigger increments, as in [Event-driven architecture](../06-architecture-patterns/05-event-driven-architecture.md).
- A transaction longer than the window is still skipped. One that ran 7 s, with a 2 s window, never arrived. So set `transaction_timeout` (new in Postgres 17), which "terminate[s] any session that spans longer than the specified amount of time in a transaction", shorter than the window for every role that writes the table, and test that it applies. Run long backfills and migrations in small batches.

A timestamp sync also never sees deletes. Mark rows deleted instead (a tombstone), or use CDC.

**Fix 2: change data capture.** Postgres's **logical replication** streams every committed change, in commit order, from a **replication slot**. On Supabase's Postgres 17 image, the same three sessions, with a delete added, came out of a slot like this (condensed):

```text
  BEGIN 2755  UPDATE customers id 2 plan 'team'    COMMIT 2755
  BEGIN 2756  DELETE customers id 3                COMMIT 2756
  BEGIN 2754  UPDATE customers id 1 plan 'pro'     COMMIT 2754   <- started first, arrives last
```

Nothing skipped, deletes included. The cost: a slot keeps every change until it's read. Postgres's docs: slots "will prevent removal of required resources even when there is no connection using them". Two updates of 500,000 rows left 283 MB of log held for a slot nobody was reading. That image caps it with `max_slot_wal_keep_size` at 512 MB; past the cap, Postgres says the consumer "may no longer be able to continue", and you start again from a full copy. Tools like Debezium, or Supabase's Pipelines (in public alpha), run the reader for you.

**Where personal data ends up.** Every pipeline destination, export and search index is another copy. A deletion request must reach all of them within the GDPR's month ([CQRS and event sourcing](../06-architecture-patterns/06-cqrs-and-event-sourcing.md)), and each copy needs the access control and encryption the original has ([Encryption](../05-security-by-design/07-encryption.md)). Copy the columns the destination needs, not whole tables, and keep a list of where each copy lives.

## Trade-offs

| Approach | Misses rows | Sees deletes | Cost |
|---|---|---|---|
| `updated_at > last_run` | Yes, silently | No | Nothing, until someone notices |
| Overlap window + upsert | Only transactions longer than the window | With tombstones | Re-sends the window every run; needs `transaction_timeout` |
| CDC (logical replication) | No | Yes | A slot that holds the log until read; a reader to run |
| Full copy every night | No | Yes | Grows with the table; a day stale |

## Numbers to remember

- Make the overlap window longer than the longest transaction allowed to write the table: 10 minutes against a 5-minute `transaction_timeout`, for example.
- An unread replication slot held 283 MB of log after two updates of 500,000 rows. Alert on slot lag.
- Deletion requests: answer within a month, across every copy.

## Where it bites a vibe-coded app

**The watermark sync.** "Sync customers to our CRM every 5 minutes":

```ts
import { supabaseAdmin } from "@/lib/admin";

type Crm = { upsertContact(c: { externalId: string; email: string; plan: string }): Promise<void> };

// Every 5 minutes: copy customers changed since the last run.
export async function syncCustomers(crm: Crm, lastRun: string) {
  const startedAt = new Date().toISOString();
  const { data: rows } = await supabaseAdmin
    .from("customers")
    .select("id, email, plan")
    .gt("updated_at", lastRun);
  for (const row of rows ?? []) {
    await crm.upsertContact({ externalId: String(row.id), email: row.email, plan: row.plan });
  }
  return startedAt; // saved as next run's lastRun
}
```

It skips rows as in the timeline above, uses the server's clock as the watermark, and reads everything in one unpaged query. The fix, tested with the same concurrent sessions: a version, a paged read in `(updated_at, id)` order, and an overlap window.

```sql
alter table public.customers add column version bigint not null default 1;
create function public.touch_customer() returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  new.version := old.version + 1;  -- only goes up: updates to one row wait for each other's lock
  return new;
end; $$;
create trigger customers_touch before update on public.customers
  for each row execute function public.touch_customer();

create table public.sync_state (job text primary key, watermark timestamptz not null);
revoke all on public.sync_state from anon, authenticated;

-- One page of changed rows, strictly after the last row of the previous page.
create function public.customers_changed_since(p_after_updated_at timestamptz, p_after_id bigint, p_limit integer)
returns table (id bigint, email text, plan text, version bigint, updated_at timestamptz)
language sql stable set search_path = '' as $$
  select c.id, c.email, c.plan, c.version, c.updated_at
  from public.customers c
  where (c.updated_at, c.id) > (p_after_updated_at, p_after_id)
  order by c.updated_at, c.id
  limit least(p_limit, 1000);
$$;
create index customers_updated_at_id_idx on public.customers (updated_at, id);
revoke execute on function public.customers_changed_since from public, anon, authenticated;
grant execute on function public.customers_changed_since to service_role;
```

```ts
import { supabaseAdmin } from "@/lib/admin";

type Crm = {
  // Idempotent: keyed by our ID, so sending the same contact twice changes nothing.
  upsertContact(c: { externalId: string; email: string; plan: string; sourceVersion: number }): Promise<void>;
};
type Changed = { id: number; email: string; plan: string; version: number; updated_at: string };

// Longer than any transaction that writes customers can last (transaction_timeout).
const OVERLAP_MS = 10 * 60 * 1000;

// Run by one scheduler, never two copies at once.
export async function syncCustomers(crm: Crm) {
  const { data: state, error } = await supabaseAdmin.from("sync_state").select("watermark").eq("job", "crm").single();
  if (error || !state) throw new Error("No sync_state row for crm");

  // Start a window behind the watermark. Losing microseconds here only widens the window.
  let after = { updatedAt: new Date(Date.parse(state.watermark) - OVERLAP_MS).toISOString(), id: 0 };
  let newest: string = state.watermark;

  for (;;) {
    const { data, error: readError } = await supabaseAdmin.rpc("customers_changed_since", {
      p_after_updated_at: after.updatedAt, // the database's own string: keeps microseconds
      p_after_id: after.id,
      p_limit: 500,
    });
    if (readError) throw new Error(`customers_changed_since: ${readError.message}`);
    const rows = (data ?? []) as Changed[];
    if (rows.length === 0) break;

    for (const row of rows) {
      await crm.upsertContact({ externalId: String(row.id), email: row.email, plan: row.plan, sourceVersion: row.version });
    }
    const last = rows[rows.length - 1];
    after = { updatedAt: last.updated_at, id: last.id };
    if (Date.parse(last.updated_at) > Date.parse(newest)) newest = last.updated_at;
  }

  // Move the watermark only after everything was sent. A crash before this resends: harmless.
  const { error: saveError } = await supabaseAdmin.from("sync_state").update({ watermark: newest }).eq("job", "crm");
  if (saveError) throw new Error(`sync_state: ${saveError.message}`);
}
```

The same scenario in SQL, with a 5-minute window: run 1 read 4 rows, run 2 picked up the late commit, run 3 wrote nothing, and no row differed afterwards. Seven rows sharing one `updated_at` paged correctly 3 at a time. If the CRM can compare `sourceVersion`, have it keep the higher one; if not, never run two syncs at once.

**The nightly export.** "Export users to CSV for the marketing team": `select *` from the users table, written every night to a public bucket or a shared drive. Supabase's docs: in a public bucket, "anyone with a file's public URL can download it". Each file is a full copy of everyone's personal data that no deletion request will ever reach. Export only the columns needed, to a private bucket with short-lived signed URLs, delete files after a few days, and list the export as a copy. Better still, give the tool a sync of exactly what it uses.

## Tell your AI

```text
List every place data leaves our main database: syncs to other tools, exports, webhooks, warehouses, search indexes, analytics. Don't change any code yet.
For each:
1. How it finds changes. Flag any "updated_at > last run" or job-clock watermark without an overlap window, and anything that can't see deletes.
2. Whether a second run, or a backfill over the same range, is harmless (upserts keyed by our ID, versions compared).
3. Whether two runs can overlap, and what stops them.
4. The longest transaction that can write the source table, and the transaction_timeout that bounds it.
5. For CDC: which replication slots exist (pg_replication_slots), how far behind each is, and what alerts us.
6. Which personal-data columns it copies, where they're stored, who can read them, whether exports are public or unencrypted, and how a deletion request reaches that copy.
```

## Check your code

- [ ] No sync relies on `updated_at > last_run` alone.
- [ ] Every sync re-reads an overlap window longer than `transaction_timeout`, and writes idempotently.
- [ ] "Newer" is decided by a version counter, not by `updated_at`.
- [ ] Deletes reach every destination, through tombstones or CDC.
- [ ] Replication slots are monitored, and unused ones are dropped.
- [ ] No export of personal data sits in a public bucket or an unencrypted shared folder, and every copy is on the deletion checklist.

## Check yourself

1. Why can a row with `updated_at` older than the watermark appear after the sync has already run?
2. Your overlap window is 10 minutes. What can still be missed, and how do you close it?
3. Why can an unread replication slot take a database offline?

**Answers**

1. `updated_at` is set when the writing transaction starts, but the row becomes visible only when it commits. A long transaction commits after the sync moved past its timestamp.
2. A transaction that runs longer than 10 minutes. Set `transaction_timeout` below the window for the roles that write the table, and batch long jobs.
3. The slot keeps every change until it's read. If nothing reads it, the log grows until the disk is full.

## Go deeper

- [Logical replication](https://www.postgresql.org/docs/17/logical-replication.html) (PostgreSQL 17): publications, subscriptions and what they're used for.
- [Logical decoding concepts](https://www.postgresql.org/docs/17/logicaldecoding-explanation.html) (PostgreSQL 17): replication slots, and why an unused one must be dropped.
- [Database replication](https://supabase.com/docs/guides/database/replication) (Supabase): read replicas, Pipelines and manual logical replication on Supabase.
