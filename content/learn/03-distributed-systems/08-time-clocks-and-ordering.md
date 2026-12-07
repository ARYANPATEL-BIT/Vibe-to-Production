---
title: "Time, clocks and ordering"
description: "Clock skew and NTP, wall clock versus monotonic clock for measuring durations, Postgres now() versus clock_timestamp(), ordering events with a database sequence instead of timestamps, Lamport clocks, and why you never trust the client's clock."
level: builder
---

## What it is

Every computer has a **wall clock**, the time of day, which can be wrong and can be changed. **Clock skew** is how far two machines' clocks disagree. **NTP** (Network Time Protocol) keeps clocks close to the real time by checking with time servers. A **monotonic clock** is a separate counter that only ever moves forward, meant for measuring how long something took. It's the difference between a wall clock someone can reset and a stopwatch nobody can rewind.

## Why it matters

Apps use time to decide things: whether a trial has ended, which message came first, which of two saves is newer, how long a request took. Each decision breaks differently when a clock is wrong. A phone's clock is whatever its owner set. A server's clock can jump when NTP corrects it. Two servers are never exactly in step. Code that trusts the wrong clock extends trials for free, shows conversations out of order, or logs negative durations.

## How it works

**Clocks drift.** Leslie Lamport's 1978 paper puts typical crystal clocks at about one part in a million, about 0.09 seconds a day, so they must be corrected. NTP does it; RFC 5905 says clients on fast local networks are typically within a few hundred microseconds of their time server. Over the internet, and on devices people control, expect far worse. A correction can make the wall clock jump, and a user can set theirs to any date.

**Measure durations with a monotonic clock.**

- `Date.now()` is wall-clock time. MDN warns it "may have been impacted by system and user clock adjustments, clock skew, etc."
- `performance.now()` reads a monotonic clock whose time "never decreases".
- `process.hrtime.bigint()` (Node) counts nanoseconds that Node's docs say are "not related to the time of day and therefore not subject to clock drift."

**Postgres has several "nows".** `now()` is the time the *transaction* started, so it doesn't move inside a transaction. `clock_timestamp()` is the actual current time and changes on every call. On Postgres 17, inside one transaction with a 2-second sleep:

```text
now_1         17:08:44.915622   clock_1  17:08:44.916293
(sleep 2 s)
now_2         17:08:44.915622   clock_2  17:08:46.919525
```

Use `now()` for "when did this happen" (every row in a transaction gets the same time), and `clock_timestamp()` only for timing work inside one transaction.

**Order by a sequence, not a clock.** An identity column (`bigint generated always as identity`) hands out increasing numbers from one place, the database, so it can't be skewed. Two cautions from Postgres's docs and our tests:

- Sequences have gaps: values used by rolled-back transactions are never reused.
- Values are assigned at insert, not at commit. On Postgres 17, session A inserted id 1 and held its transaction for 2 seconds; session B inserted id 2 and committed. A reader saw only id 2, then id 1 appeared after it. A client that asks for "messages after id 2" never gets id 1.

So sort by the ID, but when catching up, re-read a short window behind the last ID you saw and drop duplicates, or deliver messages through a queue or stream ([Pub/sub and streams](../02-scaling/07-pub-sub-and-streams.md)).

**Lamport clocks** order events across machines without trusting any wall clock. Each process keeps a counter. It adds one before each event, stamps every message it sends with the counter, and on receiving a message sets its counter above both its own value and the message's stamp. Then if one event could have caused another, it gets a smaller number. Raft's terms ([Quorums, consensus and locks](./06-quorums-consensus-and-locks.md)) are this kind of logical clock.

**Scheduled jobs run in UTC.** pg_cron's `cron.timezone` defaults to GMT, Supabase's Postgres 17 image runs with that default, and Supabase's examples label their times GMT. `'0 9 * * *'` means 09:00 UTC, not 9 a.m. where you are.

## Trade-offs

| Need | Use | Not |
|---|---|---|
| "Has this expired?" | The database's `now()`, checked on the server | The browser's `Date.now()` |
| "Which came first?" | An identity column, or a Lamport counter | Timestamps from different machines |
| "How long did it take?" | `performance.now()`, `process.hrtime.bigint()` | `Date.now()` differences |
| "When did it happen?" | `created_at timestamptz default now()` | A time sent by the client |

## Numbers to remember

- Crystal clocks drift about 1 part in a million: roughly 0.09 s a day without correction.
- NTP on a fast local network: within a few hundred microseconds of the time server.
- pg_cron schedules: GMT, unless `cron.timezone` is changed.

## Where it bites a vibe-coded app

The AI checks the trial in the browser:

```ts
// The user controls this clock: set the phone's date back and the trial never ends.
if (Date.now() < new Date(profile.trial_ends_at).getTime()) {
  showProFeatures();
}
```

And the chat shows messages sorted by the time each phone sent:

```ts
await supabase.from("chat_messages").insert({ room_id: roomId, body, created_at: new Date().toISOString() });
// later: .order("created_at") puts a phone whose clock is 5 minutes slow 5 minutes in the past
```

The fix: the database's clock decides, on the server, and clients can't write the time.

```sql
create table public.trials (
  user_id uuid primary key references auth.users (id) on delete cascade,
  ends_at timestamptz not null
);
alter table public.trials enable row level security;
create policy "users read own trial" on public.trials
  for select to authenticated using ((select auth.uid()) = user_id);
revoke all on public.trials from anon, authenticated;
grant select on public.trials to authenticated;

-- The database's clock decides, never the browser's.
create function public.trial_active() returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.trials
    where user_id = (select auth.uid()) and ends_at > now()
  );
$$;
revoke execute on function public.trial_active from public, anon;
grant execute on function public.trial_active to authenticated;

create table public.chat_messages (
  id bigint generated always as identity primary key,
  room_id bigint not null,
  sender_id uuid not null default auth.uid() references auth.users (id),
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);
alter table public.chat_messages enable row level security;
create policy "users send as themselves" on public.chat_messages
  for insert to authenticated with check (sender_id = (select auth.uid()));
-- Add a select policy for room members (Data access shows how).
revoke all on public.chat_messages from anon, authenticated;
grant select on public.chat_messages to authenticated;
-- Clients may set only these two columns: never created_at or sender_id.
grant insert (room_id, body) on public.chat_messages to authenticated;
```

```ts
// On the server, before doing paid work:
const { data: active, error } = await supabase.rpc("trial_active");
if (error || !active) return new Response("Trial ended", { status: 402 });

// Messages in the order the database assigned:
const { data: messages } = await supabase.from("chat_messages").select("id, body, created_at").eq("room_id", roomId).order("id");

// Timing work: a monotonic clock, not Date.now().
const started = performance.now();
await generateReport();
console.info("report took", Math.round(performance.now() - started), "ms");
```

Tested against Supabase's Postgres 17 image: a trial ending in 3 days returned `true`, one that ended yesterday `false`. Inserting a message with a `created_at` or another user's `sender_id` was refused (`permission denied`), as was a user updating their own trial, and the stored `created_at` was the server's. Hiding Pro buttons in the browser is fine for looks; the check that matters runs on the server or in the policies.

If you verify JWTs yourself with jose (6.x), its `clockTolerance` option, in seconds or a string like `"30 seconds"`, allows for small skew between the issuer's clock and yours. Keep it to seconds, not minutes.

## Tell your AI

```text
Find every place this app uses time to decide something or to order things:
1. Any check of a trial, subscription, expiry, deadline or rate limit done in the browser or with a time sent by the client. Move it to the server, using the database's now().
2. Any column like created_at or sent_at that clients can write. Default it to now() and grant clients insert only on the other columns.
3. Any list ordered by a client-supplied time. Order by the identity column instead, and when polling for new rows, re-read a short window behind the last ID seen.
4. Any duration measured with Date.now() differences. Use performance.now() or process.hrtime.bigint().
5. Any pg_cron or scheduled job whose time assumes our local time zone rather than UTC.
Don't change any code yet.
```

## Check your code

- [ ] Trials, expiries and access are decided on the server with the database's `now()`.
- [ ] Clients can't write `created_at`, `sent_at` or similar columns.
- [ ] Lists are ordered by an identity column; pollers re-read a window behind the last ID.
- [ ] Durations use a monotonic clock.
- [ ] Cron schedules are written in UTC.
- [ ] Nothing decides "newer" by comparing timestamps from two machines.

## Check yourself

1. Why is `performance.now()` better than `Date.now()` for timing a request?
2. Inside one transaction, you insert 1,000 rows with `created_at default now()`. Do they get different times?
3. Messages are ordered by ID. Why can a client polling "IDs greater than the last one I saw" still miss a message?

**Answers**

1. `Date.now()` follows the wall clock, which NTP can step and a user can set back, mid-measurement. `performance.now()` only moves forward.
2. No. `now()` is the transaction's start time, so all 1,000 rows get the same value. Use `clock_timestamp()` if you need the real time of each insert.
3. IDs are assigned at insert but become visible at commit. A message with a lower ID can commit after a higher one was already read.

## Go deeper

- [Time, clocks, and the ordering of events in a distributed system](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) (Leslie Lamport, 1978, PDF): the happened-before relation and logical clocks.
- [Date/time functions and operators](https://www.postgresql.org/docs/current/functions-datetime.html) (PostgreSQL): `now()`, `statement_timestamp()` and `clock_timestamp()`.
- [performance.now()](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now) (MDN): the monotonic clock, and how it differs from `Date.now()`.
