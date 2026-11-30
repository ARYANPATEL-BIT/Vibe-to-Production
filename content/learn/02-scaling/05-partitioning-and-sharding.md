---
title: "Partitioning and sharding"
description: "Splitting big tables with Postgres partitioning versus spreading data across databases with sharding: partition keys, hot keys, cross-shard queries, why most apps never shard, and the cheap insurance to add now."
level: scale
---

## What it is

**Partitioning** splits one big table into smaller pieces, called **partitions**, inside the same database. Postgres decides which piece each row goes in from a **partition key**, such as the month in `created_at`, and your queries still use the one table name. **Sharding** spreads data across separate databases, called **shards**, each holding some of the customers, chosen by a **shard key** like the team ID. Partitioning is a filing cabinet with a drawer per year. Sharding is opening a second office and splitting the customers between them.

## Why it matters

Partitioning helps one huge table. Deleting a year of old data becomes dropping a drawer instead of a slow `DELETE`, and queries that name a month only search that month. Sharding is for when one primary database, even the biggest you can buy, can't keep up with the writes or hold the data.

Both cost a lot of complexity, and both are easy to get wrong in ways that make things slower. Most apps never need sharding. Many never need partitioning. What every app can do cheaply is keep the door open.

## How it works

**Postgres partitioning** comes in three kinds: by **range** (dates), by **list** (region, status) or by **hash** (spread evenly by an ID). Two rules, each checked on Postgres 17:

**1. Primary keys and unique constraints must include the partition key.** Postgres checks uniqueness inside each partition, so it can only guarantee it if the key decides the partition.

```text
  create table events (id bigint generated always as identity primary key, ...)
    partition by range (created_at);

  ERROR:  unique constraint on partitioned table must include all partitioning columns
  DETAIL:  PRIMARY KEY constraint on table "events" lacks column "created_at" which is part of the partition key.
```

The same applies to any `unique` column: an email address can't be unique across a table partitioned by date.

**2. Only queries that filter on the partition key skip partitions.** That skipping is **partition pruning**, and it comes from the `WHERE` clause, not from indexes:

```text
  where owner_id = '...'                          where owner_id = '...'
                                                    and created_at >= '2026-11-01'
                                                    and created_at <  '2026-12-01'
  Append                                          Bitmap Heap Scan on events_2026_11
    -> Bitmap Heap Scan on events_2026_10
    -> Bitmap Heap Scan on events_2026_11
    -> Bitmap Heap Scan on events_2026_12
  every partition searched                        one partition searched
```

Postgres's docs give a rule of thumb: partitioning pays off when a table would be bigger than the database server's memory. They also warn that too many partitions make planning slower and use more memory. And an existing table can't be turned into a partitioned one; you create a new table and move the rows.

**Sharding** moves the split outside the database:

```text
                       app: shard = f(team_id)
                      /            |            \
            shard 1: teams A-F   shard 2: G-P   shard 3: Q-Z
```

What makes it hard:

- **Routing.** Every query must know its shard key, or ask every shard.
- **Cross-shard queries.** Joins, totals and unique checks across shards become your code's job. So do transactions that touch two shards.
- **Hot keys.** One huge customer, or a key that sends every new row to the same place (like a timestamp), overloads one shard while the rest idle.
- **Moving data** between shards as customers grow, without downtime.

Extensions such as Citus do much of this inside Postgres. Notion sharded its Postgres by workspace in its own app code, and its write-up shows how much planning it took.

## Trade-offs

| | Partitioning | Sharding |
|---|---|---|
| Where the split lives | Inside one database | Across databases |
| App changes | Queries should filter on the key | Every query needs the shard key |
| Unique keys | Must include the partition key | Only within a shard |
| Fixes | Huge tables, deleting old data | Write load or size beyond one server |
| Cost | Moderate | High, and permanent |

## Numbers to remember

- Partition when a table would outgrow the database server's memory, per Postgres's rule of thumb. Supabase's Small compute has 2 GB.
- Upgrading compute, then replicas, then partitioning come long before sharding ([Vertical and horizontal scaling](./02-vertical-and-horizontal-scaling.md)).
- Detaching and dropping a partition took about 20 ms in one local test, for 100,000 rows. A `DELETE` of the same rows marks each one dead, and vacuum must clean up after it.

## Where it bites a vibe-coded app

"Partition the events table by month for scale." The AI writes `id ... primary key` with `partition by range (created_at)`. Postgres refuses with the error above, so the AI "fixes" it by deleting the primary key. Then the most common query, the user's recent events, has no date filter and searches every partition. The table is now slower and less safe than before.

The fix: put the partition key in the primary key, and filter on it.

```sql
create table events (
  id bigint generated always as identity,
  owner_id uuid not null,
  created_at timestamptz not null default now(),
  payload jsonb,
  primary key (id, created_at)          -- must include the partition key
) partition by range (created_at);

create table events_2026_11 partition of events for values from ('2026-11-01') to ('2026-12-01');
create table events_2026_12 partition of events for values from ('2026-12-01') to ('2027-01-01');
create index on events (owner_id, created_at);

-- Name a date range, so only those months are searched (pruning also works with now()).
select * from events
where owner_id = $1 and created_at >= now() - interval '30 days';

-- Old data: detach and drop a month instead of deleting its rows.
alter table events detach partition events_2026_11;
drop table events_2026_11;
```

Someone must create next month's partition before it starts, or inserts fail with `no partition of relation "events" found for row`. Schedule it ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)), or use the `pg_partman` extension.

Better still, for most apps: don't partition yet. Buy the **cheap insurance** instead. Give every table an owner or tenant column from day one (`owner_id`, `team_id`), filled in by the database, indexed and used by row-level security ([Data modeling](../01-building-blocks/06-data-modeling.md)). If you ever need to partition or shard, that column is your key, and every query already filters on it.

## Tell your AI

```text
Review our biggest tables and any partitioning or sharding plans:
1. List the 5 largest tables with their row counts and sizes, and compare them to the database's memory.
2. For any partitioned table: what's the partition key, do all primary keys and unique constraints include it, and which common queries don't filter on it (show EXPLAIN for them)?
3. Who creates future partitions, and what happens if nobody does?
4. Does every table have an owner or tenant column that's indexed and used in row-level security? List the ones that don't.
Don't propose sharding unless the numbers show one primary can't cope after query fixes, a bigger compute size and replicas.
Don't change any code yet.
```

## Check your code

- [ ] Partitioning is only used where a table is genuinely large, or old data must be dropped in bulk.
- [ ] Every primary key and unique constraint on a partitioned table includes the partition key.
- [ ] Common queries filter on the partition key, and `EXPLAIN` shows pruning.
- [ ] Future partitions are created on a schedule, ahead of time.
- [ ] Every table has an indexed owner or tenant column.
- [ ] Nobody has started sharding before trying bigger compute and replicas.

## Check yourself

1. Why must a partitioned table's primary key include the partition key?
2. Your `events` table is partitioned by month, and a query filters only on `owner_id`. How many partitions does it search?
3. What's the cheapest thing you can do today so sharding stays possible later?

**Answers**

1. Postgres enforces uniqueness separately inside each partition. Only if the key decides the partition can it be sure no other partition holds the same value.
2. All of them. Pruning only happens when the query filters on the partition key.
3. Put an owner or tenant column on every table, index it, and filter on it everywhere. It becomes the shard key without rewriting your queries.

## Go deeper

- [Table partitioning](https://www.postgresql.org/docs/current/ddl-partitioning.html) (PostgreSQL): the kinds of partitioning, pruning, limitations and best practices.
- [Herding elephants: lessons learned from sharding Postgres at Notion](https://www.notion.com/blog/sharding-postgres-at-notion) (Notion): a real application-level shard by workspace.
- [What is Citus?](https://docs.citusdata.com/en/stable/get_started/what_is_citus.html) (Citus): sharding inside Postgres, and when it fits.
