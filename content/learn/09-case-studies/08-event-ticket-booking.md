---
title: "Event ticket booking"
description: "Designing event ticket booking: never selling more tickets than exist, holds that expire if checkout isn't finished, payment with Stripe and webhooks, queueing buyers for a big on-sale, and stopping bots."
level: builder
---

## The problem

You sell tickets to events. Most sell slowly, and a few sell out in minutes while tens of thousands of people press Buy at once. Every ticket sold must be a real place at the event, everyone who paid must get a ticket or their money back, and people who wander off at the checkout mustn't keep tickets from anyone else.

## Requirements

**Functional**

- Buy up to 4 tickets per person, with an optional choice of numbered seats.
- Tickets are held while the buyer pays. Unpaid holds go back on sale.
- Tickets have a QR code that works once at the door.
- Big sales open with a waiting room.

**Non-functional**

- Never more tickets than places, whatever happens at the same moment.
- A payment that arrives late, twice or out of order never loses money or tickets.
- A busy sale doesn't take down the rest of the site.

**Numbers to design for** (assume): 2,000 tickets for a popular show, 50,000 people waiting when it goes on sale, 2 tickets an order, and half of all holds abandoned.

## Estimates

The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md):

```text
Orders needed     2,000 tickets / 2                 = 1,000 paid orders
Holds needed      half are abandoned: 1,000 / 0.5   = 2,000 holds
People let down   50,000 - 1,000                    = 49,000 leave without a ticket

Everyone presses Buy in the first 10 seconds
                  50,000 / 10 s                     = 5,000 holds a second wanted
One event's row   about 1,000 holds a second (measured below)
                  50,000 / 1,000                    = 50 s queue inside the database

With a waiting room letting in 600 people a minute
                  600 / 60 s                        = 10 holds a second
                  1,000 holds / 600 a minute        = 1.7 minutes until every ticket is sold or held;
                                                      abandoned ones come back 35 minutes later
Asking "is it my turn?" every 10 seconds
                  50,000 / 10 s                     = 5,000 requests a second, from the CDN
```

Storage is nothing: a few thousand rows an event. The hard parts are one busy row, and money.

## API

| Call | Who may call it | What it does |
|---|---|---|
| `GET /events/<id>` | Anyone, from the CDN | The event page |
| Join the queue | Signed-in users, after a CAPTCHA | One place per person, whoever asks |
| `GET /events/<id>/now-serving` | Anyone, cached for 5 seconds | One number, the same for everyone |
| Buy tickets | Signed-in users whose turn it is | Holds tickets, redirects to Stripe |
| Cancel | The order's buyer | Expires the Stripe session, then releases the hold |
| `POST /api/webhooks/stripe` | Stripe (signature checked) | Confirms or releases the order |
| Check in | Staff of that event, checked on the server | Marks a ticket used, once |

The browser never sends a price, a user ID or a status.

## Data model

```sql
create table public.events (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  starts_at    timestamptz not null,
  on_sale_at   timestamptz not null,
  price_cents  integer not null check (price_cents > 0),
  capacity     integer not null check (capacity > 0),
  taken        integer not null default 0,  -- sold plus on hold
  max_per_user integer not null default 4,
  check (taken between 0 and capacity)      -- the database itself refuses to oversell
);

create table public.orders (
  id              uuid primary key default gen_random_uuid(),
  event_id        uuid not null references public.events (id),
  user_id         uuid not null references auth.users (id),
  quantity        integer not null check (quantity > 0),
  amount_cents    integer not null,  -- worked out here, from the event's price
  status          text not null default 'held'
                  check (status in ('held', 'paid', 'released', 'refund_due', 'refunded')),
  hold_expires_at timestamptz not null default now() + interval '35 minutes',
  created_at      timestamptz not null default now()
);
create index orders_user_idx on public.orders (user_id, event_id);
create index orders_held_idx on public.orders (event_id, hold_expires_at) where status = 'held';

create table public.tickets (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references public.orders (id),
  event_id      uuid not null references public.events (id),
  code          uuid not null unique default gen_random_uuid(),  -- what the QR code holds
  checked_in_at timestamptz
);
create index tickets_order_idx on public.tickets (order_id);

-- The waiting room: one place per person per event.
create table public.event_queues (
  event_id      uuid primary key references public.events (id) on delete cascade,
  last_position integer not null default 0,
  now_serving   integer not null default 0,
  opened        boolean not null default false
);
create table public.queue_places (
  event_id uuid not null references public.event_queues (event_id) on delete cascade,
  user_id  uuid not null references auth.users (id) on delete cascade,
  position integer,  -- empty until the draw
  primary key (event_id, user_id)
);

alter table public.events       enable row level security;
alter table public.orders       enable row level security;
alter table public.tickets      enable row level security;
alter table public.event_queues enable row level security;
alter table public.queue_places enable row level security;
revoke all on public.events, public.orders, public.tickets, public.event_queues, public.queue_places
  from anon, authenticated;

create policy "anyone sees events" on public.events for select to anon, authenticated using (true);
create policy "see your own orders" on public.orders for select to authenticated using (user_id = (select auth.uid()));
create policy "see your own tickets" on public.tickets for select to authenticated
  using (exists (select 1 from public.orders o where o.id = order_id and o.user_id = (select auth.uid())));
create policy "see your own place" on public.queue_places for select to authenticated using (user_id = (select auth.uid()));
grant select on public.events to anon, authenticated;
grant select on public.orders, public.tickets, public.queue_places to authenticated;
```

`taken` counts tickets that are sold or on hold, and the `check` makes overselling impossible even for code you haven't written yet.

## Design

```text
  before the sale            on sale
  ---------------            -------
  join_queue ----> draw ---> position 812
                             page polls now_serving (CDN, 5 s) ... 600 ... 800 ... 1,000: your turn
                                  |
  Buy --> hold_tickets: lock the event row, free expired holds, check stock, limit and turn
                                  |                         hold lasts 35 minutes
                                  v
          Stripe Checkout, card only, expires after 31 minutes
             |                                  |
             | paid                             | expired or cancelled
             v                                  v
  webhook: confirm_payment               webhook: release_order
     held      -> paid, make tickets        held -> released, tickets back on sale
     released  -> tickets left? paid        paid -> nothing
                  none left? refund_due --> worker refunds
```

The event page is static and cached, as in [Launch-day traffic spike](./02-launch-day-traffic-spike.md). Only people whose turn it is reach the database.

## Deep dives

### Holding tickets without overselling

"Read how many are left, then insert an order" is the race from [Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md). Here every function that changes the count locks the event's row first, so holds, releases and payments for one event happen one at a time:

```sql
-- Every function that changes "taken" locks the event's row first, then touches orders. Same order everywhere.
create function public.hold_tickets(p_user uuid, p_event uuid, p_quantity integer) returns public.orders
language plpgsql security definer set search_path = ''
as $$
declare
  v_event public.events;
  v_free  integer;
  v_order public.orders;
begin
  select * into v_event from public.events where id = p_event for no key update;
  if not found or now() < v_event.on_sale_at then raise exception 'not on sale'; end if;
  if exists (select 1 from public.event_queues where event_id = p_event)
     and not exists (select 1 from public.event_queues q join public.queue_places p using (event_id)
                     where q.event_id = p_event and p.user_id = p_user and p.position <= q.now_serving) then
    raise exception 'wait for your turn';
  end if;

  -- Expired holds are free tickets, whether or not a cleanup job has run.
  with gone as (
    update public.orders set status = 'released'
     where event_id = p_event and status = 'held' and hold_expires_at < now() returning quantity
  )
  select coalesce(sum(quantity), 0) into v_free from gone;

  if v_event.taken - v_free + p_quantity > v_event.capacity then raise exception 'not enough tickets'; end if;
  if p_quantity + (select coalesce(sum(quantity), 0) from public.orders
                   where event_id = p_event and user_id = p_user and status in ('held', 'paid')) > v_event.max_per_user then
    raise exception 'over the limit per person';
  end if;

  update public.events set taken = taken - v_free + p_quantity where id = p_event;
  insert into public.orders (event_id, user_id, quantity, amount_cents)
  values (p_event, p_user, p_quantity, p_quantity * v_event.price_cents) returning * into v_order;
  return v_order;
end;
$$;

-- The buyer gave up, or Stripe says the session expired. Does nothing to a paid order.
create function public.release_order(p_order uuid) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_quantity integer;
begin
  perform 1 from public.events where id = (select event_id from public.orders where id = p_order) for no key update;
  update public.orders set status = 'released' where id = p_order and status = 'held' returning quantity into v_quantity;
  if found then
    update public.events set taken = taken - v_quantity
     where id = (select event_id from public.orders where id = p_order);
  end if;
end;
$$;

-- Stripe says it's paid. Safe to call any number of times, in any order with release_order.
create function public.confirm_payment(p_order uuid, p_amount_cents integer) returns text
language plpgsql security definer set search_path = ''
as $$
declare v_order public.orders;
begin
  perform 1 from public.events where id = (select event_id from public.orders where id = p_order) for no key update;
  select * into v_order from public.orders where id = p_order for update;
  if not found or v_order.amount_cents <> p_amount_cents then raise exception 'payment does not match an order'; end if;
  if v_order.status not in ('held', 'released') then return v_order.status; end if;  -- seen before

  if v_order.status = 'released' then  -- paid too late: take the tickets again if any are left
    update public.events set taken = taken + v_order.quantity
     where id = v_order.event_id and taken + v_order.quantity <= capacity;
    if not found then
      update public.orders set status = 'refund_due' where id = p_order;  -- a worker refunds it
      return 'refund_due';
    end if;
  end if;
  update public.orders set status = 'paid' where id = p_order;
  insert into public.tickets (order_id, event_id)
  select p_order, v_order.event_id from generate_series(1, v_order.quantity);
  return 'paid';
end;
$$;

revoke execute on function public.hold_tickets(uuid, uuid, integer), public.release_order(uuid),
  public.confirm_payment(uuid, integer) from public, anon, authenticated;
grant execute on function public.hold_tickets(uuid, uuid, integer), public.release_order(uuid),
  public.confirm_payment(uuid, integer) to service_role;
```

With 20 connections making 80 attempts at 2 tickets each on an event with 100 places, exactly 100 were held. One person pressing Buy five times at once for 2 tickets got 4, the limit, and three errors.

**Expired holds free themselves.** `hold_tickets` releases them before it counts, so a cleanup job that's late or broken never hides tickets from a buyer. In the test, nobody cleaned up and the next buyer still got the tickets. Run a job every minute anyway, so the number on the page is right.

**Numbered seats** need one more table. The count still guards the total, and each seat's row can hold only one order:

```sql
create schema if not exists private;  -- not exposed through the Data API

-- For numbered seats: one row per seat, created with the event.
create table public.event_seats (
  event_id uuid not null references public.events (id) on delete cascade,
  seat     text not null,
  order_id uuid references public.orders (id),  -- empty, or an order that was released: free
  primary key (event_id, seat)
);
alter table public.event_seats enable row level security;
revoke all on public.event_seats from anon, authenticated;

-- Call it in the same transaction as hold_tickets. All the seats, or an error and none.
create function private.claim_seats(p_order uuid, p_seats text[]) returns void
language plpgsql set search_path = ''
as $$
declare v_claimed integer;
begin
  update public.event_seats s set order_id = p_order
    from public.orders o
   where o.id = p_order and s.event_id = o.event_id and s.seat = any (p_seats)
     and (s.order_id is null  -- or its last holder let it go
          or exists (select 1 from public.orders x where x.id = s.order_id and x.status not in ('held', 'paid')));
  get diagnostics v_claimed = row_count;
  if v_claimed <> (select quantity from public.orders where id = p_order) then raise exception 'seat taken'; end if;
end;
$$;
revoke execute on function private.claim_seats(uuid, text[]) from public;
```

Two buyers who wanted A1 with A2 and A2 with A3: the first got both seats, the second got "seat taken" and no hold at all.

### Payments that arrive late, twice or never

Stripe's docs say a Checkout Session's `expires_at` "must be between 30 minutes and 24 hours after the current time". So the 10-minute hold you see on big ticket sites isn't possible by setting a time alone: the customer could still pay 20 minutes after their tickets were gone. The session must end before the hold does. Here it ends after 31 minutes and the hold after 35.

```ts
// A server action. Holds the tickets, then sends the buyer to Stripe.
import { redirect } from "next/navigation";
import type Stripe from "stripe";
import { supabaseAdmin } from "@/lib/admin";
import { getUserId } from "@/lib/supabase/server";

declare const stripe: Stripe; // your server-side client

type Order = { id: string; quantity: number; amount_cents: number; hold_expires_at: string };

export async function buyTickets(eventId: string, quantity: number) {
  const userId = await getUserId();
  if (!userId) throw new Error("Sign in first");

  const { data: order, error } = await supabaseAdmin
    .rpc("hold_tickets", { p_user: userId, p_event: eventId, p_quantity: quantity }).single<Order>();
  if (error) throw new Error(error.message); // "not enough tickets", "wait for your turn"...

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    allowed_payment_method_types: ["card"], // no bank debits, which can take days to fail
    line_items: [{
      quantity: order.quantity,
      price_data: { currency: "usd", unit_amount: order.amount_cents / order.quantity, product_data: { name: "Ticket" } },
    }],
    client_reference_id: order.id,
    expires_at: Math.floor(Date.parse(order.hold_expires_at) / 1000) - 4 * 60, // 31 minutes from now: before the hold ends
    success_url: `${process.env.APP_URL}/orders/${order.id}`, // shows the order's status, changes nothing
    cancel_url: `${process.env.APP_URL}/events/${eventId}`,
  }, { idempotencyKey: order.id });
  redirect(session.url!);
}
```

Want shorter holds? Have a job expire the session through Stripe's API first, and release the tickets only when Stripe confirms it. The same goes for the Cancel button.

```ts
// In the webhook route, after the signature check.
import type Stripe from "stripe";
import { supabaseAdmin } from "@/lib/admin";

export async function handleCheckoutEvent(event: Stripe.Event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object;
      if (session.payment_status === "unpaid") return; // a delayed method: wait for the next event
      const { error } = await supabaseAdmin.rpc("confirm_payment", {
        p_order: session.client_reference_id, p_amount_cents: session.amount_total,
      });
      if (error) throw new Error(error.message); // answer 500, so Stripe tries again
      return;
    }
    case "checkout.session.expired":
    case "checkout.session.async_payment_failed": {
      const { error } = await supabaseAdmin.rpc("release_order", { p_order: event.data.object.client_reference_id });
      if (error) throw new Error(error.message);
    }
  }
}
```

Verify the signature first, as in [Payments](../../ship/07-payments.md). The rules that keep this safe:

- **Status decides, not event IDs.** Paying a paid order returns "paid" and makes no new tickets, so repeats are harmless. An "expired" event after a payment does nothing. Events can come in any order ([Webhooks](../01-building-blocks/03-webhooks.md)).
- **Late money gets an answer.** A webhook can be delayed past the hold. If tickets are left, the buyer gets them. If not, the order becomes `refund_due`, and a worker refunds it with the order ID as the idempotency key ([Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)). For numbered seats, skip that second chance and always refund late payments, because the seats may be someone else's.
- **The amount is checked.** A payment that doesn't match the order raises an error, and you hear about it.
- **Cards only.** A bank debit can take days to fail, and you can't hold a ticket that long for a sale that ends tonight.

This is a small saga: hold, pay, confirm, with release and refund as the undo steps ([Distributed transactions and sagas](../03-distributed-systems/07-distributed-transactions-and-sagas.md)).

### The on-sale: a fair queue in front of one row

Every buyer of one event waits for the same row. On Postgres 17, with 20 connections, one event's row took 910 and 1,150 holds a second in two 4-second runs. That's far more than 2,000 tickets need, and far less than 50,000 people pressing at once. They'd fill every database connection, and people buying tickets for other events would wait behind them ([Backpressure and load shedding](../02-scaling/09-backpressure-and-load-shedding.md)).

So let people in at a pace you choose:

```sql
-- Before the sale: you're in the draw. After it opens: you join the back.
create function public.join_queue(p_user uuid, p_event uuid) returns integer
language plpgsql security definer set search_path = ''
as $$
declare v_position integer;
begin
  perform 1 from public.event_queues where event_id = p_event for no key update;
  if not found then raise exception 'no queue for this event'; end if;
  insert into public.queue_places (event_id, user_id) values (p_event, p_user) on conflict do nothing;
  if found and (select opened from public.event_queues where event_id = p_event) then
    update public.event_queues set last_position = last_position + 1 where event_id = p_event returning last_position into v_position;
    update public.queue_places set position = v_position where event_id = p_event and user_id = p_user;
  end if;
  return (select position from public.queue_places where event_id = p_event and user_id = p_user);
end;
$$;

-- Run once, at on_sale_at. Everyone who came early gets a place by lot, so being first by a millisecond is worth nothing.
create function public.open_queue(p_event uuid) returns integer
language plpgsql security definer set search_path = ''
as $$
declare v_count integer;
begin
  perform 1 from public.event_queues where event_id = p_event and not opened for no key update;
  if not found then return 0; end if;
  with drawn as (select user_id, row_number() over (order by random()) as n from public.queue_places where event_id = p_event)
  update public.queue_places p set position = d.n from drawn d where p.event_id = p_event and p.user_id = d.user_id;
  get diagnostics v_count = row_count;
  update public.event_queues set opened = true, last_position = v_count where event_id = p_event;
  return v_count;
end;
$$;

-- Run every 10 seconds. Let the next people in.
create function public.serve_next(p_event uuid, p_count integer) returns integer
language sql security definer set search_path = ''
as $$
  update public.event_queues set now_serving = least(now_serving + p_count, last_position)
   where event_id = p_event and opened returning now_serving;
$$;

revoke execute on function public.join_queue(uuid, uuid), public.open_queue(uuid), public.serve_next(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.join_queue(uuid, uuid), public.open_queue(uuid), public.serve_next(uuid, integer)
  to service_role;
```

**A draw, not a race.** Everyone who joins before the sale gets a random place when it opens. Arriving a millisecond early, which only a script can do, gains nothing. People who come later join the back.

**Waiting is cheap.** Your position doesn't change, so the page only needs one number, `now_serving`, which is the same for everyone. Serve it through the CDN, cached for 5 seconds, and 50,000 people asking cost you one query every 5 seconds. `hold_tickets` checks your position again in the database, so skipping the page doesn't skip the queue. In the test, someone at position 21 was refused until 21 was served, and someone with no place was always refused.

**Tell people the truth.** When everything is sold or on hold, say so. Keep the queue moving until the last hold is paid or released, because some tickets will come back.

**Bots.** Each measure helps, and none is enough:

| Measure | Stops | Doesn't stop |
|---|---|---|
| One place per account, confirmed email | A script joining 1,000 times | Someone with 1,000 email addresses |
| CAPTCHA when joining | Cheap scripts | Paid solving services |
| The draw | Being fastest | Having more accounts |
| 4 tickets per person, checked in the database | Bulk buying on one account | Many accounts |
| Names on tickets, checked at the door | Most resale | Nothing, but queues get slower |

Link accounts by card and device after the sale, and cancel the obvious clusters before the event ([Abuse and fraud prevention](../05-security-by-design/08-abuse-and-fraud-prevention.md)).

**At the door,** the QR code holds a random code, never the ticket's number in a sequence:

```sql
-- At the door. Returns a row once per ticket, however many scanners read it.
create function public.check_in(p_event uuid, p_code uuid) returns table (ticket_id uuid)
language sql security definer set search_path = ''
as $$
  update public.tickets set checked_in_at = now()
   where code = p_code and event_id = p_event and checked_in_at is null
  returning id;
$$;
revoke execute on function public.check_in(uuid, uuid) from public, anon, authenticated;
grant execute on function public.check_in(uuid, uuid) to service_role;
```

The first scan returns a row, and the second returns nothing, even from another scanner. A screenshot works just as well as the original, so whoever arrives first gets in. Decide beforehand what scanners do without signal: an offline list can't see another door's scans.

## What a vibe-coded version gets wrong

**1. Read what's left, then insert.** Asked for a Buy button, the AI writes:

```text
const { count } = tickets sold so far
if (count >= capacity) return "Sold out"
insert into tickets ...            <- fifty people are between these two lines
create the Stripe session
```

On a busy night you sell 2,050 tickets for 2,000 places. The tickets are also inserted before payment, so everyone who closes the Stripe page keeps one for ever. Fix: hold under a lock, with an expiry that frees itself, and make tickets only after payment.

**2. The hold ends before the Stripe session does.** Someone pays for tickets you've sold to somebody else. Fix: set `expires_at` earlier than the hold, and refund what still arrives late.

**3. Tickets created on the success page.** Visit the URL, get a ticket. Fix: only the webhook confirms.

**4. A cleanup job as the only way holds end.** It stops one night, and the event looks sold out. Fix: free expired holds when someone tries to buy.

**5. No plan for the on-sale.** The whole site goes down with one event. Fix: the waiting room, and a cached page.

**6. Ticket codes that count up.** `TICKET-1042` means 1041 exists. Fix: random codes, single use.

## Tell your AI

```text
Build ticket sales with Stripe Checkout on Supabase. Show me the SQL migration and the routes before applying anything.
1. events has capacity and taken, with check (taken between 0 and capacity). taken = sold + on hold.
2. hold_tickets, in one transaction: lock the event row, release expired holds, check stock and the per-person limit, raise taken, insert an order with the amount from our own price. Every function that changes taken locks the event row first.
3. Checkout: cards only, client_reference_id = order ID, idempotency key = order ID, expires_at earlier than the hold ends (Stripe's minimum is 30 minutes). Cancelling expires the Stripe session before releasing the hold.
4. Only the webhook confirms payment. confirm_payment is safe to repeat, checks the amount, creates tickets once, and handles an order that was already released: take the tickets again if any are left, otherwise mark it for refund. release_order never touches a paid order.
5. A worker refunds orders marked refund_due, using the order ID as the idempotency key.
6. For big sales, a queue: one place per user, random positions for everyone who joined before the opening, a now_serving number cached at the CDN, and a check of the position inside hold_tickets.
7. Ticket codes are random UUIDs. Check-in is one UPDATE that matches only unused tickets for this event.
8. Write tests: 80 buyers at once for 100 tickets, one user buying 5 times at once, a payment after the hold expired with and without stock left, the same webhook twice, "expired" arriving after "paid", and two scanners reading one code.
```

## Check your design

- [ ] The database refuses `taken > capacity`, whatever the code does.
- [ ] With the cleanup job switched off, expired holds still go back on sale.
- [ ] The Stripe session ends before the hold does.
- [ ] A payment for a released hold ends in a ticket or a refund, never in silence.
- [ ] Sending the same webhook twice makes no extra tickets.
- [ ] Nothing on the success page changes an order.
- [ ] The limit per person holds when they press Buy five times at once.
- [ ] Other events keep selling while one event's queue is full.
- [ ] A ticket code works once, and you can't guess the next one.
- [ ] Someone gets an alert for `refund_due` orders older than an hour.

## Go deeper

- [Manage limited inventory with Checkout](https://docs.stripe.com/payments/checkout/managing-limited-inventory) (Stripe): expiring sessions by time or by request.
- [Fulfil orders](https://docs.stripe.com/checkout/fulfillment) (Stripe): late payments, repeated events and why the landing page isn't enough.
- [Explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html) (PostgreSQL 17): what a row lock blocks, and for how long.
