---
title: "Time-series data"
description: "Append-heavy event and metrics tables, partitioning by time, BRIN versus B-tree indexes, rollups and downsampling, retention, why DELETE doesn't give disk space back, what keeping every event forever costs, and TimescaleDB's status on Supabase."
level: scale
---

## What it is

**Time-series data** is rows that each record something at a moment and are almost never changed afterwards: page views, sensor readings, clicks, logs, audit events. The table is **append-heavy**: new rows arrive constantly, always with the latest time. **Downsampling** keeps a summary, such as one row per device per day, in place of the raw rows. **Retention** is how long you keep each level of detail. Think of a till roll: you need yesterday's slips, last year's monthly totals, and nobody needs last year's slips.

## Why it matters

Event tables grow fastest and are kept longest, because nobody writes the job that deletes them. Do the arithmetic ([Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md)). In our test, a four-column event row took 60 bytes in the table, plus 22 for a B-tree index on its time. 1,000 users logging 50 events a day is about 4 MB a day; Supabase's Free plan includes "500 MB database size per project", which that fills in about four months. 1,000 devices reporting every minute fill it in about four days.

When the disk fills, cleanup is harder than it sounds: deleting rows doesn't give the space back.

## How it works

**Partition by time.** Split the table into one partition per month or week ([Partitioning and sharding](../02-scaling/05-partitioning-and-sharding.md)). Queries for a time range search only the partitions they need, and retention becomes dropping a partition instead of deleting rows. On Postgres 17, 10 million events in monthly partitions:

```text
  before dropping September:   10,000,000 rows   875 MB
  detach + drop (58 ms):        6,703,297 rows   587 MB
  dropping October next:       database files on disk 1,567 MB -> 1,268 MB, immediately
```

**DELETE doesn't shrink anything.** The same kind of table, unpartitioned:

```text
  before:                       10,500,000 rows   632,733,696 bytes
  delete September (1.0 s):      7,203,297 rows   632,733,696 bytes
  vacuum (0.2 s):                7,203,297 rows   632,733,696 bytes
  insert 3,000,000 new rows:    10,203,297 rows   603 MB, unchanged
```

Plain `VACUUM` "reclaims space and makes it available for re-use", but "extra space is not returned to the operating system (in most cases)", in Postgres's words. New rows fill the holes. `VACUUM FULL` does give it back (603 MB to 390 MB in 2.7 s here, after deleting another month) by writing a whole new copy, which "requires an ACCESS EXCLUSIVE lock" and "extra disk space": the table can't be read or written meanwhile, and there may be no room for the copy.

**BRIN versus B-tree.** A B-tree has an entry for every row. A **BRIN** (block range) index stores only the lowest and highest value for each group of 128 table pages, the default. Postgres's docs say it's designed for "very large tables" where values have a "natural correlation with their physical location within the table": exactly an append-only table's time column. On 10 million events in time order:

```text
  Index     Size     Build     One hour (4,579 rows)    One day (109,890 rows)
  B-tree    214 MB   2.2 s     0.6 ms                   12 ms
  BRIN      32 kB    0.3 s     2-3 ms                   38-49 ms
```

About 7,000 times smaller, a few times slower. Three ways it stops working, all seen in testing:

- **Rows not in time order.** The same rows inserted in random order (correlation 0.001): Postgres ignored the BRIN index and read the whole table, 150-170 ms.
- **New rows not yet summarized.** Ranges added since the last vacuum have no summary yet, so every query reads them: 27 ms instead of 1.8 ms after 500,000 inserts. `autosummarize`, off by default, summarizes each range as the next one starts filling.
- **Deleting old rows.** New rows refilled the freed pages, and each range's minimum and maximum only ever widen. The one-hour query read 22,400 pages instead of 256 and took 178 ms, until a `reindex` (0.3 s) made it 1.7 ms again.

Partitions avoid the last two: you drop whole months and never refill them.

**Rollups.** Most charts need a summary per day or hour, not raw rows. A daily summary per device turned 6.7 million rows (587 MB) into 61,000 (6.5 MB) in 2.4 s. Keep raw events for weeks and summaries for years. [OLTP and OLAP](./02-oltp-and-olap.md#where-it-bites-a-vibe-coded-app) shows a rollup job that recomputes recent days and catches late edits.

**TimescaleDB on Supabase.** Supabase's docs: "The `timescaledb` extension is deprecated in projects using Postgres 17." It's still supported on Postgres 15, but must be dropped before upgrading, and Supabase recommends native partitioning managed by `pg_partman`. Their Postgres 17 image we tested doesn't include it; `pg_partman` is there.

## Trade-offs

| Choice | Gains | Costs |
|---|---|---|
| One table, B-tree on time | Simplest; fastest small range queries | Index grows with every row; cleanup leaves holes |
| BRIN on time | Tiny index, cheap inserts | Only for rows in time order; summarize new ranges |
| Partitions by time | Instant retention; queries search only some months | Partition key in every unique key; future partitions to create |
| Rollups | Charts read a few thousand rows | A job; detail older than the raw retention is gone |
| Keep every event forever | Nothing to decide | Storage, slower queries, more data to protect and delete |

## Numbers to remember

- Our four-column event: 60 bytes a row, plus 22 for a B-tree index on time. Measure yours: `pg_total_relation_size('events') / count(*)`.
- Supabase Free: 500 MB database size, a fixed 2 GB disk, read-only at 95% disk use.
- BRIN: one summary per 128 pages by default; 32 kB for 10 million rows here.

## Where it bites a vibe-coded app

"Track every page view." The AI creates one table with B-tree indexes and never deletes anything. Months later the disk passes 95% and, in Supabase's words, "Supabase puts your database into read-only mode": every insert and update now fails. Asked to fix it, the AI runs:

```sql
delete from public.events where created_at < now() - interval '90 days';
```

As measured above, the table stays the same size on disk. Supabase's docs warn that "deleting data from your database may not immediately reduce the reported disk usage", and a large delete needs disk of its own: deleting 4.2 million rows wrote 472 MB of write-ahead log in our test. What Supabase gives as the ways out: upgrade to Pro, which brings an 8 GB disk that grows automatically (the Free disk is fixed at 2 GB and "does not autoscale"); or, for the session, turn read-only off, reduce the database size, and vacuum. `vacuum full` on a table, which Supabase also suggests, locks it while it runs and needs room for a copy. On a full disk, dropping whole partitions is the cleanup that frees space at once.

Design it so this never happens:

```sql
create table public.events (
  id bigint generated always as identity,
  device_id int not null,
  created_at timestamptz not null default now(),
  value double precision not null,
  primary key (id, created_at)
) partition by range (created_at);
create table public.events_2026_11 partition of public.events for values from ('2026-11-01') to ('2026-12-01');
create table public.events_2026_12 partition of public.events for values from ('2026-12-01') to ('2027-01-01');
create index on public.events using brin (created_at) with (autosummarize = on);

-- One row per device per day, kept long after the raw rows are gone.
create table public.events_daily (
  device_id int not null,
  day timestamptz not null,
  readings int not null,
  avg_value double precision not null,
  max_value double precision not null,
  primary key (device_id, day)
);
insert into public.events_daily (device_id, day, readings, avg_value, max_value)
select device_id, date_bin('1 day', created_at, timestamptz '2000-01-01'), count(*), avg(value), max(value)
from public.events
where created_at >= '2026-11-01' and created_at < '2026-12-01'
group by 1, 2
on conflict (device_id, day) do update
  set readings = excluded.readings, avg_value = excluded.avg_value, max_value = excluded.max_value;

-- Retention: a month you've summarized goes in one step, and the disk space with it.
alter table public.events detach partition public.events_2026_11;
drop table public.events_2026_11;
```

Schedule all three, creating next month's partition ahead of time, with pg_cron, or let `pg_partman` create and drop partitions for you. Lock the tables down like any other ([Authorization models](../05-security-by-design/04-authorization-models.md)).

## Tell your AI

```text
Find every table that only grows: events, logs, page views, analytics, audit, notifications, readings. Don't change any code yet.
1. For each: rows per day (from count(*) by day over the last week), bytes per row including indexes (pg_total_relation_size / count(*)), and the date it fills our plan's database size and disk at the current rate.
2. Its indexes: is a BRIN on the time column enough instead of a B-tree? Check the time column's correlation in pg_stats.
3. A retention plan: raw rows for how long, which daily or hourly rollups we keep, and partitions by month or week so old data is dropped, not deleted. Use native partitioning (with pg_partman if it helps), not TimescaleDB.
4. Any DELETE-based cleanup job: replace it with dropping partitions.
5. Our disk usage today and how we're alerted before 95%.
```

## Check your code

- [ ] Every append-only table has a written retention period.
- [ ] Big event tables are partitioned by time, and next period's partition exists before it starts.
- [ ] Old data leaves by dropping partitions, not by `DELETE`.
- [ ] Time columns on append-only tables use BRIN with `autosummarize = on`, or a B-tree you've decided you need.
- [ ] Charts read rollups, not raw events.
- [ ] Someone gets an alert well before the disk reaches 95%.

## Check yourself

1. You deleted half of a 1 GB events table and ran `VACUUM`. How much disk did you get back?
2. Why does a BRIN index suit `created_at` on an events table but not `user_id`?
3. Your Free project went read-only at 95% disk. Why won't `delete from events` alone fix it?

**Answers**

1. Almost certainly none. Plain `VACUUM` keeps the space for the table's own new rows; only `VACUUM FULL`, which rewrites and locks the table, or dropping partitions returns it.
2. New rows arrive in time order, so each block range covers a narrow slice of time. User IDs are scattered across the whole table, so every range covers almost every user and the index rules nothing out.
3. Deleted rows leave free space inside the table's files, which stay the same size. You have to free real disk: drop partitions, `VACUUM FULL` a table if there's room, or upgrade to a larger disk, as Supabase's docs describe.

## Go deeper

- [BRIN indexes](https://www.postgresql.org/docs/17/brin.html) (PostgreSQL 17): block ranges, summarization, and when BRIN fits.
- [timescaledb](https://supabase.com/docs/guides/database/extensions/timescaledb) (Supabase): the Postgres 17 deprecation, and moving to native partitioning with pg_partman.
- [Database size](https://supabase.com/docs/guides/platform/database-size) (Supabase): database versus disk size, read-only mode, and how to get out of it.
