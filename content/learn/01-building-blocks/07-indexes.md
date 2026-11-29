---
title: "Indexes"
description: "How database indexes make queries fast: B-trees, column order in composite indexes, partial indexes, reading EXPLAIN, what indexes cost on writes, and finding missing and unused ones."
level: builder
---

## What it is

An **index** is a sorted copy of one or more columns, with a pointer from each entry back to its row, kept up to date by the database. Without one, finding "orders for user 42" means reading every row in the table, a **sequential scan**. With one, the database jumps straight to the right entries, the way a book's index takes you to page 212 without reading pages 1 to 211. A **composite index** covers several columns in a fixed order.

## Why it matters

Queries that take 2 ms with 1,000 rows take seconds with 10 million, and the slowdown arrives gradually, so nobody notices until the dashboard times out. [Scalability](../../ship/04-scalability.md#2-missing-indexes) gives the basic rule, an index for every column you filter or sort by in a common query, and covers the related [N+1 problem](../../ship/04-scalability.md#3-the-n1-query). This lesson covers what that rule leaves out: an index can exist and still not help, and every index slows down writes.

## How it works

**B-trees.** Postgres's default index is a **B-tree**: a shallow tree of pages, each holding hundreds of sorted entries. A lookup goes from the root down a few levels to a leaf, then follows pointers to the rows. Because entries are sorted, the same index finds one value, a range (`created_at > ...`), or rows already in order for `order by`, so the database doesn't have to sort them.

```text
                    [ root: A..M | N..Z ]
                    /                   \
       [ A..F | G..M ]                 [ N..S | T..Z ]       a few levels
        /    |    \                     /    |    \
   leaf pages: sorted entries, each pointing at a row in the table
```

**Column order in composite indexes.** An index on `(user_id, created_at desc)` is sorted by `user_id` first and, within each user, newest first: like a phone book sorted by surname, then first name. It answers "this user's orders, newest first" by jumping to that user and reading the first 20 entries. It also serves queries on `user_id` alone. It does little for queries on `created_at` alone, just as a phone book doesn't help you find everyone named Priya. The rule: columns you filter with `=` go first, then the column you sort or filter by range. Postgres 18 added "skip scan", which sometimes uses a later column without the first, but don't design around it.

**Partial indexes** cover only rows matching a condition, so they're small and quick to maintain. If your workers poll for pending orders, an index on `created_at where status = 'pending'` holds only those rows. In the one local test described below, where 2% of orders were pending, the partial index was 456 kB, against 39 MB for a composite index over every row.

**Reading EXPLAIN.** Put `explain analyze` before a query to see how Postgres ran it. The words to look for:

- `Seq Scan`: it read the whole table. Fine for small tables, a warning on big ones.
- `Index Scan` or `Index Only Scan` with an `Index Cond`: it used the index to narrow the search.
- `Filter` with a large `Rows Removed by Filter`: it read many rows and threw most away.
- `Sort`: it collected rows and sorted them, rather than reading them in order from an index.

`explain analyze` really runs the statement. On an `update` or `delete`, wrap it so nothing changes:

```sql
begin;
explain analyze update public.orders set status = 'refunded' where id = 42;
rollback;
```

**The write cost.** Every index is updated on every insert, on every delete, and on updates that change an indexed column, and each one takes disk space and memory. Add indexes for queries you actually run, and remove ones nothing uses.

**Finding missing and unused indexes.** Postgres counts how each table and index is used. Tables read in full most often, the likely candidates for a missing index:

```sql
select relname as table_name, seq_scan, seq_tup_read, idx_scan, n_live_tup as rows
from pg_stat_user_tables
order by seq_tup_read desc
limit 10;
```

Indexes never used since the statistics were last reset (unique ones are skipped, because they enforce a rule even when no query reads them):

```sql
select s.relname as table_name, s.indexrelname as index_name, s.idx_scan as times_used,
       pg_size_pretty(pg_relation_size(s.indexrelid)) as size
from pg_stat_user_indexes s
join pg_index i on i.indexrelid = s.indexrelid
where s.idx_scan = 0
  and not i.indisunique
order by pg_relation_size(s.indexrelid) desc;
```

Check after the app has run normally for a while, including any monthly jobs. On Supabase, Advisors and Query Performance in the dashboard show the same information.

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| No index | Fastest writes, no extra storage | Every lookup reads the whole table |
| Single-column index | Simple; serves filters on that column | Can't also provide order on another column |
| Composite index | One index serves filter and sort | Only helps queries that use its leading columns |
| Partial index | Tiny and cheap to maintain | Only used when the query repeats its condition |
| Many indexes | More queries are fast | Slower writes, more storage, more memory |

## Numbers to remember

- Postgres stores tables and indexes in pages of 8 kB.
- One local test, not a general figure: Postgres 17 on a laptop, 1 million orders from 1,000 users. The table was 73 MB, the `(user_id, created_at)` index 39 MB, a partial index over 2% of rows 456 kB, and the B-tree 3 levels deep. Your sizes and timings will differ: measure yours with `pg_relation_size` and `explain analyze`.
- A composite index can have up to 32 columns, but 2 or 3 is normal.

## Where it bites a vibe-coded app

The dashboard shows a user's latest orders:

```sql
select id, total, created_at from public.orders
where user_id = '00000000-0000-4000-8000-000000000500'
order by created_at desc limit 20;
```

Asked to "add indexes", the AI adds one per column:

```sql
create index orders_user_id_idx on public.orders (user_id);
create index orders_created_at_idx on public.orders (created_at);
```

Each looks right, but no single index answers both "this user" and "newest first". In one local test (Postgres 17, 1 million orders from 1,000 users), the planner walked backwards through *every* user's recent orders and discarded the ones that weren't this user's:

```text
Limit (actual rows=20)
  ->  Index Scan Backward using orders_created_at_idx on orders
        Filter: (user_id = '00000000-0000-4000-8000-000000000500'::uuid)
        Rows Removed by Filter: 21457
Execution Time: 1.524 ms
```

In that test it read 21,457 rows to return 20. Your number will differ, but it grows with every new user, because it's everyone else's orders standing in the way. The fix is one composite index in the right order:

```sql
drop index public.orders_user_id_idx;
drop index public.orders_created_at_idx;
create index orders_user_id_created_at_idx on public.orders (user_id, created_at desc);
```

```text
Limit (actual rows=20)
  ->  Index Scan using orders_user_id_created_at_idx on orders
        Index Cond: (user_id = '00000000-0000-4000-8000-000000000500'::uuid)
Execution Time: 0.056 ms
```

It reads exactly 20 entries, however many users you have. On a live table, a normal `create index` blocks writes until it finishes, which can be minutes on a big table. Use `create index concurrently` instead; it can't run inside a transaction, so run it on its own, outside a migration that wraps statements in one.

## Tell your AI

```text
Find the 10 most common queries this app runs: list pages, dashboards, lookups by ID or email, and every Row Level Security policy (they run on every query). For each, give me the filter and sort columns, and the index that serves it, if any.

Then:
1. Propose missing indexes, with column order explained: equality columns first, then the sort or range column.
2. Find single-column indexes that should be one composite index, and indexes that duplicate another index's leading columns.
3. Give me the exact SQL to run EXPLAIN ANALYZE on each query before and after (wrapped in BEGIN/ROLLBACK for anything that writes), and the queries on pg_stat_user_tables and pg_stat_user_indexes that show sequential scans and unused indexes.
4. For any new index on a table that's already big, use CREATE INDEX CONCURRENTLY, run outside a transaction.
Don't create or drop anything yet.
```

## Check your code

- [ ] Every common query has an index matching its filter and sort, in that order.
- [ ] Columns used in RLS policies (`user_id`, `team_id`) are indexed.
- [ ] No two indexes share the same leading columns for no reason.
- [ ] Unused, non-unique indexes have been reviewed after a normal period of traffic.
- [ ] Indexes on large live tables are created with `concurrently`.
- [ ] Nobody ran `explain analyze` on a write outside `begin; ... rollback;`.

## Check yourself

1. You have an index on `(user_id, created_at desc)`. Which of these does it help: filter by `user_id`; filter by `user_id`, sort by `created_at`; filter by `created_at` only?
2. An `EXPLAIN` shows `Index Scan` but also `Rows Removed by Filter: 50000`. Is the index doing its job?
3. Why not just index every column?

**Answers**

1. The first two. It's sorted by `user_id` first, so a query without `user_id` can't jump into it, any more than a phone book helps you find everyone named Priya.
2. No. It's using an index to read rows in some order, then discarding most of them. A better index would put the filtered column in the `Index Cond`.
3. Every index is updated on every write and takes storage and memory. Unused indexes slow down inserts and updates and help nothing.

## Go deeper

- [Use The Index, Luke](https://use-the-index-luke.com/): a free book on indexing for developers, with Postgres examples.
- [Multicolumn indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html) (PostgreSQL): exactly which conditions a composite index can use.
- [Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html) (PostgreSQL): every part of a query plan, explained.
