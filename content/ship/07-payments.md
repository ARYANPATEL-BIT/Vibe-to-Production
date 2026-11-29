---
title: "Payments"
description: "Hosted checkout, server-side prices, verified idempotent webhooks and the full subscription lifecycle."
---

Money bugs are the most expensive bugs: you either give away your product, charge someone twice, or lose a chargeback dispute. The rules are few and strict.

## Pick a provider that does the hard parts

| Option | Good for | Note |
|---|---|---|
| **Merchant of Record** (Lemon Squeezy, Paddle, Polar) | Solo founders selling software globally | They are legally the seller: they collect and pay sales tax/VAT/GST worldwide and handle invoices. Higher fee, far less admin |
| **Stripe** | Most SaaS, maximum flexibility | You handle tax registration yourself (Stripe Tax helps). Availability for new accounts varies by country |
| **Razorpay** | Selling mainly in India (UPI, Indian cards, netbanking) | Strong local payment methods |

Whatever you pick: **use their hosted checkout page** (Stripe Checkout, Razorpay Checkout, Lemon Squeezy checkout). Card numbers then never touch your servers, which keeps you out of most PCI compliance work.

## The five rules

### 1. Never trust prices from the browser

The browser sends "I want the Pro plan". The server decides what Pro costs, using price IDs stored on the server. If your checkout endpoint accepts an `amount` from the client, anyone can buy your product for ₹1.

### 2. The webhook is the source of truth, not the redirect

After paying, the customer is redirected to your "success" page. **Do not grant access on that page.** Users can visit it without paying, close the tab before it loads, or have their payment fail after the redirect.

Grant access only when the provider's **webhook** (a server-to-server message) tells you the payment succeeded.

### 3. Verify every webhook signature

Your webhook URL is public. Anyone can send it a fake "payment succeeded" message. Every provider signs webhooks; verify the signature with your webhook secret before doing anything. Most frameworks need the **raw** request body for this, before any JSON parsing.

### 4. Handle every webhook twice safely

Providers retry, may deliver the same event more than once, and don't promise any order. Three habits make that harmless:

- **Record the event and apply it in one transaction.** A Postgres function, called with `rpc()`, records the event ID and writes the change together. If the ID is already there, it's a duplicate: nothing changes and you return 200. If anything fails, both roll back and you return 500, so the provider's retry starts clean.
- **Set state, never add to it.** Write "status is active until 29 December", never "add 30 days". Stripe occasionally sends two separate events, with different IDs, for one change, so deduplicating by ID alone isn't enough.
- **Fetch the current state.** A "cancelled" event can arrive before an older "updated" one. On every subscription event, fetch the subscription from the provider's API and write what it says now, instead of trusting the event's order or payload.

The tables and the function, as a migration:

```sql
-- Event IDs already applied. Only the webhook handler, using the secret key, touches it.
create table public.processed_webhook_events (
  event_id text primary key,
  processed_at timestamptz not null default now()
);
alter table public.processed_webhook_events enable row level security;
revoke all on public.processed_webhook_events from anon, authenticated;

-- Who has what. Users can read their own rows; only the webhook handler writes.
create table public.subscriptions (
  stripe_subscription_id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  status text not null,
  current_period_end timestamptz not null,
  updated_at timestamptz not null default now()
);
create index on public.subscriptions (user_id);
alter table public.subscriptions enable row level security;
create policy "users read own subscriptions" on public.subscriptions
  for select to authenticated using ((select auth.uid()) = user_id);
revoke all on public.subscriptions from anon, authenticated;
grant select on public.subscriptions to authenticated;

-- Records the event and applies it in one transaction: both happen, or neither does.
create function public.apply_subscription_event(
  p_event_id text,
  p_subscription_id text,
  p_user_id uuid,
  p_status text,
  p_current_period_end timestamptz
) returns text
language plpgsql
set search_path = ''
as $$
begin
  insert into public.processed_webhook_events (event_id)
  values (p_event_id)
  on conflict (event_id) do nothing;

  if not found then
    return 'duplicate'; -- already applied: change nothing
  end if;

  -- Set the state the provider reports now. Never add to it.
  insert into public.subscriptions (stripe_subscription_id, user_id, status, current_period_end)
  values (p_subscription_id, p_user_id, p_status, p_current_period_end)
  on conflict (stripe_subscription_id) do update
    set status = excluded.status,
        current_period_end = excluded.current_period_end,
        updated_at = now();

  return 'applied';
end;
$$;

-- Only the server's secret key may call it.
revoke execute on function public.apply_subscription_event from public, anon, authenticated;
grant execute on function public.apply_subscription_event to service_role;
```

The route handler (Next.js 16, stripe-node on API version `2025-03-31.basil` or later, where the billing period lives on each subscription item). When your server creates the Checkout Session, it sets `subscription_data: { metadata: { user_id } }`, so every subscription carries the ID of the user who bought it.

```ts
export async function POST(req: Request) {
  const body = await req.text(); // raw body: required for the signature check
  const signature = req.headers.get("stripe-signature") ?? "";

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, signature, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch {
    return new Response("Invalid signature", { status: 400 });
  }

  const subscriptionId = subscriptionIdFor(event);
  if (!subscriptionId) return new Response("Ignored", { status: 200 });

  // Don't trust the event's order or its copy of the data: read the subscription as it is now.
  // If this call throws, the route returns 500 and Stripe retries.
  const sub = await stripe.subscriptions.retrieve(subscriptionId);

  const { data, error } = await admin.rpc("apply_subscription_event", {
    p_event_id: event.id,
    p_subscription_id: sub.id,
    p_user_id: sub.metadata.user_id,
    p_status: sub.status,
    p_current_period_end: new Date(sub.items.data[0].current_period_end * 1000).toISOString(),
  });

  if (error) {
    // The transaction rolled back, so nothing was saved and the retry starts clean.
    console.error("webhook failed", { eventId: event.id, code: error.code });
    return new Response("Failed", { status: 500 });
  }
  return new Response(data, { status: 200 }); // "applied" or "duplicate"
}

function subscriptionIdFor(event: Stripe.Event): string | null {
  switch (event.type) {
    case "checkout.session.completed": {
      const sub = event.data.object.subscription;
      return typeof sub === "string" ? sub : null; // null for one-time payments
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return event.data.object.id;
    default:
      return null;
  }
}
```

`admin` here is a server-only client using your secret key. This is one of the few places that key belongs, because webhooks aren't requests from a user. The function is callable only with that key, and a paid feature checks for a `subscriptions` row with status `active` or `trialing` and a `current_period_end` in the future.

If an event should also trigger slow work, like a welcome email, have the same function insert a job row and let a background job send it, so the handler still answers quickly. [Webhooks](../learn/01-building-blocks/03-webhooks.md) explains why each step is there.

### 5. Store entitlements in your database, written only by the server

A `subscriptions` (or `plans`) table that says who has what, until when. Users can read their own row; **only your webhook handler can write it** (no insert/update policy for users). Every paid feature checks this table on the server.

## The subscription lifecycle

"Payment succeeded" is one event of many. Handle at least:

- Checkout completed → grant access
- Renewal succeeded → extend access
- Payment failed → warn the user; most providers retry for a while, then cancel
- Subscription cancelled / expired → remove access at period end
- Refund issued → decide: remove access?
- Dispute/chargeback opened → you'll need evidence: logs of the customer using the product help

Give users a self-serve way to cancel and update their card (Stripe Customer Portal, Lemon Squeezy's portal). Hard-to-cancel subscriptions cause chargebacks, and in several countries they're illegal.

## Testing

- Build and test everything in the provider's **test mode** with their test cards.
- Use the provider's CLI or dashboard to send test webhooks to your local machine (e.g. `stripe listen --forward-to localhost:3000/api/webhooks/stripe`).
- Test the unhappy paths: declined card, failed renewal, cancellation, duplicate webhook, webhook with a bad signature.
- Before launch, do one real purchase with your own card in live mode, then refund it.

## Done when

- [ ] Hosted checkout; no card data touches your servers
- [ ] Prices and plans are decided server-side from fixed IDs
- [ ] Access is granted only by verified webhooks, never by the success page
- [ ] Each webhook's event ID is recorded in the same transaction as its change (one Postgres function), so a duplicate changes nothing and a failure saves nothing; handlers set state fetched from the provider, never increment
- [ ] Entitlements table is writable only by the server
- [ ] Failed payment, cancellation, refund and dispute paths are handled
- [ ] Users can cancel and update payment details themselves
- [ ] Tested in test mode, including unhappy paths; one real live purchase + refund done
