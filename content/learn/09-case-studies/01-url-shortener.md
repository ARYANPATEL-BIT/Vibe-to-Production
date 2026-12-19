---
title: "URL shortener"
description: "Designing a URL shortener: short codes that can't be enumerated, 301 versus 302 redirects and what each does to click analytics, caching the hot redirect path, and handling abuse: phishing links, reports and takedowns, and open redirects."
level: builder
---

## The problem

Signed-in users paste a long URL and get a short one, `go.example/k7Qm2ZpA4x`, to share in newsletters, posts and print. They see how many clicks each link gets. Anyone can click a link, and that includes people who were sent a phishing page through your domain.

## Requirements

**Functional**

- Create a link, list your own, see clicks per day, switch a link off. Destinations can't be edited, so a link that passed the checks can't be pointed elsewhere later.
- Visitors are redirected. Anyone can report a link.
- A moderator can block a link, or every link to one host, and undo a false alarm.

**Non-functional**

- Nobody can list other people's links by trying codes.
- A takedown reaches every visitor within 60 seconds.
- Redirects keep working when the cache or the click counter doesn't.

**Numbers to design for** (assume): 2,000 new links and 1,000,000 clicks a day, a peak of 5x the average, 20,000 different links clicked on a given day, one viral link at 500 clicks a second.

## Estimates

The method is in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md). Bytes per row include indexes and were measured on Postgres 17 with the schema below, 100,000 links with 194-character destinations and 1,000,000 clicks.

```text
Clicks         1,000,000 / 86,400 s              = 11.6 a second on average
               11.6 x 5                          = 58 a second at peak
New links      2,000 / 86,400 s                  = 0.02 a second
Links, 3 years 2,000 x 1,095 days                = 2,190,000 links
               2,190,000 x 362 bytes             = 793 MB
Raw clicks     1,000,000 x 77 bytes              = 77 MB a day
               500 MB / 77 MB                    = fills Supabase's Free plan in 6.5 days
               kept 30 days, dropped by month: up to 61 days x 77 MB = 4.7 GB
Daily counts   20,000 rows x 93 bytes            = 1.9 MB a day, x 1,095 = 2 GB in 3 years
Cache          1 read a click: 1,000,000 x 30    = 30 million commands a month
               plus 1 write a miss, at worst 1 a click = up to 60 million
               30 to 60 million / 100,000 x $0.20 = $60 to $120 a month (Upstash pay as you go)
URL checks     new: 2,000 x 30                   = 60,000 a month
               daily rechecks: 20,000 x 30       = 600,000 a month
               (660,000 - 100,000 free) / 1,000 x $0.50 = $280 a month (Google Web Risk)
```

The redirects are easy. Raw clicks fill the disk, and checking for abuse costs more than serving the traffic.

## API

| Endpoint | Who may call it | Answers |
|---|---|---|
| `GET /{code}` on the short domain | Anyone | `302` to the destination or the warning page; `404` unknown or switched off; `410` blocked |
| Create a link | Signed-in users with a confirmed email, limited per user and per day | The code, or "destination not allowed" |
| Switch a link off | Its owner, through your server so the cache is updated too | Done. Only a moderator's block outranks it |
| List links and daily clicks | Their owner, enforced by Row Level Security | Their rows only |
| Report a link | Anyone, with a CAPTCHA and a limit per IP | "Thanks", whether or not the code exists |
| Review a link | Moderators, checked on the server | The new status |

Put short links on their own domain. If browsers or mail filters start distrusting it, your app's domain and email aren't dragged down, and your app's cookies never reach it.

## Data model

```sql
-- The host of a stored URL, lowercase, without its port or a trailing dot ("bit.ly." is bit.ly).
create function public.url_host(p_url text) returns text
language sql immutable set search_path = ''
as $$
  select rtrim(split_part(split_part(split_part(lower(p_url), '://', 2), '/', 1), ':', 1), '.');
$$;

-- 10 characters from 62, drawn with pgcrypto, which Supabase keeps in the extensions schema.
create function public.new_code() returns text
language plpgsql volatile set search_path = ''
as $$
declare
  alphabet constant text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  v_code text := '';
  b integer;
begin
  while char_length(v_code) < 10 loop
    b := get_byte(extensions.gen_random_bytes(1), 0);  -- 0 to 255
    -- 256 isn't a multiple of 62, so b % 62 alone would favour 8 characters. Skip 248-255.
    if b < 248 then
      v_code := v_code || substr(alphabet, b % 62 + 1, 1);
    end if;
  end loop;
  return v_code;
end;
$$;

-- The code is the key. There's no counter anywhere to walk or to leak.
create table public.links (
  code        text primary key check (code ~ '^[0-9A-Za-z]{10}$'),
  owner_id    uuid not null references auth.users (id) on delete cascade,
  -- Stored as new URL(input).href. No "user@" part, which disguises the real host.
  destination text not null check (char_length(destination) <= 2048 and destination ~ '^https?://[^/?#@\s\\]+/\S*$'),
  host        text not null generated always as (public.url_host(destination)) stored,
  status      text not null default 'active' check (status in ('active', 'flagged', 'blocked', 'disabled')),
  reviewed_at timestamptz,  -- when a person last decided on it
  created_at  timestamptz not null default now()
);
create index links_owner_created_idx on public.links (owner_id, created_at desc);
create index links_host_idx on public.links (host);

-- Never shorten these or their subdomains: your own short domain, other shorteners, known bad hosts.
create table public.blocked_hosts (
  host       text primary key check (host = lower(host)),
  reason     text not null,
  created_at timestamptz not null default now()
);
insert into public.blocked_hosts (host, reason) values
  ('go.example', 'our own short domain'), ('bit.ly', 'shortener'), ('tinyurl.com', 'shortener');

-- One row per click, never updated, one partition per month.
create table public.link_clicks (
  code          text not null,
  clicked_at    timestamptz not null default now(),
  referrer_host text check (char_length(referrer_host) <= 255)
) partition by range (clicked_at);
create table public.link_clicks_2026_12 partition of public.link_clicks
  for values from ('2026-12-01') to ('2027-01-01');
create table public.link_clicks_2027_01 partition of public.link_clicks
  for values from ('2027-01-01') to ('2027-02-01');
create index on public.link_clicks using brin (clicked_at) with (autosummarize = on);

-- Clicks per link per UTC day, kept as long as the link.
create table public.link_clicks_daily (
  code   text not null references public.links (code) on delete cascade,
  day    date not null,
  clicks bigint not null,
  primary key (code, day)
);

create table public.link_reports (
  code         text not null references public.links (code) on delete cascade,
  reporter_key text not null,  -- the reporter's user ID, or a keyed hash of their IP
  reason       text not null check (reason in ('phishing', 'malware', 'spam', 'other')),
  created_at   timestamptz not null default now(),
  primary key (code, reporter_key)  -- one report per reporter per link
);

-- Browser roles get nothing, then owners get read-only. Each partition is a table of its own: lock every one.
alter table public.links enable row level security;
alter table public.blocked_hosts enable row level security;
alter table public.link_clicks enable row level security;
alter table public.link_clicks_2026_12 enable row level security;
alter table public.link_clicks_2027_01 enable row level security;
alter table public.link_clicks_daily enable row level security;
alter table public.link_reports enable row level security;
revoke all on public.links, public.blocked_hosts, public.link_clicks, public.link_clicks_2026_12,
  public.link_clicks_2027_01, public.link_clicks_daily, public.link_reports from anon, authenticated;

grant select on public.links, public.link_clicks_daily to authenticated;
create policy "owners read their links" on public.links for select to authenticated
  using (owner_id = (select auth.uid()));
create policy "owners read their stats" on public.link_clicks_daily for select to authenticated
  using (exists (select 1 from public.links l where l.code = link_clicks_daily.code and l.owner_id = (select auth.uid())));
```

The functions your server calls:

```sql
create function public.create_link(p_owner uuid, p_destination text) returns text
language plpgsql set search_path = ''
as $$
declare
  v_host text := public.url_host(p_destination);
  v_code text;
begin
  if exists (select 1 from public.blocked_hosts b
             where v_host = b.host or right(v_host, length(b.host) + 1) = '.' || b.host) then
    raise exception 'destination not allowed';
  end if;
  for attempt in 1..5 loop
    insert into public.links (code, owner_id, destination)
    values (public.new_code(), p_owner, p_destination)
    on conflict (code) do nothing  -- taken: nothing comes back, so draw another
    returning code into v_code;
    if v_code is not null then
      return v_code;
    end if;
  end loop;
  raise exception 'no free code after 5 tries';
end;
$$;

create function public.report_link(p_code text, p_reporter_key text, p_reason text) returns void
language plpgsql set search_path = ''
as $$
declare
  v_reviewed_at timestamptz;
begin
  -- The lock makes simultaneous reports take turns, so each one counts the others.
  select reviewed_at into v_reviewed_at from public.links where code = p_code for update;
  if not found then
    return;  -- the same silence as a real code
  end if;
  insert into public.link_reports (code, reporter_key, reason)
  values (p_code, p_reporter_key, p_reason)
  on conflict do nothing;
  -- Three reporters since the last review put a warning page in front. Reports never block.
  update public.links set status = 'flagged'
   where code = p_code and status = 'active'
     and (select count(*) from public.link_reports r
          where r.code = p_code and r.created_at > coalesce(v_reviewed_at, '-infinity')) >= 3;
end;
$$;

-- A moderator's decision. Returns the new status, for the cache.
create function public.review_link(p_code text, p_block boolean) returns text
language sql set search_path = ''
as $$
  update public.links
     set status = case when p_block then 'blocked' else 'active' end, reviewed_at = now()
   where code = p_code and (p_block or status in ('flagged', 'blocked'))
  returning status;
$$;

-- Recounts from a day on (yesterday by default). Never pass a day whose raw rows are gone.
create function public.refresh_click_rollup(p_from date default (now() at time zone 'UTC')::date - 1) returns void
language sql set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtext('public.refresh_click_rollup'));  -- one run at a time
  delete from public.link_clicks_daily where day >= p_from;
  insert into public.link_clicks_daily (code, day, clicks)
  select c.code, (c.clicked_at at time zone 'UTC')::date, count(*)
    from public.link_clicks c
    join public.links l on l.code = c.code  -- skips clicks on deleted links
   where c.clicked_at >= p_from::timestamp at time zone 'UTC'
   group by 1, 2;
$$;

-- Only your server, with the secret key, may call them.
revoke execute on function public.url_host, public.new_code, public.create_link, public.report_link,
  public.review_link, public.refresh_click_rollup from public, anon, authenticated;
grant execute on function public.url_host, public.new_code, public.create_link, public.report_link,
  public.review_link, public.refresh_click_rollup to service_role;
```

Tested on Supabase's Postgres 17 image, with a stand-in for `auth.uid()` that reads the same JWT claims. `javascript:` and `data:` URLs, `https://bank.example@evil.example/` and URLs with spaces or line breaks were refused, and so were `https://BIT.LY./x` and `https://www.bit.ly:443/x`. `anon` got `permission denied` on every table and function it tried. An owner saw only their own links and counts and couldn't change a status.

## Design

```text
  visitor --> GET /k7Qm2ZpA4x --> route handler
                 1. ten letters and digits? no: 404, no lookup
                 2. Redis link:<code>, 60 s --miss--> Postgres, primary key
                 3. status  active:   302 to the destination
                            flagged:  302 to /warning/<code>
                            blocked:  410      disabled or unknown: 404
                 4. after the response: insert one row into link_clicks

  create   --> limits --> parse the URL --> blocked hosts --> reputation check --> create_link
  report   --> CAPTCHA, limit --> report_link --> 3 reporters: flagged --> moderator --> review_link
  every 10 min: refresh_click_rollup        daily: recheck clicked destinations
  monthly: create next month's partition (RLS, revoke), drop the oldest
```

The redirect needs one lookup. Counting, checking and moderating all happen beside it, so none of them can slow it down or stop it.

## Deep dives

### Codes nobody can walk

An auto-increment ID written in base62 (digits, capitals, small letters) looks random and isn't. IDs 1,000,000, 1,000,001 and 1,000,002 become `4C92`, `4C93` and `4C94`. Anyone can count upwards through every link you have, and two links made a day apart reveal your daily volume ([Data modeling](../01-building-blocks/06-data-modeling.md)). Libraries that scramble the number don't fix it: the Sqids FAQ says its IDs "are not hashes and could be decoded back into numbers".

So the code is random. How long should it be, with 2,190,000 links after 3 years?

| Length | Possible codes | Guesses per link found | At 1,000 guesses a second | Expected collisions |
|---|---|---|---|---|
| 6 | 62^6 = 56.8 billion | 26,000 | 26 seconds | 42 |
| 8 | 62^8 = 218 trillion | 100 million | 28 hours | 0.01 |
| 10 | 62^10 = 839 quadrillion | 383 billion | 12 years | 0.000003 |

Guesses per link are possible codes / links. Collisions are links^2 / (2 x possible codes), the birthday estimate. This isn't theoretical: in 2016 researchers showed that the space of 5- and 6-character tokens "is so small that it can be scanned using brute-force search", and found private OneDrive files and map directions that way.

Ten characters make scanning pointless. The primary key catches the rare collision and `create_link` draws again. Draw from a cryptographic source (`gen_random_bytes` above). Postgres's docs call `random()` "not suitable for cryptographic applications", and MDN says the same of `Math.random()`. Rate-limiting 404s per IP is still worth doing, but it only protects the database from load.

An unguessable code still isn't access control. Links get forwarded and logged, so a private document needs its own permission check at the destination.

### 302, the cache, and takedowns that arrive

**301 or 302.** Both redirect ([HTTP](../00-foundations/06-http.md)). The specification says a 301 means "any future references to this resource ought to use one of the enclosed URIs", and that it is "heuristically cacheable": with no explicit lifetime, a browser may choose its own. A repeat visitor can then skip your server. You miss the click, and after a takedown they still land on the phishing page, because no purge reaches a browser ([CDNs](../01-building-blocks/10-cdns.md)). For a 302, "the client ought to continue to use the target URI for future requests". Send 302 with `private, no-store`. 308 behaves like 301 here and 307 like 302; they differ only in keeping a POST a POST. In Next.js, `permanentRedirect()` sends a 308.

```ts
// app/[code]/route.ts, on the short domain. Next.js 16, @upstash/redis 1.41.
import { Redis } from "@upstash/redis";
import { after } from "next/server";
import { supabaseAdmin } from "@/lib/admin";
import { log } from "@/lib/log";

type Link = { destination: string; status: string };

// A slow or broken Redis costs 300 ms at most, then Postgres answers.
const redis = Redis.fromEnv({ retry: false, signal: () => AbortSignal.timeout(300) });
const noStore = { "Cache-Control": "private, no-store" };

async function findLink(code: string): Promise<Link | null> {
  const cached = await redis.get<Link>(`link:${code}`).catch(() => null);
  if (cached) return cached;
  const { data, error } = await supabaseAdmin
    .from("links").select("destination, status").eq("code", code).maybeSingle<Link>();
  if (error) throw new Error(`link lookup failed: ${error.code}`);
  // nx: never overwrite, so a slow reader can't put an old row back over a takedown.
  if (data) await redis.set(`link:${code}`, data, { ex: 60, nx: true }).catch(() => null);
  return data;
}

export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const link = /^[0-9A-Za-z]{10}$/.test(code) ? await findLink(code) : null;

  if (link?.status === "blocked") {
    return new Response("This link was removed for breaking our rules.", { status: 410, headers: noStore });
  }
  if (link?.status === "flagged") {
    return new Response(null, { status: 302, headers: { ...noStore, Location: `/warning/${code}` } });
  }
  if (link?.status !== "active") return new Response("Link not found", { status: 404, headers: noStore });

  const referrer = request.headers.get("referer");
  const referrer_host = referrer && URL.canParse(referrer) ? new URL(referrer).hostname.slice(0, 255) : null;
  after(async () => {
    const { error } = await supabaseAdmin.from("link_clicks").insert({ code, referrer_host });
    if (error) log.error("click not recorded", { code: error.code });
  });
  return new Response(null, { status: 302, headers: { ...noStore, Location: link.destination } });
}
```

**What the cache is for.** A primary-key lookup ([Indexes](../01-building-blocks/07-indexes.md)) 58 times a second doesn't need one. The viral link does: at 500 clicks a second, Redis turns 500 lookups into about one a minute ([Caching](../01-building-blocks/09-caching.md)).

**Takedowns.** Update Postgres, then write the new status over the cached copy: `redis.set("link:" + code, { destination, status: "blocked" }, { ex: 60 })`. The caching lesson says to delete the key after a write, and usually you should. Here, a request that read the old row just before the takedown could put it back after the delete. Because fills use `nx`, they can't replace the blocked entry. If the Redis write fails, the old copy lives 60 seconds at most.

Caching the 302 at the CDN would be faster still, but a CDN hit never runs your code, so you'd have to count clicks from the CDN's logs. If you do it, take links down with Vercel's *delete* by tag, not *invalidate*, which keeps serving the old redirect while it refreshes.

**Counting.** `update links set clicks = clicks + 1` makes every click on a popular link wait for the same row. In a 5-second test on Postgres 17 with 20 connections, run twice, one counter row managed 677 and 858 updates a second; inserting a row per click managed 8,238 and 11,571. Inserts also give you dates and referrers. The rollup turns them into daily counts, and raw rows leave by dropping a partition ([Time-series data](../07-data-at-scale/04-time-series-data.md)). `after()` can lose a click if the function dies, which is fine for analytics and not for billing. Link previews and bots click too, so call the number approximate.

### Abuse: the part that decides whether your domain survives

Phishers like shorteners because your domain hides theirs.

**At creation.** Limit links per user and per day, lower for new accounts ([Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md), [Abuse and fraud prevention](../05-security-by-design/08-abuse-and-fraud-prevention.md)). Parse with `new URL()` and store its `href`. Allow only `http:` and `https:`, and refuse IP addresses, checking the parsed host: `http://2130706433/` is really `127.0.0.1`. `blocked_hosts` stops chains through your own domain, which can loop, and through other shorteners, which hide the real page. Don't fetch the destination to follow its redirects: that invites SSRF ([Security](../../ship/02-security.md#5-input-validation-and-injection)), and a phisher can show your server a harmless page.

**Reputation.** Google's Safe Browsing API is "for non-commercial use only", meaning not "for sale or revenue-generating purposes", and its v4 is deprecated. A business uses Web Risk, at the price above. An empty answer only means the URL "isn't on any threat lists". When the service is down, refuse new links until it's back.

**Destinations that turn bad.** A clean page can become a phishing page a day after it passes. Recheck what people are clicking, busiest first:

```sql
select l.destination, sum(d.clicks) as clicks
from public.link_clicks_daily d
join public.links l on l.code = d.code
where d.day >= (now() at time zone 'UTC')::date - 1 and l.status = 'active'
group by l.destination
order by clicks desc
limit 20000;
```

**Reports.** Three different reporters put a warning page in front of the link and alert a moderator. It shows the full destination host as plain text, says the link was *reported* and may be unsafe, and lets the visitor go on or back. If a warning comes from Web Risk data, Google requires qualified wording such as "suspected" and the line "Advisory provided by Google", and forbids that line on warnings from your own reports.

Reports are a weapon too. Someone with three IP addresses can put a warning on a rival's link, which is why reports never block anything by themselves. After a moderator clears a link, only three *new* reporters can flag it again. Key IPv6 reporters by their /64 block, or one person has endless addresses. `report_link` locks the link first. In our test, without the lock, three simultaneous reports each counted only themselves and the link stayed active.

**Takedown.** One confirmed phishing link usually has siblings, so look at everything from the same owner and host:

```sql
-- Block a host: no new links to it, and every existing one goes. Never do this to a shared host like docs.google.com.
begin;
insert into public.blocked_hosts (host, reason) values ('login-check.example', 'phishing')
on conflict (host) do nothing;
update public.links set status = 'blocked', reviewed_at = now()
 where (host = 'login-check.example' or host like '%.login-check.example') and status <> 'blocked'
returning code, destination;  -- write each of these to the cache as blocked
commit;
```

Suspend the account, log who decided and why, and answer the reporter. Publish an abuse address, and watch it.

**Open redirects.** `go.example/redirect?url=https://evil.example` sends people anywhere under your name, with no account, check, report or takedown. A shortener is an open redirect you've chosen to run, and the stored row is what makes it controllable. Never add the `?url=` version. For `?next=` after login, use the validator in [OAuth and OIDC](../05-security-by-design/03-oauth-and-oidc.md#where-it-bites-a-vibe-coded-app).

## What a vibe-coded version gets wrong

1. **Codes are base62 of an auto-increment ID.** It's the textbook answer, so the AI writes it. A short loop collects every link, including the "unlisted" ones to invoices, drafts and shared folders. Fix: 10 random characters as the primary key, with no counter. Old codes stay walkable after you switch, so tell their owners and let them reissue.
2. **A `/redirect?url=` endpoint** for "quick links" or click tracking. Fix: redirect only to stored, checked destinations.
3. **301 redirects.** Repeat clicks go missing, and takedowns don't reach browsers that kept the redirect. Fix: 302 with `private, no-store`.
4. **No way to take a link down.** The first phishing report arrives by email and the AI's answer is to delete the row, while the cache keeps serving it. Fix: a status, a report form, a review step and a cache write.
5. **`clicks = clicks + 1` before redirecting.** The viral link's clicks queue on one row, and if the update fails, so does the redirect. Fix: insert after the response.
6. **Any destination accepted,** `javascript:` included. Fix: parse, allow two schemes, check hosts and reputation, and repeat the rules as database constraints.

## Tell your AI

```text
Review or build our URL shortener to these rules. Show me the plan and migrations first; don't apply anything yet.
1. Codes: 10 random characters from 62, from a cryptographic source, without modulo bias. The code is the primary key; on a collision, draw again. No code derived from a counter or timestamp, and no sequential ID in any response. If codes today come from an ID, say how many links are exposed.
2. Redirect: 302 with Cache-Control: private, no-store. Never 301 or 308. Only to a destination stored in the links table; find and remove any endpoint that redirects to a URL from the request.
3. Cache: Redis, 60 seconds, filled with NX. A takedown updates Postgres, then overwrites the cached entry as blocked. If Redis is down, read Postgres.
4. Clicks: one insert after the response into a table partitioned by month, rolled up per link per UTC day. No counter column on links. RLS and revoke on every partition, including the ones a job creates.
5. Creating: signed in, confirmed email, limits per user and per day. Parse with new URL(), store href, allow only http and https, refuse user info, IP addresses, our own domain and other shorteners. Check reputation with Google Web Risk (Safe Browsing is non-commercial only), refuse the link if the check can't run, and recheck clicked destinations daily. Don't fetch the destination.
6. Abuse: a report form with a CAPTCHA and limits; 3 distinct reporters since the last review show a warning page and alert a moderator; only a moderator blocks. Blocked links answer 410. Write tests for simultaneous reports and for a report after a moderator cleared the link.
7. Browser roles: owners can read their own links and daily counts. Every write goes through the server.
```

## Check your design

- [ ] Codes are random, 10 characters or more, and nothing you return contains a counter.
- [ ] `curl -sI https://go.example/<code>` (`curl.exe` in PowerShell) shows `302` and `private, no-store`.
- [ ] Block a test link while it's being clicked: every visitor gets `410` within 60 seconds.
- [ ] No endpoint redirects to a URL taken from the request.
- [ ] `javascript:alert(1)`, `https://bank.example@evil.example/`, your own domain and another shortener are all refused.
- [ ] Stopping Redis, or breaking the click insert, doesn't stop redirects.
- [ ] Next month's click partition exists, with RLS on and nothing granted to `anon` or `authenticated`.
- [ ] Three reports show a warning page, a moderator gets an alert, and a cleared link isn't re-flagged by old reports.
- [ ] Your URL reputation service's terms allow your use.

## Go deeper

- [RFC 9110, section 15.4](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.4) (IETF): what 301, 302, 307 and 308 each promise.
- [Gone in Six Characters: Short URLs Considered Harmful for Cloud Services](https://arxiv.org/abs/1604.02734) (Georgiev and Shmatikov): what researchers found by scanning short codes.
- [Unvalidated Redirects and Forwards Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html) (OWASP): how open redirects are abused, and how to avoid them.
