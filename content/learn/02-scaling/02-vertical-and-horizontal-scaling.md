---
title: "Vertical and horizontal scaling"
description: "Scaling up versus scaling out, why scaling out needs stateless servers, autoscaling, how serverless scales out for you, and why the bottleneck then moves to the database."
level: foundation
---

## What it is

**Scaling up** (vertical scaling) means moving to a bigger machine: more CPU, more memory. **Scaling out** (horizontal scaling) means running more copies of your app side by side, with a load balancer sharing requests between them. **Autoscaling** adds and removes copies automatically as traffic rises and falls. A bakery scales up by buying a bigger oven, and scales out by opening more ovens and hiring more bakers.

## Why it matters

Scaling up is the easy first step: no code changes, just a bigger bill. But every machine has a ceiling, and one machine is one point of failure.

Scaling out has no fixed ceiling, but your code must not care which copy handles a request. Code that keeps sessions, counters or files in one copy's memory breaks the moment there are two copies. So does code that runs scheduled work inside the app. It runs once per copy.

## How it works

```text
  Scale up                          Scale out
  +--------------+                  load balancer
  |  2 CPU       |   bigger            /    |    \
  |  1 GB        |   -------->       copy  copy  copy    each one identical
  +--------------+   4 CPU, 8 GB       \    |    /       and stateless
                                       shared database
```

**Stateless servers.** A **stateless** copy keeps nothing between requests that another copy would need. Everything shared lives somewhere every copy can reach:

- Sessions: a signed cookie or the database.
- Rate-limit counters: a shared store. The template keeps them in Upstash Redis ([`ratelimit.ts`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/template/src/lib/ratelimit.ts)).
- Caches: Redis or the CDN, never a variable in memory ([Caching](../01-building-blocks/09-caching.md)).
- Uploaded files: object storage ([Object storage and uploads](../01-building-blocks/11-object-storage-and-uploads.md)).
- Scheduled work: one scheduler outside the copies (below).

[Clients and servers](../00-foundations/02-clients-and-servers.md) explains why serverless copies forget everything, and [Load balancers, proxies and gateways](../01-building-blocks/13-load-balancers-proxies-and-gateways.md) explains why sticky sessions don't fix it.

**Autoscaling.** A rule adds copies when a measure crosses a line, such as CPU above 70% or requests waiting, and removes them when it drops. New copies take time to start, so a sudden spike still hits the existing ones first. Always set a maximum: without one, a traffic flood or a bug that loops becomes a bill.

**Serverless is scaling out done for you.** On Vercel, Netlify or Supabase Edge Functions you never choose how many copies run; the host starts more as requests arrive. You get autoscaling, plus its two consequences: nothing in memory is shared, and every copy talks to the same database.

**Then the bottleneck moves to the database.** Your app can run on hundreds of copies; your Postgres database is one primary server. Each copy opens connections to it and sends it queries. When the app scales out, the database is usually the first thing to strain. The usual order of fixes:

1. Fix slow queries first ([Finding the bottleneck](./01-finding-the-bottleneck.md)).
2. Scale the database **up**. On Supabase that's a bigger compute size. It isn't automatic, and the change usually means under 2 minutes of downtime.
3. Share connections through a pooler ([Connection pooling](./03-connection-pooling.md)).
4. Move reads to replicas ([Replication and read replicas](./04-replication-and-read-replicas.md)).
5. Only at very large scale, split the data ([Partitioning and sharding](./05-partitioning-and-sharding.md)).

## Trade-offs

| | Scale up | Scale out |
|---|---|---|
| Code changes | None | Must be stateless; scheduled work moves out |
| Ceiling | The biggest machine on offer | Mostly your database and budget |
| Failure | One machine is one point of failure | One copy dies, others carry on |
| Cost shape | Steps: each size up costs more | Grows with traffic; needs a maximum |
| Best for | Databases, early apps | Stateless web and API servers |

## Numbers to remember

- Supabase compute changes usually take under 2 minutes of downtime, and are never applied automatically.
- Supabase's Free plan runs on Nano compute: up to 0.5 GB of memory and 60 direct database connections. Micro (about $10 a month) has 1 GB; Small (about $15) has 2 GB and 90 connections.
- Scheduled work inside your app runs once per copy: 3 copies, 3 runs.

## Where it bites a vibe-coded app

You ask for a daily digest email. The AI puts a timer in the server code:

```ts
// instrumentation.ts: runs once when each copy of the server starts.
export function register() {
  setInterval(sendDailyDigests, 24 * 60 * 60 * 1000); // every 24 hours
}
```

On one server it works. Scale to three copies and every user gets three digests. On serverless it's worse: copies stop when idle, so the timer fires at random or never.

The fix is **one scheduler for the whole app**, and jobs that are safe to run twice. On Supabase, Supabase Cron (`pg_cron`) runs a function inside the database once a day. The function queues one job per user per day, and a primary key makes a second run add nothing:

```sql
select pgmq.create('digests');

-- One row per user per day. The primary key is what makes a second run harmless.
create table public.digest_runs (
  user_id uuid not null,
  day     date not null,
  primary key (user_id, day)
);

create or replace function public.enqueue_daily_digests()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  with new_runs as (
    insert into public.digest_runs (user_id, day)
    select id, (now() at time zone 'utc')::date from public.profiles where wants_digest
    on conflict do nothing               -- already queued today: skip
    returning user_id, day
  )
  select count(*) into v_count
  from new_runs, lateral pgmq.send('digests', jsonb_build_object('user_id', user_id, 'day', day));
  return v_count;
end;
$$;

revoke execute on function public.enqueue_daily_digests from public, anon, authenticated;

-- One scheduler for the whole app: 08:00 UTC every day.
select cron.schedule('daily-digests', '0 8 * * *', 'select public.enqueue_daily_digests()');
```

A worker sends the emails, as in [Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md), with the email provider's idempotency key set to `digest/<user id>/<day>`. That covers the gap the table can't: a worker that sends and then crashes before marking the job done.

If you use your host's scheduler instead, the same rules apply. Vercel's cron calls a URL in your app, so that route must check a secret. Vercel also says a run can occasionally be delivered more than once, and a slow run can overlap the next. The unique key makes both harmless. One gap remains: if the database is down at 08:00, that day's run is skipped, not retried. Calling the function again later the same day is safe.

## Tell your AI

```text
Check whether this app is safe to run as several copies at once:
1. Find anything kept in memory between requests: module-level variables, Maps used as caches, counters, sessions, files written to local disk. For each, say where it should live instead (database, Redis, object storage, signed cookie).
2. Find every timer or scheduled task in the app code: setInterval, setTimeout loops, node-cron, cron libraries, anything in instrumentation.ts or started at server boot. Each one runs once per copy.
3. Propose moving scheduled work to one scheduler (Supabase Cron or the host's cron), with each job protected by a unique key so a duplicate run does nothing, and outside effects using the provider's idempotency key.
4. Check that any cron URL rejects requests without a secret.
Don't change any code yet.
```

## Check your code

- [ ] No session, cache, counter or file lives in one copy's memory or disk.
- [ ] No `setInterval`, `node-cron` or boot-time timer runs scheduled work inside the app.
- [ ] Each scheduled job runs from one scheduler, and a duplicate run is harmless.
- [ ] Cron endpoints check a secret; queue functions can't be called by browser roles.
- [ ] Autoscaling, where you configure it, has a maximum.
- [ ] You've fixed slow queries before paying for a bigger database.

## Check yourself

1. Why does scaling out require stateless servers?
2. Your app runs on four copies and has a `setInterval` that charges overdue invoices every hour. What happens?
3. You moved to serverless and the app scales fine, but the database CPU is at 95%. Why didn't serverless fix it?

**Answers**

1. Any copy can get any request. Whatever one copy keeps in memory, the others can't see, so a user's next request may find nothing.
2. The job runs four times an hour instead of once. Runs that overlap both see the same invoice as unpaid and both charge it, unless the charge is idempotent.
3. Serverless scales out your app code, not your database. More copies send more queries and open more connections to the same single primary.

## Go deeper

- [Processes](https://12factor.net/processes) (The Twelve-Factor App): why app processes should be stateless and share nothing.
- [Managing cron jobs](https://vercel.com/docs/cron-jobs/manage-cron-jobs) (Vercel): securing cron routes, overlapping runs and duplicate delivery.
- [Compute and disk](https://supabase.com/docs/guides/platform/compute-and-disk) (Supabase): compute sizes, connection limits and what an upgrade involves.
