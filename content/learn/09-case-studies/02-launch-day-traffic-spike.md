---
title: "Launch-day traffic spike"
description: "Surviving a launch-day traffic spike on Vercel and Supabase: static pages cached at the CDN, a queue for slow work, database connection limits and pooling, rate limits, and the built-in email sender that stops at 2 emails an hour."
level: builder
---

## The problem

You're launching a Next.js app on Vercel and Supabase on Product Hunt or Hacker News. On launch day it's a landing page with a waitlist: visitors leave an email, confirm it, and get an invite later. Most of the traffic arrives in a few hours, from strangers who won't come back if the page is slow or the email never arrives.

## Requirements

**Functional**

- A landing page, optionally with a "2,341 people waiting" count.
- A join form: one email address, confirmed by an emailed link (double opt-in).
- Confirmed addresses sync to your CRM.

**Non-functional**

- The page stays fast and up even if the database is down.
- Everyone who joins gets a confirmation within minutes; nobody gets more than one every 10 minutes, or five in all.
- The join endpoint can't flood an inbox, can't reveal who's on the list, and refuses work quickly when overloaded.
- Sign-ups and sending can be paused in seconds, without a deploy.

**Numbers to design for** (assume): 50,000 visitors in the first 2 hours, a peak of 5x the average, 5% of visitors join.

## Estimates

The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md):

```text
Page views       50,000 / 7,200 s                     =  6.9 a second on average
                 6.9 x 5                              =  35 a second at peak
Sign-ups         50,000 x 5%                          =  2,500 in 2 hours
                 2,500 / 120 min                      =  20.8 a minute on average
                 20.8 x 5                             =  104 a minute at peak = 1.73 a second
Emails           one confirmation per sign-up         =  2,500 in 2 hours
                 pace at peak: 104 x 60               =  6,250 an hour
  Supabase built-in sender: 2 an hour x 2 h           =  4 emails, to team addresses only
  custom SMTP, Dashboard default: 30 an hour x 2 h    =  60 emails
  Resend Free: 100 a day                              =  2,400 people short
Database, page rendered per visit (2 queries each)
                 35 views/s x 2                       =  70 queries a second: fine
                 in flight at 0.2 s a render: 35 x 0.2 =  7 connections
                 in flight at 2 s a render:   35 x 2   =  70 connections, over the Free plan's 60
Database, page from the CDN
                 page: at most 1 regeneration a minute; sign-ups: 1.73/s x 2 calls = 3.5 calls a second
Storage          2,500 rows x about 200 bytes (assume) =  500 KB
```

Query load isn't the problem. The email limits are, hundreds of times over, and connections are once anything slows down (Little's law, from [Backpressure and load shedding](../02-scaling/09-backpressure-and-load-shedding.md)).

## API

| Endpoint | Who may call it | Answers |
|---|---|---|
| `GET /` | Anyone; served by the CDN | The landing page, prerendered |
| `POST /api/waitlist` `{ email }` | Anyone, rate limited per IP and overall | `202` for any valid address, new or not; `400`; `429`; `503` with `Retry-After` |
| `POST /api/waitlist/confirm` `{ token }` | Whoever holds the emailed token | `200` confirmed, or `400` for a used or expired link |
| `process-waitlist` Edge Function | Supabase Cron, with the secret key | Sends queued emails and CRM syncs |
| `join_waitlist`, `confirm_waitlist` | Only the server, with the secret key | Never the browser |

New, waiting and confirmed addresses get the same answer, so nobody can check who's on your list ([Abuse and fraud prevention](../05-security-by-design/08-abuse-and-fraud-prevention.md)).

## Data model

```sql
create extension if not exists pgmq;

-- Slow work for the worker: confirmation emails and CRM syncs.
select pgmq.create('waitlist_jobs');
select pgmq.create('waitlist_jobs_dead');

create table public.waitlist (
  id           bigint generated always as identity primary key,
  email        text not null unique check (email = lower(email) and length(email) between 3 and 254),
  token_hash   bytea not null unique,      -- sha256 of the token in the latest confirmation link
  last_sent_at timestamptz not null default now(),
  sends        integer not null default 1,  -- confirmation emails queued for this address, ever
  confirmed_at timestamptz,
  created_at   timestamptz not null default now()
);
-- No policies and no grants: browser roles can't read or write the list.
alter table public.waitlist enable row level security;
revoke all on public.waitlist from anon, authenticated;

-- Joining twice is harmless. A new email goes out only if the address is unconfirmed
-- and the last was over 10 minutes ago, and never more than 5 in total, so nobody can
-- flood a stranger's inbox through it (10 minutes alone still allows 144 a day).
create function public.join_waitlist(p_email text, p_token text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id bigint;
begin
  insert into public.waitlist as w (email, token_hash)
  values (lower(trim(p_email)), sha256(convert_to(p_token, 'UTF8')))
  on conflict (email) do update
    set token_hash = excluded.token_hash, last_sent_at = now(), sends = w.sends + 1
    where w.confirmed_at is null and w.sends < 5 and w.last_sent_at < now() - interval '10 minutes'
  returning id into v_id;

  -- The row and its email job commit together, or neither does.
  if v_id is not null then
    perform pgmq.send('waitlist_jobs',
      jsonb_build_object('kind', 'confirm_email', 'waitlist_id', v_id, 'token', p_token));
  end if;
end;
$$;

-- Confirms once, within 7 days of the link, and queues the CRM sync in the same transaction.
create function public.confirm_waitlist(p_token text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id bigint;
begin
  update public.waitlist
     set confirmed_at = now()
   where token_hash = sha256(convert_to(p_token, 'UTF8'))
     and confirmed_at is null
     and last_sent_at > now() - interval '7 days'
  returning id into v_id;

  if v_id is null then
    return false;
  end if;
  perform pgmq.send('waitlist_jobs', jsonb_build_object('kind', 'crm_sync', 'waitlist_id', v_id));
  return true;
end;
$$;

-- Only your server, with the secret key, may call them: never the browser.
revoke execute on function public.join_waitlist, public.confirm_waitlist from public, anon, authenticated;
grant execute on function public.join_waitlist, public.confirm_waitlist to service_role;
```

On Supabase's Postgres 17 image (`pgmq` 1.5.1): a repeat join, in different capitals, queued nothing and kept the first token; 11 minutes later it issued a new token and one job; the old link then returned false, the new one true once; confirmed addresses got no more emails; a sixth request for one address queued nothing; an 8-day-old link returned false; `anon` and `authenticated` got `permission denied` on both functions, the table and the queue. Two simultaneous joins of one new address queued one job.

The server makes the token with Node's `crypto.randomBytes`, which "Generates cryptographically strong pseudorandom data"; the table keeps only its hash.

## Design

```text
  visitor --> Vercel CDN ---- HIT: landing page, prerendered (no function, no database)
                 |
                 '-- POST /api/waitlist --> route handler
                        validate email -> limit per IP -> limit overall -> flag "waitlist_open"?
                          over a limit or flag off: 429 / 503 + Retry-After, at once
                        rpc join_waitlist (secret key, over HTTP)
                          |
                          v
                 Postgres: waitlist row + job in waitlist_jobs, one transaction
                          |
  Supabase Cron, every minute --> process-waitlist Edge Function
                                    flag "waitlist_emails" on? claim up to 150 jobs
                                    2 at a time --> email provider (custom domain, SPF/DKIM/DMARC)
                                                --> CRM
```

The page waits on nothing. The join is two small database calls; emails and CRM calls go through a queue drained at the provider's pace.

## Deep dives

### The page at the CDN, with nothing in front of it

A launch page is the same for everyone, so the CDN can serve one copy ([CDNs](../01-building-blocks/10-cdns.md)). In Next.js 16, that ends the moment the page touches the request: "Without Cache Components, using `cookies` in a layout or page opts the route into dynamic rendering". The template's `createClient()` reads cookies, so one `await createClient()` on the landing page renders it for every visitor.

Keep cookies, headers and the session off the page. Read the count with the secret-key client, which reads no cookies, and add `export const revalidate = 60`. Next.js docs: after 60 seconds "the next request will still return the cached (now stale) page" while a new one is generated in the background, which is stale-while-revalidate done for you. If that regeneration fails, "the last successfully generated data will continue to be served from the cache", so a database outage leaves the page up with a slightly old count. Anything personal, like "you're #1,204", comes back from the API, never in the page ([Caching](../01-building-blocks/09-caching.md)).

Then check what runs before the cache: "Routing Middleware runs your code on Fluid compute before Vercel checks the CDN cache." The template's `proxy.ts` matches every page, so each of the 50,000 views still starts a function. Limit it to the routes that need a session (routes outside it also lose the proxy's request ID):

```ts
// proxy.ts: only routes that read the session. The landing page skips it.
export const config = {
  matcher: ["/dashboard/:path*", "/login", "/auth/:path*"],
};
```

Check it after deploying: `curl -sI https://yourdomain.com/` twice (`curl.exe` in PowerShell). `x-vercel-cache` should say `HIT`, `STALE` or `PRERENDER`; `MISS` or `BYPASS` every time means it's rendered per request.

### Email: a queue, a real sender and its limits

Supabase Auth's built-in sender allows 2 emails an hour per project ([Abuse and fraud prevention](../05-security-by-design/08-abuse-and-fraud-prevention.md)), and its SMTP page adds that it "will refuse to deliver messages to addresses that are not part of the project's team". It "is not meant for production use". [Choosing an architecture](../06-architecture-patterns/07-choosing-an-architecture.md) puts custom SMTP on the pre-launch list for this reason.

A waitlist doesn't need accounts yet, so this design keeps it out of Auth and invites people later, in batches you choose. If your launch creates real accounts, set up custom SMTP, then raise the limit itself: SMTP set in the Dashboard makes it 30 an hour; set through the Management API, it stays at 2. "You can configure this limit when you use custom SMTP or the Send Email hook." Set it above your peak pace, here 6,250 an hour. If sign-up runs on your server, forward visitors' IPs too, or everyone shares one address's 30 per 5 minutes: 6 a minute against a peak of 104 (abuse lesson).

Providers have limits too. Resend's Free plan allows "100 emails a day"; its Pro plan, $20 a month, sends 50,000 a month with "No daily email limit". Its API allows "10 requests per second per team". The worker is the one from [Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md), pointed at `waitlist_jobs`, with three changes:

- It claims up to 150 jobs a minute and sends 2 at a time with the backpressure lesson's `mapLimit`. Assume 300 ms a send: 2 / 0.3 = 6.7 a second, under Resend's 10, and 150 / 6.7 = 22 s a run, inside an Edge Function's 150 s on Free. 150 a minute against a peak of 104: the queue absorbs the spike and stays short.
- The idempotency key is `waitlist/<msg_id>`, so a retried job sends once, and a resend 10 minutes later, a new job, still goes out.
- It finishes jobs with `pgmq.delete`, not `archive`: the message holds a live token, and the archive would keep it.

The sending domain needs SPF, DKIM and DMARC, or confirmations land in spam ([DNS](../00-foundations/04-dns.md)).

### Connections, limits and shedding load

**Connections.** Serverless adds copies as traffic grows; the database doesn't ([Vertical and horizontal scaling](../02-scaling/02-vertical-and-horizontal-scaling.md), [Serverless and edge](../06-architecture-patterns/03-serverless-and-edge.md)). This design reaches Postgres through `supabase-js` over HTTP, which holds no connections in your functions; if you add Drizzle or Prisma, use the transaction pooler on port 6543 with one connection per copy ([Connection pooling](../02-scaling/03-connection-pooling.md)).

**Rate limits and shedding.** Per IP first, so one script can't spend the shared bucket, then one bucket for everyone, sized to what the database and queue can take ([Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md)). Over capacity, answer 503 with `Retry-After` at once ([Backpressure and load shedding](../02-scaling/09-backpressure-and-load-shedding.md)):

```ts
// app/api/waitlist/route.ts
import { randomBytes } from "node:crypto";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/admin";
import { clientIp } from "@/lib/client-ip";
import { log } from "@/lib/log";
import { rateLimit } from "@/lib/ratelimit";

const body = z.object({ email: z.email().max(254) });

// One bucket shared by every visitor: 20 joins a second, bursts of 40. About 12x the estimated peak.
const everyone = new Ratelimit({
  redis: Redis.fromEnv(),
  limiter: Ratelimit.tokenBucket(20, "1 s", 40),
  prefix: "rl:join:all",
  timeout: 1000,
});

function busy(error: string) {
  return Response.json({ error }, { status: 503, headers: { "Retry-After": "30" } });
}

export async function POST(request: Request) {
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Enter a valid email address" }, { status: 400 });

  // 10 a minute per IP (the template's limiter). Fails closed when Redis is down.
  if (!(await rateLimit(`join:ip:${clientIp(request.headers)}`)).ok) {
    return Response.json({ error: "Too many attempts. Try again in a minute." }, { status: 429, headers: { "Retry-After": "60" } });
  }
  const all = await everyone.limit("all");
  if (!all.success || all.reason === "timeout") return busy("We're very busy. Try again in a moment.");

  // The kill switch. If it can't be read, the database is in trouble: shed.
  const { data: flag, error: flagError } = await supabaseAdmin
    .from("feature_flags").select("enabled").eq("key", "waitlist_open").maybeSingle();
  if (flagError || flag?.enabled !== true) return busy("Sign-ups are paused. Try again soon.");

  const token = randomBytes(32).toString("base64url");
  const { error } = await supabaseAdmin.rpc("join_waitlist", { p_email: parsed.data.email, p_token: token });
  if (error) {
    log.error("join_waitlist failed", { code: error.code });
    return busy("Something went wrong on our side. Try again in a moment.");
  }
  return Response.json({ ok: true }, { status: 202 }); // new, waiting or confirmed: the same answer
}
```

The form shows the message and waits out `Retry-After` before re-enabling the button; it never retries on its own. Once bots find you, add a CAPTCHA verified on the server (abuse lesson).

**Kill switches,** in the `feature_flags` table from [Deploys, rollbacks and feature flags](../04-reliability-and-ops/08-deploys-rollbacks-and-feature-flags.md). The worker checks the second one before claiming jobs:

```sql
-- Two kill switches, in the feature_flags table from the deploys lesson.
insert into public.feature_flags (key, enabled, note) values
  ('waitlist_open', true, 'Off: the join endpoint answers 503 with Retry-After. Owner: you.'),
  ('waitlist_emails', true, 'Off: the worker stops sending; jobs wait in the queue. Owner: you.');

-- Pause sending, in the SQL editor. No deploy.
update public.feature_flags set enabled = false, updated_at = now() where key = 'waitlist_emails';
```

Watch two numbers during the launch:

```sql
-- Is the worker keeping up? Watch both numbers during the launch.
select queue_length, oldest_msg_age_sec from pgmq.metrics('waitlist_jobs');

-- How many client connections are open, against the limit?
select count(*) as connections, current_setting('max_connections') as max_connections
from pg_stat_activity
where backend_type = 'client backend';
```

**A load test on a copy,** never production or a Vercel deployment ([Finding the bottleneck](../02-scaling/01-finding-the-bottleneck.md)): a local production build, a staging Supabase project, email stubbed. This k6 2.x script ramps to 35 page views a second, and 1 visitor in 20 joins:

```js
// launch.js. Run: k6 run launch.js
import http from "k6/http";
import exec from "k6/execution";
import { check } from "k6";

const BASE_URL = "http://localhost:3000"; // your machine only

export const options = {
  scenarios: {
    launch: {
      executor: "ramping-arrival-rate",
      startRate: 7, // the average: 7 visitors a second
      timeUnit: "1s",
      preAllocatedVUs: 50,
      maxVUs: 300,
      stages: [
        { target: 7, duration: "1m" },
        { target: 35, duration: "2m" }, // up to the 5x peak
        { target: 35, duration: "5m" },
        { target: 0, duration: "1m" },
      ],
    },
  },
  thresholds: {
    "http_req_duration{type:page}": ["p(95)<300", "p(99)<1000"],
    checks: ["rate>0.99"],
  },
};

export default function () {
  const page = http.get(`${BASE_URL}/`, { tags: { type: "page" } });
  check(page, { "page is 200": (r) => r.status === 200 });

  const n = exec.scenario.iterationInTest;
  if (n % 20 === 0) {
    const join = http.post(`${BASE_URL}/api/waitlist`, JSON.stringify({ email: `load-${n}@example.com` }), {
      headers: { "Content-Type": "application/json" },
      tags: { type: "join" },
    });
    // Everything comes from one IP, so most joins should get a fast 429: the limiter working.
    check(join, { "join answered on purpose": (r) => [202, 429, 503].includes(r.status) });
  }
}
```

Watch the two queries above: connections should stay flat and the queue short. Then switch `waitlist_open` off mid-run: joins that pass the limiter should turn into 503s at once.

## What a vibe-coded version gets wrong

1. **Confirmation through Supabase Auth's built-in sender.** The AI writes `supabase.auth.signInWithOtp({ email })` as the waitlist. You test it with your own address, on the team, once or twice an hour, so it works. On launch day the sender refuses everyone not on your team, and would stop at 2 an hour anyway. Nobody confirms, and your logs look fine. Fix: a waitlist table, a queue and your own provider, as above; for real accounts, custom SMTP with its limit raised from your estimate.
2. **A landing page rendered per visit.** It calls `createClient()` and counts the waitlist on every view: 50,000 function runs and 100,000 queries for a page that never changes per visitor. Fix: no cookies on the page, `revalidate = 60`, and a proxy matcher that skips it.
3. **Direct database connections from every function.** A driver on the direct connection string, with a pool of 10 per copy. Fine at 0.2 s a query; when the database slows, 70 in flight passes the Free plan's 60, and every page that needs data fails. Fix: `supabase-js`, or the transaction pooler with one connection per copy.
4. **Slow work inside the request.** The welcome email, CRM webhook and any image processing run before the response, so a slow CRM makes sign-ups slow, and a failing one fails them. Fix: queue them in the same transaction as the row.
5. **No rate limit on sign-up.** A script submits 100,000 fake addresses, and you pay to email each one, or one person's address 1,000 times, and you flood their inbox. Fix: per-IP and overall limits, one email per address per 10 minutes and five in all, enforced in the database, and a CAPTCHA.
6. **No kill switch or degraded mode.** At the peak, the only lever is a deploy. Fix: two flags read at runtime, and a page that stays up from the cache when the database doesn't.

## Tell your AI

```text
We're launching a waitlist: expect about 50,000 visitors in 2 hours, a 5x peak, and 5% joining. Review the app for launch day. Don't change any code yet.
1. Landing page: does it read cookies, headers or the session, or call createClient()? Is it prerendered? Does proxy.ts run on it? Propose: no request data on the page, revalidate = 60 for any count, and a proxy matcher limited to routes that need a session.
2. Email: how are sign-up confirmations sent? If through Supabase Auth, is custom SMTP set up, and what is the Auth email rate limit set to? Compare every email limit (Supabase, our provider's daily and per-second limits) with 2,500 confirmations in 2 hours and a peak of 104 a minute.
3. Slow work: list everything the sign-up request does before it answers (emails, CRM, webhooks, images). Move it to a Supabase queue, enqueued in the same transaction as the row, with a worker that respects the provider's rate limit and uses idempotency keys.
4. Database: list every direct Postgres connection, its connection string, port and pool size. Serverless code uses supabase-js or the transaction pooler (6543) with max 1.
5. Sign-up endpoint: rate limits per IP and overall, failing closed; 503 with Retry-After when over capacity; the same answer for new and existing addresses; at most one email per address per 10 minutes, and 5 in total.
6. Kill switches: a runtime flag to pause sign-ups and one to pause sending, readable without a deploy.
7. Write a k6 load test against a local production build and a staging Supabase project, with email stubbed, ramping to 35 page views a second. Never production or a Vercel deployment.
```

## Check your design

- [ ] The landing page reads no cookies or session, `proxy.ts` skips it, and `curl -sI` shows `x-vercel-cache: HIT`, `STALE` or `PRERENDER`.
- [ ] Confirmations don't use Supabase's built-in sender; if Auth sends email, custom SMTP is on and its limit is above your peak hourly pace.
- [ ] The email provider's plan covers launch volume, and the sending domain has SPF, DKIM and DMARC.
- [ ] Slow work is queued in the same transaction as the row and sent at the provider's pace, with idempotency keys.
- [ ] Serverless code uses `supabase-js` or port 6543 with one connection per copy.
- [ ] The join endpoint limits per IP and overall, fails closed, sheds with 503 and `Retry-After`, and answers every valid address the same way.
- [ ] `waitlist_open` and `waitlist_emails` can be flipped in the SQL editor, and you've tried both.
- [ ] A load test on a copy reached the peak with connections flat and the queue draining, and someone watches both on the day.

## Go deeper

- [Send emails with custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp) (Supabase): what the built-in sender refuses, and what changes with your own.
- [How to implement Incremental Static Regeneration](https://nextjs.org/docs/app/guides/incremental-static-regeneration) (Next.js): `revalidate`, background regeneration and what makes a route dynamic.
- [Vercel CDN Cache](https://vercel.com/docs/caching/cdn-cache) (Vercel): what the CDN caches, and how to check `x-vercel-cache`.
