---
title: "Caching"
description: "What's worth caching, the layers from browser to database, cache-aside and write-through, TTLs, invalidation and stampedes, and how to cache without serving one user's data to another."
level: builder
---

## What it is

A **cache** is a saved copy of a result, kept somewhere faster to reach than the original, so the next request can skip the work. A **hit** means the copy was there; a **miss** means the work runs and the result is saved. Every copy has a **TTL** (time to live) after which it expires, and **invalidation** means throwing a copy away early because the original changed. It's the sugar jar on the counter: quicker than the shop, but you have to notice when it's empty or stale.

## Why it matters

Without caching, every visitor pays for the same work: the same slow query, the same third-party API call, the same AI summary. That's slow, and at scale it's your biggest bill.

With caching done carelessly, you get two worse problems. Stale data: a user edits their profile and still sees the old one. And leaked data: a shared cache holding one user's dashboard under a key everyone uses serves it to everyone. The second is a data breach, not a bug.

## How it works

**What's worth caching:** results that are read often, change rarely, and are expensive to produce. Product pages, public stats, a slow report, an external API response, an AI summary of a document. Not worth it: a query that a good index already makes fast ([Indexes](./07-indexes.md)), and anything that must be exactly current, like a balance, a permission or the stock count at checkout.

**The layers**, from closest to the user to closest to the data:

```text
  Browser cache      one user's device; private          Cache-Control: private, max-age
  CDN                shared, near every visitor          Cache-Control: s-maxage  (CDNs)
  App memory         one copy of your server only        on serverless: per copy, often gone
  Shared cache       Redis, Upstash: every copy sees it  your code decides the key
  Database           Postgres keeps hot data in memory   automatic
```

Two of these are **shared caches**: the CDN and Redis. Whatever they hold, they hand to anyone whose request maps to the same key. App memory is not a shared cache: on serverless, each copy of your code has its own memory and loses it when it shuts down ([Clients and servers](../00-foundations/02-clients-and-servers.md)). [HTTP](../00-foundations/06-http.md) covers the browser's cache headers, and [CDNs](./10-cdns.md) covers the CDN layer.

**Patterns.**

- **Cache-aside** (the common one): read the cache; on a miss, read the database, save the result with a TTL, return it. On a write, update the database, then *delete* the cache key so the next read refills it. Delete rather than overwrite: two writers overwriting the cache can finish in the wrong order and leave the older value there.
- **Write-through**: every write updates the database and the cache together, so reads always hit. Writes get slower, and you cache things nobody reads.

Either way, the database stays the real copy. A cache can be emptied at any moment, by a restart, a full memory or an eviction, so never write data *only* to a cache.

**Stampedes.** When a popular key expires, hundreds of requests miss at the same moment and all run the slow query together, which can take the database down. Three fixes: let only one request refresh the key while the others wait or use the old value (**request coalescing**, often a short lock); keep serving the stale copy while one request refreshes it in the background (**stale-while-revalidate**); and add a random few percent to every TTL (**jitter**) so keys written together don't all expire together.

**Next.js caching** depends on which model your app uses (Next.js 16):

- **Cache Components** (`cacheComponents: true`): `'use cache'` caches a function's or component's result, with `cacheLife` for how long and `cacheTag` plus `updateTag` or `revalidateTag` to invalidate. The key is the build plus the function's arguments, including outside variables it uses. Cookies and headers can't be read inside: read them outside and pass the values in. By default results live in memory, which on serverless "typically don't persist across requests"; `'use cache: remote'` uses a shared cache your host provides.
- **The previous model**: `fetch` isn't cached by default; you opt in with `{ cache: "force-cache" }`, or `unstable_cache` for database queries.

Your host decides some of this, so check its docs for how it stores Next.js caches.

## Trade-offs

| Layer | Shared between users? | Survives a deploy? | Invalidate by | Main risk |
|---|---|---|---|---|
| Browser | No | Yes, until it expires | Changing the URL | Users stuck on old files |
| CDN | Yes | Depends on the host | Purging, tags, TTL | Personal pages cached for everyone |
| App memory | No, and not between copies | No | Restarting | Thinking it's shared when it isn't |
| Redis / Upstash | Yes | Yes | Deleting keys, TTL | Keys not scoped to the user |
| Next.js `'use cache'` | Yes, for the same arguments | No: the build is in the key | Tags, `cacheLife` | Cached reads that skip an access check |

## Numbers to remember

- If 90% of requests hit the cache, the database sees a tenth of the load. At 50%, only half.
- A shared cache is still a network trip ([Latency and bandwidth](../00-foundations/08-latency-and-bandwidth.md)). Caching a query that already takes 2 ms saves little.
- Upstash Redis's free tier allows 250 MB of data and 500,000 commands a month as of November 2026. Check its current limits.

## Where it bites a vibe-coded app

The dashboard is slow, so you ask the AI to cache it. It uses Upstash Redis (`@upstash/redis` 1.41), with one key for everyone:

```ts
// The first visitor's numbers, saved under a key every user shares.
export async function getDashboard(userId: string) {
  const cached = await redis.get<Dashboard>("dashboard:stats");
  if (cached) return cached;
  const stats = await loadDashboard(userId);
  await redis.set("dashboard:stats", stats, { ex: 300 });
  return stats;
}
```

For the next 5 minutes, everyone sees the first user's revenue, customers and orders.

The fix: build the key from the verified session, never from the request, and include everything the result depends on:

```ts
export async function getDashboard() {
  const userId = await getUserId(); // from the verified session token
  if (!userId) throw new Error("Not signed in");

  const key = `dashboard:v1:user:${userId}`; // one user's data, one user's key
  const cached = await redis.get<Dashboard>(key);
  if (cached) return cached;

  const stats = await loadDashboard(userId); // the database stays the real copy
  await redis.set(key, stats, { ex: 300 });
  return stats;
}

// After any change the dashboard shows:
export async function onOrderChanged(userId: string) {
  await redis.del(`dashboard:v1:user:${userId}`);
}
```

Three gaps the key alone doesn't close:

- **Authorize before the cache.** For team data under `team:${teamId}:...`, check on every request that this user is still a member *before* reading the key. Otherwise someone removed from the team keeps reading its cached data, and anyone who learns a team ID can request it.
- **Everything the result depends on goes in the key.** If admins see more than members, the role is part of the key, or the two get each other's version.
- **`'use cache'` follows the same rule.** A cached function that reads with your secret key, keyed only by an invoice ID, returns that invoice to whoever asks. Check ownership outside it, on every request, then call it.

## Tell your AI

```text
Find every cache in this app: Redis or Upstash calls, Next.js 'use cache' / unstable_cache / fetch cache options, module-level variables used as caches, and Cache-Control headers on API routes and pages.

For each, tell me:
1. The exact cache key, and whether it includes everything the result depends on: user ID, team or tenant ID, role, plan, language. Flag any key built from request input (URL params, body) instead of the verified session.
2. Whether authorization (ownership, team membership) is checked on every request BEFORE the cache is read.
3. The TTL, and which writes invalidate it (delete the key, updateTag, revalidateTag). Flag data that can change with no invalidation.
4. Whether the cache is ever the only copy of anything.
5. For hot keys: what happens when it expires under load (stampede), and whether TTLs have jitter.
6. Any in-memory cache in serverless code that's assumed to be shared.
Don't change any code yet.
```

## Check your code

- [ ] Every shared-cache key for personal data includes the user or tenant ID from the verified session.
- [ ] Access is checked on every request before anything is read from a cache.
- [ ] Everything a cached result depends on (role, plan, language) is part of its key.
- [ ] Writes delete or tag-invalidate the entries they affect, and every entry has a TTL.
- [ ] Nothing is stored only in a cache; the app works, slower, with the cache empty.
- [ ] No serverless code relies on module-level memory as a shared cache.

## Check yourself

1. Why delete a cache key after a write instead of writing the new value into it?
2. Your app caches `team:42:invoices` in Redis and checks team membership only when the cache misses. What's wrong?
3. Why doesn't a `Map` at the top of a route file work as a cache on Vercel?

**Answers**

1. Two writes can finish in the wrong order, and the older value would overwrite the newer one in the cache. Deleting means the next read loads whatever the database has now.
2. On a hit, nobody is checked: a removed member, or anyone who guesses the team ID, gets the invoices. Check membership on every request, before the cache.
3. Each copy of your function has its own memory, and copies start empty and shut down when idle. Different requests see different, often empty, maps.

## Go deeper

- [Caching](https://nextjs.org/docs/app/getting-started/caching) (Next.js): `'use cache'`, cache lifetimes and tags in the current model.
- [Caching challenges and strategies](https://aws.amazon.com/builders-library/caching-challenges-and-strategies/) (Amazon Builders' Library): TTLs, stampedes, negative caching and what happens when the cache is down.
- [HTTP caching](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Caching) (MDN): how browser and shared caches decide what to keep.
