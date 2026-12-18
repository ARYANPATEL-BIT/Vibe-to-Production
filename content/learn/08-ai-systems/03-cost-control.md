---
title: "Cost control"
description: "The token math for an AI feature, cost per user, capping output tokens, per-user budgets that reserve the worst-case cost before the model call and settle the actual cost after, hard spend limits in the provider dashboard, caching answers and where that fails, and batch APIs for work that can wait."
level: builder
---

## What it is

**Cost control** means knowing what each AI call can cost, and making sure no user, bug or script spends more than you decided. Tools: token math, output caps, per-user **budgets**, a provider limit, and cheaper ways to run work that can wait.

## Why it matters

Most requests cost a fraction of a cent; an AI call can cost cents or more, depending on what users type. A heavy user can cost more than they pay you, and a script looping on your endpoint can spend a month's budget overnight. Mistakes arrive as a bill.

## How it works

**The token math.** From [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md), with example prices:

```text
cost per call   = input tokens x input price + output tokens x output price
worst case      = max input tokens x input price + max output tokens x output price
cost per user   = cost per call x calls per user per month

summary feature: 3,000 tokens in, 500 out, at $3 / $15 per million
  per call:  $0.009 + $0.0075 = $0.0165
  a heavy user, 20 a day:  600 calls x $0.0165 = $9.90 a month  -- on a $10 plan
```

**Cap the output.** Input is bounded by what users may send ([How LLM apps work](./01-how-llm-apps-work.md)); output only by the max tokens you set on each call.

**Per-user budgets: reserve, then settle.** You only know a call's cost when it finishes, and checking before then charging after lets concurrent requests all pass the check. Instead, **reserve** the worst case before the call, in one atomic step, then **settle** to the actual cost.

```text
  reserve(max)   spent + reserved + max <= limit ?   yes: reserved += max     no: 429
  call the model
  settle(actual) reserved -= max, spent += actual    (never more than max)
  release        reserved -= max                     (the request never reached the provider)
  sweep          holds older than the longest call: charged at max
```

In Postgres, one function per step, in whole **micro-dollars** (millionths of a dollar) so nothing rounds:

```sql
create table public.ai_budgets (
  user_id         uuid primary key,
  limit_micros    bigint not null,             -- millionths of a dollar: 1_000_000 = $1
  spent_micros    bigint not null default 0,
  reserved_micros bigint not null default 0,
  check (spent_micros >= 0 and reserved_micros >= 0 and spent_micros + reserved_micros <= limit_micros)
);
create table public.ai_reservations (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.ai_budgets,
  max_micros    bigint not null check (max_micros > 0),
  actual_micros bigint,
  status        text not null default 'open' check (status in ('open', 'settled', 'released', 'expired')),
  created_at    timestamptz not null default now()
);
create index on public.ai_reservations (created_at) where status = 'open';
alter table public.ai_budgets enable row level security;       -- no policies: browser roles get nothing
alter table public.ai_reservations enable row level security;

-- 1. Before the call: hold the most it can cost, or return null if that would pass the limit.
create function public.ai_reserve(p_user uuid, p_max_micros bigint)
returns uuid
language sql
set search_path = ''
as $$
  with b as (
    update public.ai_budgets
       set reserved_micros = reserved_micros + p_max_micros
     where user_id = p_user
       and p_max_micros > 0
       and spent_micros + reserved_micros + p_max_micros <= limit_micros
    returning user_id
  )
  insert into public.ai_reservations (user_id, max_micros)
  select user_id, p_max_micros from b
  returning id;
$$;

-- 2. After the call: charge the actual cost, never more than was held. Only an open
--    reservation changes, so a second settle, or one after the sweep, does nothing.
create function public.ai_settle(p_reservation uuid, p_actual_micros bigint)
returns bigint
language sql
set search_path = ''
as $$
  with r as (
    update public.ai_reservations
       set status = 'settled', actual_micros = least(p_actual_micros, max_micros)
     where id = p_reservation and status = 'open' and p_actual_micros >= 0
    returning user_id, max_micros, actual_micros
  )
  update public.ai_budgets b
     set reserved_micros = b.reserved_micros - r.max_micros,
         spent_micros    = b.spent_micros + r.actual_micros
    from r
   where b.user_id = r.user_id
  returning r.actual_micros;
$$;

-- 3. The call failed before the provider billed anything: give the hold back.
create function public.ai_release(p_reservation uuid)
returns boolean
language sql
set search_path = ''
as $$
  with r as (
    update public.ai_reservations
       set status = 'released', actual_micros = 0
     where id = p_reservation and status = 'open'
    returning user_id, max_micros
  )
  update public.ai_budgets b
     set reserved_micros = b.reserved_micros - r.max_micros
    from r
   where b.user_id = r.user_id
  returning true;
$$;

-- 4. On a schedule: a reservation still open after p_older_than never settled
--    (the function crashed or timed out). Charge it at its maximum.
create function public.ai_expire_stale(p_older_than interval)
returns integer
language sql
set search_path = ''
as $$
  with r as (
    update public.ai_reservations
       set status = 'expired', actual_micros = max_micros
     where status = 'open' and created_at < now() - p_older_than
    returning user_id, max_micros
  ), per_user as (
    select user_id, sum(max_micros) as total from r group by user_id
  ), b as (
    update public.ai_budgets b
       set reserved_micros = b.reserved_micros - per_user.total,
           spent_micros    = b.spent_micros + per_user.total
      from per_user
     where b.user_id = per_user.user_id
    returning 1
  )
  select count(*)::integer from r;
$$;

-- Only your server, with the secret key, may call them.
revoke execute on function public.ai_reserve, public.ai_settle, public.ai_release, public.ai_expire_stale
  from public, anon, authenticated;
grant execute on function public.ai_reserve, public.ai_settle, public.ai_release, public.ai_expire_stale
  to service_role;
```

Why it holds: each step is one statement. When two requests update the same budget row, Postgres makes the second wait; then "The search condition of the command (the WHERE clause) is re-evaluated to see if the updated version of the row still matches". A reservation that would pass the limit matches nothing and returns null. Settle, release and the sweep change only an `open` reservation, so each charge happens once. Create each user's budget row at signup; with no row, calls are refused. On Supabase, new functions in `public` are callable by `anon` and `authenticated` by default; after the `revoke`, our test as those roles got `permission denied`.

**The sweep's cut-off.** A function that crashes between reserve and settle leaves its hold open, so run `ai_expire_stale` every few minutes, from `pg_cron` or your host's scheduler. Its cut-off must be longer than the longest a call can run: your route's `maxDuration`, up to 800 seconds on Vercel Pro ([Serverless and edge](../06-architecture-patterns/03-serverless-and-edge.md)), so 15 minutes for 800 seconds. Shorter, and it charges a still-running request at its maximum; that request's settle then does nothing, and the user overpays. For a background worker, use the worker's timeout.

**Hard limits at the provider.** Anthropic, as of December 2026: each tier has a monthly cap ($500 on Start, $1,000 on Build), and you can set a lower one under Spend limits in the Console. At your own limit, requests get `400`: "You have reached your specified API usage limits". At the tier cap they get `429`, with no `retry-after`, and usage "pauses until 00:00 UTC on the first day of the next month". Set one with every provider: it holds even when your code is wrong. It's a backstop, not a budget: it stops every user at once, so alert well before it.

**Caching answers.** If a question really repeats, like a summary of the same public page, store the answer. The key must include everything that changes the answer: input, model, prompt version, and the user or team if the prompt holds their data ([Caching](../01-building-blocks/09-caching.md)). Personal chats rarely repeat.

**Batch APIs.** Work that can wait, like nightly summaries, can go through a batch API. Anthropic, as of December 2026: "a 50 percent discount on both input and output tokens", "most batches finishing in less than 1 hour", and "Batches expire if processing does not complete within 24 hours". OpenAI: a "50% cost discount compared to synchronous APIs", with a `24h` completion window.

## Trade-offs

| Control | Stops | Costs |
|---|---|---|
| Max output tokens | One runaway answer | Long answers get cut off; pick the cap per feature |
| Per-user budget, reserve and settle | Heavy users and concurrent requests passing the limit | Two database calls per request; holds at worst case reduce how many calls run at once |
| Provider spend limit | Everything, whatever your code does | Takes your AI features down for everyone when hit |
| Caching answers | Paying twice for the same answer | Stale or wrong answers if the key misses something |
| Batch API | Half the cost of work that can wait | Results in minutes to hours; failures to handle |

## Numbers to remember

- Budget for the worst case: max input and max output tokens at current prices.
- Batch APIs: 50% off on Anthropic and OpenAI, results within 24 hours, as of December 2026.
- Anthropic's monthly tier caps: $500 Start, $1,000 Build, as of December 2026. Set your own lower limit.

## Where it bites a vibe-coded app

**Check, call, subtract.** Asked for "a $0.10 AI budget per user", the AI checks what's left, calls the model, then charges:

```ts
import { supabaseAdmin } from "@/lib/admin";
import { callModel } from "@/lib/model";
import { getUserId } from "@/lib/supabase/server";

const MAX_COST = 10_500; // micro-dollars: 1,000 tokens in and 500 out at the example prices

export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });
  const { prompt } = await req.json();

  const { data: remaining } = await supabaseAdmin.rpc("ai_remaining", { p_user: userId });
  if (remaining < MAX_COST) return new Response("You've used your AI budget", { status: 429 });

  const result = await callModel({ system: "Summarize.", prompt, maxTokens: 500 });
  const cost = result.inputTokens * 3 + result.outputTokens * 15;
  await supabaseAdmin.rpc("ai_charge", { p_user: userId, p_cost_micros: cost }); // spent = spent + cost
  return Response.json({ text: result.text });
}
```

It even checks for the worst case. In a local test on Supabase's Postgres 17 image, with 50 concurrent requests over 20 connections and a mock model taking 1 to 5 seconds, all 50 passed the check: the user spent $0.35 to $0.40 of a $0.10 budget in each of 5 rounds. With `ai_reserve` and `ai_settle`, 9 calls ran (9 × $0.0105 fits in $0.10), the rest got `429`, and spending never passed the limit.

We also raced the sweep against late settles: 10 rounds of 200 reservations, settles arriving in random order. The sweep expired 101 to 181 per round; every late settle on those returned nothing, repeat settles changed nothing, and `spent` matched the expected total exactly. A settle sent while the sweep's transaction was open waited 523 ms, then did nothing.

The route that uses them:

```ts
import { z } from "zod";
import { supabaseAdmin } from "@/lib/admin";
import { log } from "@/lib/log";
import { callModel, ModelNotCalledError } from "@/lib/model";
import { getUserId } from "@/lib/supabase/server";

export const maxDuration = 300;
const SYSTEM = "You summarize invoices for small businesses.";
const MAX_OUTPUT_TOKENS = 1_000;
// Example prices: $3 and $15 per million tokens are 3 and 15 micro-dollars a token. Use your model's.
const INPUT_MICROS = 3;
const OUTPUT_MICROS = 15;
const Body = z.object({ prompt: z.string().min(1).max(8_000) });

export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });
  const body = Body.safeParse(await req.json().catch(() => null));
  if (!body.success) return new Response("Bad request", { status: 400 });

  // The most this call can cost: input counted high (a token per UTF-8 byte), plus a full-length answer.
  const maxInputTokens = new TextEncoder().encode(SYSTEM + body.data.prompt).length + 100;
  const maxCost = maxInputTokens * INPUT_MICROS + MAX_OUTPUT_TOKENS * OUTPUT_MICROS;

  const { data: reservation, error } = await supabaseAdmin.rpc("ai_reserve", { p_user: userId, p_max_micros: maxCost });
  if (error) {
    log.error("ai_reserve failed", { code: error.code });
    return new Response("Try again later", { status: 503 }); // fail closed
  }
  if (!reservation) return new Response("You've used your AI budget", { status: 429 });

  let actual = maxCost; // if we can't tell what the provider billed, charge the most it could be
  let release = false;
  try {
    const result = await callModel({
      system: SYSTEM,
      prompt: body.data.prompt,
      maxTokens: MAX_OUTPUT_TOKENS,
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(280_000)]),
    });
    actual = result.inputTokens * INPUT_MICROS + result.outputTokens * OUTPUT_MICROS;
    return Response.json({ text: result.text });
  } catch (err) {
    release = err instanceof ModelNotCalledError; // never reached the provider: nothing billed
    log.error("model call failed", { name: (err as Error).name });
    return new Response("The AI is unavailable. Try again.", { status: 502 });
  } finally {
    const { error } = release
      ? await supabaseAdmin.rpc("ai_release", { p_reservation: reservation })
      : await supabaseAdmin.rpc("ai_settle", { p_reservation: reservation, p_actual_micros: actual });
    if (error) log.error("budget settle failed", { code: error.code }); // the sweep charges the maximum
  }
}
```

What's left. A token per UTF-8 byte held as a ceiling for `o200k_base` on English, Hindi, emoji and code; check your tokenizer. A call that fails partway is charged at the maximum, since you can't know what was billed. And per-user budgets don't stop a thousand new free accounts: add a free-tier cap ([Abuse and fraud prevention](../05-security-by-design/08-abuse-and-fraud-prevention.md)).

**No sign-in, no cap.** An AI route with neither is a free model API for anyone who finds it. At a worst case of $0.021 a call (2,000 tokens in, 1,000 out, at the example prices), a script making 10 calls a second for 8 hours costs $6,048. Your provider's limit stops it sooner, and then your AI is down for every user until the month ends. Require sign-in, then a per-user budget, a rate limit ([Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md)) and a free-tier cap.

## Tell your AI

```text
Review cost control for every AI call in this app. Don't change any code yet.
1. For each call: the max output tokens, the longest input a user can send, and the worst-case cost at our model's current prices. Show the arithmetic.
2. Is every AI route behind sign-in? Which have a per-user budget, a rate limit, and a cap for the whole free tier?
3. How is the budget enforced? If it reads the remaining budget, calls the model, then subtracts, say so: that races. Propose reserve-before, settle-after, in one database statement each, with execute revoked from browser roles.
4. What happens to a reservation if the function crashes or times out? Is there a sweep, and is its cut-off longer than the route's maxDuration?
5. Which AI work could wait for a batch API, and which answers repeat often enough to cache? What would the cache key include?
6. List the spend limits set in each provider's dashboard, and the alerts before them.
```

## Check your code

- [ ] Every AI route requires sign-in and sets max output tokens.
- [ ] Budgets are reserved at worst case and settled after, one statement each, not callable by `anon` or `authenticated`.
- [ ] A scheduled sweep charges stale holds, with a cut-off longer than the route's `maxDuration`.
- [ ] Unknown costs are charged at the maximum, never at zero.
- [ ] There's a cap for the whole free tier, and a spend limit and alerts in every provider's dashboard.

## Check yourself

1. Your route checks the remaining budget, calls the model, then subtracts. How can a user spend four times their budget?
2. The sweep runs every 5 minutes with a 2-minute cut-off, and your route's `maxDuration` is 300 seconds. What goes wrong?
3. You set a $100 monthly limit in the provider's dashboard. Why still build per-user budgets?

**Answers**

1. Concurrent requests all read the remaining budget before any subtracts, so all pass. Reserve atomically first.
2. A 3-minute call is charged at its maximum while still running, and its settle does nothing. Use a cut-off above 300 seconds.
3. The dashboard limit stops everyone at once. Per-user budgets stop just the heavy user or script.

## Go deeper

- [Rate limits](https://platform.claude.com/docs/en/api/rate-limits) (Anthropic): monthly spend caps, setting your own limit, and the errors at each.
- [Batch processing](https://platform.claude.com/docs/en/build-with-claude/batch-processing) (Anthropic): half-price work, how long it takes, and expiry.
- [Transaction isolation](https://www.postgresql.org/docs/17/transaction-iso.html) (PostgreSQL): why a concurrent `UPDATE` waits, then re-checks its `WHERE` clause.
