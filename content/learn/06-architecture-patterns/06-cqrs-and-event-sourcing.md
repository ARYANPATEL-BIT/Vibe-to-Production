---
title: "CQRS and event sourcing"
description: "Separate read and write models, a materialized view as the simplest read model in Postgres, projections, event sourcing as an append-only log you rebuild state from, snapshots, why event schemas are hard to change, the right to erasure and crypto-shredding, and why most apps need neither."
level: deep
---

## What it is

**CQRS** (command query responsibility segregation) means one model to change data and another to read it. A **read model** is data shaped for a screen, such as a balance per account, derived from the **write model**, the tables your changes go to. A **projection** is the code that builds a read model. **Event sourcing** goes further: the events themselves, appended to a log and never changed, are the data, and current state is rebuilt from them. A bank statement is the event log; the balance at the top is a read model.

## Why it matters

A dashboard that sums every ledger row on each load slows as the ledger grows, so you keep a precomputed copy, and a copy can disagree with its source. Event sourcing adds full history at a real cost. Martin Fowler warns that "for most systems CQRS adds risky complexity", and Microsoft says event sourcing "might not be suitable" for "Prototypes, minimum viable products (MVPs)" or apps that only create, read, update and delete records.

## How it works

**Start with the cheapest read model:**

1. **A query or a plain view.** Always current; enough until it's slow ([Indexes](../01-building-blocks/07-indexes.md)).
2. **A materialized view.** The query's result, stored. In Postgres's words, "the data is not always current" until you refresh it.
3. **A table kept by a trigger** in the write's transaction. Always current; every write pays.
4. **A separate store fed by events**, like a search index. Eventually consistent ([Consistency models](../03-distributed-systems/05-consistency-models.md)), and the most work.

Steps 2 and 3 are in [the fix below](#where-it-bites-a-vibe-coded-app). Whichever you pick, a read model must be rebuildable from its source; one that isn't has quietly become a second source of truth.

**Event sourcing.** Instead of updating a balance, you append what happened and compute the balance from it. The key doubles as a concurrency check, like a version column:

```sql
create table public.account_events (
  account_id bigint not null,
  version integer not null,
  type text not null check (type in ('opened', 'deposited', 'withdrew')),
  data jsonb not null default '{}',
  recorded_at timestamptz not null default now(),
  primary key (account_id, version)  -- two writers can't both append version 6
);

-- Append-only: refuse edits, deletes and truncates.
create function public.refuse_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'account_events is append-only';
end;
$$;
create trigger account_events_append_only before update or delete on public.account_events
  for each row execute function public.refuse_change();
create trigger account_events_no_truncate before truncate on public.account_events
  for each statement execute function public.refuse_change();

-- The current balance, rebuilt from every event.
select account_id,
       sum(case type when 'deposited' then (data->>'amount')::bigint
                     when 'withdrew'  then -(data->>'amount')::bigint
                     else 0 end) as balance,
       max(version) as version
from public.account_events
where account_id = 1
group by account_id;
```

On Postgres 17, five events (opened, +5,000, −1,200, +700, −300) rebuilt to 4,200 at version 5. Of two writers appending version 6, one got `duplicate key value violates unique constraint "account_events_pkey"` and must re-read and retry. Updates, deletes and `TRUNCATE` failed with `account_events is append-only`. Its owner can still disable triggers, so revoke all but insert from your app's roles too.

**Snapshots.** Replaying everything gets slow, so save the state every N events and replay only what follows. Microsoft: "Snapshots are an optimization, not a replacement for the eventstream":

```sql
create table public.account_snapshots (
  account_id bigint not null,
  version integer not null,
  balance bigint not null,
  primary key (account_id, version)
);

-- Latest snapshot, plus the events after it.
select s.account_id,
       s.balance + coalesce(sum(case e.type when 'deposited' then (e.data->>'amount')::bigint
                                            when 'withdrew'  then -(e.data->>'amount')::bigint
                                            else 0 end), 0) as balance,
       greatest(s.version, max(e.version)) as version
from (select * from public.account_snapshots
      where account_id = 1 order by version desc limit 1) s
left join public.account_events e on e.account_id = s.account_id and e.version > s.version
group by s.account_id, s.balance, s.version;
```

After a sixth event of −4,000, full replay and the snapshot route (4,500 at version 4) both gave 200.

**Why schema changes are hard.** You can't migrate the past: "if a bug produces incorrect events, those events persist in the store" (Microsoft). So version each event type and **upcast**: convert old shapes as you read them. Rewriting stored events is "a last resort because it undermines the audit trail". The rules from [Event-driven architecture](./05-event-driven-architecture.md) apply forever.

**Erasure.** The GDPR gives people "the right to obtain from the controller the erasure of personal data concerning him or her without undue delay". An append-only log can't delete. Two answers, in order:

1. **Keep personal data out of events**, as Microsoft suggests first. Store a user ID; keep the email in an ordinary table you can delete from.
2. **Crypto-shredding.** Encrypt each person's data with their own key, kept outside the log, and delete the key to erase them. NIST's name for the technique is cryptographic erase: "key sanitization is applied to one or more keys ... making recovery of the decrypted target data infeasible." It's the AES-256-GCM from [Encryption](../05-security-by-design/07-encryption.md), with one key per user:

```ts
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// One 32-byte key per user, stored outside the event store (wrapped with your app's key, as in
// Encryption's envelope encryption). Deleting the user's key erases their data in every event.
export function sealForUser(userKey: Buffer, plaintext: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", userKey, iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64")).join(":");
}

// null means the key is gone: the person was erased. Show "deleted user", never fail the replay.
export function openForUser(userKey: Buffer | null, sealed: string, context: string): string | null {
  if (!userKey) return null;
  const [iv, tag, ciphertext] = sealed.split(":");
  if (!iv || !tag || !ciphertext) throw new Error("Malformed sealed value");
  const decipher = createDecipheriv("aes-256-gcm", userKey, Buffer.from(iv, "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}
```

On Node.js 24, a sealed email opened with its key, gave `null` after the key was deleted, and failed with another user's key (`Unsupported state or unable to authenticate data`). Gaps: backups hold the key until they expire, plaintext copies in read models and logs need deleting separately, and the GDPR doesn't mention crypto-shredding, so ask a lawyer whether it counts.

## Trade-offs

| Read model | Fresh | Can drift from the source | Cost |
|---|---|---|---|
| Query or view | Always | No | Computed on every read |
| Materialized view | As of the last refresh | No, only lag | A refresh job; no Row Level Security |
| Table kept by a trigger | Always | Not if all writes go through the trigger | Every write does more work |
| Table written by app code | Until a write fails | Yes, for good | The bug in this lesson |
| Event sourcing | The log, always; projections lag | Projections can be rebuilt | Event design, upcasting, erasure, a team that knows it |

## Numbers to remember

- A materialized view is as stale as its refresh interval: refreshed every minute, a balance can be a minute old.
- GDPR requests: answer "within one month", which "may be extended by two further months" for complex cases.

## Where it bites a vibe-coded app

"Summing the ledger for the dashboard is slow." The AI adds a balance table and updates it from app code after the ledger write:

```ts
await supabase.from("ledger").insert({ account_id: accountId, amount: -1200 });
const { data: row } = await supabase.from("account_balances").select("balance").eq("account_id", accountId).single();
await supabase.from("account_balances").update({ balance: row!.balance - 1200 }).eq("account_id", accountId);
```

Three requests, three transactions. If the function stops after the first, the balance never hears of the withdrawal, for good ([Distributed transactions and sagas](../03-distributed-systems/07-distributed-transactions-and-sagas.md)). On Postgres 17 we stopped after the ledger insert, as a timeout would, and compared the two:

```sql
-- Balances that disagree with the ledger. It should return nothing.
select b.account_id, b.balance as read_model, l.total as ledger
from public.account_balances b
full join (select account_id, sum(amount) as total from public.ledger group by account_id) l using (account_id)
where b.balance is distinct from l.total;
```

```text
 account_id | read_model | ledger
------------+------------+--------
          1 |       5000 |   3800
```

**Fix 1: a materialized view.** It can't drift, because it's recomputed from the ledger:

```sql
create materialized view public.balances as
  select account_id, sum(amount)::bigint as balance
  from public.ledger
  group by account_id;
create unique index balances_account_id on public.balances (account_id);

-- Materialized views have no Row Level Security; on Supabase they're readable by anon by default.
revoke all on public.balances from anon, authenticated;

-- Supabase Cron: refresh every minute, without blocking readers.
select cron.schedule('refresh-balances', '* * * * *',
  'refresh materialized view concurrently public.balances');
```

On Postgres 17, before the unique index existed:

```text
ERROR:  cannot refresh materialized view "public.balances" concurrently
HINT:  Create a unique index with no WHERE clause on one or more columns of the materialized view.
```

With it, a new −300 ledger row left the view at 3,800 until the next refresh, then 3,500: that lag is the trade. The `revoke` matters: in the `postgres` database of Supabase's Postgres 17 image, `anon` saw 0 rows of a ledger with Row Level Security, yet read every balance from a new materialized view. Row Level Security can't be turned on for one ("not supported for materialized views"), so serve it from the server, filtered by the signed-in user ([Backend for frontend](./04-backend-for-frontend.md)).

**Fix 2: a trigger, in the ledger insert's transaction.** Always current, and the two commit together or not at all:

```sql
create function public.apply_ledger_entry() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- Make sure the row exists, then add to it. Not one upsert: a CHECK on balance would test
  -- the proposed insert row (new.amount alone) before the conflict is detected.
  insert into public.account_balances (account_id, balance)
  values (new.account_id, 0)
  on conflict (account_id) do nothing;
  update public.account_balances
     set balance = balance + new.amount
   where account_id = new.account_id;
  return null;
end;
$$;
create trigger ledger_apply after insert on public.ledger
  for each row execute function public.apply_ledger_entry();

-- Browser roles can't touch either table: the server inserts through one function.
-- Row triggers only cover INSERT here, so never update, delete or truncate the ledger.
revoke all on public.ledger, public.account_balances from anon, authenticated;
```

On Postgres 17, our first version, one `insert ... on conflict do update`, failed a withdrawal of 100 from 3,800 on `check (balance >= 0)`: `Failing row contains (1, -100)`. The version above passed. A real failure, an overdraft, rolled the ledger row back with it. Two sessions inserting 500 rows each left nothing out of step.

Run the comparison query nightly as an alarm for anything that slips past.

## Tell your AI

```text
Find every table this app keeps as a copy or summary of other data: balances, counts, totals, "last activity", denormalized names, search indexes.
For each, tell me:
1. Where it's written: in the same database transaction as its source (a trigger or one Postgres function), or by app code in a separate request? Flag every separate write.
2. A SQL query that compares it with its source and returns rows that disagree. Run it and show me the result.
3. Whether a materialized view would do, given how stale the screen can be, and that materialized views have no Row Level Security.
4. For trigger-maintained tables: whether UPDATE, DELETE or TRUNCATE on the source can bypass the trigger, and which roles can write the copy directly.
If anyone proposes event sourcing, list the requirement it meets that an audit table wouldn't, and where personal data would live.
Don't change any code yet.
```

## Check your code

- [ ] No read model is written in a separate request after its source.
- [ ] Every read model can be rebuilt, and a comparison query checks it.
- [ ] Materialized views have a unique index, a refresh job, and no `anon` or `authenticated` grants.
- [ ] Nothing bypasses a trigger-kept table: no UPDATE, DELETE or TRUNCATE on the source, no direct writes.
- [ ] An event log is insert-only, and personal data in it can be erased.

## Check yourself

1. Why can't a materialized view drift from its source the way an app-maintained table can?
2. `REFRESH MATERIALIZED VIEW CONCURRENTLY` fails. What's missing?
3. Your event log holds users' emails, and a user asks to be erased. What are your options?

**Answers**

1. Every refresh recomputes it from the source. It can be stale between refreshes, never wrong after one.
2. A unique index on the view, on column names only, with no `WHERE` clause.
3. Keep emails out of events, in a table you can delete from. Otherwise, crypto-shred: delete the user's key and any plaintext copies; backups hold the key until they expire.

## Go deeper

- [CQRS](https://martinfowler.com/bliki/CQRS.html) (Martin Fowler): separate models for reading and writing, and why most systems shouldn't.
- [Event Sourcing pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing) (Microsoft): snapshots, event versioning, personal data, and when not to use it.
- [REFRESH MATERIALIZED VIEW](https://www.postgresql.org/docs/17/sql-refreshmaterializedview.html) (PostgreSQL): `CONCURRENTLY`, and the unique index it needs.
