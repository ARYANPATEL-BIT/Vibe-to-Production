---
title: "Booking and scheduling"
description: "Designing appointment booking: storing times in UTC with the user's time zone, daylight saving time, slots generated from availability, preventing double booking with a Postgres exclusion constraint, holds and cancellations, and reminders."
level: builder
---

## The problem

Coaches, salons and clinics put their hours online, and clients book a time. The client may be in another country, and the appointment may be on the far side of a clock change. Two people mustn't get the same slot, and everyone must turn up at the same moment.

## Requirements

**Functional**

- Providers set weekly opening hours, days off, and services with a length and a buffer afterwards.
- Clients see free times on their own clock, hold one while they fill in the form, then confirm.
- Cancel up to 24 hours before. The time goes back on offer at once.
- Reminders the day before and an hour before.

**Non-functional**

- A provider never has two overlapping appointments, whatever path the booking came by.
- Times stay right across daylight saving changes, for both people.
- Clients can't see who else has booked.

**Numbers to design for** (assume): 500 providers, 8 slots a day each, 60% booked, and 20 visits to a calendar for each booking.

## Estimates

The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md):

```text
Bookings        500 x 8 x 60%                      = 2,400 a day
Calendar views  2,400 x 20                         = 48,000 a day
                48,000 / 86,400 s x 5              = 2.8 a second at peak
                2.8 x 3 ms (measured below)        = under 1% of one CPU core
Reminders       2,400 x 2                          = 4,800 a day
Storage         2,400 x 365 x 329 bytes (measured) = 288 MB a year
```

There's no scale problem here. There's a correctness problem, twice: overlaps and clocks.

## API

| Call | Who may call it | What it does |
|---|---|---|
| `rpc('open_slots', { p_service, p_from, p_days })` | Anyone | Free start times. Never who has the others |
| Hold a slot | Signed-in users, one hold at a time | Keeps it for 10 minutes |
| Confirm | Your server, after the form or the payment | Makes it a booking |
| Cancel | The client until 24 hours before, the provider at any time | Frees the time |
| `select` on `bookings` | The client and the provider of each one | Their own appointments |

## Data model

```sql
create schema if not exists private;  -- not exposed through the Data API
create extension if not exists btree_gist with schema extensions;  -- lets the constraint below compare IDs too

create table public.providers (
  id        uuid primary key references auth.users (id) on delete cascade,
  name      text not null,
  time_zone text not null  -- an IANA name, like 'America/New_York'. Never an offset like '-05:00'
);
create table public.services (
  id             uuid primary key default gen_random_uuid(),
  provider_id    uuid not null references public.providers (id) on delete cascade,
  name           text not null,
  minutes        integer not null check (minutes between 5 and 480),
  buffer_minutes integer not null default 0 check (buffer_minutes between 0 and 120)  -- cleaning up, notes
);
-- "Mondays 09:00 to 17:00", as the provider reads it on their own clock. Ending at or before the start means the next day.
create table public.opening_hours (
  id          bigint generated always as identity primary key,
  provider_id uuid not null references public.providers (id) on delete cascade,
  weekday     integer not null check (weekday between 1 and 7),  -- 1 is Monday
  opens       time not null,
  closes      time not null
);
create index opening_hours_provider_idx on public.opening_hours (provider_id, weekday);
create table public.days_off (
  provider_id uuid not null references public.providers (id) on delete cascade,
  day         date not null,
  primary key (provider_id, day)
);

create table public.bookings (
  id              uuid primary key default gen_random_uuid(),
  provider_id     uuid not null references public.providers (id) on delete cascade,
  service_id      uuid not null references public.services (id),
  user_id         uuid not null references auth.users (id) on delete cascade,
  during          tstzrange not null,   -- real moments, buffer included: [start, end)
  local_start     timestamp not null,   -- what everyone agreed: "10:00 on 16 March", on the provider's clock
  client_zone     text not null,        -- for showing times and sending reminders
  status          text not null default 'held' check (status in ('held', 'confirmed', 'cancelled', 'expired')),
  hold_expires_at timestamptz not null default now() + interval '10 minutes',
  created_at      timestamptz not null default now(),
  -- The rule itself: one provider can't have two live bookings that overlap.
  constraint no_double_booking exclude using gist (provider_id with =, during with &&)
    where (status in ('held', 'confirmed'))
);
create index bookings_user_idx on public.bookings (user_id, created_at desc);
create unique index bookings_one_hold_idx on public.bookings (user_id) where status = 'held';  -- nobody can hold a whole day

create table public.reminders (
  booking_id uuid not null references public.bookings (id) on delete cascade,
  kind       text not null check (kind in ('day_before', 'hour_before')),
  send_at    timestamptz not null,
  sent_at    timestamptz,
  primary key (booking_id, kind)
);
create index reminders_due_idx on public.reminders (send_at) where sent_at is null;

alter table public.providers     enable row level security;
alter table public.services      enable row level security;
alter table public.opening_hours enable row level security;
alter table public.days_off      enable row level security;
alter table public.bookings      enable row level security;
alter table public.reminders     enable row level security;
revoke all on public.providers, public.services, public.opening_hours, public.days_off, public.bookings,
  public.reminders from anon, authenticated;
create policy "anyone sees providers" on public.providers for select to anon, authenticated using (true);
create policy "anyone sees services" on public.services for select to anon, authenticated using (true);
create policy "both sides see a booking" on public.bookings
  for select to authenticated using ((select auth.uid()) in (user_id, provider_id));
grant select on public.providers, public.services to anon, authenticated;
grant select on public.bookings to authenticated;
```

Opening hours are wall-clock times with a named zone. Bookings are real moments. Keeping those two ideas apart solves most time bugs.

## Design

```text
  provider: "Mon-Fri 09:00-17:00, America/New_York", days off, 50 min + 10 buffer
                              |
                              v
  open_slots:  each day's opening and closing time --> two real moments
               count from one to the other in steps of 60 minutes
               drop days off, the past, and anything overlapping a live booking
                              |
                              v   shown on the client's clock, with the zone
  client picks one --> hold_slot: is it really offered? --> insert
                                         |
                                         '--> the constraint refuses overlaps
  form or payment --> confirm_booking --> reminders
  cancel ----------> cancel_booking  --> time free again, reminders gone
```

## Deep dives

### No double booking, by constraint

A `unique` constraint on the start time isn't enough: 10:00 to 11:00 and 10:30 to 11:30 start at different times. Postgres has a constraint made for this. `exclude using gist (provider_id with =, during with &&)` means "no two rows with the same provider and overlapping times". The `where` limits it to live bookings, so cancelled ones don't block anybody.

Because it's in the table, it covers every path: your app, an admin screen, an import, code you haven't written. We inserted an overlapping booking directly, and Postgres refused it. The ranges are half-open, `[start, end)`, so 10:00 to 11:00 and 11:00 to 12:00 sit side by side.

```sql
-- Free start times, for up to 31 of the provider's days. Says when, never who.
create function public.open_slots(p_service uuid, p_from date, p_days integer default 7) returns table (starts_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select slot
  from public.services s
  join public.providers p on p.id = s.provider_id
  cross join generate_series(0, least(p_days, 31) - 1) as n
  cross join lateral (select p_from + n as day) d
  join public.opening_hours h on h.provider_id = p.id and h.weekday = extract(isodow from d.day)
  -- Both ends become real moments first. Then we count in minutes between them, which no clock change can upset.
  cross join lateral generate_series(
    (d.day + h.opens) at time zone p.time_zone,
    ((d.day + case when h.closes <= h.opens then 1 else 0 end) + h.closes) at time zone p.time_zone
      - make_interval(mins => s.minutes),
    make_interval(mins => s.minutes + s.buffer_minutes)) as slot
  where s.id = p_service
    and slot > now() + interval '2 hours' and slot < now() + interval '90 days'
    and not exists (select 1 from public.days_off o where o.provider_id = p.id and o.day = d.day)
    and not exists (select 1 from public.bookings b
                    where b.provider_id = p.id
                      and b.during && tstzrange(slot, slot + make_interval(mins => s.minutes + s.buffer_minutes))
                      and (b.status = 'confirmed' or (b.status = 'held' and b.hold_expires_at > now())))
  order by slot;
$$;

create function public.hold_slot(p_user uuid, p_service uuid, p_starts_at timestamptz, p_client_zone text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_service  public.services;
  v_zone     text;
  v_day      date;
  v_during   tstzrange;
  v_id       uuid;
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = p_client_zone) then
    raise exception 'unknown time zone';
  end if;
  select * into v_service from public.services where id = p_service;
  if not found then raise exception 'unknown service'; end if;
  select time_zone into v_zone from public.providers where id = v_service.provider_id;
  v_during := tstzrange(p_starts_at, p_starts_at + make_interval(mins => v_service.minutes + v_service.buffer_minutes));

  -- Holds that ran out: this user's, and any in the way.
  update public.bookings set status = 'expired'
   where status = 'held' and hold_expires_at <= now()
     and (user_id = p_user or (provider_id = v_service.provider_id and during && v_during));

  -- Only times we offer. The day before is included because a night shift belongs to the day it starts.
  v_day := (p_starts_at at time zone v_zone)::date;
  if not exists (select 1 from public.open_slots(p_service, v_day - 1, 2) s where s.starts_at = p_starts_at) then
    raise exception 'that time is not available';
  end if;

  insert into public.bookings (provider_id, service_id, user_id, during, local_start, client_zone)
  values (v_service.provider_id, p_service, p_user, v_during, p_starts_at at time zone v_zone, p_client_zone)
  returning id into v_id;
  return v_id;
exception
  when exclusion_violation then raise exception 'that time was just taken';
  when unique_violation then raise exception 'finish or cancel your other booking first';
end;
$$;

revoke execute on function public.open_slots(uuid, date, integer), public.hold_slot(uuid, uuid, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.open_slots(uuid, date, integer) to anon, authenticated;
grant execute on function public.hold_slot(uuid, uuid, timestamptz, text) to service_role;
```

**Race.** Twenty people asked for the same slot at once, three times. Each time exactly one got it. The others were told "just taken" or "not available", depending on how late they were. You don't need to lock anything or check first, because the check is the insert ([Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md)).

**Only offered times.** The constraint stops overlaps, not silly times. `hold_slot` accepts a time only if `open_slots` offers it, so 10:07, 3 a.m., a Sunday, last month and next year were all refused.

**Holds expire by themselves.** An expired hold is ignored by `open_slots`, and `hold_slot` clears any in its way before inserting. No cleanup job has to run on time. One person can hold one slot, or a bored visitor could hold your whole week.

```sql
-- The reminders a booking should have now. "The day before" is the same time on the client's clock, not 24 hours.
create function private.set_reminders(p_booking uuid) returns void
language sql set search_path = ''
as $$
  delete from public.reminders where booking_id = p_booking;
  insert into public.reminders (booking_id, kind, send_at)
  select b.id, r.kind, r.send_at
  from public.bookings b
  cross join lateral (values
    ('day_before', (lower(b.during) at time zone b.client_zone - interval '1 day') at time zone b.client_zone),
    ('hour_before', lower(b.during) - interval '1 hour')) as r (kind, send_at)
  where b.id = p_booking and b.status = 'confirmed' and r.send_at > now();
$$;

-- Paid, or no payment needed. Safe to repeat. A hold that ran out still works if nobody took the time.
create function public.confirm_booking(p_booking uuid) returns text
language plpgsql security definer set search_path = ''
as $$
declare v_status text;
begin
  select status into v_status from public.bookings where id = p_booking for update;
  if not found then raise exception 'unknown booking'; end if;
  if v_status in ('confirmed', 'cancelled') then return v_status; end if;
  update public.bookings set status = 'confirmed' where id = p_booking;
  perform private.set_reminders(p_booking);
  return 'confirmed';
exception when exclusion_violation then
  return 'taken';  -- someone else has it now: refund, and offer other times
end;
$$;

-- Clients until 24 hours before, providers at any time.
create function public.cancel_booking(p_user uuid, p_booking uuid) returns text
language plpgsql security definer set search_path = ''
as $$
declare v_booking public.bookings;
begin
  select * into v_booking from public.bookings where id = p_booking and p_user in (user_id, provider_id) for update;
  if not found then raise exception 'booking not found'; end if;
  if v_booking.status in ('cancelled', 'expired') then return v_booking.status; end if;
  if v_booking.status = 'confirmed' and p_user <> v_booking.provider_id
     and lower(v_booking.during) < now() + interval '24 hours' then
    raise exception 'too late to cancel online';
  end if;
  update public.bookings set status = 'cancelled' where id = p_booking;  -- the time is free again at once
  perform private.set_reminders(p_booking);
  return 'cancelled';
end;
$$;
revoke execute on function private.set_reminders(uuid) from public;
revoke execute on function public.confirm_booking(uuid), public.cancel_booking(uuid, uuid) from public, anon, authenticated;
grant execute on function public.confirm_booking(uuid), public.cancel_booking(uuid, uuid) to service_role;
```

If the form takes too long, `confirm_booking` still works as long as nobody took the time. Otherwise it answers "taken". If there's a payment, use the flow in [Event ticket booking](./08-event-ticket-booking.md): Stripe's checkout can't expire in under 30 minutes, so make the hold 35, and refund when the answer is "taken" or "cancelled".

### Time zones and clock changes

**Store the moment, and where it was agreed.** `during` holds real moments. `local_start` and the provider's zone hold what people agreed to: "10:00 on 16 March, New York". Postgres's `timestamptz` keeps a moment only, and forgets which zone you typed.

**Use names, not offsets.** New York is `-05:00` in winter and `-04:00` in summer. A weekly 10:00 in New York, seen from two other places in March 2027:

```text
                  New York       London         Kolkata
  Tue 9 March     10:00 GMT-5    15:00 GMT      20:30 GMT+5:30
  Tue 16 March    10:00 GMT-4    14:00 GMT      19:30 GMT+5:30    New York has changed
  Tue 30 March    10:00 GMT-4    15:00 BST      19:30 GMT+5:30    London has changed too
```

Code that adds five hours is wrong for two weeks, and in Kolkata the meeting moves although nobody there touched a clock. This is the helper that printed it:

```ts
// The same moment on each person's clock. Always show the zone: "10:00" alone has caused many missed calls.
export function showTime(startsAt: string, timeZone: string, locale = "en-GB") {
  return new Intl.DateTimeFormat(locale, {
    timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(startsAt));
}

// In the browser: the visitor's own zone. Let them change it, because people book while travelling.
export const visitorZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone; // "Europe/London"
```

**Count between moments.** `open_slots` turns opening and closing time into moments first, then steps between them. A night shift from 22:00 to 06:00 in New York has 8 one-hour slots on a normal Saturday, 7 on 13 March 2027, when an hour disappears, and 9 on 6 November, when one repeats. Code that steps through "22:00, 23:00, 00:00..." offers a 02:00 that doesn't exist.

**Rules change.** Governments move clocks, sometimes with weeks of notice. Postgres assumes that "the latest known rules for a given time zone will continue to be observed indefinitely". So a booking made today for next autumn can end up an hour off after your database's zone data is updated. The agreed local time is the one that counts:

```sql
-- After a time zone update: bookings whose agreed local time no longer matches the stored moment.
select b.id, b.local_start, p.time_zone, lower(b.during) as stored, b.local_start at time zone p.time_zone as should_be
from public.bookings b join public.providers p on p.id = b.provider_id
where b.status = 'confirmed' and lower(b.during) > now()
  and lower(b.during) at time zone p.time_zone <> b.local_start;
```

Run it after upgrades. It should return nothing. If it finds rows, set `during` to the right moment and tell both people.

Which clock a database, a server and a browser use by default is in [Time, clocks and ordering](../03-distributed-systems/08-time-clocks-and-ordering.md).

### Reminders that arrive on the right day

"The day before" means the same time yesterday on the client's clock, not 24 hours. For a 13:00 appointment in London on Sunday 28 March 2027, the day the clocks change, the reminder was set for 13:00 on Saturday, which is 23 hours earlier.

Confirming writes the reminders, and cancelling removes them, in the same transaction. A worker sends what's due. Before each one it checks that the booking is still confirmed, and it uses the booking, kind and start time as the idempotency key, so a retry doesn't send it twice but a moved appointment gets a new one ([Notification system](./05-notification-system.md), [Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)). Scheduled jobs run in UTC, so run the worker every few minutes and let `send_at` decide.

Write the zone in every message: "Tue 16 Mar, 14:00 GMT (10:00 in New York)".

## What a vibe-coded version gets wrong

**1. Check, then insert.** Asked to "let clients book a slot", the AI writes:

```text
existing = bookings where provider = X and start_time = "10:00"
if (existing) return "Taken"
insert booking
```

Two clients press Book together, both find nothing, and both get a confirmation email. It also misses overlaps, since a 90-minute session at 09:30 doesn't start at 10:00. Fix: the exclusion constraint.

**2. Times saved as text, or without a zone.** `"2027-03-16 10:00"` means a different moment to your server, your database and the client's phone. It works while everyone lives in one place. Fix: `timestamptz`, a named zone, and the agreed local time.

**3. Adding an offset by hand.** `hours + 5` is right until March. Fix: zone names, and let Postgres and `Intl` do it.

**4. The server believes the time it's sent.** Someone books 3 a.m. on a holiday, or a price that ended last year. Fix: only accept times you offer.

**5. Reading bookings to draw the calendar.** The browser gets every row to work out what's free, with names and perhaps the reason for the visit. For a clinic that's a serious leak. Fix: a function that returns free times only.

**6. Holds that never end, or that one person can collect.** Fix: an expiry that works without a job, and one hold each.

## Tell your AI

```text
Build appointment booking on Supabase. Show me the SQL migration before applying anything.
1. Providers have an IANA time zone name. Opening hours are weekday + local times. Never store an offset.
2. bookings.during is a tstzrange of real moments, [start, end), buffer included, with an exclusion constraint: same provider, overlapping time, only for held and confirmed rows. Also store the agreed local start and the client's zone.
3. open_slots turns each day's opening and closing time into timestamptz first, then steps between them by service length. It leaves out days off, the past, too far ahead, and live bookings, ignores expired holds, and returns only start times.
4. hold_slot accepts only a time that open_slots offers, expires old holds in its way, lets each user hold one slot, and turns a constraint error into "just taken".
5. confirm_booking is safe to repeat, and says "taken" when a late hold lost its time.
6. Show times with Intl.DateTimeFormat in the visitor's zone, always with the zone's name.
7. Reminders are rows written when a booking is confirmed and removed when it's cancelled. "Day before" is the same local time, not 24 hours.
8. Browsers can't insert or update bookings. Clients and providers read only their own.
9. Tests: 20 holds of one slot at once, overlapping services, back-to-back bookings, a night shift across both clock changes, a client and provider whose clocks change on different dates, an expired hold with no cleanup job, and a time we never offered.
```

## Check your design

- [ ] Inserting an overlapping booking by hand, in the SQL editor, fails.
- [ ] Back-to-back bookings work.
- [ ] A slot is offered again when its hold runs out, with no job running.
- [ ] Asking for a time that isn't offered is refused.
- [ ] Every stored zone is a name like `Europe/London`.
- [ ] You've looked at your calendar for the weeks around the next clock change, from two countries.
- [ ] The public calendar request returns times, and nothing about other clients.
- [ ] Cancelling stops the reminders.
- [ ] Every time you show or send names its zone.

## Go deeper

- [Range types](https://www.postgresql.org/docs/17/rangetypes.html) (PostgreSQL 17): ranges and exclusion constraints, with a room booking example.
- [Date/time types](https://www.postgresql.org/docs/17/datatype-datetime.html) (PostgreSQL 17): what `timestamptz` keeps, and how zones work.
- [Time Zone Database](https://www.iana.org/time-zones) (IANA): where the zone names and their rules come from.
