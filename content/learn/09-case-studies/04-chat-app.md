---
title: "Chat app"
description: "Designing a chat app with rooms: storing and paging messages, delivering them live with Supabase Realtime or WebSockets, ordering by a server sequence instead of client clocks, unread counts, and making sure only room members can read or subscribe."
level: builder
---

## The problem

A team product needs chat. People create rooms, add others, and see new messages appear without reloading. They come back after a train tunnel or a weekend and find everything they missed, in order, with the right unread count. Nobody outside a room can read it, and someone who is removed stops seeing it.

## Requirements

**Functional**

- Rooms with an owner and members. The owner adds and removes people; members can leave.
- Send text messages of up to 4,000 characters, and scroll back through the history.
- Messages appear live, with an unread count per room.
- New members see the room's full history. That's a product decision: check you want it.

Editing, files and typing indicators are left out.

**Non-functional**

- Only current members can read, send or listen live.
- Everyone sees the same order. A retry never posts twice.
- Live delivery is allowed to fail. The saved history isn't.

**Numbers to design for (assumptions):** 5,000 daily users sending 40 messages each, 8 open connections receiving each message, 1,000 connections at the busiest moment.

## Estimates

Using [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md):

```text
Messages:     5,000 users x 40                 = 200,000 a day
              200,000 / 86,400 s               = 2.3/s average, x 5 = 12/s at the busy hour

Realtime bills 1 sent + 1 per receiving client:
              200,000 x (1 + 8)                = 1.8 million a day
              x 30 days                        = 54 million a month
              54 million - 5 million included  = 49 million x $2.50 per million = $122.50 a month
Connections:  1,000 peak - 500 included        = 500, billed as one pack of 1,000 = $10 a month
Busy hour:    2.3/s x 5 x (1 + 8)              = 104 Realtime messages a second

Storage:      200,000 x 365                    = 73 million messages a year
              x 362 bytes with indexes         = 26 GB a year
Safety poll:  1,000 open chats / 60 s          = 17 small queries a second
```

The prices and included amounts are from Supabase's Pro plan in December 2026. The 362 bytes is measured: 200,000 messages of 100 characters on Postgres 17.

Writing 12 messages a second is easy for one Postgres. The cost is in delivery, and it grows with the number of people listening, not the number writing. The Free plan's 2 million Realtime messages a month would last about a day (2 / 1.8 = 1.1), and its limit of 100 a second is below the busy hour.

## API

Everything goes through the user's own session. The room ID in a request only selects a room; the database decides whether you're in it.

| Call | Who may call it | What it does |
|---|---|---|
| `rpc('create_room', { p_name })` | Any signed-in user | Creates a room with you as owner |
| `rpc('add_member', { p_room_id, p_user_id })` | The room's owner | Adds someone, with nothing unread |
| `delete` on `room_members` | The owner, or a member leaving (the owner can't leave) | Ends the membership and moves the live topic |
| `rpc('send_message', { p_room_id, p_client_id, p_body })` | Members | Saves the message, returns its number, sends it live |
| `select` on `messages` | Members | Pages back, or catches up |
| `rpc('my_rooms')` | Any signed-in user | Your rooms, unread counts and live topic numbers |
| `rpc('mark_read', { p_room_id, p_seq })` | Members | Moves your read position forward |
| Join channel `room:<id>:<epoch>` | Members | Receives live messages; can't send |

To invite people who don't have an account yet, use the invitations in [SaaS with teams and billing](./03-saas-with-teams-and-billing.md). `add_member` takes any user ID, so a product with teams must also check that both people share one.

## Data model

Membership is a join table ([Data modeling](../01-building-blocks/06-data-modeling.md)). Each message has a number, `seq`, that counts 1, 2, 3 within its room.

```sql
create schema if not exists private;  -- not exposed through the Data API

create table public.rooms (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(name) between 1 and 100),
  last_seq   bigint  not null default 0,  -- the newest message's number
  live_epoch integer not null default 1,  -- part of the live topic's name; goes up when someone leaves
  created_at timestamptz not null default now()
);

create table public.room_members (
  room_id       uuid not null references public.rooms (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  role          text not null default 'member' check (role in ('owner', 'member')),
  last_read_seq bigint not null default 0,
  joined_at     timestamptz not null default now(),
  primary key (room_id, user_id)
);
create index room_members_user_id_idx on public.room_members (user_id);

create table public.messages (
  room_id    uuid   not null references public.rooms (id) on delete cascade,
  seq        bigint not null,  -- 1, 2, 3... within the room, set by send_message
  sender_id  uuid references auth.users (id) on delete set null,
  client_id  uuid   not null,  -- made by the sender's app, one per message, reused on retry
  body       text   not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now(),
  primary key (room_id, seq),                -- also the index for paging
  unique (sender_id, room_id, client_id)     -- a retry can't post twice
);

-- Which rooms am I in? security definer, so the policies below don't loop.
create function private.my_room_ids() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select room_id from public.room_members where user_id = (select auth.uid());
$$;
create function private.my_owned_room_ids() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select room_id from public.room_members where user_id = (select auth.uid()) and role = 'owner';
$$;
create function private.my_live_topics() returns setof text
language sql stable security definer set search_path = ''
as $$
  select 'room:' || r.id || ':' || r.live_epoch
  from public.room_members m join public.rooms r on r.id = m.room_id
  where m.user_id = (select auth.uid());
$$;
revoke execute on function private.my_room_ids(), private.my_owned_room_ids(),
  private.my_live_topics() from public, anon;
grant usage on schema private to authenticated;
grant execute on function private.my_room_ids(), private.my_owned_room_ids(),
  private.my_live_topics() to authenticated;
```

Now the policies, for the tables and for live channels:

```sql
alter table public.rooms        enable row level security;  -- no policies: read through my_rooms()
alter table public.room_members enable row level security;
alter table public.messages     enable row level security;

create policy "members read messages" on public.messages
  for select to authenticated using (room_id in (select private.my_room_ids()));
create policy "members see who is in the room" on public.room_members
  for select to authenticated using (room_id in (select private.my_room_ids()));
create policy "owners remove members, members leave" on public.room_members
  for delete to authenticated
  using (role <> 'owner'
         and (user_id = (select auth.uid()) or room_id in (select private.my_owned_room_ids())));

-- Live delivery: join only the current topic of a room you're in. No insert policy,
-- so a browser can't broadcast a fake message.
create policy "members join their rooms' live topics" on realtime.messages
  for select to authenticated
  using (realtime.messages.extension = 'broadcast'
         and (select realtime.topic()) in (select private.my_live_topics()));

revoke all on public.rooms, public.room_members, public.messages from anon, authenticated;
grant select on public.messages to authenticated;
grant select (room_id, user_id, role, joined_at), delete on public.room_members to authenticated;
```

Clients never insert into `messages`. They call functions, and one of them uses `rate_limit_hit` from [Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md), so run that migration first.

```sql
create function public.create_room(p_name text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_room uuid;
begin
  if (select auth.uid()) is null then raise exception 'not signed in'; end if;
  insert into public.rooms (name) values (p_name) returning id into v_room;
  insert into public.room_members (room_id, user_id, role) values (v_room, (select auth.uid()), 'owner');
  return v_room;
end;
$$;

create function public.add_member(p_room_id uuid, p_user_id uuid) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if p_room_id not in (select private.my_owned_room_ids()) then raise exception 'room not found'; end if;
  insert into public.room_members (room_id, user_id, last_read_seq)
  select r.id, p_user_id, r.last_seq from public.rooms r where r.id = p_room_id
  on conflict (room_id, user_id) do nothing;
end;
$$;

create function public.send_message(p_room_id uuid, p_client_id uuid, p_body text) returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  v_user  uuid := (select auth.uid());
  v_msg   public.messages;
  v_epoch integer;
begin
  -- 1. Am I in the room? Locking my own row makes my retries, and my removal, wait their turn.
  perform 1 from public.room_members
   where room_id = p_room_id and user_id = v_user for no key update;
  if not found then raise exception 'room not found'; end if;

  -- 2. A retry gets the first attempt's number back.
  select * into v_msg from public.messages
   where sender_id = v_user and room_id = p_room_id and client_id = p_client_id;
  if found then
    if v_msg.body is distinct from p_body then
      raise exception 'client_id reused for a different message';
    end if;
    return v_msg.seq;
  end if;

  -- 3. Limit here, not in a route: a browser can call this function directly.
  --    The Data API turns PT429 into an HTTP 429.
  if not public.rate_limit_hit('chat:' || v_user, 20, interval '10 seconds') then
    raise sqlstate 'PT429' using message = 'too many messages, slow down';
  end if;

  -- 4. Take the next number. The room's row stays locked until this transaction commits.
  update public.rooms set last_seq = last_seq + 1
   where id = p_room_id
  returning last_seq, live_epoch into v_msg.seq, v_epoch;

  insert into public.messages (room_id, seq, sender_id, client_id, body)
  values (p_room_id, v_msg.seq, v_user, p_client_id, p_body)
  returning * into v_msg;
  update public.room_members set last_read_seq = v_msg.seq
   where room_id = p_room_id and user_id = v_user;

  -- 5. Deliver it live: sent on commit, never if this rolls back.
  perform realtime.send(
    jsonb_build_object('seq', v_msg.seq, 'sender_id', v_user, 'client_id', p_client_id,
                       'body', v_msg.body, 'created_at', v_msg.created_at),
    'message', 'room:' || p_room_id || ':' || v_epoch, true);
  return v_msg.seq;
end;
$$;

-- The room list, with unread counts. Also what an open chat polls once a minute.
create function public.my_rooms()
returns table (id uuid, name text, live_epoch integer, last_seq bigint, unread bigint)
language sql stable security definer set search_path = ''
as $$
  select r.id, r.name, r.live_epoch, r.last_seq, r.last_seq - m.last_read_seq
  from public.room_members m join public.rooms r on r.id = m.room_id
  where m.user_id = (select auth.uid());
$$;

-- Only forward, and never past the newest message.
create function public.mark_read(p_room_id uuid, p_seq bigint) returns void
language sql security definer set search_path = ''
as $$
  update public.room_members m
     set last_read_seq = greatest(m.last_read_seq, least(p_seq, r.last_seq))
    from public.rooms r
   where r.id = m.room_id and m.room_id = p_room_id and m.user_id = (select auth.uid());
$$;

-- However a membership ends, move the room to a new topic and tell the old one, without content.
create function private.move_live_topic() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare v_epoch integer;
begin
  update public.rooms set live_epoch = live_epoch + 1
   where id = old.room_id returning live_epoch into v_epoch;
  if found then
    perform realtime.send('{}'::jsonb, 'moved', 'room:' || old.room_id || ':' || (v_epoch - 1), true);
  end if;
  return null;
end;
$$;
create trigger room_members_move_topic after delete on public.room_members
  for each row execute function private.move_live_topic();

revoke execute on function private.move_live_topic() from public, anon, authenticated;
revoke execute on function public.create_room(text), public.add_member(uuid, uuid),
  public.send_message(uuid, uuid, text), public.my_rooms(), public.mark_read(uuid, bigint) from public, anon;
grant execute on function public.create_room(text), public.add_member(uuid, uuid),
  public.send_message(uuid, uuid, text), public.my_rooms(), public.mark_read(uuid, bigint) to authenticated;
```

## Design

```text
 browser A                          Postgres                             browsers in the room
 ---------                          --------                             --------------------
 send_message(room, client_id, text)
   ------------------------------> member? retry? too fast?
                                   room.last_seq + 1 --> save message
                                   realtime.send(topic, message)
   <----- seq 42 ----------------- commit
                                        |
                                        '--> Supabase Realtime --WebSocket--> seq 42
                                                                              |
                                   seq = last + 1?  show it  <----------------+
                                   a gap, a reconnect, or every 60 s?         |
   select ... where seq > last  <---------------------------------------------'
```

The table is the truth, and the live channel is a faster way to hear about it. Saving and broadcasting happen in one transaction, so a message that rolls back is never announced.

## Deep dives

### Only members read, and only members listen

Chat has two doors, and both need a lock. The first is the table: the policy on `messages` allows only rooms returned by `my_room_ids()`, the membership pattern from [Authorization models](../05-security-by-design/04-authorization-models.md). The second is the live channel: the policy on `realtime.messages` allows only topics returned by `my_live_topics()`. Make every channel private and turn off "Allow public access" ([Real-time updates](../01-building-blocks/04-real-time.md#where-it-bites-a-vibe-coded-app)).

**The two-room test.** Alice and Carol share one room; Bob owns another. On Supabase's Postgres 17 image, Bob put Alice's room ID into every call. He read 0 messages and 0 members, his delete touched 0 rows, and sending or adding himself got "room not found". Direct inserts and `truncate` were "permission denied". He could join his own topic but not Alice's, and Alice failed the same way against his room. Signed-out callers got nothing. Carol, a real member, still couldn't broadcast a fake message. These tests used stand-ins for `auth.uid()` and the `realtime` schema, with no Realtime server: we repeated the check Supabase describes, which inserts a message for the topic and tries to read it as the user.

**Removing someone who is listening.** Realtime checks access when a client joins, then remembers the answer. Supabase's docs say that if you revoke access while someone is connected, "they'll keep receiving messages until their JWT expires or a new one is sent." A JWT lasts 1 hour by default, so a removed member could read along for up to an hour.

So the topic's name includes a number, `live_epoch`. When a membership ends, by removal, leaving or a deleted account, a trigger raises it. New messages go to `room:<id>:2`, and the removed person is left on `room:<id>:1`, where nothing is sent again. The trigger's last event there, `moved`, carries no content and tells the remaining members to look up the new number and rejoin. In the test, Carol could join neither topic after her removal. What she had already loaded stays on her screen; no design can take that back.

The removal and a send can also race. `send_message` locks the sender's membership row first, so it either finishes before the removal or waits for it. With the removal held open for 2 seconds, Carol's message waited, then got "room not found", in three rounds out of three.

### One order, no gaps, no duplicates

Phone clocks disagree, so never sort by the time a client sent ([Time, clocks and ordering](../03-distributed-systems/08-time-clocks-and-ordering.md)). That lesson also shows the trap in the obvious replacement. An identity column hands out numbers at insert, but rows appear at commit, so message 2 can be visible before message 1. A client that then asks for "everything after 2" never sees 1.

Here the number comes from the room's own row. `update ... set last_seq = last_seq + 1` locks that row until commit, so the next sender in the room waits. Message 2 can't get its number until message 1 is visible. On Postgres 17, with Alice's send held open and Bob sending a second later:

```text
Alice: send_message -> 1, transaction still open
Bob:   send_message -> waiting
a reader sees nothing
Alice commits
Bob:   send_message -> 2   (2 ms later)
a reader sees 1, 2
```

There are no gaps either, because a rollback undoes the count too. That makes two things simple. A client that receives 44 after 42 knows it missed one. And unread is a subtraction, `last_seq - last_read_seq`, instead of counting rows. If you add deletion later, blank the message and keep its row, so the numbers stay whole.

The price is that sends to one room go one at a time. In one local test with 8 connections and the rate limit switched off, one room took 570 to 870 messages a second, and 8 separate rooms took 2,550 to 2,820 in total. Our busy hour is 12. Keep the transaction short: never call an AI model or send an email inside it.

**Retries.** The app makes a `client_id` once, when the user presses Send, and reuses it for every retry ([Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)). The function returns the first attempt's number. Two identical sends at the same moment also gave one message, because the lock on the sender's membership row makes the second wait and then find the first.

**Paging.** The primary key `(room_id, seq)` is also the index for both reads ([Indexes](../01-building-blocks/07-indexes.md)):

```sql
-- Opening a room, then scrolling up: the 50 messages before the oldest one on screen.
select seq, sender_id, client_id, body, created_at from public.messages
where room_id = '10000000-0000-4000-8000-000000000001' and seq < 99951
order by seq desc limit 50;

-- Catching up after a gap or a reconnect: everything after the last one on screen.
select seq, sender_id, client_id, body, created_at from public.messages
where room_id = '10000000-0000-4000-8000-000000000001' and seq > 99980
order by seq limit 200;
```

With 100,000 messages in the room, the first query took 0.3 ms and read 50 rows. `offset 50000` took 57 ms, because it scanned the table and sorted all 100,000 first. OFFSET also repeats messages when new ones arrive while you scroll.

### Live delivery that's allowed to fail

| | Broadcast from the database | Postgres Changes | Your own WebSocket server |
|---|---|---|---|
| Access check | Once per join, then remembered | Every subscriber, for every change | You write it |
| Scales with | Connections and messages | 100 subscribers means 100 checks per change | Servers you run, plus shared fan-out |
| Watch out for | Removed members keep listening: move the topic | RLS isn't applied to `DELETE` events | Reconnects, `Origin` checks, time limits on serverless |

Supabase calls Broadcast "the recommended method for scalability and security". On its smallest listed compute size, its Postgres Changes table with RLS shows 30 changes a second for 500 connected clients and 10 for 1,500. Our 12 a second to 1,000 connections is too close to that, so this design uses Broadcast. Your own WebSocket server makes sense only if you already run one ([Real-time updates](../01-building-blocks/04-real-time.md)).

Broadcast is pub/sub: a message sent while you're offline isn't waiting for you ([Pub/sub and streams](../02-scaling/07-pub-sub-and-streams.md)). `realtime.send` also catches its own errors and only logs a warning. We made it fail on purpose, and the message was saved while nobody was told. Realtime's Replay option can resend recent messages, but at most 100, from the last 72 hours. The table has them all, so the client reads the table:

```ts
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";

export type Message = { seq: number; sender_id: string | null; client_id: string; body: string; created_at: string };
type Room = { live_epoch: number; last_seq: number };

// Keeps one open room current. show() gets each message once, in order; removed() means you're out.
export function openRoom(
  supabase: SupabaseClient, roomId: string, lastSeq: number,
  show: (messages: Message[]) => void, removed: () => void,
) {
  let last = lastSeq; // the newest message already on screen
  let epoch = 0;
  let channel: RealtimeChannel | undefined;
  let running = false;
  let again = false;
  let closed = false;

  const add = (messages: Message[]) => {
    const fresh = messages.filter((m) => m.seq > last);
    if (closed || fresh.length === 0) return;
    last = fresh[fresh.length - 1].seq;
    show(fresh);
  };

  async function join(newEpoch: number) {
    epoch = newEpoch;
    if (channel) void supabase.removeChannel(channel);
    await supabase.realtime.setAuth(); // private channels need the user's token
    channel = supabase
      .channel(`room:${roomId}:${epoch}`, { config: { private: true } })
      .on("broadcast", { event: "message" }, ({ payload }) => {
        const message = payload as Message;
        if (message.seq === last + 1) add([message]);
        else if (message.seq > last) void sync(); // a number is missing: read the table
      })
      .on("broadcast", { event: "moved" }, () => void sync())
      .subscribe(() => void sync()); // after every join and rejoin, not only the first
  }

  // One at a time. The table is the truth; live messages only make it faster.
  async function sync() {
    if (closed) return;
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const { data: room, error } = await supabase.rpc("my_rooms").eq("id", roomId).maybeSingle<Room>();
        if (closed || error) return; // the timer tries again
        if (!room) { close(); removed(); return; }
        if (room.live_epoch !== epoch) await join(room.live_epoch);
        if (room.last_seq > last) {
          const page = await supabase.from("messages").select("seq, sender_id, client_id, body, created_at")
            .eq("room_id", roomId).gt("seq", last).order("seq").limit(200);
          if (page.error) return;
          add(page.data);
          if (page.data.length === 200) again = true;
        }
      } while (again && !closed);
    } finally {
      running = false;
    }
  }

  function close() {
    closed = true;
    clearInterval(timer);
    if (channel) void supabase.removeChannel(channel);
  }

  const timer = setInterval(() => void sync(), 60_000); // catches a lost last message or a lost "moved"
  void sync();
  return close;
}
```

It subscribes first and reads afterwards, so nothing slips in between. We ran it in Node.js 24 against a fake client: 450 saved messages plus 20 arriving during the catch-up, two dropped broadcasts, a moved topic and a removal. Every message was shown once, in order. The once-a-minute check matters because a lost last message leaves no gap to notice.

## What a vibe-coded version gets wrong

**1. Any signed-in user can read any room.** Asked for chat that "only works when you're logged in", the AI checks exactly that:

```text
create policy "signed-in users read messages" on messages for select to authenticated using (true);

GET /api/rooms/<any room id>/messages   ->   signed in? here are the messages
```

Change the room ID and you're reading someone else's conversation. The screen hides it, because it only lists your own rooms. We added that policy to the design above, and Dan, who is in no room, could read all 20 messages in the database. The live channel gets the same mistake: `using (true)` on `realtime.messages` appears in Supabase's own starter examples, and it let Dan join any topic. Random room IDs don't fix it, because IDs leak. Fix: membership in both policies, and a test with two users in two rooms.

**2. Live only, never caught up.** Messages are appended as they arrive and nothing is fetched after a reconnect, so a closed laptop leaves a silent hole. Fix: number every message, and read the table on a gap, on every join and on a timer.

**3. Sorted by the phone's clock,** or caught up with "IDs greater than my last one". Fix: the per-room number.

**4. A retry posts twice.** The send succeeded but the reply was lost, so the app sends again. Fix: one `client_id` per message and a unique constraint.

**5. Browsers broadcast to each other.** It's fast, but the sender's name is whatever the browser claims, and nothing is saved. Fix: no insert policy on `realtime.messages`; only `send_message` broadcasts. If you add typing indicators, put them on a separate topic and treat them as untrusted.

**6. Removed members keep listening.** Fix: move the topic when a membership ends.

## Tell your AI

```text
Build room-based chat on Supabase. Show me the SQL migration and the client code before applying anything.
1. Tables: rooms (last_seq, live_epoch), room_members (room_id, user_id, role, last_read_seq), messages (primary key room_id + seq, unique sender_id + room_id + client_id). RLS on all of them. Revoke all from anon and authenticated, then grant only what policies cover.
2. Reading a message requires a room_members row for auth.uid(). Never accept "signed in" as enough, and never trust the room ID in the request.
3. Clients can't insert messages. send_message(room, client_id, body) is security definer with search_path = '', and in one transaction: locks my membership row, returns the existing seq if this client_id was already used, applies a rate limit, increments rooms.last_seq, inserts, and calls realtime.send on a private topic.
4. The topic is room:<id>:<live_epoch>. The select policy on realtime.messages allows only current topics of rooms I'm in. No insert policy. When a membership row is deleted, a trigger increments live_epoch and sends an empty "moved" event on the old topic.
5. The client orders by seq only. It reads messages with seq > last after every join, when a number is missing, and every 60 seconds. It pages back with seq < oldest, never OFFSET.
6. Unread = last_seq - last_read_seq. last_read_seq only moves forward.
7. Write a SQL test with two users in two rooms trying every read, send, join and delete on each other's room, plus a removed member, two sends at once, and the same client_id sent twice at once.
Tell me to turn off "Allow public access" in Realtime Settings.
```

## Check your design

- [ ] Changing the room ID in any request, or in a channel name, gets nothing.
- [ ] The policies on `messages` and on `realtime.messages` both check room membership, and neither says `using (true)`.
- [ ] Channels are private, "Allow public access" is off, and browsers can't broadcast messages.
- [ ] A removed member receives no new messages, even on a connection that was already open.
- [ ] Order comes from a per-room number assigned under a lock, never from a client's clock.
- [ ] Sending the same `client_id` twice, even at once, gives one message.
- [ ] The client reads the table after every join, on a gap and on a timer.
- [ ] Paging uses `seq < oldest`, with an index on `(room_id, seq)`.
- [ ] You've worked out the monthly Realtime bill for your own room sizes.

## Go deeper

- [Realtime Authorization](https://supabase.com/docs/guides/realtime/authorization) (Supabase): policies on `realtime.messages`, and when access is checked again.
- [Broadcast](https://supabase.com/docs/guides/realtime/broadcast) (Supabase): sending from the database, private topics and Replay.
- [Explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html) (PostgreSQL 17): what each row lock blocks, and how long it's held.
