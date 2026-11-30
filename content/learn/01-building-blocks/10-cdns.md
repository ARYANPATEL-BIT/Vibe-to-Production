---
title: "CDNs"
description: "What a CDN caches, how Cache-Control directives (max-age, s-maxage, stale-while-revalidate, private, no-store) decide it, cache keys and Vary, purging, and serving images."
level: builder
---

## What it is

A **CDN** (content delivery network) is a set of servers around the world that keep copies of your responses close to visitors, so most requests never travel to your own server, the **origin** ([What happens when you open a URL](../00-foundations/01-what-happens-when-you-open-a-url.md)). The `Cache-Control` header on each response tells the CDN, and the browser, whether to keep a copy and for how long. The **cache key** decides which requests count as "the same" and get the same copy.

## Why it matters

A CDN hit answers from tens of milliseconds away instead of a full trip to your origin, and your server never runs, so a launch-day spike costs you almost nothing. The headers that make that happen also cause the most confusing bugs: a fix that users don't see for a year, a French page served to English visitors, or one user's page served to everyone ([HTTP](../00-foundations/06-http.md) covers that last one).

## How it works

```text
  Browser ---> CDN edge, near the visitor
                 | copy fresh?   HIT:  answer now
                 | copy stale?   check with the origin, or serve stale while refreshing
                 | no copy?      MISS: ask the origin, store the answer if allowed
                 v
               Origin (your server)
```

**The directives that matter:**

| Directive | Means |
|---|---|
| `max-age=N` | Any cache, browser or CDN, may reuse this for N seconds |
| `s-maxage=N` | Shared caches (CDNs) may reuse it for N seconds; overrides `max-age` for them |
| `stale-while-revalidate=N` | After it goes stale, serve the old copy for up to N more seconds while fetching a fresh one in the background |
| `private` | Only the user's own browser may store it, never a CDN |
| `no-store` | Nobody stores it |
| `no-cache` | Stores are allowed, but must check with the origin before every reuse. Despite the name, it isn't "don't cache" |
| `immutable` | It will never change, so don't even check |

Three recipes cover most apps:

```text
  Files with a content hash in the name   /_next/static/app.3f9a1c.js
      public, max-age=31536000, immutable         (Next.js already does this)

  Public pages and API responses          /pricing, /api/products
      public, max-age=0, s-maxage=600, stale-while-revalidate=86400

  Anything built from the user's session  /dashboard, /api/me
      private, no-store
```

The middle recipe keeps browsers checking for updates, lets the CDN answer for 10 minutes, then lets it serve the old copy for up to a day while it refreshes. Visitors never wait for your origin. On Vercel, if you send only `Cache-Control`, the CDN strips `s-maxage` and `stale-while-revalidate` before passing it to the browser. `CDN-Cache-Control`, a standard header that only CDNs read, sets the CDN's rules separately from the browser's.

**Cache keys and `Vary`.** By default the key is the URL, plus the host. Vercel also adds the method, the scheme and the deployment, and ignores query strings for static files. If your response changes with a request header, such as `Accept-Language`, the CDN can't know unless you say `Vary: Accept-Language`. That adds the header's value to the key. Never vary on `Cookie`: nearly every visitor's cookie is different, so nothing would ever be reused, and Vercel won't cache it at all. Put the personal parts of a public page in a separate, uncached request instead.

**Purging.** A copy leaves the CDN when its TTL runs out, when you purge it, or, on Vercel, when you deploy, because each deployment has its own cache key. Vercel purges by **cache tag**: *invalidate* marks entries stale so the next visitor still gets an instant answer while a fresh copy loads, and *delete* makes the next request wait for the origin, which can cause a stampede ([Caching](./09-caching.md)). No purge reaches a browser. A file a browser was told to keep for a year stays in that browser for a year. The only way to change it is a new URL, which is why build tools put a hash of the content in file names.

**Images** are usually your heaviest responses. An image service on the CDN resizes each image to the screen asking for it and converts it to a modern format like WebP or AVIF, then caches each version. `next/image` does this through your host's image optimization, which is metered on most plans, so check yours. A 4 MB photo resized to 80 KB is the cheapest speed-up you'll ever ship.

## Trade-offs

| Decision | Choice | Cost |
|---|---|---|
| CDN lifetime | Long `s-maxage` | Fewer origin hits; changes appear late unless you purge |
| | Short `s-maxage` plus `stale-while-revalidate` | More origin hits; fresh within minutes, still fast |
| Getting new versions out | Hashed file names | Instant and certain; needs a build step |
| | Purging | Works on the CDN; can't reach browsers |
| Personal content | Separate uncached request | Two requests per page; the page itself stays cacheable |
| | `Vary: Cookie` or no caching | Every request reaches the origin |

## Numbers to remember

- `max-age=31536000` is one year, the usual value for hashed files. Vercel's CDN keeps entries at most a year, caches responses up to 10 MB, and treats every TTL as best effort: rarely requested copies are dropped sooner.
- Vercel's CDN doesn't cache a response if the request had an `Authorization` header, or if the response sets a cookie or says `private`, `no-cache` or `no-store`.
- Cloudflare doesn't cache HTML or JSON by default; you opt in with a cache rule.

## Where it bites a vibe-coded app

Lighthouse warns about an "efficient cache policy", and the AI fixes it for every file in `public/`, including the `widget.js` your customers embed on their own sites:

```ts
// next.config.ts (Next.js 16): one year, never check again, for files whose names never change.
const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/:all*(js|css|png|jpg|svg)",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
};
```

A week later you ship a bug in `widget.js` and fix it within the hour. Every browser that loaded the broken version keeps running it for a year. Purging the CDN doesn't help, because the copies are in browsers.

The fix: leave files in `public/` on Next.js's default (`public, max-age=0`), so browsers check each time and the CDN still serves them. Put long lifetimes only on files whose names change with their content: Next.js already does this for everything it builds. For a file others embed by a fixed URL, let the CDN hold it briefly and keep browsers checking:

```ts
const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/widget.js",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
          { key: "CDN-Cache-Control", value: "max-age=300, stale-while-revalidate=3600" },
        ],
      },
    ];
  },
};
```

## Tell your AI

```text
Show me every Cache-Control, CDN-Cache-Control and Vary header this app sets: in next.config, vercel.json, middleware or proxy, route handlers, and server responses. Then make a table of the app's main URLs (pages, API routes, files in public/) with the caching each one actually gets.

Flag:
1. Any long max-age or immutable on a URL whose content can change without its name changing.
2. Any public or s-maxage on a response built from the user's session or cookies.
3. Any response that changes by a request header (language, currency, device) without a matching Vary.
4. Any Vary: Cookie.
5. Images served at full size where next/image or a resizing service should be used.
Then tell me how to purge or update each kind of content after a bad deploy. Don't change any code yet.
```

## Check your code

- [ ] Only files with a content hash in their name get `immutable` or a long `max-age`.
- [ ] Public pages and API responses use `s-maxage` with `stale-while-revalidate`; browsers still revalidate.
- [ ] Anything built from a session or cookie is `private, no-store`.
- [ ] Responses that change by language or another header send `Vary` for it, and none vary on `Cookie`.
- [ ] You know how to purge the CDN, and you've accepted that browsers can't be purged.
- [ ] Images are resized and served in a modern format.

## Check yourself

1. What's the difference between `no-cache` and `no-store`?
2. You purged the CDN, but some users still see the old JavaScript. Why?
3. Your `/pricing` page shows prices in the visitor's currency, based on a request header. What header must it send if the CDN caches it?

**Answers**

1. `no-store` means nobody keeps a copy. `no-cache` means caches may keep one but must check with the origin before every reuse.
2. Their browsers kept their own copies, under a `max-age` you sent earlier. A purge only clears the CDN. Only a new URL, such as a hashed file name, bypasses those copies.
3. `Vary` naming that header, so each currency gets its own cache entry. Without it, the first visitor's currency is shown to everyone.

## Go deeper

- [Cache-Control](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control) (MDN): every directive, with examples.
- [CDN cache](https://vercel.com/docs/caching/cdn-cache) (Vercel): what Vercel's CDN caches, its cache key, `CDN-Cache-Control` and limits.
- [Default cache behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/) (Cloudflare): what a CDN caches when you don't tell it.
