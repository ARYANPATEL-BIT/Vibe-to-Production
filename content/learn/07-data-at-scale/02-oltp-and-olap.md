---
title: "OLTP and OLAP"
description: "Transactional versus analytical queries, row versus column storage in plain words, why heavy dashboards slow the production database, and the fixes in order: indexes, materialized views and rollups, a read replica, then a columnar tool like DuckDB or a warehouse."
level: builder
---

## What it is

**OLTP** (online transaction processing) is what your app does all day: many small queries that each read or write a few rows, like "this user's last 20 orders" or "mark order 42 paid". **OLAP** (online analytical processing) is reporting: a few big queries that read millions of rows to produce a handful of numbers, like revenue per day. Databases built for the first store data **by row**; tools built for the second store it **by column**. A shoebox of receipts is row storage: easy to find one receipt, slow to total them. A ledger with one column of amounts is column storage: you run your finger down one column.

## Why it matters

Your app and your dashboard share one database. A dashboard that totals whole tables on every page load uses the same CPU, memory and disk as checkout. It also gets slower every day, because the tables only grow. Nobody notices until the day a few admins leave the dashboard open and customers' pages start lagging.

## How it works

```text
  Row storage (Postgres)                       Column storage (DuckDB, warehouses)

  page 1: [42, paid, 1999, 2026-12-01]         id:       42, 43, 44, 45, ...
          [43, pending, 500, 2026-12-01]       status:   paid, pending, paid, ...
  page 2: [44, paid, 7250, 2026-12-02]         amount:   1999, 500, 7250, ...
          ...                                  created:  2026-12-01, 2026-12-01, ...

  One order: read one page.                    One order: read a piece of every column.
  sum(amount): read every page, every column.  sum(amount): read one column, compressed.
```

In one local test, Postgres 17 on a laptop with 5 million orders (a 294 MB table), each page load of a four-query admin dashboard took about 1.3 s of database time. `count(*)` alone read all 5 million rows: Postgres has no stored row count to look up. Then we measured the app's own query, a user's latest 20 orders, while admins kept reloading the dashboard (pgbench, 20 seconds each):

```text
  Dashboards running at once    App query, average    App queries per second
  0                             0.26 ms               15,320
  8                             0.60 ms                6,650
  24                            0.99 ms                4,044
```

That laptop has 24 cores; a small cloud database has a few, so expect worse.

**The options, cheapest first.**

1. **Ask smaller questions.** Most dashboards need the last 30 days, not all of history. Filter by date and index the column ([Indexes](../01-building-blocks/07-indexes.md)).
2. **Precompute.** A **materialized view** stores a query's result. Ours, one row per day, held 701 rows in 104 kB; reading all of it took 0.5 ms. But every refresh recomputes from scratch, about 1 s here, so schedule it rather than refreshing per page load. Give it a unique index and keep it away from browser roles: [CQRS and event sourcing](../06-architecture-patterns/06-cqrs-and-event-sourcing.md) shows both. A **rollup table** goes further: recompute only recent days, often. That took 8 ms here, against 1.4 s for a full rebuild.
3. **Move the reads to a read replica.** The dashboard can no longer slow the primary, but replicas lag, cancel long queries, and on Supabase need a paid plan ([Replication and read replicas](../02-scaling/04-replication-and-read-replicas.md)).
4. **Copy the data into a columnar tool.** DuckDB is a free database that runs inside your own process and is, in its docs' words, "designed to support analytical query workloads". A warehouse (BigQuery, ClickHouse, Snowflake) is the hosted version, fed by a pipeline ([Data pipelines](./03-data-pipelines.md)).

We exported the 5 million orders to CSV and loaded them into DuckDB 2.0.1 on the same laptop:

```text
  Query                            Postgres 17     DuckDB 2.0.1
  sum of paid orders               ~140 ms         32 ms
  count of distinct customers      ~450 ms         146 ms
  paid revenue per day             ~700 ms         336 ms
  size on disk                     294 MB          46.7 MB
```

Faster and far smaller, but not magic at this size. The real gain is that those queries no longer touch production. DuckDB can also read a live Postgres database through its extension, but then "the underlying data is read directly from PostgreSQL at query time", so the load comes back. Copy the data instead.

## Trade-offs

| Option | Fresh | Load on production | Cost |
|---|---|---|---|
| Live queries on full tables | Always | Grows with every row | Nothing, until it hurts |
| Materialized view | As of the last refresh | One full query per refresh | A job; no Row Level Security |
| Rollup table | Recent days: minutes; old days: nightly | Tiny per run | A job, and a check that it matches |
| Read replica | Seconds behind | None on the primary | Paid on Supabase; lag; cancelled queries |
| DuckDB or a warehouse | As of the last copy | One export per copy | A pipeline, and another copy of personal data |

## Numbers to remember

- In our test, the dashboard took the app's average query from 0.26 ms to 0.99 ms and cut its throughput by about three quarters.
- A rollup turns millions of rows into one per day: 701 rows for two years.
- DuckDB stored the same orders in about a sixth of the space Postgres used.

## Where it bites a vibe-coded app

"Build an admin dashboard with total orders, customers and revenue." The AI writes this, and it runs on every load:

```ts
import { supabaseAdmin } from "@/lib/admin";

// app/admin/page.tsx: all of this runs on every page load, for every admin.
export async function loadDashboard() {
  const [{ count: orders }, { count: customers }, { data: paid }] = await Promise.all([
    supabaseAdmin.from("orders").select("*", { count: "exact", head: true }),
    supabaseAdmin.from("customers").select("*", { count: "exact", head: true }),
    supabaseAdmin.from("orders").select("amount_cents").eq("status", "paid"),
  ]);
  const revenueCents = (paid ?? []).reduce((sum, o) => sum + o.amount_cents, 0);
  return { orders, customers, revenueCents };
}
```

Two full counts per load, plus every paid order shipped to the server to be added up in JavaScript.

The fix: a rollup table, refreshed by a job, read by the page.

```sql
create table public.sales_rollup (
  day date primary key,               -- a UTC day
  orders bigint not null,
  paid_orders bigint not null,
  revenue_cents bigint not null
);
revoke all on public.sales_rollup from anon, authenticated;

-- Recompute every day from p_since on, in one transaction: readers see the old rows until it commits.
create function public.refresh_sales_rollup(p_since date) returns void
language sql set search_path = '' as $$
  -- One run at a time: a second caller waits here until the first commits.
  select pg_advisory_xact_lock(hashtext('public.refresh_sales_rollup'));
  delete from public.sales_rollup where day >= p_since;
  insert into public.sales_rollup (day, orders, paid_orders, revenue_cents)
  select (o.created_at at time zone 'UTC')::date,
         count(*),
         count(*) filter (where o.status = 'paid'),
         coalesce(sum(o.amount_cents) filter (where o.status = 'paid'), 0)
  from public.orders o
  where o.created_at >= (p_since::timestamp at time zone 'UTC')
  group by 1;
$$;
revoke execute on function public.refresh_sales_rollup(date) from public, anon, authenticated;

-- Recent days every 5 minutes; everything nightly, for refunds and edits to old orders.
select cron.schedule('sales-rollup-recent', '*/5 * * * *', $$select public.refresh_sales_rollup(current_date - 1)$$);
select cron.schedule('sales-rollup-nightly', '0 3 * * *', $$select public.refresh_sales_rollup('-infinity')$$);
```

```ts
import { supabaseAdmin } from "@/lib/admin";

// Call only after checking the caller is staff (Authorization models): the secret key skips RLS.
export async function loadDashboard(days: number) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const { data, error } = await supabaseAdmin
    .from("sales_rollup")
    .select("day, orders, paid_orders, revenue_cents")
    .gte("day", since)
    .order("day");
  if (error) throw new Error(`sales_rollup: ${error.message}`);
  return data; // at most one row per day, however many orders there are
}
```

We tried to break it on Postgres 17. Our first version only upserted recent days, and two cases slipped through. A refund on an order from months ago changed a day the frequent job never recomputes, and a day whose orders were all deleted kept its old totals, because no row came back to overwrite it. Deleting and reinserting the range fixed the second, and the nightly full run fixed both. Two overlapping runs then failed with `duplicate key value violates unique constraint "sales_rollup_pkey"`; the advisory lock made the second wait, and both succeeded. A comparison query that totals `orders` per day and returns any day that disagrees returned nothing after the nightly run; schedule it as an alarm. Without `at time zone 'UTC'`, the day boundaries follow each session's time zone.

## Tell your AI

```text
Find every dashboard, admin page, report and stats endpoint in this app. Don't change any code yet.
1. List each query it runs per page load, with EXPLAIN ANALYZE on our real table sizes. Flag count(*) or sum() over whole tables, { count: "exact" } on big tables, and rows fetched only to be added up in code.
2. For each number, say how fresh it must be: live, minutes, or yesterday.
3. Propose the cheapest fix that meets that: a date filter and index, a rollup table refreshed by pg_cron (recent days often, everything nightly, with an advisory lock), or a materialized view with a unique index refreshed concurrently.
4. Confirm every rollup or view is unreachable by anon and authenticated, and that the page checks the caller is staff before using the secret key.
5. Write the comparison query that returns days where the rollup and the source disagree.
```

## Check your code

- [ ] No page load runs `count(*)` or `sum()` over a whole growing table.
- [ ] No code fetches rows only to total them in JavaScript.
- [ ] Rollups and materialized views refresh on a schedule, with a full rebuild for old data.
- [ ] Refresh jobs can't run twice at once.
- [ ] Summary tables and views have no grants for `anon` or `authenticated`.
- [ ] A comparison query checks each rollup against its source.

## Check yourself

1. Why does `select count(*) from orders` get slower every month?
2. Your rollup recomputes the last two days every five minutes. A customer is refunded for an order from March. What does the dashboard show?
3. When is copying data to DuckDB or a warehouse worth it?

**Answers**

1. Postgres keeps no stored count, so it reads every row to count them, and there are more rows each month.
2. March's old revenue, until a job recomputes March. Rebuild everything nightly, and run the comparison query as an alarm.
3. When analysis needs many different questions over lots of history, and precomputed tables can't keep up. The copy keeps those queries off production, at the cost of a pipeline and another copy of personal data.

## Go deeper

- [Materialized views](https://www.postgresql.org/docs/17/rules-materializedviews.html) (PostgreSQL 17): storing a query's result, and when stale data is fine.
- [Why DuckDB](https://duckdb.org/why_duckdb) (DuckDB): in-process analytics and columnar, vectorized execution.
- [PostgreSQL extension](https://duckdb.org/docs/2.0/core_extensions/postgres/overview) (DuckDB 2.0): attaching a Postgres database, and copying tables instead of re-reading them.
