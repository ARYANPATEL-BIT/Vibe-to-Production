---
title: "Search autocomplete"
description: "Designing search-as-you-type: prefix and typo-tolerant matching with Postgres indexes, debouncing and cancelling stale requests, caching popular prefixes, ranking, rate limits, and keeping private records out of suggestions."
level: builder
---

## The problem

A shop with 200,000 products wants a search box that suggests as you type: "ru" offers "running socks". Staff use the same box to jump to one of their own customers. The list has to keep up with typing, survive a typo, and never show one person something that belongs to another.

## Requirements

**Functional**

- From the second letter, up to 8 suggestions, most popular first, matching the start of any word.
- A typo still finds something.
- Signed-in staff also see their own team's customers.

**Non-functional**

- Suggestions within 100 ms of a pause in typing, for most people. Nielsen Norman Group puts the limit for "reacting instantaneously" at 0.1 second.
- The list always matches what's in the box now, not what was in it earlier.
- Nothing private in the public suggestions: no customers, no unreleased products, nothing a single person typed.
- If suggestions break, search still works.

**Numbers to design for** (assume): 50,000 searches a day, 10 letters each, a peak of 5 times the average.

## Estimates

The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md):

```text
A request for every letter
              50,000 x 10 = 500,000 / 86,400 s     = 5.8 a second, x 5 = 29 at peak
              each reading all 200,000 names       = 0.14 s (measured below)
              29 x 0.14 s                          = 4 CPU cores busy at peak, for suggestions

Waiting for a pause in typing (assume 3 pauses a search)
              50,000 x 3                           = 150,000 a day
The CDN answers 80% of those (assume; most people type the same things)
              150,000 x 20%                        = 30,000 a day reach the database
              30,000 / 86,400 s x 5                = 1.7 a second at peak
              1.7 x 0.015 s                        = 0.03 cores

Index         495,000 word starts                  = 61 MB (measured)
```

Waiting, caching and an index each help. Together they take the load from four cores to almost nothing.

## API

| Call | Who may call it | Cached |
|---|---|---|
| `GET /api/suggest?q=run` | Anyone, rate limited per IP | Yes, at the CDN for an hour, the same for everyone |
| `rpc('suggest_customers', { p_query })` | Signed-in users, for their own team | Never |
| `rebuild_suggestions` | A nightly job | |

Two calls, on purpose. The page shows the results as two lists.

## Data model

```sql
create extension if not exists pg_trgm with schema extensions;

create table public.products (
  id        bigint generated always as identity primary key,
  name      text not null,
  published boolean not null default false,
  sold_30d  integer not null default 0
);
-- What people searched for, kept 30 days.
create table public.search_log (
  user_id     uuid not null references auth.users (id) on delete cascade,
  phrase      text not null check (char_length(phrase) <= 80),
  searched_on date not null default current_date,
  primary key (user_id, phrase, searched_on)
);

-- The public suggestions: nothing in here may be secret.
create table public.suggestions (
  id     bigint generated always as identity primary key,
  phrase text not null unique,
  weight integer not null  -- more popular, higher in the list
);
create index suggestions_trgm_idx on public.suggestions using gin (phrase extensions.gin_trgm_ops);
-- One row per word the phrase could be typed from: "red running shoes", "running shoes", "shoes".
create table public.suggestion_starts (
  start         text collate "C" not null,  -- "C" sorts byte by byte, so the index can answer "starts with"
  suggestion_id bigint not null references public.suggestions (id) on delete cascade,
  primary key (start, suggestion_id)
);
create index suggestion_starts_suggestion_idx on public.suggestion_starts (suggestion_id);

-- A team's own records. These never go near the tables above.
create table public.team_members (
  team_id uuid not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  primary key (team_id, user_id)
);
create table public.customers (
  id      bigint generated always as identity primary key,
  team_id uuid not null,
  name    text not null
);
create index customers_team_name_idx on public.customers (team_id, (lower(name)) text_pattern_ops);

alter table public.products          enable row level security;
alter table public.search_log        enable row level security;
alter table public.suggestions       enable row level security;
alter table public.suggestion_starts enable row level security;
alter table public.team_members      enable row level security;
alter table public.customers         enable row level security;
revoke all on public.products, public.search_log, public.suggestions, public.suggestion_starts,
  public.team_members, public.customers from anon, authenticated;
create policy "see your own memberships" on public.team_members
  for select to authenticated using (user_id = (select auth.uid()));
create policy "members read customers" on public.customers for select to authenticated
  using (team_id in (select team_id from public.team_members where user_id = (select auth.uid())));
grant select on public.team_members, public.customers to authenticated;
```

## Design

```text
  typing --> wait 150 ms for a pause --> cancel the previous request
                |                                   |
                | public                            | private, if signed in
                v                                   v
  GET /api/suggest?q=run                 rpc suggest_customers('run')
     CDN: has it? answer (most of the time)    the user's own session,
     no: rate limit --> suggest()              Row Level Security, no caching
                        nothing? suggest_similar()
                v                                   v
              list 1: suggestions                 list 2: your customers

  nightly: published products + phrases 20 different people searched --> suggestions
```

The suggestions are a separate, public copy, built from what may be public. The private half never touches it.

## Deep dives

### Fast, popular and forgiving

```sql
-- Run nightly. Only published products, and only phrases that many different people typed.
create function public.rebuild_suggestions(p_min_people integer default 20) returns integer
language plpgsql security definer set search_path = ''
as $$
declare v_count integer;
begin
  perform pg_advisory_xact_lock(hashtext('public.rebuild_suggestions'));  -- one at a time
  with wanted as materialized (
    select phrase, max(weight)::integer as weight from (
      select lower(regexp_replace(trim(name), '\s+', ' ', 'g')) as phrase, sum(sold_30d) as weight from public.products where published group by 1
      union all
      select phrase, count(distinct user_id) from public.search_log
       where searched_on > current_date - 30
         and phrase !~ '@|[0-9]{5}'  -- no emails, phone numbers or order numbers, however many people typed them
       group by 1 having count(distinct user_id) >= p_min_people
    ) s where char_length(phrase) between 2 and 80 group by 1
  ), gone as (
    delete from public.suggestions s where not exists (select 1 from wanted w where w.phrase = s.phrase)
  ), saved as (
    insert into public.suggestions as s (phrase, weight) select phrase, weight from wanted
    on conflict (phrase) do update set weight = excluded.weight where s.weight <> excluded.weight
    returning s.id, s.phrase
  )
  insert into public.suggestion_starts (start, suggestion_id)
  select distinct array_to_string(words[n:], ' '), id
  from (select id, string_to_array(phrase, ' ') as words from saved) p,
       generate_subscripts(words, 1) n
  on conflict do nothing;
  select count(*) into v_count from public.suggestions;
  return v_count;
end;
$$;
revoke execute on function public.rebuild_suggestions(integer) from public, anon, authenticated;
grant execute on function public.rebuild_suggestions(integer) to service_role;
```

```sql
-- Public. p_query must arrive lowercase and trimmed. Phrases where some word starts like this, most popular first.
create function public.suggest(p_query text) returns table (phrase text)
language sql stable security definer set search_path = ''
as $$
  select s.phrase from public.suggestions s
  where s.id in (select t.suggestion_id from public.suggestion_starts t
                 where t.start >= left(p_query, 80)
                   and t.start < left(p_query, 80) || chr(1114111))  -- everything that starts with it: chr() is the last character there is
  order by s.weight desc, s.phrase
  limit 8;
$$;

-- Only when suggest found nothing: the closest phrases to a typo.
create function public.suggest_similar(p_query text) returns table (phrase text)
language sql stable security definer set search_path = ''
as $$
  select s.phrase from public.suggestions s
  where s.phrase operator(extensions.%) left(p_query, 80)
    and extensions.similarity(s.phrase, left(p_query, 80)) >= 0.4  -- % alone accepts 0.3, which is loose
  order by extensions.similarity(s.phrase, left(p_query, 80)) desc, s.weight desc
  limit 5;
$$;

-- Private. Runs as the caller, so the policy on customers decides.
create function public.suggest_customers(p_query text) returns table (id bigint, name text)
language sql stable security invoker set search_path = ''
as $$
  select c.id, c.name from public.customers c
  where lower(c.name) ~>=~ lower(left(trim(p_query), 80))
    and lower(c.name) ~<~ (lower(left(trim(p_query), 80)) || chr(1114111))
  order by lower(c.name) limit 5;
$$;
revoke execute on function public.suggest(text), public.suggest_similar(text), public.suggest_customers(text)
  from public, anon, authenticated;
grant execute on function public.suggest(text), public.suggest_similar(text) to service_role;
grant execute on function public.suggest_customers(text) to authenticated;
```

**Start of any word.** People type "shoes" and expect "red running shoes". So each phrase is stored once per word it could start from, and one ordinary index answers "starts with" ([Indexes](../01-building-blocks/07-indexes.md)).

**The index has to be used.** Our first version said `start ^@ p_query`, Postgres's "starts with" operator. It gave the right answers and took 43 ms even when nothing matched, because inside a function Postgres read the whole index. Written as a range, from the text to the last thing that begins with it:

```text
200,000 products, 165,000 suggestions, Postgres 17, one local test
  no match                                  0.5 ms
  "sho"     5,800 word starts match        11 ms
  "sh"     20,000 word starts match        15 ms
  "s"      60,000 word starts match        26 ms
  a typo, by trigram                       16 ms
  ilike '%shoo%' on the product names     145 ms
```

Short texts are slowest, because thousands of matches have to be sorted by popularity. They're also the ones everybody types, so the CDN answers them.

**Typos** are the fallback, not the first try. `pg_trgm` compares three-letter pieces ([Search](../07-data-at-scale/01-search.md)), so "runing shoes" finds "red running shoes". It runs only when the exact start finds nothing.

**Ranking** is the number sold, or the number of people who searched. Start there. If you rank by clicks on suggestions, remember that whatever is at the top gets clicked because it's at the top.

When you outgrow this, a search engine does prefixes, typos and ranking in one query. [Search](../07-data-at-scale/01-search.md) covers what it costs you.

### The right answer for what's in the box now

Someone types "sh", then "sho". The answer for "sh" is slow and arrives last. If the page shows whatever arrives, the list is now for "sh", under a box that says "sho".

```ts
// Calls fetchJson at most once per pause in typing, and shows only the answer to the latest text.
export function createSuggester(
  fetchJson: (url: string, signal: AbortSignal) => Promise<string[]>,
  show: (suggestions: string[]) => void,
  delayMs = 150,
) {
  const seen = new Map<string, string[]>(); // deleting a letter shows the earlier answer at once
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;

  return function onInput(text: string) {
    const query = text.toLowerCase().trim().replace(/\s+/g, " ").slice(0, 80); // the same text makes the same URL
    clearTimeout(timer);
    request?.abort(); // whatever is on its way is now out of date
    if (query.length < 2) return show([]);
    const known = seen.get(query);
    if (known) return show(known);

    timer = setTimeout(async () => {
      const mine = (request = new AbortController());
      try {
        const suggestions = await fetchJson(`/api/suggest?q=${encodeURIComponent(query)}`, mine.signal);
        if (mine.signal.aborted) return; // it arrived anyway, after newer typing
        seen.set(query, suggestions);
        show(suggestions);
      } catch {
        // Aborted or failed: suggestions are a nicety. Leave the box usable and say nothing.
      }
    }, delayMs);
  };
}
```

Each part has a job. The 150 ms wait turns five quick letters into one request. Cancelling tells the browser to drop the old request. The check after `await` is the one that guarantees the order, because an answer can already be on its way back when you cancel. We ran it with a slow "sh" and a fast "sho", once with cancelling working and once with it ignored, and "sho" stayed on screen both times.

The box is an ordinary search form: pressing Enter works with no suggestions at all. Use an accessible combobox component, so keyboard and screen reader users can move through the list.

### Public and cached, or private and not

```ts
// app/api/suggest/route.ts. Public, the same for everyone: it never reads cookies or the session.
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { supabaseAdmin } from "@/lib/admin";
import { clientIp } from "@/lib/client-ip";
import { log } from "@/lib/log";

// Typing is bursty: 30 at once, then 2 a second. If Redis is down, let people search.
const limiter = new Ratelimit({
  redis: Redis.fromEnv(), limiter: Ratelimit.tokenBucket(2, "1 s", 30), prefix: "rl:suggest", timeout: 500,
});

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams.get("q") ?? "";
  if (query.length < 2 || query.length > 80 || query !== query.toLowerCase().trim().replace(/\s+/g, " ")) {
    return Response.json([], { status: 400 }); // our page always sends it tidy, so one text has one cache entry
  }
  // Only requests the CDN couldn't answer get this far.
  const allowed = await limiter.limit(clientIp(request.headers)).catch(() => ({ success: true }));
  if (!allowed.success) return Response.json([], { status: 429 });

  let { data, error } = await supabaseAdmin.rpc("suggest", { p_query: query });
  if (!error && data?.length === 0 && query.length >= 4) {
    ({ data, error } = await supabaseAdmin.rpc("suggest_similar", { p_query: query }));
  }
  if (error) {
    log.error("suggest failed", { code: error.code });
    return Response.json([], { status: 503 }); // errors are never cached
  }
  const phrases = (data as { phrase: string }[]).map((row) => row.phrase);
  return Response.json(phrases, { headers: { "Cache-Control": "public, max-age=60, s-maxage=3600" } });
}
```

**One text, one cache entry.** "Shoes ", "shoes" and "SHOES" would be three entries, so the page tidies the text and the route refuses anything untidy. The CDN keeps an answer for an hour ([CDNs](../01-building-blocks/10-cdns.md), [Caching](../01-building-blocks/09-caching.md)). This route reads no cookies, so there's nothing personal to leak.

**Never mix the two lists.** Add "and the user's own customers" to this route, and the CDN hands one team's customers to the next person who types the same letters. That's why customers come from a different call, made with the user's session and never cached. In the test, a member of team 1 who typed "RU" got "Runa Ltd" and not team 2's "Rune GmbH", in 15 ms among 200,000 customers.

**People type private things into search boxes.** Names, emails, order numbers, symptoms. If suggestions come straight from the search log, you publish them. `rebuild_suggestions` takes only phrases that 20 different people typed, and drops anything with an `@` or five digits in a row. An email that 30 people had searched for stayed out, and so did "rugby divorce lawyer", typed by 3. Delete log rows after 30 days. Keep a list of words you never want to suggest, too: people will notice what your box says next to a person's name.

**Unreleased products** stay out because only `published` rows are copied. Taking one back takes up to a night plus an hour of caching. If it can't wait, delete the suggestion and purge the CDN.

**Rate limits** apply to what the CDN couldn't answer: 30 at once, then 2 a second ([Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md)). A login limit of 10 a minute would block ordinary typing. This one lets requests through when Redis is down, because the worst case is some extra load. Anyone patient can still copy the whole public list, so treat it as public.

## What a vibe-coded version gets wrong

**1. Every letter runs a full scan, and the slowest answer wins.** Asked for "search suggestions as you type", the AI writes:

```text
onChange: fetch("/api/search?q=" + text).then(show)

/api/search:  select * from products where name ilike '%' || q || '%' limit 8
```

With 50 products it's instant. With 200,000, each letter reads them all, ten times per search, and answers land in any order. The list flickers, and sometimes settles on the wrong one. There's no `order by`, so the eight are whichever came first. Fix: wait, cancel, check, and an indexed prefix.

**2. `select *` through the secret key.** Cost prices and unpublished products arrive in the browser, even if the page doesn't show them. Fix: return phrases only, from a public copy.

**3. Private results in a cached response.** Fix: two calls.

**4. Suggestions straight from the search log.** Fix: a minimum number of different people, and filters.

**5. Text used as a pattern.** A lone `%` matches everything. Fix: a range on an index. In our version `%` and `_` matched nothing.

**6. The box breaks when suggestions do.** Fix: errors are silent, and Enter always works.

## Tell your AI

```text
Build search suggestions for this app on Supabase and Next.js. Show me the SQL migration and the client code before applying anything.
1. Client: wait 150 ms after the last key, send nothing under 2 letters, cancel the previous request, and after every await check that this request is still the latest before showing it. Remember earlier answers. Errors leave the box working.
2. A public suggestions table, rebuilt nightly from published products and from phrases at least 20 different users searched for. Leave out anything with an @ or 5 digits in a row. Return only the phrase, never product rows.
3. "Starts with" on any word: one row per word start, collate "C", queried as a range (start >= q and start < q || chr(1114111)). Show me EXPLAIN ANALYZE for a 2-letter query and for one with no match.
4. Only if that finds nothing and the text has 4 letters or more, use pg_trgm similarity.
5. The public route reads no cookies, accepts only tidied lowercase text, sends s-maxage=3600 on success and never caches errors. Rate limit per IP, with room for fast typing.
6. Suggestions from a user's own data are a separate call with their session, security invoker and Row Level Security, and are never cached.
7. Tests: a slow early answer must not replace a newer one; user A never sees user B's records; "%" matches nothing; an unpublished product never appears.
```

## Check your design

- [ ] Typing five letters quickly sends one request.
- [ ] A slow answer for older text never replaces a newer list.
- [ ] A search with no match takes about a millisecond in the database.
- [ ] The same text in different capitals uses one cache entry.
- [ ] The public route gives the same answer signed in and signed out.
- [ ] No suggestion comes from what one person typed.
- [ ] A second team can't see the first team's records in its list.
- [ ] With the suggestion route switched off, pressing Enter still searches.

## Go deeper

- [pg_trgm](https://www.postgresql.org/docs/17/pgtrgm.html) (PostgreSQL 17): similarity, thresholds and the indexes behind them.
- [AbortController](https://developer.mozilla.org/en-US/docs/Web/API/AbortController) (MDN): cancelling a fetch.
- [Response times: the 3 important limits](https://www.nngroup.com/articles/response-times-3-important-limits/) (Nielsen Norman Group): why 0.1 second matters.
