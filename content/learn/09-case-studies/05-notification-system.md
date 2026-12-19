---
title: "Notification system"
description: "Designing notifications across email, push and in-app: a queue between the event and the send, one idempotency key per notification so retries don't send twice, user preferences and unsubscribe, batching and quiet hours, and provider rate limits."
level: builder
---

## The problem

You're building notifications for a community app. An admin posts an announcement, someone replies to a comment, a payment goes through, and the right people hear about it by email, by push or inside the app. Each person gets each message once, only if they want it, and not at 3 a.m.

## Requirements

**Functional**

- An in-app list with unread state, email, and browser push.
- Announcements go to a whole group, by email and push. Replies go out as push, and as one daily email digest.
- People turn each category off per channel, set quiet hours in their own time zone, and unsubscribe from an email without signing in.

**Non-functional**

- A retry never sends the same message again.
- A receipt never waits behind an announcement.
- An opt-out applies to messages already waiting to go out.
- Nobody can read another person's notifications, or unsubscribe them by guessing a link.

**Numbers to design for** (assume): 20,000 users, 10 notifications each a day, one app-wide announcement a week, 1,000 receipts a day, groups of up to 20,000.

## Estimates

The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md):

```text
In-app          20,000 x 10                          = 200,000 rows a day
                200,000 / 86,400 s                   = 2.3 a second, x 5 = 12 at peak
Storage         200,000 x 330 B (measured below)     = 66 MB a day
                66 MB x 90 days, then delete         = 5.9 GB

Emails, one per notification
                200,000 x 30                         = 6,000,000 a month
Emails, with a daily digest
  digests       assume half have something: 10,000 x 30 = 300,000
  announcements 20,000 x 4                              =  80,000
  receipts      1,000 x 30                              =  30,000
                                                  total = 410,000 a month
Cost at $0.90 per 1,000 (Resend's overage price)
                6,000 x $0.90                        = $5,400 a month
                410 x $0.90                          = $369 a month

One announcement to everyone, at 5 emails a second
                20,000 / 5                           = 4,000 s = 67 minutes
The same, in a loop inside one request (assume 0.3 s a send)
                20,000 x 0.3                         = 6,000 s, against a 300 s limit
```

The database load is small. Email volume, the provider's pace and the time limit shape the design. A row took 330 bytes, indexes included, in our test with 22,000.

## API

| Endpoint or function | Who may call it | What it does |
|---|---|---|
| `rpc('publish_announcement', ...)` | An admin of that group | Saves the announcement and one fan-out job |
| `private.notify_user(...)` | Your own database functions | One person's notification, saved with the order or reply |
| `select` and `update (read_at)` on `notifications` | Its owner, by Row Level Security | The in-app list |
| `notification_preferences`, `notification_settings` | Their owner | Categories, time zone, quiet hours |
| `rpc('save_push_subscription', ...)` | Any signed-in user | Registers this browser |
| `POST /api/unsubscribe/<token>` | Whoever holds the emailed link | Turns off one category of email |
| `POST /api/webhooks/email` | The email provider (signature checked) | Bounces, complaints, deliveries |
| `fan_out_next`, `next_deliveries`, `create_digests` and the rest | The worker, with the secret key | Never the browser |

## Data model

`notifications` is what someone sees in the app. `deliveries` is one row per message to one address or device, and holds the idempotency key.

```sql
create extension if not exists pgmq;
create schema if not exists private;  -- not exposed through the Data API

select pgmq.create('fan_out');       -- one message per page of recipients
select pgmq.create('fan_out_dead');
select pgmq.create('send_now');      -- transactional: never waits behind a bulk send
select pgmq.create('send_bulk');     -- everything else

create table public.groups (
  id   uuid primary key default gen_random_uuid(),
  name text not null
);
create table public.group_members (
  group_id uuid not null references public.groups (id) on delete cascade,
  user_id  uuid not null references auth.users (id) on delete cascade,
  role     text not null default 'member' check (role in ('admin', 'member')),
  primary key (group_id, user_id)
);
create table public.announcements (
  id         uuid primary key,  -- made by the author's browser: a double click posts once
  group_id   uuid not null references public.groups (id) on delete cascade,
  author_id  uuid not null references auth.users (id) on delete cascade,
  title      text not null check (char_length(title) between 1 and 200),
  body       text not null check (char_length(body) between 1 and 10000),
  created_at timestamptz not null default now()
);

create table public.notification_categories (
  id         text primary key,
  kind       text not null check (kind in ('transactional', 'activity', 'marketing')),
  email      text not null check (email in ('now', 'digest', 'never')),
  push       boolean not null,
  default_on boolean not null,
  check (kind <> 'marketing' or not default_on)  -- marketing is opt-in
);
insert into public.notification_categories (id, kind, email, push, default_on) values
  ('receipt',      'transactional', 'now',    false, true),
  ('announcement', 'activity',      'now',    true,  true),
  ('reply',        'activity',      'digest', true,  true),
  ('digest',       'activity',      'never',  false, true),  -- create_digests makes these itself
  ('newsletter',   'marketing',     'now',    false, false);

-- No row means the category's default.
create table public.notification_preferences (
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  category   text not null references public.notification_categories (id),
  channel    text not null check (channel in ('email', 'push')),
  enabled    boolean not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, category, channel)
);
create table public.notification_settings (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  time_zone  text not null default 'UTC',       -- an IANA name, like 'Europe/London'
  quiet_from time not null default '22:00',
  quiet_to   time not null default '08:00'      -- the same as quiet_from: no quiet hours
);

-- What the user sees in the app.
create table public.notifications (
  id          bigint generated always as identity primary key,
  event_id    uuid not null,  -- the announcement, reply or order behind it
  user_id     uuid not null references auth.users (id) on delete cascade,
  category    text not null references public.notification_categories (id),
  title       text not null,
  url         text not null check (url ~ '^/([^/\\]|$)'),  -- a path in this app, never another site
  created_at  timestamptz not null default now(),
  read_at     timestamptz,
  digested_at timestamptz,
  unique (event_id, user_id)
);
create index notifications_user_id_idx on public.notifications (user_id, id desc);

create table public.push_subscriptions (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  endpoint   text not null unique check (endpoint ~ '^https://' and length(endpoint) <= 2000),
  p256dh     text not null,
  auth       text not null,
  created_at timestamptz not null default now()
);
create index push_subscriptions_user_id_idx on public.push_subscriptions (user_id);

-- One row per message to one address or device. The key is unique here and sent to the provider.
create table public.deliveries (
  id               bigint generated always as identity primary key,
  key              text not null unique check (length(key) between 1 and 256),
  user_id          uuid not null references auth.users (id) on delete cascade,
  category         text not null references public.notification_categories (id),
  channel          text not null check (channel in ('email', 'push')),
  subscription_id  bigint references public.push_subscriptions (id) on delete cascade,
  payload          jsonb not null,  -- frozen here, so every attempt sends the same content
  to_address       text,            -- frozen at the first attempt
  status           text not null default 'queued'
                   check (status in ('queued', 'sending', 'sent', 'skipped', 'failed', 'unknown')),
  attempts         integer not null default 0,
  first_attempt_at timestamptz,
  sent_at          timestamptz,
  provider_id      text,
  note             text,            -- why it was skipped or failed
  created_at       timestamptz not null default now(),
  check ((channel = 'push') = (subscription_id is not null))
);
create index deliveries_user_id_idx on public.deliveries (user_id);
create index deliveries_subscription_id_idx on public.deliveries (subscription_id);

create table public.suppressed_emails (
  email      text primary key check (email = lower(email)),
  reason     text not null check (reason in ('bounce', 'complaint')),
  created_at timestamptz not null default now()
);
create table public.unsubscribe_links (
  token    uuid primary key default gen_random_uuid(),
  user_id  uuid not null references auth.users (id) on delete cascade,
  category text not null references public.notification_categories (id),
  unique (user_id, category)
);
```

```sql
-- A time zone Postgres doesn't know would make the worker fail later. Refuse it here.
create function private.check_time_zone() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = new.time_zone) then
    raise exception 'unknown time zone: %', new.time_zone;
  end if;
  return new;
end;
$$;
create trigger check_time_zone before insert or update of time_zone on public.notification_settings
  for each row execute function private.check_time_zone();

alter table public.groups                   enable row level security;
alter table public.group_members            enable row level security;
alter table public.announcements            enable row level security;
alter table public.notification_categories  enable row level security;
alter table public.notification_preferences enable row level security;
alter table public.notification_settings    enable row level security;
alter table public.notifications            enable row level security;
alter table public.push_subscriptions       enable row level security;
alter table public.deliveries               enable row level security;
alter table public.suppressed_emails        enable row level security;
alter table public.unsubscribe_links        enable row level security;

revoke all on public.groups, public.group_members, public.announcements, public.notification_categories,
  public.notification_preferences, public.notification_settings, public.notifications,
  public.push_subscriptions, public.deliveries, public.suppressed_emails, public.unsubscribe_links
  from anon, authenticated;

create policy "read own notifications" on public.notifications
  for select to authenticated using (user_id = (select auth.uid()));
create policy "mark own notifications read" on public.notifications
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;

create policy "signed-in users read categories" on public.notification_categories
  for select to authenticated using (true);
grant select on public.notification_categories to authenticated;

create policy "manage own preferences" on public.notification_preferences
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "manage own settings" on public.notification_settings
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, insert, update on public.notification_preferences, public.notification_settings to authenticated;
-- Everything else has no policy and no grant: browsers can't read or write it.
-- Add select policies for groups, members and announcements as your app needs them.
```

Tested on Supabase's Postgres 17 image, with a stand-in for `auth.uid()` that reads the same JWT claims and a minimal `auth.users`. Bob saw only his own notifications; marking Alice's as read changed 0 rows; editing a title, inserting a notification or setting Alice's preferences was refused. `deliveries`, the unsubscribe links, the suppression list and every worker function answered "permission denied".

## Design

```text
  publish_announcement            worker, started every minute by Supabase Cron
  one transaction:                  |
    announcement row                | 1. fan_out_next() until 'idle'
    job in "fan_out" ------------>  |      1,000 people a page: notifications + deliveries + jobs,
                                    |      and a job for the next page, in one transaction
  place_order                       |
  one transaction:                  v
    order row              [ send_now ]   [ send_bulk ] <--- create_digests(), hourly
    notify_user() ------------->  |             |
                                  v             v
                                2. next_deliveries(): opted out? suppressed? quiet hours?
                                                |
                         email provider <-------+-------> push service
                         Idempotency-Key = key            404 or 410: delete the subscription
                                  |
                                  '--webhook--> bounces and complaints --> suppressed_emails
```

This is the outbox from [Event-driven architecture](../06-architecture-patterns/05-event-driven-architecture.md), on the Postgres queue and worker from [Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md). Two send queues keep receipts out of the announcement's line. The sending domain needs SPF, DKIM and DMARC ([DNS](../00-foundations/04-dns.md)).

## Deep dives

### One message, sent once

**Enqueue with the change.** The announcement and its job commit together, so there's no lost or ghost job. The browser makes the announcement's ID, so a double click publishes once.

**Split the fan-out.** A page of 1,000 people and the job for the next page are one transaction. If it fails, the page rolls back and returns; after five failures it moves to `fan_out_dead`.

```sql
-- The event and its fan-out job commit together. Calling it again with the same ID does nothing.
create function public.publish_announcement(p_id uuid, p_group_id uuid, p_title text, p_body text)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not exists (select 1 from public.group_members
                 where group_id = p_group_id and user_id = (select auth.uid()) and role = 'admin') then
    raise exception 'not allowed';
  end if;
  insert into public.announcements (id, group_id, author_id, title, body)
  values (p_id, p_group_id, (select auth.uid()), p_title, p_body)
  on conflict (id) do nothing;
  if found then
    perform pgmq.send('fan_out', jsonb_build_object('announcement_id', p_id));
  end if;
end;
$$;

-- Makes one delivery per email address or device for these notifications, and queues the new ones.
create function private.queue_deliveries(p_notification_ids bigint[]) returns void
language plpgsql set search_path = ''
as $$
declare
  v_queue text;
  v_msgs  jsonb[];
begin
  for v_queue, v_msgs in
    with made as (
      insert into public.deliveries (key, user_id, category, channel, subscription_id, payload)
      select 'n/' || n.id || '/email', n.user_id, n.category, 'email', null::bigint,
             jsonb_build_object('title', n.title, 'url', n.url)
      from public.notifications n
      join public.notification_categories c on c.id = n.category and c.email = 'now'
      where n.id = any (p_notification_ids)
      union all
      select 'n/' || n.id || '/push/' || s.id, n.user_id, n.category, 'push', s.id,
             jsonb_build_object('title', n.title, 'url', n.url)
      from public.notifications n
      join public.notification_categories c on c.id = n.category and c.push
      join public.push_subscriptions s on s.user_id = n.user_id
      where n.id = any (p_notification_ids)
      on conflict (key) do nothing
      returning id, category
    )
    select case c.kind when 'transactional' then 'send_now' else 'send_bulk' end,
           array_agg(jsonb_build_object('delivery_id', m.id) order by m.id)
    from made m join public.notification_categories c on c.id = m.category
    group by 1
  loop
    perform pgmq.send_batch(v_queue, v_msgs);
  end loop;
end;
$$;

-- For one person: a receipt, a reply. Call it inside the transaction that saves the order or reply.
create function private.notify_user(p_event_id uuid, p_user_id uuid, p_category text, p_title text, p_url text)
returns void
language plpgsql set search_path = ''
as $$
declare v_id bigint;
begin
  insert into public.notifications (event_id, user_id, category, title, url)
  values (p_event_id, p_user_id, p_category, p_title, p_url)
  on conflict (event_id, user_id) do nothing
  returning id into v_id;
  if v_id is not null then perform private.queue_deliveries(array[v_id]); end if;
end;
$$;

-- Takes one page of recipients and queues the next page, in one transaction.
-- The worker calls it until it answers 'idle'.
create function public.fan_out_next(p_page integer default 1000) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_msg   pgmq.message_record;
  v_ann   public.announcements;
  v_users uuid[];
  v_ids   bigint[];
begin
  select * into v_msg from pgmq.read('fan_out', 60, 1);
  if not found then return 'idle'; end if;

  begin
    select * into v_ann from public.announcements
     where id = (v_msg.message ->> 'announcement_id')::uuid;  -- deleted since? Then no one matches below
    select array_agg(p.user_id order by p.user_id) into v_users
    from (select m.user_id from public.group_members m
          where m.group_id = v_ann.group_id
            and m.user_id > coalesce((v_msg.message ->> 'after')::uuid, '00000000-0000-0000-0000-000000000000')
          order by m.user_id limit p_page) p;

    with made as (
      insert into public.notifications (event_id, user_id, category, title, url)
      select v_ann.id, u, 'announcement', v_ann.title, '/announcements/' || v_ann.id
      from unnest(v_users) u
      on conflict (event_id, user_id) do nothing
      returning id
    )
    select array_agg(id) into v_ids from made;
    perform private.queue_deliveries(v_ids);

    if cardinality(v_users) = p_page then
      perform pgmq.send('fan_out', jsonb_build_object('announcement_id', v_ann.id, 'after', v_users[p_page]));
    end if;
    perform pgmq.archive('fan_out', v_msg.msg_id);
    return 'page done';
  exception when others then
    -- The page rolled back. It returns in 60 seconds; after 5 tries a person looks at it.
    if v_msg.read_ct >= 5 then
      perform pgmq.send('fan_out_dead', v_msg.message || jsonb_build_object('error', sqlerrm));
      perform pgmq.archive('fan_out', v_msg.msg_id);
    end if;
    return 'failed';
  end;
end;
$$;

revoke execute on all functions in schema private from public, anon, authenticated;
revoke execute on function public.publish_announcement(uuid, uuid, text, text), public.fan_out_next(integer)
  from public, anon, authenticated;
grant execute on function public.publish_announcement(uuid, uuid, text, text) to authenticated;
grant execute on function public.fan_out_next(integer) to service_role;
```

In our test, a 2,003-member group took three pages, the first in 58 ms. A repeated fan-out job, run later or at the same moment in a second session, added no rows.

**One key per message.** `n/<notification>/email` is unique in `deliveries`, so a second row can't exist, and it's the provider's `Idempotency-Key`, so a second send does nothing ([Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)). You need both. If the worker dies after the provider accepted the email but before saving that, your database can't tell. The next attempt sends the same key, and the provider recognises it.

Three ways that still goes wrong:

- **The key expires.** Resend keeps keys for 24 hours. Backoff between five attempts adds at most 60 + 120 + 240 + 480 s = 15 minutes, but quiet hours, an outage or a paused worker can hold a job past a day. So after 23 hours from the first attempt, the job becomes `unknown` and stops. The provider's webhook can settle it; otherwise a person checks the provider's log.
- **The content changed.** The same key with a different body gets a 409, `invalid_idempotent_request`. So the payload, the address and the unsubscribe link are fixed before the first attempt.
- **The provider has no keys.** Web Push doesn't. Set the same `tag` on each copy of the notification, so a repeat replaces the first on screen.

**The provider's pace.** Resend allows 10 requests a second per team by default, shared by everything you send. The bulk worker claims 10 jobs every 2 seconds, 5 a second, which leaves room for receipts. Each run stops after 50 seconds, so 250 a minute: the app-wide announcement takes 20,000 / 250 = 80 minutes. To go faster, ask for a higher limit or use Resend's batch endpoint: up to 100 emails a call, with one key for the batch. See [Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md) and [Backpressure and load shedding](../02-scaling/09-backpressure-and-load-shedding.md).

```ts
import type { SupabaseClient } from "@supabase/supabase-js";

type Job = {
  msg_id: number; delivery_id: number; key: string; category: string;
  payload: unknown; to_address: string; unsubscribe_token: string | null;
};
// Builds the email from the frozen payload only: no clock, no fresh queries. Every attempt must match.
declare function render(category: string, payload: unknown, unsubscribeUrl: string | null): { subject: string; html: string };

export async function sendEmail(db: SupabaseClient, queue: "send_now" | "send_bulk", job: Job, apiKey: string, appUrl: string) {
  const ref = { p_queue: queue, p_msg_id: job.msg_id, p_delivery_id: job.delivery_id };
  const unsubscribeUrl = job.unsubscribe_token ? `${appUrl}/api/unsubscribe/${job.unsubscribe_token}` : null;

  let ok: boolean, status: number, retryAfter: number, body: { id?: string; name?: string };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": job.key },
      body: JSON.stringify({
        from: "Acme <updates@mail.example.com>",
        to: job.to_address,
        ...render(job.category, job.payload, unsubscribeUrl),
        headers: unsubscribeUrl
          ? { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
          : undefined,
        tags: [{ name: "delivery_id", value: String(job.delivery_id) }], // comes back in webhooks
      }),
      signal: AbortSignal.timeout(10_000),
    });
    ({ ok, status } = res);
    retryAfter = Number(res.headers.get("retry-after")) || 60;
    body = await res.json();
  } catch {
    await db.rpc("fail_delivery", { ...ref, p_note: "no answer" }); // it may have been sent: same key next time
    return;
  }

  const note = `${status} ${body.name ?? ""}`;
  if (ok) {
    // If this call fails, the job runs again and the key stops a second email.
    await db.rpc("finish_delivery", { ...ref, p_provider_id: body.id ?? null });
  } else if (status === 429 || status === 401 || status === 403) {
    // Not sent, and not this email's fault: too fast, out of quota, or a bad API key. Wait, and alert.
    console.error("email provider refused", { status, name: body.name });
    const seconds = status !== 429 || body.name?.endsWith("quota_exceeded") ? 3600 : retryAfter;
    await db.rpc("fail_delivery", { ...ref, p_note: note, p_retry_after: seconds });
  } else if (status >= 500 || body.name === "concurrent_idempotent_requests") {
    await db.rpc("fail_delivery", { ...ref, p_note: note });
  } else {
    await db.rpc("fail_delivery", { ...ref, p_note: note, p_permanent: true });
  }
}
```

A 429 says the email wasn't sent, so it waits without using up an attempt. A timeout says nothing, so it counts ([Retries, timeouts and deadlines](../03-distributed-systems/03-retries-timeouts-and-deadlines.md)).

### Decide at send time

An announcement can wait an hour in the queue, or overnight. Someone who opts out meanwhile must not get it, so the check runs when the worker claims the job, not only when it's created:

```sql
-- When this user's quiet hours end, or null if they aren't in them now.
create function private.quiet_until(p_at timestamptz, p_time_zone text, p_from time, p_to time)
returns timestamptz
language sql stable set search_path = ''
as $$
  select case
    when p_from < p_to and l.t >= p_from and l.t < p_to then (l.d + p_to) at time zone p_time_zone
    when p_from > p_to and l.t >= p_from then (l.d + 1 + p_to) at time zone p_time_zone  -- past midnight
    when p_from > p_to and l.t < p_to    then (l.d + p_to) at time zone p_time_zone
  end
  from (select (p_at at time zone p_time_zone)::date as d, (p_at at time zone p_time_zone)::time as t) l;
$$;

-- Claims jobs, decides each one now, and returns only those to send.
create function public.next_deliveries(p_queue text, p_count integer)
returns table (msg_id bigint, delivery_id bigint, key text, channel text, category text, payload jsonb,
               to_address text, unsubscribe_token uuid, subscription_id bigint, endpoint text, p256dh text, auth text)
language plpgsql security definer set search_path = ''
as $$
#variable_conflict use_column
declare
  v_msg   pgmq.message_record;
  v_d     public.deliveries;
  v_cat   public.notification_categories;
  v_to    text;
  v_on    boolean;
  v_quiet timestamptz;
  v_note  text;
  v_token uuid;
begin
  for v_msg in select * from pgmq.read(p_queue, 120, p_count) loop
    select * into v_d from public.deliveries d
     where d.id = (v_msg.message ->> 'delivery_id')::bigint for update;
    if not found or v_d.status not in ('queued', 'sending') then
      perform pgmq.archive(p_queue, v_msg.msg_id);  -- deleted, or already settled
      continue;
    end if;

    -- An attempt may have been accepted, and the provider forgets its key after 24 hours.
    if v_d.channel = 'email' and v_d.first_attempt_at < now() - interval '23 hours' then
      update public.deliveries d set status = 'unknown' where d.id = v_d.id;
      perform pgmq.archive(p_queue, v_msg.msg_id);
      continue;
    end if;
    if v_d.attempts >= 5 then
      update public.deliveries d set status = 'failed' where d.id = v_d.id;
      perform pgmq.archive(p_queue, v_msg.msg_id);
      continue;
    end if;

    select * into v_cat from public.notification_categories c where c.id = v_d.category;
    select coalesce(v_d.to_address, lower(u.email)) into v_to from auth.users u
     where u.id = v_d.user_id and u.email_confirmed_at is not null;
    select p.enabled into v_on from public.notification_preferences p
     where p.user_id = v_d.user_id and p.category = v_d.category and p.channel = v_d.channel;

    v_note := case
      when v_d.channel = 'email' and v_to is null then 'no confirmed address'
      when v_d.channel = 'email' and exists (select 1 from public.suppressed_emails s where s.email = v_to)
        then 'suppressed'
      when v_cat.kind <> 'transactional' and not coalesce(v_on, v_cat.default_on) then 'turned off'
    end;
    if v_note is not null then
      update public.deliveries d set status = 'skipped', note = v_note where d.id = v_d.id;
      perform pgmq.archive(p_queue, v_msg.msg_id);
      continue;
    end if;

    if v_cat.kind <> 'transactional' then
      select private.quiet_until(now(), s.time_zone, s.quiet_from, s.quiet_to) into v_quiet
      from public.notification_settings s where s.user_id = v_d.user_id;
      if v_quiet is not null then
        perform pgmq.set_vt(p_queue, v_msg.msg_id, greatest(1, ceil(extract(epoch from v_quiet - now())))::integer);
        continue;
      end if;
    end if;

    v_token := null;
    if v_d.channel = 'email' and v_cat.kind <> 'transactional' then
      insert into public.unsubscribe_links (user_id, category) values (v_d.user_id, v_d.category)
      on conflict (user_id, category) do nothing;
      select l.token into v_token from public.unsubscribe_links l
       where l.user_id = v_d.user_id and l.category = v_d.category;
    end if;

    update public.deliveries d
       set status = 'sending', attempts = d.attempts + 1, first_attempt_at = coalesce(d.first_attempt_at, now()),
           to_address = case when d.channel = 'email' then v_to end
     where d.id = v_d.id;
    return query
      select v_msg.msg_id, v_d.id, v_d.key, v_d.channel, v_d.category, v_d.payload,
             case when v_d.channel = 'email' then v_to end, v_token, s.id, s.endpoint, s.p256dh, s.auth
      from (select 1) one left join public.push_subscriptions s on s.id = v_d.subscription_id;
  end loop;
end;
$$;

create function public.finish_delivery(p_queue text, p_msg_id bigint, p_delivery_id bigint, p_provider_id text)
returns void
language sql security definer set search_path = ''
as $$
  update public.deliveries set status = 'sent', sent_at = coalesce(sent_at, now()), provider_id = p_provider_id
   where id = p_delivery_id;
  select pgmq.archive(p_queue, p_msg_id);
$$;

-- permanent:   never retry, such as an invalid address.
-- retry_after: certainly not sent (a 429), so the attempt doesn't count.
-- neither:     it may have been sent. Back off and try the same key again.
create function public.fail_delivery(p_queue text, p_msg_id bigint, p_delivery_id bigint, p_note text,
                                     p_permanent boolean default false, p_retry_after integer default null)
returns void
language plpgsql security definer set search_path = ''
as $$
declare v_attempts integer;
begin
  if p_permanent then
    update public.deliveries set status = 'failed', note = p_note
     where id = p_delivery_id and status = 'sending';
    perform pgmq.archive(p_queue, p_msg_id);
  elsif p_retry_after is not null then
    update public.deliveries
       set attempts = attempts - 1, note = p_note,
           first_attempt_at = case when attempts > 1 then first_attempt_at end
     where id = p_delivery_id and status = 'sending';
    perform pgmq.set_vt(p_queue, p_msg_id, greatest(1, p_retry_after));
  else
    update public.deliveries set note = p_note where id = p_delivery_id returning attempts into v_attempts;
    perform pgmq.set_vt(p_queue, p_msg_id, floor(random() * least(3600, 30 * power(2, v_attempts)))::integer);
  end if;
end;
$$;

revoke execute on function private.quiet_until(timestamptz, text, time, time) from public, anon, authenticated;
revoke execute on function public.next_deliveries(text, integer),
  public.finish_delivery(text, bigint, bigint, text),
  public.fail_delivery(text, bigint, bigint, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.next_deliveries(text, integer),
  public.finish_delivery(text, bigint, bigint, text),
  public.fail_delivery(text, bigint, bigint, text, boolean, integer) to service_role;
```

**Transactional or marketing.** Receipts go out whatever the preferences or the hour. Everything else obeys both, and marketing is off until someone opts in. The category decides, so be honest with it: Google's FAQ says "Message recipients, not Google, determine the nature of the messages they receive", and its guidelines say "don't include promotions in sales receipt messages." [Legal and privacy](../../ship/08-legal-and-privacy.md) has the laws.

**Quiet hours** are a wall-clock time in a named zone, never a stored offset. Cron and servers run in UTC ([Time, clocks and ordering](../03-distributed-systems/08-time-clocks-and-ordering.md)), and offsets change twice a year in many places. For London, 22:00 to 08:00, a job claimed at 23:00 waited 9 hours in January, 8 on the night in March 2026 when clocks go forward, and 10 on the October night they go back. Save the browser's time zone at sign-up: without a settings row there are no quiet hours, and digests follow UTC.

**Digests.** The key contains the local date, so an hourly job makes at most one a day, and a missed hour is caught by the next. A 25-reply digest listed 20 and the total.

In our test, of 2,003 queued emails, the opted-out, suppressed and unconfirmed addresses were skipped and the one in quiet hours was put back. Two workers claiming at once shared no job.

One gap: someone removed from a group after the fan-out still gets that announcement. If yours are confidential, check membership in `next_deliveries` too.

### Unsubscribes, bounces and dead subscriptions

```sql
-- One digest per person per local day, at the first run after 8 a.m. where they are. Run it hourly.
create function public.create_digests(p_now timestamptz default now()) returns integer
language plpgsql security definer set search_path = ''
as $$
declare v_msgs jsonb[];
begin
  with pending as (
    select n.id, n.user_id, n.title, n.url, n.created_at, coalesce(s.time_zone, 'UTC') as tz
    from public.notifications n
    join public.notification_categories c on c.id = n.category and c.email = 'digest'
    left join public.notification_settings s on s.user_id = n.user_id
    left join public.notification_preferences p
      on p.user_id = n.user_id and p.category = n.category and p.channel = 'email'
    where coalesce(p.enabled, c.default_on)
      and n.read_at is null and n.digested_at is null and n.created_at > p_now - interval '7 days'
  ), due as (
    select p.user_id, to_char(p_now at time zone p.tz, 'YYYY-MM-DD') as day, count(*) as total, array_agg(p.id) as ids,
           jsonb_agg(jsonb_build_object('title', p.title, 'url', p.url) order by p.id desc) as items
    from pending p
    where (p_now at time zone p.tz)::time >= '08:00'
      and p.created_at < ((p_now at time zone p.tz)::date + time '08:00') at time zone p.tz
    group by 1, 2
  ), made as (
    insert into public.deliveries (key, user_id, category, channel, payload)
    select 'digest/' || d.user_id || '/' || d.day || '/email', d.user_id, 'digest', 'email',
           jsonb_build_object('total', d.total, 'items', jsonb_path_query_array(d.items, '$[0 to 19]'))
    from due d
    on conflict (key) do nothing
    returning id, user_id
  ), marked as (
    update public.notifications n set digested_at = p_now
    from due d join made m on m.user_id = d.user_id
    where n.id = any (d.ids)
  )
  select array_agg(jsonb_build_object('delivery_id', id)) into v_msgs from made;
  if v_msgs is null then return 0; end if;
  perform pgmq.send_batch('send_bulk', v_msgs);
  return cardinality(v_msgs);
end;
$$;

-- The link in the email. It can only turn one category off for one person.
create function public.unsubscribe(p_token uuid) returns text
language sql security definer set search_path = ''
as $$
  insert into public.notification_preferences as p (user_id, category, channel, enabled)
  select l.user_id, l.category, 'email', false from public.unsubscribe_links l where l.token = p_token
  on conflict (user_id, category, channel) do update set enabled = false, updated_at = now()
  returning category;
$$;

-- Called by the provider's webhook, after its signature is checked. Safe to repeat, in any order.
create function public.record_email_event(p_type text, p_bounce_type text, p_email text, p_delivery_id bigint)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if p_type = 'email.complained' or (p_type = 'email.bounced' and p_bounce_type = 'Permanent') then
    insert into public.suppressed_emails (email, reason)
    values (lower(p_email), case p_type when 'email.complained' then 'complaint' else 'bounce' end)
    on conflict (email) do nothing;
  end if;
  -- Any of these proves the provider accepted the send, even if our worker died before saving that.
  if p_type in ('email.sent', 'email.delivered', 'email.bounced', 'email.complained') then
    update public.deliveries set status = 'sent', sent_at = coalesce(sent_at, now())
     where id = p_delivery_id and status in ('sending', 'unknown');
  end if;
end;
$$;

-- Saves this browser's subscription for whoever is signed in. On a shared computer it moves to them,
-- but only if the caller holds the browser's keys. Each person keeps their newest 10.
create function public.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_user uuid := (select auth.uid());
begin
  if v_user is null then raise exception 'not signed in'; end if;
  delete from public.push_subscriptions  -- the last person's, with any pushes still queued for them
   where endpoint = p_endpoint and p256dh = p_p256dh and auth = p_auth and user_id <> v_user;
  insert into public.push_subscriptions as s (user_id, endpoint, p256dh, auth)
  values (v_user, p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth
    where s.user_id = excluded.user_id;
  if not found then raise exception 'subscription not saved'; end if;
  delete from public.push_subscriptions s
   where s.user_id = v_user
     and s.id not in (select k.id from public.push_subscriptions k where k.user_id = v_user order by k.id desc limit 10);
end;
$$;

-- After a 404 or 410 from the push service, or at sign-out. Its queued deliveries go with it.
create function public.delete_push_subscription(p_id bigint) returns void
language sql security definer set search_path = ''
as $$
  delete from public.push_subscriptions where id = p_id;
$$;

revoke execute on function public.create_digests(timestamptz), public.unsubscribe(uuid),
  public.record_email_event(text, text, text, bigint), public.save_push_subscription(text, text, text),
  public.delete_push_subscription(bigint) from public, anon, authenticated;
grant execute on function public.create_digests(timestamptz), public.unsubscribe(uuid),
  public.record_email_event(text, text, text, bigint), public.delete_push_subscription(bigint) to service_role;
grant execute on function public.save_push_subscription(text, text, text) to authenticated;
```

**One-click unsubscribe.** Gmail requires it on marketing and subscribed messages from anyone sending over 5,000 a day to Gmail accounts. Google's FAQ counts "close to 5,000 messages or more" in 24 hours, and the status is permanent. One app-wide announcement gets there if a quarter of users are on Gmail: 20,000 x 25% = 5,000. Yahoo requires it too, without naming a volume. Transactional mail is exempt at both. Google expects requests honoured within 48 hours, Yahoo within 2 days; here it applies to the next job claimed.

RFC 8058 sets the mechanics: both `List-Unsubscribe` headers, an HTTPS link, a DKIM signature covering both headers, and a POST that arrives without cookies and must not be redirected. It also says the link "SHOULD include an opaque identifier or another hard-to-forge component". Ours is a random UUID. `?user=42` would let anyone unsubscribe everyone by counting.

```ts
// app/api/unsubscribe/[token]/route.ts
import { z } from "zod";
import { supabaseAdmin } from "@/lib/admin";
import { log } from "@/lib/log";

type Context = { params: Promise<{ token: string }> };

// Mail scanners open links, so GET changes nothing.
export async function GET() {
  const html = `<!doctype html><title>Unsubscribe</title><form method="post"><button>Unsubscribe</button></form>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer" } });
}

// The page's button, and the mail app's one-click POST. No cookies, no login, no redirect.
export async function POST(_request: Request, { params }: Context) {
  const { token } = await params;
  if (!z.uuid().safeParse(token).success) return new Response("Unknown link", { status: 404 });
  const { data, error } = await supabaseAdmin.rpc("unsubscribe", { p_token: token });
  if (error) {
    log.error("unsubscribe failed", { code: error.code });
    return new Response("Try again in a minute", { status: 500 });
  }
  return data ? new Response("You're unsubscribed.") : new Response("Unknown link", { status: 404 });
}
```

Anyone the email is forwarded to can still unsubscribe its recipient. So the link only turns one category off; turning it back on needs a sign-in. Gmail also asks for a visible link in the body.

**Bounces and complaints.** Resend's webhook reports both. A `Permanent` bounce or a spam complaint suppresses the address for every email, receipts included; a `Transient` bounce, like a full mailbox, doesn't. Verify the signature first ([Webhooks](../01-building-blocks/03-webhooks.md)), or anyone can silence your users. Resend also keeps its own list, but yours survives changing provider. Gmail doesn't report complaints to Resend, so watch the spam rate in Google's Postmaster Tools and keep it under 0.1%.

**Push subscriptions expire.** RFC 8030 requires a 404 for an expired one, and services also answer 410 when it's gone. Delete the row on either, and back off on a 429. The endpoint is a URL from the browser that your server will POST to, so allow only the browsers' own push hosts, or it's an SSRF hole ([IP, TCP, UDP and ports](../00-foundations/05-ip-tcp-udp-and-ports.md)). On a shared computer, `save_push_subscription` moves the browser to whoever signed in last and drops pushes still queued for the previous person. Delete it at sign-out too.

## What a vibe-coded version gets wrong

**1. Sending inline, in a loop.** Asked to "email the group when an announcement is posted", the AI writes:

```ts
for (const member of members) {
  await sendEmail(member.email, announcement); // one request, one loop, no record of who got it
}
```

With 2,000 members at 0.3 s each, that's 600 s, and Vercel's default limit is 300. The function stops after about 1,000. The admin sees an error and clicks again, and the loop starts from the top: the first 1,000 people get a second email, and the other 1,000 still have none. Every retry repeats it. Fix: save the event and a job, fan out in pages, one row and one key per message.

**2. Preferences checked only when queueing, or only in the UI.** People who opted out keep getting what was already queued. Fix: decide in `next_deliveries`.

**3. An unsubscribe link with a user ID, a login page or a GET that acts.** The first unsubscribes strangers, the second breaks one-click, and mail scanners trigger the third. Fix: a random token, and POST.

**4. No suppression list.** Every campaign mails dead addresses and people who reported you, and Google says high spam rates hurt delivery "for any message type that you send", sign-in emails included. Fix: the webhook and `suppressed_emails`.

**5. One queue for everything.** A receipt waits 80 minutes behind an announcement. Fix: two queues.

**6. A notifications table without Row Level Security.** Fix: the owner-only policies, and no browser inserts.

## Tell your AI

```text
Build notifications (in-app, email, push) on Supabase. Show me the SQL migration and the worker before applying anything.
1. Find every place the app sends an email or push inside a request or a loop. Replace each with a row and a queue job written in the same transaction as the change.
2. Tables: notifications (unique on event_id, user_id), deliveries (one row per message to one address or device, with a unique key), categories marked transactional, activity or marketing, preferences per category and channel, settings with an IANA time zone and quiet hours, suppressed_emails, unsubscribe_links, push_subscriptions. RLS on all; users read their own notifications and may update only read_at.
3. Fan out in pages of 1,000. Each page and the job for the next page commit together, and repeating a page adds nothing.
4. The worker claims a job, then checks preferences, suppression and quiet hours at that moment. Transactional mail skips preferences and quiet hours, and has its own queue.
5. Send each delivery's key as the provider's idempotency key, with identical content on every attempt. Stop retrying before the provider forgets the key, and mark the row unknown.
6. Stay under the provider's rate limit across all workers. Honour Retry-After. A 429 doesn't count as an attempt; a timeout does.
7. Non-transactional email carries List-Unsubscribe and List-Unsubscribe-Post (RFC 8058) with a random token. POST unsubscribes without a login or redirect; GET only shows a button.
8. The provider's webhook, signature verified, suppresses permanent bounces and complaints. Delete push subscriptions on 404 or 410, and only POST to known push hosts.
9. Write SQL tests: a repeated fan-out page, a worker that dies after sending, an opt-out while queued, quiet hours across both clock changes, and user B reading user A's notifications.
```

## Check your design

- [ ] No request sends email or push in a loop; events and jobs commit in one transaction.
- [ ] Every message has one key, unique in the database and sent to the provider.
- [ ] Retries stop before the provider's key expires, and every attempt has identical content.
- [ ] Preferences, suppression and quiet hours are checked when sending.
- [ ] Transactional mail has its own queue, and contains no promotions.
- [ ] Quiet hours and digests use a named time zone, tested across both clock changes.
- [ ] One-click unsubscribe works signed out, by POST, with a token nobody can guess, and DKIM covers both headers.
- [ ] Permanent bounces and complaints suppress the address; 404 and 410 delete the push subscription.
- [ ] A second user can't read, edit or create the first user's notifications.
- [ ] Someone watches queue age, and rows marked `failed` or `unknown`.

## Go deeper

- [Email sender guidelines](https://support.google.com/a/answer/81126) (Google): authentication, one-click unsubscribe and spam rates.
- [RFC 8058](https://www.rfc-editor.org/rfc/rfc8058): one-click unsubscribe, in a few pages.
- [Idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys) (Resend): how long keys last, and what each error means.
