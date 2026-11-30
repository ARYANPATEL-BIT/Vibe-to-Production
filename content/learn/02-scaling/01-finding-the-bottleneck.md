---
title: "Finding the bottleneck"
description: "How to measure before you optimize: where the time goes in a request, percentiles instead of averages, reading slow-query statistics, and load testing safely on a copy of your app."
level: builder
---

## What it is

A **bottleneck** is the one step that limits how fast or how far your app can go: a slow query, a call to an outside API, a database that runs out of connections. Finding it means **measuring**: timing each step of a slow request, reading the database's own statistics, and, before a big launch, running a **load test**, where a tool sends many requests at a copy of your app to see what breaks first. It's the first rule of fixing a traffic jam: find the junction that's blocked before you widen the road.

## Why it matters

Guessing is expensive. A cache added "for speed" brings stale data and leak risks ([Caching](../01-building-blocks/09-caching.md)), and an index nobody needed slows every write ([Indexes](../01-building-blocks/07-indexes.md)). Neither helps if the time was going somewhere else. Most slow pages have one main cause, and measuring finds it in minutes. Load testing carelessly is expensive too: aimed at a live app, it slows real users, runs up bills and breaks your host's rules.

## How it works

**Where the time goes.** Time each step of one slow request. A typical result, made up for illustration:

```text
  GET /dashboard                                  total 1,240 ms
  |- check the session                     40 ms  ##
  |- load projects (1 query)               60 ms  ###
  |- load tasks (1 query per project)     900 ms  ###########################  <- here
  |    20 projects x 45 ms
  '- render the page                      240 ms  #######
```

One step is three quarters of the request: an N+1 query ([Scalability](../../ship/04-scalability.md#3-the-n1-query)). Fix that first. Your host's logs show each request's total time; a tracing tool ([Observability](../../ship/06-observability.md)) or a tiny helper breaks it down by step:

```ts
export async function timed<T>(label: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await work();
  } finally {
    console.log(JSON.stringify({ label, ms: Math.round(performance.now() - start) }));
  }
}

const projects = await timed("load projects", () => loadProjects(userId));
```

**Percentiles, not averages.** [Latency and bandwidth](../00-foundations/08-latency-and-bandwidth.md) introduced the p95. Look at the **p99** too: the time that 99 requests in 100 beat. Slow outliers add up when a page waits on several calls: if a page makes 10 calls and each is slow 1% of the time, about 1 page in 10 is slow (1 − 0.99¹⁰ ≈ 9.6%). That's why big services chase their p99 rather than their average.

**Reading slow-query statistics.** Postgres can record every query it runs, with how often and how long, in the `pg_stat_statements` extension. On Supabase, check it's on under Database → Extensions; the dashboard's Query Performance report shows similar figures. Sort by **total** time, not average: a 3 ms query run a million times a day costs more than a 2-second report run once.

```sql
-- The 10 queries that take the most database time in total
select calls,
       round(total_exec_time::numeric / 1000, 2) as total_seconds,
       round(mean_exec_time::numeric, 2)         as mean_ms,
       round(max_exec_time::numeric, 2)          as max_ms,
       rows,
       left(query, 60)                           as query
from pg_stat_statements
order by total_exec_time desc
limit 10;
```

Take the top query, run it with `explain analyze` and fix it ([Indexes](../01-building-blocks/07-indexes.md)). Change one thing at a time, and measure again.

**Load testing safely.** A load test answers "what breaks first, and at how many users?" Run it where breaking things is fine:

- **Never against production.** Use a production build on your own machine (`next build`, then `next start`) or another server you control, pointed at a **staging** database: a separate Supabase project with fake data.
- **Check your host's rules.** Vercel permits load testing only on Enterprise plans, and asks you to arrange it first. Without that, it's likely a fair-use breach and the testing IP addresses may be blocked. That covers preview deployments too. Supabase asks for load tests on a staging project, bans request flooding and denial-of-service tests, and wants two weeks' notice from Team and Enterprise customers before heavy tests.
- **Stub paid calls.** Replace AI, email, SMS and payment calls with a stub that returns a canned answer, or the provider's test mode, so the test doesn't run up those bills or hit their rate limits.
- **Start small** and ramp up. Watch the error rate first, then p95 and p99, then database CPU and connections.

## Trade-offs

| Method | Shows | Costs |
|---|---|---|
| Timing in logs | Where one request spends its time | A few lines of code; noisy if overused |
| Tracing tool | Every step of every request | Setup; a paid plan at volume |
| `pg_stat_statements` | Which queries cost the most overall | Free; enable the extension once; figures since the last reset |
| Load test | What breaks first under traffic | A staging setup; risky anywhere real |

## Numbers to remember

- The p99 is 1 request in 100. A page that waits on 10 calls hits one of those slow calls about once in 10 page loads.
- Sort queries by total time. A fast query run constantly usually beats a slow one run rarely.
- Vercel: load tests only on Enterprise, arranged first. Supabase: staging projects, no flooding, two weeks' notice for heavy tests on Team and Enterprise.

## Where it bites a vibe-coded app

"The app is slow, make it scale." The AI adds Redis and three indexes, then writes a load test aimed at the production URL with 500 virtual users. The test breaks Vercel's rules, may get your IP address blocked, and sends 500 users' worth of AI and email calls to real providers. The slow part, an N+1 query, is still there.

The fix is to measure first (the timings and query above), then load test a local production build against a staging database. Paid calls are stubbed, with a guard so the stub can never be switched on in production:

```ts
// lib/ai.ts: during a load test, return a canned answer instead of paying for a real one.
const STUB = process.env.STUB_PAID_APIS === "1";
if (STUB && process.env.VERCEL_ENV === "production") {
  throw new Error("STUB_PAID_APIS must never be on in production");
}

export async function summarize(text: string): Promise<string> {
  if (STUB) return "Stub summary.";
  return callModel(text);
}
```

The test itself, for k6 2.x. It refuses any host but your own machine unless you name one on purpose:

```js
// load.js. Run: k6 run load.js
import http from "k6/http";
import { check, sleep } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://localhost:3000";

// Refuse anything but your own machine unless you name the host on purpose.
const host = BASE_URL.split("/")[2].split(":")[0];
if (!["localhost", "127.0.0.1"].includes(host) && host !== __ENV.ALLOWED_HOST) {
  throw new Error(`Not load testing ${host}. Set ALLOWED_HOST only for a staging host you're allowed to test.`);
}

export const options = {
  stages: [
    { duration: "30s", target: 50 }, // ramp up to 50 virtual users
    { duration: "1m", target: 50 },  // hold
    { duration: "15s", target: 0 },  // ramp down
  ],
  thresholds: {
    http_req_failed: ["rate<0.01"],                 // fewer than 1% of requests fail
    http_req_duration: ["p(95)<500", "p(99)<1500"], // milliseconds
  },
};

export default function () {
  const home = http.get(`${BASE_URL}/`);
  check(home, { "home is 200": (r) => r.status === 200 });
  const health = http.get(`${BASE_URL}/api/health`);
  check(health, { "health is 200": (r) => r.status === 200 });
  sleep(1); // a real visitor pauses between pages
}
```

Here's part of the output from one local test against this project's template, on two pages that don't touch the database. It shows how to read k6, not how fast anything is:

```text
  THRESHOLDS
    http_req_duration   ✓ 'p(95)<500'  p(95)=156.8ms
                        ✓ 'p(99)<1500' p(99)=325.39ms
    http_req_failed     ✓ 'rate<0.01'  rate=0.00%

  http_req_duration: avg=32.23ms med=9.04ms max=487.72ms p(90)=97.78ms p(95)=156.8ms
  http_req_failed..: 0.00%  0 out of 7802
```

**Thresholds** are your pass or fail lines; k6 exits with an error if one fails, so the test can block a release. Check **`http_req_failed`** first: fast errors aren't success. Then the spread: here the average was 32 ms but the p99 was 325 ms, ten times slower. The average hid it.

## Tell your AI

```text
Before changing anything for performance, measure:
1. For the slowest pages and API routes, add timing around each step (session check, each query, each outside call, rendering) and show me where the time goes.
2. Run the pg_stat_statements query sorted by total_exec_time and list the top 10, with explain analyze for the top 3.
3. Tell me the single biggest cause and the smallest fix. Don't add caches, indexes or new services unless the numbers point to them.

If I ask for a load test: use k6 against a production build on my machine (next build && next start) or a staging server, pointed at a staging Supabase project. Never production, never a Vercel deployment including previews. Refuse any other host unless I name it. Stub every paid call (AI, email, SMS, payments) behind a flag that throws if it's on in production. Ramp up gradually and set thresholds on error rate, p95 and p99.
Don't change any code yet.
```

## Check your code

- [ ] You've timed the slow request's steps before changing anything.
- [ ] You know your top queries by total time, and you've run `explain analyze` on the worst.
- [ ] Dashboards and alerts use p95 and p99, not only the average.
- [ ] Load tests target a local or staging build with a staging database, never production or a Vercel deployment.
- [ ] Paid calls are stubbed during load tests, and the stub can't run in production.
- [ ] Load tests have thresholds for error rate and percentiles.

## Check yourself

1. Your average response time is 80 ms but users complain. What do you look at?
2. Query A takes 900 ms and runs 50 times a day. Query B takes 4 ms and runs 2 million times a day. Which do you fix first?
3. Why load test a local production build instead of your Vercel preview deployment?

**Answers**

1. The p95 and p99. A low average can hide a slow tail, and the tail is who complains.
2. Query B: 8,000 seconds of database time a day against A's 45 seconds.
3. Vercel allows load testing only on Enterprise plans with prior arrangement, previews included. A local build tests your code without breaking the host's rules or sharing its limits.

## Go deeper

- [Monitoring distributed systems](https://sre.google/sre-book/monitoring-distributed-systems/) (Google SRE book): latency percentiles, and why the tail matters more than the mean.
- [Load test types](https://grafana.com/docs/k6/latest/testing-guides/test-types/) (k6): smoke, average-load, stress and spike tests, and when to run each.
- [pg_stat_statements](https://www.postgresql.org/docs/current/pgstatstatements.html) (PostgreSQL): every column the slow-query statistics record.
