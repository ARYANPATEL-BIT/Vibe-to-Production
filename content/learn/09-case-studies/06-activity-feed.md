---
title: "Activity feed"
description: "Designing an activity feed: fan-out on write versus fan-out on read, the hybrid for accounts with millions of followers, cursor pagination instead of OFFSET, and hiding posts from blocked or deleted accounts."
level: scale
---

## The problem

You're building a social app where people follow each other and open a feed: the newest posts from everyone they follow. Most accounts have a few hundred followers. One has two million. The feed should open quickly for everyone, and posts from someone who blocked you, deleted their account or went private must not show up in it.

## Requirements

**Functional**

- Follow, unfollow and block. Private accounts approve their followers.
- A feed of posts from accounts you follow, newest first, with endless scrolling, going back 30 days.
- Your own post appears in your feed at once, and in your followers' feeds within a minute.

**Non-functional**

- Posting takes the same time whether you have 10 followers or 2 million.
- Deleting, blocking and going private take effect on the next page load, not when a cleanup job finishes.
- Nobody can read another person's feed or put a post into it.

**Numbers to design for** (assume): 100,000 daily users who open the feed 10 times a day, 50,000 posts a day, 200 followers on average, 200 accounts followed on average, and one account with 2,000,000 followers that posts 5 times a day. The peak is 5 times the average.

## Estimates

There are two ways to build a feed. **Fan-out on read** stores nothing extra: opening the feed collects the newest posts of everyone you follow. **Fan-out on write** copies a pointer to each new post into every follower's feed, so opening it reads one ready-made list. The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md):

```text
Feed opens     100,000 x 10 / 86,400 s            = 11.6 a second, x 5 = 58 at peak

Fan-out on read: work happens when someone opens the feed
               200 followed x 20 newest posts     = 4,000 rows read per open
               58 x 4,000                         = 232,000 rows a second at peak

Fan-out on write: work happens when someone posts
               50,000 posts x 200 followers       = 10,000,000 pointers a day
               10,000,000 / 86,400 s              = 116 a second, x 5 = 579 at peak
               10,000,000 x 162 bytes (measured)  = 1.6 GB a day, x 35 days kept = 57 GB
The one big account, on write
               5 posts x 2,000,000 followers      = 10,000,000 pointers a day: as many as
                                                    everyone else together, from one person
The same account, on read
               5 posts a day                      = 5 rows
```

Reading is cheap until people follow thousands of accounts. Writing is cheap until someone has millions of followers. So use each where it's cheap.

## API

| Call | Who may call it | What it does |
|---|---|---|
| `rpc('create_post', { p_id, p_body })` | Any signed-in account in good standing | Saves the post and queues its fan-out. Same `p_id`, same post |
| `rpc('feed_page', { p_before, p_before_id })` | Any signed-in user, for their own feed | 20 posts older than the cursor |
| `rpc('follow_account', ...)`, `rpc('approve_follower', ...)` | The follower; the private account's owner | Follow or ask to; say yes |
| `rpc('end_follow', ...)`, `rpc('block_account', ...)` | Either side of the follow; the blocker | Unfollow or remove a follower; block |
| `delete` on `posts`, `update (is_private)` on `accounts` | Their owner, by Row Level Security | Delete a post; go private |
| `private.run_fan_out` | Supabase Cron | Never the browser |

No call takes a user ID for "whose feed". It's always the caller's.

## Data model

```sql
create schema if not exists private;  -- not exposed through the Data API

create table public.accounts (
  id             uuid primary key references auth.users (id) on delete cascade,
  handle         text not null unique check (handle ~ '^[a-z0-9_]{3,30}$'),
  is_private     boolean not null default false,
  hidden_at      timestamptz,  -- set by your server: suspended, or deletion requested
  last_pulled_at timestamptz   -- when this account last posted something too big to copy
);

create table public.follows (
  follower_id uuid not null references public.accounts (id) on delete cascade,
  followee_id uuid not null references public.accounts (id) on delete cascade,
  approved    boolean not null,  -- false while a private account hasn't said yes
  created_at  timestamptz not null default now(),
  primary key (follower_id, followee_id),  -- "who do I follow?"
  check (follower_id <> followee_id)
);
-- "Who follows this account?", in a fixed order, so fan-out can stop and resume.
create index follows_followers_idx on public.follows (followee_id, follower_id) where approved;

create table public.blocks (
  blocker_id uuid not null references public.accounts (id) on delete cascade,
  blocked_id uuid not null references public.accounts (id) on delete cascade,
  primary key (blocker_id, blocked_id)
);
create index blocks_blocked_idx on public.blocks (blocked_id, blocker_id);

create table public.posts (
  id         uuid primary key,  -- made by the app, reused on retry
  author_id  uuid not null references public.accounts (id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 2000),
  delivery   text not null check (delivery in ('push', 'pull')),  -- decided once, at posting
  created_at timestamptz not null default now()
);
create index posts_author_idx on public.posts (author_id, created_at desc, id desc);

-- The feed: pointers, never content. No foreign keys, on purpose (see the deep dives).
create table public.feed_entries (
  user_id    uuid not null,         -- whose feed
  created_at timestamptz not null,  -- the post's time, not the copy's
  post_id    uuid not null,
  author_id  uuid not null,
  primary key (user_id, created_at, post_id)  -- one pointer per post, already in feed order
) partition by range (created_at);

-- Weekly partitions: five weeks back, four ahead. Older ones are dropped whole.
create function private.rotate_feed() returns void
language plpgsql set search_path = ''
as $$
declare
  v_week date := date_trunc('week', now() at time zone 'utc')::date;
  v_from date;
  v_name text;
begin
  for i in -5..4 loop
    v_from := v_week + i * 7;
    v_name := 'feed_entries_' || to_char(v_from, 'YYYYMMDD');
    if to_regclass('private.' || v_name) is null then
      execute format('create table private.%I partition of public.feed_entries for values from (%L) to (%L)',
                     v_name, v_from || ' 00:00:00+00', (v_from + 7) || ' 00:00:00+00');
      execute format('alter table private.%I enable row level security', v_name);
      execute format('revoke all on private.%I from anon, authenticated', v_name);
    end if;
  end loop;
  for v_name in
    select c.relname from pg_catalog.pg_inherits i join pg_catalog.pg_class c on c.oid = i.inhrelid
    where i.inhparent = 'public.feed_entries'::regclass
      and c.relname < 'feed_entries_' || to_char(v_week - 35, 'YYYYMMDD')
  loop
    execute format('drop table private.%I', v_name);
  end loop;
end;
$$;
revoke execute on function private.rotate_feed() from public;
select private.rotate_feed();
```

A pointer holds no text, so deleting a post leaves nothing behind that can be read. The rules about who may see what live in one place, the policy on `posts`:

```sql
-- Not suspended, and no block in either direction.
create function private.account_visible(p_account uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select p_account = (select auth.uid())
      or (exists (select 1 from public.accounts where id = p_account and hidden_at is null)
          and not exists (select 1 from public.blocks
                           where (blocker_id = p_account and blocked_id = (select auth.uid()))
                              or (blocker_id = (select auth.uid()) and blocked_id = p_account)));
$$;

-- The one rule for reading a post: visible author, and a private account must have approved you.
create function private.can_read_posts_of(p_author uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select p_author = (select auth.uid())
      or (private.account_visible(p_author)
          and (exists (select 1 from public.accounts where id = p_author and not is_private)
               or exists (select 1 from public.follows
                           where follower_id = (select auth.uid()) and followee_id = p_author and approved)));
$$;
revoke execute on function private.account_visible(uuid), private.can_read_posts_of(uuid) from public;
grant usage on schema private to authenticated;
grant execute on function private.account_visible(uuid), private.can_read_posts_of(uuid) to authenticated;

alter table public.accounts     enable row level security;
alter table public.follows      enable row level security;
alter table public.blocks       enable row level security;
alter table public.posts        enable row level security;
alter table public.feed_entries enable row level security;

create policy "see visible accounts" on public.accounts
  for select to authenticated using (private.account_visible(id));
create policy "go private or public" on public.accounts
  for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));
create policy "see follows you're part of" on public.follows
  for select to authenticated using ((select auth.uid()) in (follower_id, followee_id));
create policy "see your own blocks" on public.blocks
  for select to authenticated using (blocker_id = (select auth.uid()));
create policy "undo your own blocks" on public.blocks
  for delete to authenticated using (blocker_id = (select auth.uid()));
create policy "read posts you're allowed to" on public.posts
  for select to authenticated using (private.can_read_posts_of(author_id));
create policy "delete your own posts" on public.posts
  for delete to authenticated using (author_id = (select auth.uid()));
create policy "read your own feed" on public.feed_entries
  for select to authenticated using (user_id = (select auth.uid()));

-- No insert or update on posts, follows or feed_entries: those go through functions.
revoke all on public.accounts, public.follows, public.blocks, public.posts, public.feed_entries
  from anon, authenticated;
grant select (id, handle, is_private, last_pulled_at), update (is_private) on public.accounts to authenticated;
grant select on public.follows, public.feed_entries to authenticated;
grant select, delete on public.blocks, public.posts to authenticated;
```

## Design

```text
  create_post --> one transaction: post + my own pointer
                    |
                    |-- up to 10,000 followers ("push"): job in feed_fanout
                    |       |
                    |       '--> worker, every 5 s: 1,000 followers a batch --> feed_entries
                    |
                    '-- more followers ("pull"): nothing is copied

  feed_page(cursor) --> my pointers older than the cursor, joined to posts   (pushed)
                    +-> newest posts of the big accounts I follow            (pulled)
                    --> merge, newest first, take 20
                        Row Level Security drops what I may not see
```

The feed table is a copy built for reading, the read model from [CQRS and event sourcing](../06-architecture-patterns/06-cqrs-and-event-sourcing.md). `posts` is the truth, and you can throw the pointers away and rebuild them.

## Deep dives

### Start with no feed table at all

Most apps never need fan-out on write. This is the whole feed until you've measured that it's too slow:

```sql
-- Start here: no feed table, no queue. The newest posts from everyone I follow.
-- security definer, because the policy on posts would run once per post. This checks once per author.
create function public.simple_feed(
  p_before    timestamptz default 'infinity',
  p_before_id uuid        default 'ffffffff-ffff-ffff-ffff-ffffffffffff'
)
returns table (id uuid, author_id uuid, body text, created_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select p.id, p.author_id, p.body, p.created_at
  from public.follows f
  cross join lateral (
    select * from public.posts p
    where p.author_id = f.followee_id and (p.created_at, p.id) < (p_before, p_before_id)
    order by p.created_at desc, p.id desc
    limit 20
  ) p
  where f.follower_id = (select auth.uid()) and f.approved
    and private.can_read_posts_of(f.followee_id)
  order by p.created_at desc, p.id desc
  limit 20;
$$;
revoke execute on function public.simple_feed(timestamptz, uuid) from public, anon;
grant execute on function public.simple_feed(timestamptz, uuid) to authenticated;
```

The index on `(author_id, created_at desc, id desc)` gives each author's newest 20 without sorting ([Indexes](../01-building-blocks/07-indexes.md)). On Postgres 17 with 300,000 posts it took 22 ms for someone following 200 accounts, and about 220 ms for someone following 2,000. The pointer version below took 3 to 6 ms for both. At our peak, the simple version keeps about 58 x 0.022 s = 1.3 CPU cores busy. That's affordable, so these numbers alone don't justify more; ten times the traffic might. `follow_account` caps follows at 2,000, which also caps the worst case.

Watch one trap. Our first version ran as the caller, so the policy on `posts` ran for all 4,000 posts instead of once per author, and the same feed took 480 to 810 ms.

Big companies choose this side too. LinkedIn wrote that "the fan-out-on-read model is more efficient for our use case", partly because ranking changes don't mean rewriting every feed. Move to pointers when your slowest feeds miss your target, not before.

### Fan-out on write, except for the giants

Copying pointers must not happen inside the posting request. `create_post` saves the post and one queue job, and a worker does the copying. It uses `rate_limit_hit` from [Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md), so run that migration first:

```sql
create extension if not exists pgmq;
select pgmq.create('feed_fanout');
select pgmq.create('feed_fanout_dead');

create function public.create_post(p_id uuid, p_body text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_push boolean;
begin
  -- Follows of this account wait for this lock, and it waits for them (see "New followers").
  perform 1 from public.accounts where id = v_user and hidden_at is null for no key update;
  if not found then raise exception 'not allowed'; end if;
  -- A retry finds the first attempt.
  if exists (select 1 from public.posts where id = p_id and author_id = v_user) then return p_id; end if;
  if not public.rate_limit_hit('post:' || v_user, 10, interval '10 minutes') then
    raise sqlstate 'PT429' using message = 'too many posts, slow down';
  end if;

  -- Count followers, but never more than the threshold plus one.
  select count(*) <= 10000 into v_push
  from (select 1 from public.follows where followee_id = v_user and approved limit 10001) f;

  insert into public.posts (id, author_id, body, delivery)
  values (p_id, v_user, p_body, case when v_push then 'push' else 'pull' end);
  -- Your own feed shows your post at once.
  insert into public.feed_entries (user_id, created_at, post_id, author_id) values (v_user, now(), p_id, v_user);
  if v_push then
    perform pgmq.send('feed_fanout', jsonb_build_object('post_id', p_id));  -- saved with the post, or not at all
  else
    update public.accounts set last_pulled_at = now() where id = v_user;
  end if;
  return p_id;
end;
$$;

-- One batch: the next followers in ID order. Returns where it stopped, or null when there are no more.
create function private.fan_out_batch(p_post_id uuid, p_after uuid, p_size integer) returns uuid
language plpgsql set search_path = ''
as $$
declare v_ids uuid[];
begin
  select array(select f.follower_id from public.follows f join public.posts p on p.author_id = f.followee_id
               where p.id = p_post_id and f.approved and f.follower_id > p_after
               order by f.follower_id limit p_size) into v_ids;
  insert into public.feed_entries (user_id, created_at, post_id, author_id)
  select u, p.created_at, p.id, p.author_id from unnest(v_ids) u, public.posts p where p.id = p_post_id
  on conflict do nothing;  -- a batch that runs twice changes nothing
  return case when cardinality(v_ids) = p_size then v_ids[p_size] end;
end;
$$;

-- The worker. Each job is one batch; a big post goes back to the end of the queue after each one.
create function private.run_fan_out(p_jobs integer) returns integer
language plpgsql set search_path = ''
as $$
declare
  v_job  pgmq.message_record;
  v_last uuid;
  v_done integer := 0;
begin
  while v_done < p_jobs loop
    select * into v_job from pgmq.read('feed_fanout', 120, 1);
    exit when not found;
    begin
      v_last := private.fan_out_batch((v_job.message ->> 'post_id')::uuid,
        coalesce((v_job.message ->> 'after')::uuid, '00000000-0000-0000-0000-000000000000'), 1000);
      if v_last is not null then
        perform pgmq.send('feed_fanout', v_job.message || jsonb_build_object('after', v_last));
      end if;
      perform pgmq.delete('feed_fanout', v_job.msg_id);
    exception when others then  -- undoes this batch only; the job comes back after 120 seconds
      raise warning 'fan-out job % failed: %', v_job.msg_id, sqlerrm;
      if v_job.read_ct >= 5 then
        perform pgmq.send('feed_fanout_dead', v_job.message);
        perform pgmq.delete('feed_fanout', v_job.msg_id);
      end if;
    end;
    v_done := v_done + 1;
  end loop;
  return v_done;
end;
$$;
revoke execute on function private.fan_out_batch(uuid, uuid, integer), private.run_fan_out(integer) from public;
revoke execute on function public.create_post(uuid, text) from public, anon;
grant execute on function public.create_post(uuid, text) to authenticated;

select cron.schedule('feed-fan-out', '5 seconds', 'select private.run_fan_out(100)');
select cron.schedule('feed-partitions', '0 3 * * *', 'select private.rotate_feed()');
select cron.schedule('trim-cron-log', '0 4 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '3 days'$$);
```

**In batches, safely repeated.** Each job copies 1,000 pointers and queues the next batch in the same transaction. If the worker dies, the batch rolls back and returns, and `on conflict do nothing` makes a repeat harmless ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md), [Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)). Running one batch twice left the count at 10,001 both times: 10,000 followers and the author. All 11 jobs took under 50 ms. A big post's next batch goes to the back of the queue, so small posts don't wait for it.

**The hybrid.** Above 10,000 followers (our assumption; measure your own), `create_post` copies nothing and marks the post `pull`. Readers collect those at read time, and few people follow more than a handful of such accounts. The scale of the problem is real: a Bluesky engineer wrote that writing one post to 2,000,000 timelines one at a time would take "20 minutes at best".

**Crossing the threshold** needs no migration, because the choice is stored on each post. An account that grows past 10,000 has older posts pushed and newer ones pulled, and one that shrinks gets the reverse. `feed_page` reads both kinds, and no post is ever both.

**New followers.** Someone who follows today should see last week's posts, so following copies the author's recent pushed posts:

```sql
-- Copy an author's recent pushed posts into one feed. Pulled posts don't need it.
create function private.backfill(p_user uuid, p_author uuid) returns void
language sql set search_path = ''
as $$
  insert into public.feed_entries (user_id, created_at, post_id, author_id)
  select p_user, created_at, id, author_id from public.posts
  where author_id = p_author and delivery = 'push' and created_at > now() - interval '30 days'
  order by created_at desc, id desc limit 50
  on conflict do nothing;
$$;
revoke execute on function private.backfill(uuid, uuid) from public;

-- Returns true if you now follow them, false if you're waiting for approval.
create function public.follow_account(p_account uuid) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_user     uuid := (select auth.uid());
  v_approved boolean;
begin
  select not is_private into v_approved from public.accounts where id = p_account for share;
  if v_user is null or not coalesce(private.account_visible(p_account), false) then
    raise exception 'account not found';
  end if;
  if (select count(*) from public.follows where follower_id = v_user) >= 2000 then
    raise exception 'you can follow at most 2,000 accounts';
  end if;
  insert into public.follows as f (follower_id, followee_id, approved) values (v_user, p_account, v_approved)
  on conflict (follower_id, followee_id) do update set approved = f.approved or excluded.approved
  returning f.approved into v_approved;
  if v_approved then perform private.backfill(v_user, p_account); end if;
  return v_approved;
end;
$$;

create function public.approve_follower(p_follower uuid) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_user uuid := (select auth.uid());
begin
  perform 1 from public.accounts where id = v_user for share;
  update public.follows set approved = true where follower_id = p_follower and followee_id = v_user;
  if not found then raise exception 'request not found'; end if;
  perform private.backfill(p_follower, v_user);
end;
$$;

-- Unfollow, or remove a follower: either side may end it. Deleting the pointers is housekeeping.
create function public.end_follow(p_follower uuid, p_followee uuid) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null or (select auth.uid()) not in (p_follower, p_followee) then
    raise exception 'not allowed';
  end if;
  delete from public.follows where follower_id = p_follower and followee_id = p_followee;
  delete from public.feed_entries where user_id = p_follower and author_id = p_followee;
end;
$$;

create function public.block_account(p_account uuid) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_user uuid := (select auth.uid());
begin
  perform 1 from public.accounts where id = v_user for no key update;  -- a follow in progress finishes first
  insert into public.blocks (blocker_id, blocked_id) values (v_user, p_account) on conflict do nothing;
  perform public.end_follow(v_user, p_account);
  perform public.end_follow(p_account, v_user);
end;
$$;
revoke execute on function public.follow_account(uuid), public.approve_follower(uuid),
  public.end_follow(uuid, uuid), public.block_account(uuid) from public, anon;
grant execute on function public.follow_account(uuid), public.approve_follower(uuid),
  public.end_follow(uuid, uuid), public.block_account(uuid) to authenticated;
```

What if you follow someone at the moment they post? `create_post` and `follow_account` lock the author's row, so one finishes before the other starts. Either the fan-out sees the new follower or the backfill sees the new post. We held a post open while someone followed, three times, and the post arrived each time.

A feed is allowed to be a minute behind ([Consistency models](../03-distributed-systems/05-consistency-models.md)), but people expect to see their own post at once, so that one pointer is written with it.

### Reading: one cursor, and rules checked every time

```sql
-- One page of my feed. Pass the last item's created_at and id to get the next page.
create function public.feed_page(
  p_before    timestamptz default 'infinity',
  p_before_id uuid        default 'ffffffff-ffff-ffff-ffff-ffffffffffff',
  p_limit     integer     default 20
)
returns table (id uuid, author_id uuid, body text, created_at timestamptz)
language sql stable security invoker set search_path = ''  -- invoker: every policy above applies
as $$
  (
    -- Pushed: my pointers, joined to posts I may read, from people I still follow.
    select p.id, p.author_id, p.body, p.created_at
    from public.feed_entries e join public.posts p on p.id = e.post_id
    where e.user_id = (select auth.uid())
      and e.created_at > now() - interval '30 days'
      and (e.created_at, e.post_id) < (p_before, p_before_id)
      and (e.author_id = (select auth.uid())
           or exists (select 1 from public.follows f
                      where f.follower_id = (select auth.uid()) and f.followee_id = e.author_id and f.approved))
    order by e.created_at desc, e.post_id desc
    limit least(greatest(p_limit, 1), 50)
  )
  union all
  (
    -- Pulled: the newest posts of each big account I follow.
    select p.id, p.author_id, p.body, p.created_at
    from public.follows f
    join public.accounts a on a.id = f.followee_id and a.last_pulled_at > now() - interval '30 days'
    cross join lateral (
      select * from public.posts p
      where p.author_id = a.id and p.delivery = 'pull'
        and p.created_at > now() - interval '30 days'
        and (p.created_at, p.id) < (p_before, p_before_id)
      order by p.created_at desc, p.id desc
      limit least(greatest(p_limit, 1), 50)
    ) p
    where f.follower_id = (select auth.uid()) and f.approved
    order by p.created_at desc, p.id desc
    limit least(greatest(p_limit, 1), 50)
  )
  order by created_at desc, id desc
  limit least(greatest(p_limit, 1), 50);
$$;
revoke execute on function public.feed_page(timestamptz, uuid, integer) from public, anon;
grant execute on function public.feed_page(timestamptz, uuid, integer) to authenticated;
```

**The cursor** is the last item's `created_at` and `id` ([APIs and REST](../01-building-blocks/01-apis-and-rest.md)). Two posts can share a timestamp, and without the `id` one of them would be skipped or repeated. `OFFSET` fails here because new posts push everything down while you scroll. Both halves use the same cursor and fetch a full page before merging. If the halves had their own positions, a busy big account could push an ordinary friend's post past the end of a page, and you'd never see it. Pass `created_at` back as the exact string you received: a JavaScript `Date` keeps milliseconds, and Postgres has microseconds.

**Hiding happens at read time.** Cleaning up pointers is slow and can fail, so nothing depends on it. `feed_page` runs as the caller, joins each pointer to its post, and the policy on `posts` decides again. We left every pointer in place and tested each case:

| What happened | Alice's feed | Pointers still there |
|---|---|---|
| Bob blocked Alice, or Alice blocked Bob | No Bob | All 3 |
| Bob was suspended, or deleted his account | No Bob | All 3 |
| Bob deleted one post | The other posts only | All 3 |
| Bob went private and removed Alice | No Bob, and no direct read either | All 3 |

An approved follower of a private account still sees its posts. Hidden posts are dropped before the page is cut to 20, so pages stay full.

**Nobody else's feed.** Dan, a stranger, saw 0 pointers. Inserting into a feed, into `posts` as Bob or into `follows` as someone else was "permission denied", and so was calling the worker. Reusing Bob's post ID failed on the primary key. These tests ran on Supabase's Postgres 17 image with stand-ins for `auth.uid()` and the cron schedule.

**Trimming** is dropping a week's partition ([Time-series data](../07-data-at-scale/04-time-series-data.md)), not deleting millions of rows. Partitions are tables too, so `rotate_feed` keeps them in the private schema with Row Level Security on.

If the first page is still your busiest query, cache it per user for a few seconds ([Caching](../01-building-blocks/09-caching.md)). Include the user's ID in the key, and accept that a block then takes that long to show.

## What a vibe-coded version gets wrong

**1. A trigger copies the post into every feed while you wait.** Asked for "a fast feed", the AI writes this:

```text
create trigger copy_to_feeds after insert on posts for each row execute function copy_to_feeds();
-- inside: insert into feed (user_id, post_id) select follower_id, new.id from follows where ...
```

It works with ten followers. With 100,000, one post took 1.1 to 1.5 seconds in our test, and with a 1-second statement timeout it failed, and the post with it. At 2,000,000 that's 20 to 30 seconds if it grows in proportion. The most popular people are the ones who can't post. The same design answered in 3 ms with `create_post`. Fix: queue the copying, and don't copy for giants.

**2. The post's text is copied into the feed.** Deleted and edited posts live on in other people's feeds. Fix: pointers only.

**3. Blocks and deletions handled by cleanup jobs.** A blocked person keeps reading until the job runs, or for ever if it fails. Fix: check at read time.

**4. `OFFSET` for endless scroll.** Repeated posts, and each page slower than the last. Fix: a cursor with a tie-breaker.

**5. `GET /api/feed?user_id=...`** with the secret key. Change the ID and read someone else's feed. Fix: the caller's own ID, in the database.

**6. Building all of this on day one.** Fix: `simple_feed`, until a measurement says otherwise.

## Tell your AI

```text
Build the activity feed for this app on Supabase. First tell me our numbers: the most accounts anyone follows, the most followers anyone has, and how long the feed query takes now. If the slowest feed is fast enough with fan-out on read, build only that and stop.
1. Fan-out on read: for each followed account, the newest 20 posts older than the cursor, from an index on (author_id, created_at desc, id desc). Check visibility once per author, not once per post. Show me EXPLAIN ANALYZE for our heaviest follower.
2. If we need fan-out on write: a feed table of pointers (user_id, created_at, post_id, author_id), never content, partitioned by week. Creating a post saves the post and one queue job in one transaction. No trigger that copies to followers.
3. The worker copies to 1,000 followers per job in follower ID order, queues the next batch in the same transaction, and uses on conflict do nothing. Failed jobs go to a dead queue after 5 tries.
4. Accounts over a follower threshold aren't copied: mark the post "pull" when it's created and merge those at read time.
5. Paging uses a cursor of (created_at, id) across both sources, never OFFSET.
6. Blocks, private accounts, suspended accounts and deleted posts are checked when the feed is read. Cleanup jobs are only housekeeping.
7. RLS everywhere: users read only their own feed, and no browser role can insert posts, follows or feed rows directly.
8. Write SQL tests: each hiding case with the pointers left in place, a batch run twice, following someone while they post, and a stranger trying to read or write another user's feed.
```

## Check your design

- [ ] You measured fan-out on read with your heaviest follower before building anything more.
- [ ] Posting takes the same time for your biggest account as for a new one.
- [ ] The feed holds pointers, not content.
- [ ] Running a fan-out batch twice adds nothing.
- [ ] With every pointer still in place, a blocked, deleted, suspended or private author's posts are gone.
- [ ] Two posts with the same timestamp both appear, once, across a page boundary.
- [ ] A second account can't read your feed, post as you or add itself to your followers.
- [ ] Someone watches the age of the oldest fan-out job and the dead queue.
- [ ] The next weeks' partitions get created, and old ones get dropped.

## Go deeper

- [FollowFeed: LinkedIn's feed made faster and smarter](https://engineering.linkedin.com/blog/2016/03/followfeed--linkedin-s-feed-made-faster-and-smarter) (LinkedIn Engineering): why they chose fan-out on read.
- [When imperfect systems are good, actually: Bluesky's lossy timelines](https://jazco.dev/2025/02/19/imperfection/) (an engineer at Bluesky): fan-out on write, and what it does with people who follow hundreds of thousands.
- [Table partitioning](https://www.postgresql.org/docs/17/ddl-partitioning.html) (PostgreSQL 17): how partitions work, and why dropping one is fast.
