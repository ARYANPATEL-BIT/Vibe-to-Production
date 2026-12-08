---
title: "Backpressure and load shedding"
description: "Keeping an app alive under more work than it can handle: bounded queues and concurrency, timeouts, shedding load with 503 and Retry-After, retry storms and retry budgets, queue depth as the warning sign, and Little's law."
level: scale
---

## What it is

**Backpressure** means a part of your system that's full pushes back on whoever sends it work, instead of accepting more than it can finish. **Load shedding** means refusing some work on purpose, quickly, so the work you do accept still finishes in time. A good restaurant stops seating people when the kitchen is full, rather than taking every order and serving everyone an hour late.

## Why it matters

Every system has a capacity: a database's connections, a provider's rate limit, a function's time limit. Past it, work piles up, every request slows, timeouts start, clients retry, and the retries add more load. A short spike can turn into an outage that outlasts it, during which the system does almost no useful work. Saying "not now" early keeps the system serving most people.

## How it works

**Little's law.** The number of requests inside a system at once equals the arrival rate times how long each one stays:

```text
  in flight  =  arrival rate  x  time inside

  50 requests/s x 0.2 s each =  10 in flight     everything's fine
  50 requests/s x 3 s each   = 150 in flight     same traffic, slower database: over 60 connections
```

A simulation with random arrivals agreed: an average of 10.1 in flight (peak 25), and 151.3 (peak 196). Nothing about your traffic changed; a slow dependency alone was enough to exhaust the connection pool ([Connection pooling](./03-connection-pooling.md)).

**Bound everything.** Limit how much work is in flight at once, and how long a queue can grow. When a queue is full, refuse new work instead of growing it. Google's SRE book suggests keeping queues short compared with the number of workers, 50% or less, because queued requests use memory and only add waiting.

```text
  Unbounded                                  Bounded
  requests --> [ queue keeps growing ... ]   requests --> [ queue, max 50 ] --> 5 workers
               every request waits longer                 full? 503 + Retry-After, at once
               timeouts -> retries -> more load           accepted work finishes on time
```

**Timeouts.** Every call to a database or another service gets a timeout shorter than its caller's, so a slow dependency can't hold your workers forever. Better still, pass the deadline down, so every step works to the same end time.

**Shedding.** When you're over capacity, answer at once with `503 Service Unavailable` and a `Retry-After` header. A fast "no" costs far less than a slow "yes" that times out. `429` means "you sent too many" ([Rate limiting algorithms](./08-rate-limiting-algorithms.md)); `503` means "we're overloaded".

**Retry storms.** Retries multiply load. If three layers each try 4 times, one user action can become 4 × 4 × 4 = 64 attempts on the database. The defences:

- Retry at one layer only, a few times, with backoff and jitter ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)).
- Use a **retry budget**: retry only while retries are under 10% of requests. Google found this cuts the extra load to about 1.1× instead of nearly 3×.
- Don't retry a 503 or 429 before its `Retry-After`.

A simulation: a service handles 100 requests a second; new requests arrive at 150 a second for 10 seconds, then 80, which fits easily. Failed attempts retry the next second, up to 4 attempts. It assumes each refused attempt still costs a quarter of the work of a served one:

| | Peak attempts per second | Still overloaded at | Served per second during the spike | Requests never served |
|---|---|---|---|---|
| No retry budget | 600, 6× capacity | Second 38, long after the spike | 0, from second 3 to 11 | 1,919 of 3,900 |
| 10% retry budget | 165 | Second 9, when the spike ended | 78 | 704 of 3,900 |

If refused attempts cost nothing, the storm was milder (a peak of 411, overloaded until second 15), but it still outlasted the spike.

**Queue depth is the warning sign.** A queue that keeps growing means work arrives faster than it's finished. Watch the queue's length and the age of its oldest job, and alert before users notice. A **circuit breaker**, which stops calling a failing dependency for a while, is the next step ([Circuit breakers and graceful degradation](../04-reliability-and-ops/03-circuit-breakers-and-graceful-degradation.md)).

## Trade-offs

| Technique | Protects | Costs |
|---|---|---|
| Bounded concurrency | Connections, provider limits, memory | Work takes longer in total |
| Bounded queue | Memory and latency | Some requests are refused |
| Timeouts | Workers stuck on a slow dependency | Slow but healthy calls fail too, if set too short |
| Load shedding (503) | Response time for the work you accept | Some users get "try again" |
| Retry budget | The service from its own clients | A few requests that a retry would have saved |

## Numbers to remember

- In flight = arrival rate × time inside. Ten times slower means ten times more in flight.
- Three layers each making 4 attempts: 64 attempts on the bottom layer.
- A 10% retry budget held extra load to about 1.1× at Google, against nearly 3× without.
- Keep queues to about half the number of workers or less.

## Where it bites a vibe-coded app

"Send the monthly update to all users." The AI writes:

```ts
// 5,000 users: 5,000 calls start in the same instant.
await Promise.all(users.map((user) => sendEmail(user)));
```

With 5,000 users, every call starts at once. The email provider's rate limit answers most of them with 429. If each send also writes to the database, 5,000 queries compete for a few connections. The function hits its time limit, and you can't tell who got the email. Then the AI's "fix" adds three retries to each send, up to four times the calls on the next run.

The fix: cap how many calls are in flight, give each one a timeout, and collect errors per item, in plain TypeScript:

```ts
type Result<R> = { ok: true; value: R } | { ok: false; error: unknown };

// Runs fn over items with at most `limit` calls in flight. Each call gets a signal
// that aborts after timeoutMs. One failure doesn't stop the rest.
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  timeoutMs: number,
  fn: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<Result<R>[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a whole number, 1 or more");
  const results: Result<R>[] = new Array(items.length);
  let next = 0; // shared by the workers; safe, because JavaScript runs one at a time between awaits
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { ok: true, value: await fn(items[i] as T, AbortSignal.timeout(timeoutMs)) };
      } catch (error) {
        results[i] = { ok: false, error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
```

```ts
const results = await mapLimit(users, 5, 10_000, (user, signal) => sendEmail(user, { signal }));
const failed = users.filter((_, i) => !results[i]?.ok);
if (failed.length > 0) log.error("digest send failed", { count: failed.length }); // queue these for a later retry
```

In a test with 200 items and a limit of 5, no more than 5 ran at once. One call that hung was cut off by its timeout, one that threw was recorded, and the other 198 succeeded.

Two limits remain. The timeout only stops work that listens to the signal, so pass it to `fetch` or your provider's client. And capping doesn't make the batch fast: 5,000 emails, 5 at a time, at 300 ms each, is 300 seconds, all of Vercel's default function limit. Big batches go to a queue, with one job per user or per small chunk, and a worker that sends at the provider's pace ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)).

## Tell your AI

```text
Find every place this app starts many calls at once or retries failed work:
1. Promise.all, Promise.allSettled or forEach over a list that comes from data (users, orders, rows, files), especially where each item calls an outside service or the database. For each, how big can the list get, and how many calls run at once?
2. Every outside call (database, email, payments, AI, webhooks): does it have a timeout, and what is it?
3. Every retry: at which layer, how many times, with what backoff, and does anything above or below it retry as well? Does it respect Retry-After?
4. Every queue or buffer: is its length bounded, and what happens when it's full?
Propose bounded concurrency (a small mapLimit helper, no new library) with a timeout per call, retries at one layer only with backoff and jitter, 503 with Retry-After when we're overloaded, and a queue for any batch that could exceed the function's time limit.
Don't change any code yet.
```

## Check your code

- [ ] No `Promise.all` runs over a list whose size comes from your data.
- [ ] Every call to a database or outside service has a timeout.
- [ ] Retries happen at one layer only, a few times, with backoff and jitter, and respect `Retry-After`.
- [ ] Queues and buffers have a maximum size, and a full one refuses work quickly.
- [ ] Overloaded endpoints answer 503 with `Retry-After` instead of hanging.
- [ ] You watch queue length and the age of the oldest job.

## Check yourself

1. Traffic is steady at 20 requests a second, but your database slows from 0.1 s to 5 s per query. How many requests are now in flight, and what runs out first?
2. Why does a fast 503 help users more than accepting every request?
3. Why is "add retries" a dangerous fix for a batch job that hits a provider's rate limit?

**Answers**

1. 20 × 5 = 100 in flight, up from 2. Database connections run out first: Supabase allows 60 on its smaller plans.
2. Accepted requests share the capacity. Accept too many and they all slow until they time out, so nobody is served. Refusing the excess at once keeps the accepted ones fast, and tells the rest when to come back.
3. The rate limit is the provider saying "slow down". Retries send more requests sooner, so more get refused, and the job takes longer or fails completely. Lower the concurrency and respect `Retry-After` instead.

## Go deeper

- [Handling overload](https://sre.google/sre-book/handling-overload/) (Google SRE book): client-side throttling, retry limits and retry budgets.
- [Addressing cascading failures](https://sre.google/sre-book/addressing-cascading-failures/) (Google SRE book): load shedding, queue sizes, retries and deadlines.
- [Using load shedding to avoid overload](https://builder.aws.com/content/3Eun1EEyX6p2e3VYNyRLSJzLuMV/using-load-shedding-to-avoid-overload) (Amazon Builders' Library): why refusing work keeps a server's useful throughput up.
