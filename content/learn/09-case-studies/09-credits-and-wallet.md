---
title: "Credits and wallet"
description: "Designing credits and a wallet: an append-only ledger instead of a balance column, atomic spends that can't go negative, idempotent top-ups from Stripe webhooks, refunds and expiry as new entries, and reconciling against the provider."
level: builder
---

## The problem

Your app sells credits: 100 for $10, and each report or image costs a few. People top up, spend, ask for refunds and get free credits that expire. Credits are money someone has already paid you, so the count must be right, and when a customer asks "where did my credits go?" you need an answer.

## Requirements

**Functional**

- Buy credits through Stripe, receive gifts that can expire, spend on actions with fixed prices.
- If the work fails, the credits come back.
- Refund unused credits. Handle chargebacks, where the bank takes the money back without asking you.
- Show each user their history.

**Non-functional**

- A spend never takes more than is there, however many requests arrive at once.
- A repeated webhook, click or retry never adds or takes credits twice.
- Every balance can be explained, line by line.
- Our books and Stripe's agree, and someone hears about it when they don't.

**Numbers to design for** (assume): 5,000 daily users, 10 spends a day each, 200 top-ups a day.

## Estimates

The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md):

```text
Spends        5,000 x 10                       = 50,000 a day
              50,000 / 86,400 s                = 0.6 a second, x 5 = 3 at peak
Storage       50,000 x 310 bytes (measured)    = 15.5 MB a day
              15.5 MB x 365                    = 5.7 GB a year
One user      10 x 365                         = 3,650 entries a year
Top-ups       200 x 30                         = 6,000 Stripe payments a month to reconcile
```

Nothing here is big. All the difficulty is in being exactly right.

## API

| Call | Who may call it | What it does |
|---|---|---|
| `rpc('my_balance')` | Any signed-in user | Their own balance |
| `select` on `ledger_entries` | Its owner, by Row Level Security | Their history |
| `POST /api/credits/checkout` `{ pack }` | Signed-in users | Creates a Stripe session. The server decides the price and credits |
| `POST /api/webhooks/stripe` | Stripe (signature checked) | Adds credits, records money that went back |
| `spend_credits`, `reverse_spend` | Your server, with the secret key | Around each paid action |
| `start_refund`, `expire_lots` | Your server, and a nightly job | Refunds and expiry |

## Data model

A **ledger** is a list of everything that happened, where nothing is ever edited. The balance isn't stored anywhere; it's the sum. [CQRS and event sourcing](../06-architecture-patterns/06-cqrs-and-event-sourcing.md) explains the idea, and shows how a stored balance drifts away from its ledger.

Credits arrive in **lots**: one purchase or one gift, with its own price and expiry. Each entry belongs to a lot, so you always know which payment a spent credit came from.

```sql
create schema if not exists private;  -- not exposed through the Data API

-- One row per user, holding nothing but the lock that makes their changes take turns.
create table public.wallets (
  user_id    uuid primary key,  -- no foreign key: the records outlive the account
  created_at timestamptz not null default now()
);

-- A lot is credits that arrived together: one purchase, or one gift. It never changes.
create table public.credit_lots (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references public.wallets (user_id),
  credits        bigint not null check (credits > 0),
  price_cents    integer not null check (price_cents >= 0),  -- 0 for a gift
  payment_intent text unique,                                -- Stripe's ID: one lot per payment
  expires_at     timestamptz not null default 'infinity',
  created_at     timestamptz not null default now(),
  check ((price_cents > 0) = (payment_intent is not null))
);
create index credit_lots_user_idx on public.credit_lots (user_id);

-- The ledger. Every change to every balance is a row here, and rows are never changed.
create table public.ledger_entries (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.wallets (user_id),
  lot_id     bigint not null references public.credit_lots (id),
  kind       text not null check (kind in ('grant', 'spend', 'spend_reversal', 'expiry', 'refund', 'chargeback')),
  amount     bigint not null check (amount <> 0),
  operation  text not null check (length(operation) between 1 and 200),  -- what caused it: the idempotency key
  detail     text,
  created_at timestamptz not null default now(),
  check ((kind in ('grant', 'spend_reversal')) = (amount > 0)),
  unique (user_id, kind, operation, lot_id)
);
create index ledger_entries_lot_idx on public.ledger_entries (lot_id) include (amount);

create function private.refuse_change() returns trigger
language plpgsql set search_path = ''
as $$
begin
  raise exception '% is append-only', tg_table_name;
end;
$$;
create trigger ledger_append_only before update or delete on public.ledger_entries
  for each row execute function private.refuse_change();
create trigger ledger_no_truncate before truncate on public.ledger_entries
  for each statement execute function private.refuse_change();
create trigger lots_append_only before update or delete on public.credit_lots
  for each row execute function private.refuse_change();

-- What each action costs. Never taken from a request.
create table public.action_costs (
  action  text primary key,
  credits bigint not null check (credits > 0)
);
insert into public.action_costs values ('report', 5), ('image', 2);

alter table public.wallets        enable row level security;
alter table public.credit_lots    enable row level security;
alter table public.ledger_entries enable row level security;
alter table public.action_costs   enable row level security;
revoke all on public.wallets, public.credit_lots, public.ledger_entries, public.action_costs from anon, authenticated;
create policy "read your own history" on public.ledger_entries
  for select to authenticated using (user_id = (select auth.uid()));
grant select on public.ledger_entries to authenticated;
```

Amounts are whole numbers of credits and cents, never decimals that round.

## Design

```text
  Stripe --webhook--> add_credits ------------.
  gift --------------> add_credits ----------. |
                                             v v
  paid action:   spend_credits  --------->  ledger_entries  (append-only)
                 do the work                 +100 grant            lot 1
                 failed? reverse_spend --->    -5 spend     job-1  lot 1
                                               +5 reversal  job-1  lot 1
  refund:        start_refund ----------->    -95 refund    r1     lot 1 --> then Stripe refund
  chargeback:    record_money_out ------->     ...
  nightly:       expire_lots ------------>     ...
                                                  |
  balance = sum of entries in lots that are still valid
  nightly: compare with Stripe's list of payments --> differences? alert
```

Each function first locks the user's row in `wallets`, so changes to one wallet happen one at a time and different users never wait for each other.

## Deep dives

### Spending: once, and never below zero

```sql
-- What's left in each lot, straight from the ledger. An expired lot counts as empty even if the expiry job is late.
create function private.lots_left(p_user uuid) returns table (lot_id bigint, credits_left bigint, expires_at timestamptz)
language sql stable set search_path = ''
as $$
  select l.id, sum(e.amount)::bigint, l.expires_at
  from public.credit_lots l join public.ledger_entries e on e.lot_id = l.id
  where l.user_id = p_user
  group by l.id, l.expires_at
  having sum(e.amount) < 0 or (sum(e.amount) > 0 and l.expires_at > now());  -- a debt never expires
$$;

create function public.my_balance() returns bigint
language sql stable security definer set search_path = ''
as $$
  select coalesce(sum(credits_left), 0)::bigint from private.lots_left((select auth.uid()));
$$;

-- Spend, once per operation. Uses the credits that expire soonest.
create function public.spend_credits(p_user uuid, p_action text, p_operation text) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_cost bigint;
  v_before text;
begin
  select credits into v_cost from public.action_costs where action = p_action;
  if not found then raise exception 'unknown action'; end if;

  perform 1 from public.wallets where user_id = p_user for no key update;  -- one change at a time per user
  select detail into v_before from public.ledger_entries
   where user_id = p_user and kind = 'spend' and operation = p_operation limit 1;
  if found then
    if v_before <> p_action then raise exception 'operation already used for something else'; end if;
    if exists (select 1 from public.ledger_entries
               where user_id = p_user and kind = 'spend_reversal' and operation = p_operation) then
      raise exception 'operation was reversed, use a new key';  -- or a retry would get the work for free
    end if;
    return 'already spent';
  end if;

  if (select coalesce(sum(credits_left), 0) from private.lots_left(p_user)) < v_cost then
    raise exception 'not enough credits';
  end if;

  insert into public.ledger_entries (user_id, lot_id, kind, amount, operation, detail)
  select p_user, lot_id, 'spend', -least(credits_left, v_cost - used_before), p_operation, p_action
  from (select lot_id, credits_left,
               coalesce(sum(credits_left) over (order by expires_at, lot_id
                        rows between unbounded preceding and 1 preceding), 0) as used_before
        from private.lots_left(p_user) where credits_left > 0) l
  where used_before < v_cost;
  return 'spent';
end;
$$;

-- The work failed: give back exactly what that spend took, to the lots it came from. Once.
create function public.reverse_spend(p_user uuid, p_operation text) returns bigint
language plpgsql security definer set search_path = ''
as $$
declare v_returned bigint;
begin
  perform 1 from public.wallets where user_id = p_user for no key update;
  with back as (
    insert into public.ledger_entries (user_id, lot_id, kind, amount, operation, detail)
    select user_id, lot_id, 'spend_reversal', -amount, operation, detail
    from public.ledger_entries where user_id = p_user and kind = 'spend' and operation = p_operation
    on conflict (user_id, kind, operation, lot_id) do nothing
    returning amount
  )
  select coalesce(sum(amount), 0) into v_returned from back;
  return v_returned;
end;
$$;

revoke execute on function private.lots_left(uuid) from public;
revoke execute on function public.my_balance() from public, anon;
grant execute on function public.my_balance() to authenticated;
revoke execute on function public.spend_credits(uuid, text, text), public.reverse_spend(uuid, text)
  from public, anon, authenticated;
grant execute on function public.spend_credits(uuid, text, text), public.reverse_spend(uuid, text) to service_role;
```

The sum and the insert happen under the lock, so two requests can't both see the last credits. It's the race from [Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md). With 50 credits and 20 simultaneous spends of 5, exactly 10 went through and 10 were refused, three times out of three.

**One operation, one spend.** `p_operation` names the work, such as the job's ID, and stays the same on every retry ([Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)). Four identical calls at once made one entry. Make the key when the user clicks, not inside the function that retries.

**Spend first, work second.** If the work fails, `reverse_spend` adds an opposite entry to the same lots, once. A reversed key can't be used again. Our first version answered "already spent" there, so retrying a failed job would have given the work away. If the cost isn't known until the end, as with AI calls, reserve the maximum and settle afterwards ([Cost control](../08-ai-systems/03-cost-control.md)).

**Is summing slow?** With 3,650 entries, a year of one user's spending, `my_balance` took about 1 ms and a spend 2 to 3 ms on Postgres 17. You don't need a stored balance to be fast. If you ever do, let the database keep it in the same transaction, and compare it with the ledger every night.

### Money in, money out

```sql
-- A paid top-up (payment_intent set) or a gift (null). Repeating it adds nothing.
create function public.add_credits(p_user uuid, p_credits bigint, p_operation text, p_price_cents integer default 0,
                                   p_payment_intent text default null, p_expires_at timestamptz default 'infinity') returns text
language plpgsql security definer set search_path = ''
as $$
declare v_lot bigint;
begin
  insert into public.wallets (user_id) values (p_user) on conflict do nothing;
  perform 1 from public.wallets where user_id = p_user for no key update;
  if exists (select 1 from public.ledger_entries where user_id = p_user and kind = 'grant' and operation = p_operation) then
    return 'already added';
  end if;
  insert into public.credit_lots (user_id, credits, price_cents, payment_intent, expires_at)
  values (p_user, p_credits, p_price_cents, p_payment_intent, p_expires_at) returning id into v_lot;
  insert into public.ledger_entries (user_id, lot_id, kind, amount, operation)
  values (p_user, v_lot, 'grant', p_credits, p_operation);
  return 'added';
end;
$$;

-- A customer asks for a refund: take the unused credits first, then refund this many cents in Stripe.
create function public.start_refund(p_payment_intent text, p_operation text) returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_lot  public.credit_lots;
  v_left bigint;
begin
  select * into v_lot from public.credit_lots where payment_intent = p_payment_intent;
  if not found then raise exception 'unknown payment'; end if;
  perform 1 from public.wallets where user_id = v_lot.user_id for no key update;
  select -amount into v_left from public.ledger_entries  -- asked before: same answer
   where user_id = v_lot.user_id and kind = 'refund' and operation = p_operation and lot_id = v_lot.id;
  if not found then
    select credits_left into v_left from private.lots_left(v_lot.user_id) where lot_id = v_lot.id and credits_left > 0;
    if not found then return 0; end if;
    insert into public.ledger_entries (user_id, lot_id, kind, amount, operation)
    values (v_lot.user_id, v_lot.id, 'refund', -v_left, p_operation);
  end if;
  return floor(v_lot.price_cents::numeric * v_left / v_lot.credits);
end;
$$;

-- Money already left without asking us: a chargeback, or a refund made in Stripe's dashboard.
-- Takes credits in proportion, even if they've been spent, so the balance can go below zero.
create function public.record_money_out(p_payment_intent text, p_kind text, p_cents integer, p_operation text) returns text
language plpgsql security definer set search_path = ''
as $$
declare v_lot public.credit_lots;
begin
  select * into v_lot from public.credit_lots where payment_intent = p_payment_intent;
  if not found then raise exception 'unknown payment'; end if;
  perform 1 from public.wallets where user_id = v_lot.user_id for no key update;
  insert into public.ledger_entries (user_id, lot_id, kind, amount, operation)
  values (v_lot.user_id, v_lot.id, p_kind, -ceil(v_lot.credits::numeric * p_cents / v_lot.price_cents), p_operation)
  on conflict (user_id, kind, operation, lot_id) do nothing;
  return case when found then 'recorded' else 'already recorded' end;
end;
$$;

-- Nightly: write down what expired, so the history explains the balance.
create function public.expire_lots() returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_user  uuid;
  v_count integer := 0;
  v_rows  integer;
begin
  for v_user in select distinct l.user_id from public.credit_lots l
                where l.expires_at <= now()
                  and (select sum(e.amount) from public.ledger_entries e where e.lot_id = l.id) > 0 loop
    perform 1 from public.wallets where user_id = v_user for no key update;
    insert into public.ledger_entries (user_id, lot_id, kind, amount, operation)
    select l.user_id, l.id, 'expiry', -sum(e.amount), 'expiry/' || l.id || '/' || current_date
    from public.credit_lots l join public.ledger_entries e on e.lot_id = l.id
    where l.user_id = v_user and l.expires_at <= now()
    group by l.id having sum(e.amount) > 0
    on conflict do nothing;
    get diagnostics v_rows = row_count;
    v_count := v_count + v_rows;
  end loop;
  return v_count;
end;
$$;

revoke execute on function public.add_credits(uuid, bigint, text, integer, text, timestamptz), public.start_refund(text, text),
  public.record_money_out(text, text, integer, text), public.expire_lots() from public, anon, authenticated;
grant execute on function public.add_credits(uuid, bigint, text, integer, text, timestamptz), public.start_refund(text, text),
  public.record_money_out(text, text, integer, text), public.expire_lots() to service_role;
```

```ts
// Two server-only helpers. "stripe" is your server-side client.
import type Stripe from "stripe";
import { supabaseAdmin } from "@/lib/admin";

// In the webhook, after the signature check. Our server set the metadata when it created the session.
export async function onCheckoutPaid(session: Stripe.Checkout.Session) {
  if (session.payment_status !== "paid" || typeof session.payment_intent !== "string") return;
  const { error } = await supabaseAdmin.rpc("add_credits", {
    p_user: session.metadata?.user_id, p_credits: Number(session.metadata?.credits),
    p_operation: `topup/${session.payment_intent}`,
    p_price_cents: session.amount_total, p_payment_intent: session.payment_intent,
  });
  if (error) throw new Error(error.message); // answer 500, so Stripe tries again
}

// Credits first, money second. If Stripe fails, call it again: same key, same amount, one refund.
export async function refundUnused(stripe: Stripe, paymentIntent: string, requestId: string) {
  const operation = `refund/${requestId}`;
  const { data, error } = await supabaseAdmin.rpc("start_refund", { p_payment_intent: paymentIntent, p_operation: operation });
  if (error) throw new Error(error.message);
  const cents = Number(data);
  if (cents === 0) return 0; // nothing unused
  await stripe.refunds.create({ payment_intent: paymentIntent, amount: cents, metadata: { operation } }, { idempotencyKey: operation });
  return cents;
}
```

**Top-ups come from the webhook,** never the success page ([Payments](../../ship/07-payments.md)). Stripe "might occasionally" send an event twice, and sometimes makes two separate events for one payment. So the key is the payment's ID, not the event's: three copies at once added credits once.

**Refunds take the credits first.** The other way round, someone could ask for a refund and spend the credits while Stripe is working. A refund of a $9.99 pack of 100 with 5 spent returned 949 cents: 999 x 95 / 100, rounded down. If the Stripe call fails, run it again with the same request ID; it asks for the same amount with the same key. Alert on refunds that stay unfinished, and on Stripe's `refund.failed` event: add the credits back with a new entry.

**Chargebacks don't ask.** On `charge.dispute.funds_withdrawn` the money is already gone, and the credits may be spent. `record_money_out` takes them anyway, so the balance can go below zero. In the test, a user with 98 credits lost 100 to a chargeback and stood at -2. They couldn't spend until they bought 100 more, which left them with 98. Spending never goes below zero; only money leaving can do that. Use the same function for refunds made by hand in Stripe's dashboard, with `refund` as the kind. For refunds your own server started, pass the `operation` from the refund's metadata, and it finds the entry that's already there.

**Expiry** has two parts. `lots_left` ignores an expired lot at once, so a late job never lets anyone spend old credits. `expire_lots` then writes the entry that explains where they went. Spends use the credits that expire soonest, so people lose as little as possible. Rules on expiring paid credits differ between countries. Ask a lawyer before you let purchased credits expire, or let people transfer or cash them out.

### Proving it

The ledger is only worth something if nobody can rewrite it. Triggers refuse every `update`, `delete` and `truncate`, so a mistake is corrected by a new entry that says so. The owner of the table can still switch triggers off, so keep that role out of your app, and keep backups.

The other side of the books is Stripe. Each night, copy the last few days of payments, refunds and disputes into `stripe_payments`, and compare:

```sql
-- Filled each night from Stripe's API, which is the other side of the books.
create table public.stripe_payments (
  payment_intent text primary key,
  paid_cents     integer not null,
  returned_cents integer not null  -- refunds plus lost or open chargebacks
);
alter table public.stripe_payments enable row level security;
revoke all on public.stripe_payments from anon, authenticated;

-- Payments where the two sides disagree. It should return nothing.
select coalesce(s.payment_intent, l.payment_intent) as payment_intent, s.paid_cents, l.price_cents, s.returned_cents,
       l.taken_back as credits_taken_back
from public.stripe_payments s
full join (
  select c.payment_intent, c.price_cents, c.credits,
         coalesce(-sum(e.amount) filter (where e.kind in ('refund', 'chargeback')), 0) as taken_back
  from public.credit_lots c join public.ledger_entries e on e.lot_id = c.id
  where c.payment_intent is not null group by c.id
) l using (payment_intent)
where s.payment_intent is null or l.payment_intent is null  -- money with no credits, or credits with no money
   or s.paid_cents <> l.price_cents
   or abs(s.returned_cents - l.taken_back * l.price_cents / l.credits) > 1;  -- a cent of rounding is fine
```

A payment with no credits means a webhook was lost, and a customer is waiting. Credits with no payment mean a bug, or a thief. In the test it found a payment we'd never credited, and a $5 refund made in Stripe that our side hadn't recorded. Stripe's API lists events "going back up to 30 days", so fix gaps within the month.

Deleting an account doesn't delete its entries: they're your financial records. They hold an ID and numbers, and no name or email ([Legal and privacy](../../ship/08-legal-and-privacy.md)).

## What a vibe-coded version gets wrong

**1. A balance column, changed in JavaScript.** Asked to "take 5 credits per report", the AI writes:

```text
read credits from profiles       -> 5
if (credits < 5) stop
do the work
write credits = 5 - 5
```

Two tabs at once both read 5, and both reports run. The balance says 0, or worse, whichever write lands last. And since users must be able to update that row, anyone can type in a million. When a customer complains, there's no history to look at. Fix: a ledger, with one database function that checks and writes under a lock.

**2. Credits added on the success page, or with `credits + 100` in the webhook.** The first can be visited twice, and the second runs twice when the event repeats. Fix: one entry per payment ID.

**3. No way back when the work fails.** Or a "refund" that adds 5 each time it's called. Fix: a reversal tied to the original spend.

**4. Refunds that leave the credits.** The customer gets their money and keeps spending. Fix: credits first, then Stripe, and a webhook for what happens in the dashboard.

**5. The price comes from the request.** `{ cost: -1000 }` adds credits. Fix: prices in a table.

**6. Nobody compares with Stripe.** A webhook endpoint fails for a weekend, and you hear it from customers. Fix: the nightly comparison.

## Tell your AI

```text
Build credits for this app on Supabase and Stripe. Show me the SQL migration before applying anything.
1. No balance column. Tables: wallets (one row per user, used as a lock), credit_lots (one per purchase or gift: credits, price in cents, Stripe payment intent, expiry), ledger_entries (append-only: lot, kind, signed integer amount, operation key), unique on user, kind, operation and lot. Triggers refuse update, delete and truncate.
2. Every function that writes locks the wallet row first. spend_credits takes an action name and an operation key, reads the cost from our table, sums what's left, uses the lots that expire first, and refuses if there isn't enough. The same key never spends twice.
3. reverse_spend gives back exactly what one operation took, once. A reversed key can't be spent again.
4. Credits are added only by the verified Stripe webhook, keyed by payment intent, with the user and credits from metadata our server set.
5. Refunds: remove unused credits first, then refund that share in Stripe with the same idempotency key. Chargebacks and dashboard refunds arrive by webhook and may take the balance below zero, which blocks spending.
6. Expired lots count as empty immediately; a nightly job writes the expiry entries.
7. A nightly job compares our purchases with Stripe's payments, refunds and disputes, and alerts on any difference.
8. Users can read only their own entries and can't write anything. Write SQL tests: 20 spends at once, the same key four times at once, the same webhook three times at once, a reversal twice, a retry after a reversal, a refund twice, a chargeback after spending, and an expired gift.
```

## Check your design

- [ ] No column holds a balance, or if one does, the database updates it and a job checks it.
- [ ] Twenty spends at once can't take more than the wallet holds.
- [ ] The same operation key, sent again, takes nothing.
- [ ] Retrying a failed and reversed job charges again.
- [ ] The same Stripe payment adds credits once, from the webhook only.
- [ ] A refund removes credits before any money moves.
- [ ] A chargeback after the credits are spent blocks further spending.
- [ ] `update` and `delete` on the ledger fail, even for your server.
- [ ] You can show a customer every line that makes up their balance.
- [ ] The nightly comparison with Stripe runs, and you've seen it find a planted mistake.

## Go deeper

- [Receive Stripe events in your webhook endpoint](https://docs.stripe.com/webhooks) (Stripe): duplicates, ordering and retries.
- [Refund and cancel payments](https://docs.stripe.com/refunds) (Stripe): partial refunds, and what happens when one fails.
- [Explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html) (PostgreSQL 17): how the wallet row makes changes take turns.
