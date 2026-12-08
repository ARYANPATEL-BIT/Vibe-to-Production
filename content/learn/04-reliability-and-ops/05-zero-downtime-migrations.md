---
title: "Zero-downtime migrations"
description: "Changing a live database's schema without an outage: why old and new code run at once during a deploy, expand and contract, lock queues and lock_timeout, adding columns, NOT NULL, constraints and indexes safely, batched backfills, and the order of migrations and deploys."
level: builder
---

## What it is

A **migration** is a file that changes your database's structure: a new column, a renamed table, an index ([Reliability](../../ship/05-reliability.md#2-database-changes-go-through-migrations)). A **zero-downtime migration** changes a live database without errors or a stalled app while it runs. The main technique is **expand and contract**: first add the new structure alongside the old (expand), move code and data over across several deploys, and only then remove the old structure (contract). It's like moving house: you set up the new place while still living in the old one, and hand back the keys only once everything has moved.

## Why it matters

Two things make "just run the migration" break a live app. First, **old and new code run at the same time**. A deploy doesn't switch every server at the same instant: requests already running on the old version finish there, and an instant rollback brings the old version back. Any migration the old code can't cope with breaks it. Second, **schema changes take locks**. Most `ALTER TABLE` commands need the strongest lock there is, and while they wait for it, ordinary reads queue up behind them, so the app stops answering.

## How it works

**The lock queue.** Postgres's docs say an `ACCESS EXCLUSIVE` lock, which most `ALTER TABLE` forms take, is the only one that "blocks a SELECT". It can't start until every transaction using the table has finished, and while it waits, new queries queue behind it:

```text
  report (long transaction)   holds a read lock ...................... finishes
  ALTER TABLE                    waits for the report ................. runs
  SELECT from the app               wait behind the ALTER ............. run
  SELECT from the app                  wait behind the ALTER .......... run
```

In one local test (Postgres 17, real concurrent sessions, a 1-million-row table), a report kept its transaction open for 12 seconds. An `ALTER TABLE ... ADD COLUMN`, which itself takes milliseconds, waited 9.8 seconds. Three plain `SELECT`s that normally take 15 to 19 ms waited 6.6 to 7.7 seconds each, finishing only after it. `pg_stat_activity` showed the chain:

```text
 pid | waiting_on      | blocked_by | query
 248 | Timeout:PgSleep | {}         | select pg_sleep(12)
 257 | Lock:relation   | {248}      | alter table accounts add column note text
 264 | Lock:relation   | {257}      | select count(*) from accounts
 271 | Lock:relation   | {257}      | select count(*) from accounts
 278 | Lock:relation   | {257}      | select count(*) from accounts
```

**`lock_timeout`, then retry.** `lock_timeout` aborts a statement that waits longer than its limit for a lock, so the queue behind it can only be that long. Set it in the migration, never globally: the Postgres docs warn that setting it in `postgresql.conf` affects every session. With `lock_timeout = '2s'` in the same test, the `ALTER` gave up after 2.0 seconds with `canceling statement due to lock timeout`, and the `SELECT`s ran in 15 to 19 ms. Then retry, with a pause between attempts:

```sql
do $$
begin
  for attempt in 1..10 loop
    begin
      set local lock_timeout = '2s';
      alter table public.accounts add column note text;
      raise notice 'attempt %: done', attempt;
      return;
    exception when lock_not_available then
      raise notice 'attempt %: table busy, retrying', attempt;
      perform pg_sleep(least(30, 2 ^ attempt)); -- wait 2, 4, 8 ... seconds; nothing is queued while we wait
    end;
  end loop;
  raise exception 'gave up after 10 attempts: something keeps the table busy';
end $$;
```

In the test it failed twice, succeeded on the third attempt once the report finished, and no `SELECT` arriving meanwhile waited more than 1.4 seconds. Put risky statements first in their own migration: locks taken earlier in the same transaction stay held while it sleeps.

**Adding a column.** Since Postgres 11, a column with a constant default is stored in the table's metadata, with no rewrite. A **volatile** default, one that gives a different value per row, rewrites the whole table under that exclusive lock. In one local test on 1 million rows:

```text
 default             rewrite?   time
 0, 'free'           no         0-2 ms
 now()               no         0 ms     (stable: one value for the whole statement)
 clock_timestamp()   yes        792 ms
 random()            yes        833 ms
 gen_random_uuid()   yes        1,513 ms
```

For a volatile value, add the column without a default, set the default for new rows, and backfill old rows in batches.

**Adding `NOT NULL`.** `SET NOT NULL` scans the whole table under an exclusive lock. The safe order is a check constraint added `NOT VALID` (instant: only new rows are checked), then `VALIDATE`, which takes a weaker lock that lets writes continue, then `SET NOT NULL`, which the Postgres 17 docs say skips the scan when a valid check proves there are no nulls:

```sql
alter table accounts add constraint accounts_email_not_null check (email is not null) not valid;
alter table accounts validate constraint accounts_email_not_null;
alter table accounts alter column email set not null;   -- no scan: the check proves it
alter table accounts drop constraint accounts_email_not_null;
```

In one local test, each step's transaction was held open for 5 seconds to show its lock. An `INSERT` waited 4.5 seconds behind a direct `SET NOT NULL` (`AccessExclusiveLock`), but 3 ms behind `VALIDATE` (`ShareUpdateExclusiveLock`). With the check in place, Postgres reported `existing constraints on column "accounts.email" are sufficient to prove that it does not contain nulls`.

**Indexes.** A plain `CREATE INDEX` blocks writes until it finishes; use `CREATE INDEX CONCURRENTLY` ([Indexes](../01-building-blocks/07-indexes.md)). In the same test, inserts took 2 ms while a concurrent build ran on 3 million rows. It can't run inside a transaction block, and if it fails it leaves an invalid index behind: in the test, a unique index over duplicate values failed and left one with `indisvalid = false`. Drop it and try again.

**Backfills in batches.** One `UPDATE` over every row locks them all until it commits. Update a range at a time and commit each batch:

```sql
do $$
declare last_id bigint := 0; max_id bigint;
begin
  select max(id) into max_id from public.accounts;
  while last_id < max_id loop
    update public.accounts set full_name = name
    where id > last_id and id <= last_id + 50000 and full_name is null;
    last_id := last_id + 50000;
    commit;   -- releases this batch's row locks
  end loop;
end $$;
```

It backfilled 1 million rows in 4.5 seconds locally. Run it as a one-off script: inside a transaction, as some migration runners wrap each file, `COMMIT` fails with `invalid transaction termination`.

## Trade-offs

| Change | Unsafe version | Safe version |
|---|---|---|
| Add column | Volatile default: rewrites the table | No default or a constant one; backfill in batches |
| Add `NOT NULL` | `SET NOT NULL` scans under an exclusive lock | Check `NOT VALID`, `VALIDATE`, then `SET NOT NULL` |
| Add index | `CREATE INDEX` blocks writes | `CREATE INDEX CONCURRENTLY`, outside a transaction |
| Rename or drop a column | One migration breaks old code | Expand and contract across deploys |
| Any `ALTER TABLE` | Waits forever, queueing reads | `lock_timeout`, then retry |

## Numbers to remember

- Constant defaults: no rewrite since Postgres 11. `now()` is stable; `clock_timestamp()`, `random()` and `gen_random_uuid()` are volatile and rewrite.
- `lock_timeout` defaults to 0: wait forever.
- One local test: a 12-second report made an instant `ALTER` wait 9.8 s, and plain reads 7.7 s.

## Where it bites a vibe-coded app

"Rename `name` to `full_name`." The AI writes one migration and deploys:

```sql
alter table accounts rename column name to full_name;
```

The migration runs before the new code is everywhere. Requests still on the old version, and the old version after an instant rollback, run `select name from accounts`, and get `ERROR: column "name" does not exist`. We ran exactly that locally.

The fix is expand and contract, one step per deploy:

```text
  1. migration   add full_name; a trigger copies writes between name and full_name
  2. script      backfill full_name in batches
  3. deploy      code reads and writes full_name
  4. migration   once no old version can run or be rolled back to:
                 drop the trigger and the name column
```

The trigger keeps both columns in step while old and new code write at the same time:

```sql
alter table public.accounts add column full_name text;

create function public.accounts_sync_full_name() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.full_name := coalesce(new.full_name, new.name);
    new.name := coalesce(new.name, new.full_name);
  elsif new.full_name is distinct from old.full_name then
    new.name := new.full_name;           -- new code wrote full_name
  elsif new.name is distinct from old.name then
    new.full_name := new.name;           -- old code wrote name
  end if;
  return new;
end $$;

create trigger accounts_sync_full_name before insert or update on public.accounts
for each row execute function public.accounts_sync_full_name();
```

Locally, an insert and an update through `name` (old code) and through `full_name` (new code) all ended with both columns equal.

## Tell your AI

```text
Before writing or running any migration on a table that already has data:
1. Say which lock each statement takes and whether it rewrites or scans the table.
2. Start each risky statement with SET lock_timeout = '2s' and a retry loop. Never set it globally.
3. No volatile defaults on new columns; backfill in batches of about 10,000 to 50,000 rows, in a script outside the migration's transaction.
4. NOT NULL via CHECK ... NOT VALID, VALIDATE, SET NOT NULL. Indexes with CREATE INDEX CONCURRENTLY, outside a transaction.
5. Never rename or drop a column or table that the currently deployed code uses. Use expand and contract, and give me the order of migrations and deploys.
Show me the plan before running anything.
```

## Check your code

- [ ] No migration renames or drops something the running code still uses.
- [ ] Every `ALTER TABLE` on a busy table has `lock_timeout` and a retry.
- [ ] New columns have no default, or a constant one.
- [ ] `NOT NULL` on existing tables goes through a validated check.
- [ ] Indexes on existing tables use `CONCURRENTLY`, and you check for invalid ones afterwards.
- [ ] Backfills run in batches that commit.

## Check yourself

1. A migration adds a column with no default, which takes milliseconds. Why could it still take your app down?
2. Which of these rewrites the table: `default 0`, `default now()`, `default gen_random_uuid()`?
3. Why can't you rename a column in one migration, even if you deploy the code change at the same moment?

**Answers**

1. It needs an `ACCESS EXCLUSIVE` lock. If a long query or open transaction is using the table, the `ALTER` waits, and every new query queues behind it. Use `lock_timeout` and retry.
2. Only `gen_random_uuid()`: it's volatile, so every row needs its own value. `0` is constant and `now()` is the same for the whole statement.
3. For a while, old and new code run at once, and a rollback brings the old code back. The old code still uses the old name, so it fails until it's gone.

## Go deeper

- [ALTER TABLE](https://www.postgresql.org/docs/17/sql-altertable.html) (PostgreSQL 17): the lock each form takes, rewrites, `NOT VALID` and `VALIDATE`.
- [Explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html) (PostgreSQL 17): lock modes and which conflict.
- [Client connection defaults](https://www.postgresql.org/docs/17/runtime-config-client.html) (PostgreSQL 17): `lock_timeout` and `statement_timeout`.
