---
title: "Load balancers, proxies and gateways"
description: "Reverse proxies, load balancing, health checks, why to avoid sticky sessions, TLS termination, API gateways, and which X-Forwarded-For value to trust for the client's IP address."
level: builder
---

## What it is

A **reverse proxy** is a server that sits in front of your app and receives every request on its behalf, then passes it on. A **load balancer** is a reverse proxy that spreads requests across several copies of your app. An **API gateway** is a reverse proxy for APIs that also checks API keys, enforces quotas and routes each path to the right service. They work like a hotel reception desk: guests never walk straight to a room, and the desk decides who goes where.

## Why it matters

On Vercel, Netlify and similar hosts, all of this already exists and you never configure it. That's what "the host does it for you" means: certificates, spreading traffic, routing around broken copies, absorbing floods. But three parts of it leak into your code:

- Your app only ever talks to the proxy, so the visitor's IP address arrives in a header, and on many setups the client can write part of that header. Rate limits keyed on the wrong part can be bypassed with one line of `curl`.
- Any request can land on any copy, so nothing about a user can live in one copy's memory.
- The proxy decides which copies get traffic based on **health checks**, and a badly designed check can take every copy offline at once.

## How it works

```text
                        +-----------------------------+
  Browser --- HTTPS --> | proxy / load balancer       | ---> copy A   healthy
                        |  - holds the TLS certificate| ---> copy B   healthy
                        |  - picks a healthy copy     | -x-> copy C   failing checks: skipped
                        |  - adds X-Forwarded-For     |
                        +-----------------------------+
```

**TLS termination.** The proxy holds your certificate and decrypts HTTPS ([HTTPS and TLS](../00-foundations/07-https-and-tls.md)), then forwards the request to your app over the host's internal network. Your app learns the original scheme from `X-Forwarded-Proto`. On managed hosts you never touch certificates.

**Load balancing.** The proxy picks a copy for each request: in turn (**round robin**, nginx's default), the one with the fewest open requests (**least connections**), or by hashing something about the request, so the same client usually lands on the same copy.

**Health checks.** The proxy stops sending traffic to a copy that fails. An *active* check calls an endpoint like `/api/health` on a schedule; a *passive* check watches real requests fail (nginx marks a server failed after 1 failed attempt by default). Keep two questions apart. **Liveness**: is the process up? This shouldn't depend on anything else. **Readiness**: can it serve right now? This may check the database. A check that fails when a non-essential service is down, like analytics or email, makes every copy fail together, and the proxy takes the whole app offline because of a dependency it didn't need. On serverless hosts the platform does this for you; your `/api/health` is mostly for your own uptime monitor ([Observability](../../ship/06-observability.md)).

**Why to avoid sticky sessions.** A **sticky session** pins each user to one copy, so data kept in that copy's memory, like a session or a cart, keeps working. It breaks the moment the copy restarts, a deploy replaces it or traffic scales down, and it spreads load unevenly. On serverless there's no copy to pin to. Keep session state in a signed cookie, the database or Redis, and any copy can serve anyone ([Clients and servers](../00-foundations/02-clients-and-servers.md)).

**API gateways** (AWS API Gateway, Kong, Cloudflare's API tools) add API keys, per-customer quotas, request size limits and routing across several services. Early apps don't need one: your routes, server actions and proxy middleware already do the job. Reach for one when you publish an API that other companies pay for, or split into many services.

**Trusting `X-Forwarded-For`.** Each proxy adds the address it received the request *from* to the end of this header. A client can send the header too, with anything in it:

```text
  Attacker sends:            X-Forwarded-For: 1.2.3.4                  made up
  Your proxy appends:        X-Forwarded-For: 1.2.3.4, 198.51.100.7    the address it really saw
                                              ^ the client's choice     ^ added by your proxy
```

So the leftmost value is whatever the client wants, unless your host overwrites the header. Vercel does: it replaces `X-Forwarded-For` and sets `X-Real-IP` to the connecting client's address, the same header Vercel's own `ipAddress()` helper reads. Cloudflare appends instead, and recommends its `CF-Connecting-IP` header. The rule: use your host's documented client-IP header. On a host that appends, count from the right: the rightmost entry with one proxy you run, the Nth from the right with N. With no proxy at all in front of your server, every entry is client-controlled and none can be trusted.

## Trade-offs

| Decision | Option | Cost |
|---|---|---|
| Who runs the proxy | Your host (Vercel, Netlify) | Nothing to run; fewer knobs, and you learn its rules from its docs |
| | Your own (nginx, a cloud load balancer) | Full control; you patch, scale and monitor it |
| Session state | Sticky sessions | Easy at first; breaks on deploys, restarts and scaling |
| | Stateless copies, shared store | One lookup per request; any copy serves anyone |
| Health check | Liveness only | Never takes the app down for a side service; won't catch a dead database |
| | Deep check of every dependency | Catches more; one slow dependency can remove every copy |
| Client IP | Host's documented header | Correct on that host; must be revisited if you move |
| | Leftmost `X-Forwarded-For` | Simple, and spoofable wherever the header is appended |

## Numbers to remember

- With N proxies you control in front of your server, the client's address is N entries from the right of `X-Forwarded-For`; with one, it's the last entry.
- Vercel overwrites `X-Forwarded-For` on every plan. Only an Enterprise "trusted proxy" lets a custom value through.
- nginx balances round robin by default and marks a server failed after 1 failed attempt.

## Where it bites a vibe-coded app

The template's login action used to read the IP like this, as most AI-written code does:

```ts
// Takes the FIRST entry: the one the client can choose.
const ip = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
const byIp = await rateLimit(`login:ip:${ip}`);
```

On Vercel this happens to be safe, because Vercel overwrites the header. Copy the same code to a server behind Cloudflare or a typical load balancer, and an attacker sends `X-Forwarded-For: <random>` with every request. Each guess gets a fresh rate-limit bucket, and the IP limit never triggers.

The fix in the template ([`client-ip.ts`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/template/src/lib/client-ip.ts)) puts the assumption in one place:

```ts
// How many proxies you run in front of this server that APPEND to X-Forwarded-For.
const TRUSTED_PROXY_HOPS = 1;

export function clientIp(headers: Pick<Headers, "get">, hops: number = TRUSTED_PROXY_HOPS): string {
  // Vercel overwrites X-Forwarded-For and sets X-Real-IP, so neither can be spoofed there.
  if (process.env.VERCEL === "1") return headers.get("x-real-ip")?.trim() || "unknown";

  // 0 would mean "no proxy", and then nothing in the header can be trusted.
  if (!Number.isInteger(hops) || hops < 1) {
    throw new Error("TRUSTED_PROXY_HOPS must be 1 or more. With no proxy, use your host's client-IP header.");
  }

  const entries = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.at(-hops) ?? "unknown"; // counted from the right: entries your proxies added
}
```

Two gaps remain, and you should know them. An IPv6 user controls a huge block of addresses, so a limit per single address is weak; limiting by the first 64 bits is the usual next step. And requests with no usable address share one `"unknown"` bucket. Keep the per-email limit alongside the IP limit, as the template does.

## Tell your AI

```text
Find everywhere this app reads the client's IP address or trusts a forwarding header: x-forwarded-for, x-real-ip, cf-connecting-ip, forwarded, x-forwarded-host, x-forwarded-proto. For each, tell me:
1. Which value it takes (leftmost, rightmost, whole header) and what it's used for (rate limits, logging, geo, access control).
2. Which host we deploy to, what that host's docs say about the header (overwrites or appends), and whether a client could choose the value.
3. The fix: use the host's documented client-IP header, or count trusted proxies from the right. Note any place that would break if we moved hosts.

Then check: does anything keep per-user state in one server's memory (sessions, carts, counters) that a load balancer would split across copies? What does our health endpoint check, and could a non-essential service failing make it report the whole app down?
Don't change any code yet.
```

## Check your code

- [ ] The client IP comes from your host's documented header, or from the right of `X-Forwarded-For` counted by your trusted proxies, never the leftmost entry.
- [ ] Rate limits that use the IP also have a second key (user, email) that doesn't.
- [ ] No session, cart or counter lives in one copy's memory; no sticky sessions are needed.
- [ ] The health endpoint answers "is the process up" without depending on non-essential services.
- [ ] Redirect and link logic uses `X-Forwarded-Proto` and the host's documented headers, not guesses.
- [ ] You know which of these your host already does, from its docs.

## Check yourself

1. A request arrives with `X-Forwarded-For: 9.9.9.9, 203.0.113.5` on a host with one proxy that appends. Which address is the client's, as far as you can trust?
2. Why do sticky sessions make deploys and scaling painful?
3. Your health check pings the database, Stripe and your email provider. The email provider has an outage. What happens?

**Answers**

1. `203.0.113.5`, the entry your proxy added. `9.9.9.9` came from the client and could be anything.
2. Each user's state lives in one copy. A deploy, a restart or scaling down removes that copy and the state with it, and load piles up on whichever copies hold the busiest users.
3. Every copy fails its check at once, and the proxy stops sending traffic to all of them: the whole app goes down because email is down. Check only what the app needs to serve requests.

## Go deeper

- [X-Forwarded-For](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Forwarded-For) (MDN): parsing the header and choosing a trustworthy address.
- [Request headers](https://vercel.com/docs/headers/request-headers) (Vercel): what Vercel sets and overwrites, including `x-real-ip`.
- [Using nginx as HTTP load balancer](https://nginx.org/en/docs/http/load_balancing.html) (nginx): balancing methods, session persistence and health checks in a real proxy.
