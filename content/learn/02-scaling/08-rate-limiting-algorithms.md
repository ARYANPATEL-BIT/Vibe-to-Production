---
title: "Rate limiting algorithms"
description: "Fixed window, sliding window, token bucket and leaky bucket limiters, what to key a limit on, 429 and Retry-After, cost-based limits for AI calls, keeping the counter atomic, and which routes should fail closed when the limiter is down."
level: builder
---

## What it is

A **rate limiter** counts requests per **key**, such as a user ID, an API key or an IP address, and refuses the ones over a limit like "10 a minute". The **algorithm** decides how it counts over time: in fixed blocks, over a rolling period, or by handing out tokens. A doorman who resets his clicker on the hour is one algorithm; one who admits a guest each time another leaves is another.

## Why it matters

Limits stop password guessing, spam and runaway AI bills ([Security](../../ship/02-security.md#6-rate-limiting-and-abuse)). But a limiter that counts wrong either lets bursts through or locks real users out for good. And every limiter needs a store shared by all copies of your app ([Clients and servers](../00-foundations/02-clients-and-servers.md)), so you must decide what happens when that store is slow or down: let everyone through, or nobody.

## How it works

The five common algorithms, for a limit of 10 a minute:

- **Fixed window.** One counter per key per clock minute. Cheap, but a client can send 10 at 0:59.9 and 10 more at 1:00.0.
- **Sliding window log.** Store each request's time and count the last 60 seconds. Exact, but one entry per request.
- **Sliding window counter.** Keep this minute's and last minute's counts, and weight last minute's by how much of it still overlaps the rolling 60 seconds. Upstash's `slidingWindow` works this way; its docs call it "only an approximation", and Cloudflare measured 0.003% of 400 million requests wrongly allowed or limited.
- **Token bucket.** A bucket holds up to B tokens and refills at a steady rate; each request takes one, or more if it costs more. Upstash's version adds each refill in one step.
- **Leaky bucket.** Requests join a queue that drains at a fixed rate, and are refused when it's full. It feeds a service that needs a steady pace, such as an email provider.

A simulation in Node, at 10 per 60 seconds, with clients timing bursts to the window edge (the counter and the stepped bucket use the same arithmetic as `@upstash/ratelimit` 2.2.0):

| Algorithm | Most allowed in any 60 s | Most allowed in any 1 s |
|---|---|---|
| Fixed window | 20 | 20 |
| Sliding window log | 10 | 10 |
| Sliding window counter | 20 | 11 |
| Token bucket, smooth refill | 19 | 10 |
| Token bucket, refilled once a minute | 19 | 19 |

Only the log is exact. The others can let through nearly double over some 60 seconds; what differs is how much arrives in one instant.

**What to key on.** The user ID or API key whenever there is one. Use the IP address only for signed-out requests, read the safe way ([Load balancers, proxies and gateways](../01-building-blocks/13-load-balancers-proxies-and-gateways.md)): many users can share one address, and one user can have millions of IPv6 addresses.

**Layer limits.** Login gets a limit per IP and per email; AI gets per user and per day; paid providers get a hard spending cap.

**Saying no.** Answer `429 Too Many Requests` (RFC 6585) with `Retry-After` in seconds (RFC 9110). The `RateLimit` headers are still a draft (draft-ietf-httpapi-ratelimit-headers); don't depend on clients reading them.

**Cost-based limits for AI.** One request can cost a thousand times another, so charge each call its estimated tokens:

```ts
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

const MAX_OUTPUT_TOKENS = 1_000;

// Each user's bucket holds up to 50,000 model tokens and refills 20,000 an hour.
const aiLimit = new Ratelimit({
  redis: Redis.fromEnv(),
  limiter: Ratelimit.tokenBucket(20_000, "1 h", 50_000),
  prefix: "rl:ai",
  timeout: 1000,
});

export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });
  const { prompt } = (await req.json()) as { prompt: string }; // validate it properly too

  // Charge what the call can cost, not 1 per request.
  const cost = estimateTokens(prompt) + MAX_OUTPUT_TOKENS;
  const { success, reason, reset } = await aiLimit.limit(`user:${userId}`, { rate: cost });

  if (reason === "timeout") {
    log.error("AI rate limiter timed out; request blocked"); // fail closed, and alert on this log
    return new Response("Busy, try again shortly", { status: 503, headers: { "Retry-After": "30" } });
  }
  if (!success) {
    const seconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
    return new Response("Too many requests", { status: 429, headers: { "Retry-After": String(seconds) } });
  }
  // ...call the model with its output capped at MAX_OUTPUT_TOKENS
  return new Response("ok");
}
```

**When the limiter is down.** `@upstash/ratelimit` 2.x waits 5 seconds by default, then reports the request as allowed, with `reason: "timeout"`. With Redis frozen in a test, it answered `success: true` after 1,015 ms at a 1-second timeout. Decide per route. **Fail closed** (block) for login, password reset, magic links, signup, AI and other paid calls: an outage shouldn't switch off your brute-force protection. Ordinary reads can **fail open**. Failing closed means an outage blocks those routes, so log it as an error and alert on it, as the template now does ([`ratelimit.ts`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/template/src/lib/ratelimit.ts)).

## Trade-offs

| Algorithm | Accuracy | Storage per key | Bursts | Good for |
|---|---|---|---|---|
| Fixed window | Up to 2× at the edge | One counter | Doubles at the edge | Rough limits, daily quotas |
| Sliding window log | Exact | One entry per request | None beyond the limit | Low limits where exactness matters |
| Sliding window counter | Close | Two counters | Small | Most per-user and per-IP limits |
| Token bucket | Exact to its rules | Count and a time | Up to the bucket size | APIs, AI costs, anything with a cost |
| Leaky bucket | Exact to its rules | A queue | None: a steady pace | Feeding a service that needs an even rate |

## Numbers to remember

- A fixed window can let through 2× the limit in a fraction of a second; 20 in 0.1 s in the simulation.
- `@upstash/ratelimit` waits 5 seconds for Redis by default, then lets the request through. Set `timeout` and handle `reason: "timeout"`.
- 429 is "you sent too many"; 503 is "we're overloaded". Both can carry `Retry-After`.

## Where it bites a vibe-coded app

Asked for a limit on the AI endpoint, the AI writes two calls:

```ts
const key = `rl:ai:${userId}`;
const count = await redis.incr(key);
if (count === 1) await redis.expire(key, 60); // a second call: if it never runs, the key never expires
if (count > 10) return new Response("Too many requests", { status: 429 });
```

If the function times out or crashes between those calls, the key never expires, counts up forever, and that user is locked out for good. The Redis docs name this race. A popular "fix", `SET key 0 NX EX 60` then `INCR`, has the same gap: if the key expires between the calls, `INCR` creates one with no expiry. Both happened in a test on Redis 8: `TTL` returned -1, "never expires".

The fixes, all tested on Redis 8 (the TypeScript through the Upstash SDK):

1. **Use the library.** `@upstash/ratelimit` runs each check as one Lua script inside Redis.
2. **One script of your own.** Redis runs a script as one step. Checking `TTL` also repairs a key an older bug left stuck; the common `if count == 1` version doesn't.

```ts
import { Redis } from "@upstash/redis";

const redis = Redis.fromEnv();

const HIT = `
  local count = redis.call("INCR", KEYS[1])
  if redis.call("TTL", KEYS[1]) == -1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
  return count`;

export async function allow(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  const count = await redis.eval<[number], number>(HIT, [key], [windowSeconds]);
  return count <= limit;
}
```

3. **A transaction.** On Redis 7 or later, `NX` sets the expiry only when the key has none, so later calls don't push the window back:

```ts
const [count] = await redis.multi().incr(key).expire(key, windowSeconds, "NX").exec<[number, number]>();
```

4. **Only Postgres?** One statement does it, and its row lock makes concurrent calls take turns: 20 sessions making 100 calls at once against a limit of 50 got exactly 50. A read-then-write version allowed 60.

```sql
create table public.rate_limits (
  key          text primary key,
  window_start timestamptz not null,
  hits         integer not null
);
alter table public.rate_limits enable row level security;  -- no policies: browser roles get nothing

-- A fixed window in one statement.
create function public.rate_limit_hit(p_key text, p_limit integer, p_window interval)
returns boolean
language sql
set search_path = ''
as $$
  insert into public.rate_limits as r (key, window_start, hits)
  values (p_key, date_bin(p_window, now(), timestamptz '2000-01-01'), 1)
  on conflict (key) do update
    set hits         = case when excluded.window_start > r.window_start then 1 else r.hits + 1 end,
        window_start = greatest(r.window_start, excluded.window_start)
  returning hits <= p_limit;
$$;

-- Only your server, with the secret key, may call it.
revoke execute on function public.rate_limit_hit from public, anon, authenticated;
grant execute on function public.rate_limit_hit to service_role;
```

Leave out the `revoke` and add `security definer`, as AI often does so the browser can call it, and anyone can fill a victim's bucket: in a test, six calls as `anon` on `login:email:victim@example.com` blocked the victim's next real login. Rows also pile up; delete old windows on a schedule.

## Tell your AI

```text
Review every rate limit in this app:
1. List each one: the route, the key (user ID, API key, IP, email), the limit, the algorithm and where the counter lives. Flag any in-memory counter, and any key on a leftmost X-Forwarded-For value.
2. Show me any code that increments a counter and sets its expiry in separate calls (INCR then EXPIRE, SET NX then INCR, or a read then a write). Replace it with the library, one Lua script, MULTI/EXEC with EXPIRE NX, or one Postgres statement.
3. For each limiter, what happens when its store is slow or down? Login, password reset, magic links, signup and paid or AI calls must fail closed and log an error; say which routes may fail open.
4. Check refusals return 429 with Retry-After, and that AI calls are limited by estimated cost, not only by request count.
5. For any limiter in Postgres: who can execute the function, is it security definer, and can a browser role choose the key?
Don't change any code yet.
```

## Check your code

- [ ] Every counter lives in a shared store, and its increment and expiry happen in one atomic step.
- [ ] Limits key on user ID or API key first, and on IP only when signed out.
- [ ] Login, password reset, signup, AI and paid calls fail closed, and a limiter timeout is logged as an error you're alerted on.
- [ ] Refusals return 429 with `Retry-After`.
- [ ] AI endpoints are limited by cost, and each provider has a hard spending cap.
- [ ] A Postgres limiter can't be called by `anon` or `authenticated`.

## Check yourself

1. Your limit is 10 a minute with a fixed window. How can one client get 20 requests through in under a second?
2. Why is `INCR` followed by `EXPIRE` a lockout bug?
3. Redis is unreachable. Should your login limiter let requests through?

**Answers**

1. Send 10 just before the minute ends and 10 just after. They fall in two windows, and each allows 10.
2. If anything stops the code between the two calls, the key never expires, so the count never resets and the user stays over the limit forever.
3. No. Fail closed: an outage shouldn't turn off brute-force protection. Log it as an error and alert on it, because logins are blocked until Redis is back.

## Go deeper

- [Ratelimiting algorithms](https://upstash.com/docs/redis/sdks/ratelimit-ts/algorithms) (Upstash): fixed window, sliding window and token bucket, with their trade-offs.
- [How we built rate limiting capable of scaling to millions of domains](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/) (Cloudflare): the sliding window counter and how accurate it is in practice.
- [Scaling your API with rate limiters](https://stripe.com/blog/rate-limiters) (Stripe): the four kinds of limiter Stripe runs, and why theirs fail open.
