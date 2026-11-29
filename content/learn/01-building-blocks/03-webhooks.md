---
title: "Webhooks"
description: "Receiving events from Stripe and other services safely: verifying the signature on the raw body, rejecting replays, handling duplicate and out-of-order deliveries, and responding fast."
level: builder
---

## What it is

A **webhook** is an HTTP request another service sends to your server when something happens: Stripe says "this subscription was paid", GitHub says "someone pushed code". Instead of you asking every minute, they call you. Your **webhook endpoint** is a public URL that anyone can send requests to; a **signature**, a code computed from the message and a secret only you and the provider know, proves a request really came from the provider. It's a doorbell instead of checking the porch, but anyone can ring it.

## Why it matters

Money and access run through webhooks: payments, renewals, cancellations, refunds. Each mistake costs something different:

- **No signature check:** anyone can post a fake "payment succeeded" and get your paid plan.
- **No deduplication:** providers deliver the same event more than once, so credits get added twice.
- **Assuming order:** a "cancelled" event processed before a stale "active" one leaves a cancelled customer with access.
- **Slow handlers:** the provider gives up waiting and sends the event again, bringing back the duplicates.

## How it works

```text
  Stripe                                 Your server: POST /api/webhooks/stripe
    | --- body + Stripe-Signature -----> 1. read the raw body, byte for byte
    |                                    2. check signature and timestamp ---> 400
    |                                    3. not an event you handle? ---------> 200
    |                                    4. fetch the object's current state
    |                                    5. ONE transaction: record event ID
    |                                       and write that state
    | <-- 200, or 500 "try again" ------ 6. answer
    |
    | (no 2xx? Stripe retries with growing gaps, for up to 3 days)
```

**Signatures.** The provider computes an **HMAC** (a hash keyed with your shared secret) over the exact bytes it sends, and puts the result in a header. You compute the same HMAC over the bytes you received and compare. Two details decide whether the check is real:

- **Use the raw body.** If your code parses the JSON and turns it back into a string, spacing, key order and escaped characters can change, and the bytes no longer match. Read the body as text before anything parses it: `await req.text()` in a Next.js route handler, `express.raw({ type: "application/json" })` on an Express route.
- **Compare in constant time.** A normal `===` stops at the first wrong character, so the time it takes leaks how much of a forged signature was right, and an attacker can guess it piece by piece. Use the provider's library (Stripe's `constructEvent`), or Node's `timingSafeEqual`, which throws if the lengths differ, so check lengths first.

Without a library, a GitHub-style check (Node 24, built-in `crypto`):

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

// GitHub sends "sha256=<hex HMAC of the raw body>" in X-Hub-Signature-256.
export function isValidSignature(rawBody: string, header: string | null, secret: string) {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
  const received = Buffer.from(header.slice("sha256=".length));
  return expected.length === received.length && timingSafeEqual(expected, received);
}
```

**Replays.** Someone who captures a genuine delivery, from a log or a debugging proxy, can resend it later with its signature still valid. If the provider signs a timestamp along with the body, reject anything old: Stripe's libraries refuse events more than 5 minutes old by default, and a tolerance of 0 turns that check off. Retries get a fresh timestamp and signature, so real retries still pass.

Not every provider signs a timestamp. GitHub's signature covers only the body, and its delivery ID header isn't signed, so an attacker can change it and slip past deduplication. That's one more reason for step 4: a replayed old event just makes you fetch, and write, the current state again.

**Duplicates.** Providers deliver **at least once**: unsure whether you got an event, they send it again. Record each event ID in a table with a unique key, in the *same transaction* as the change it causes, so both commit or roll back together: a repeat finds the ID and changes nothing, and a crash halfway saves neither, so the retry starts clean. With the Supabase client, the only way to run two writes in one transaction is a Postgres function called with `rpc()` ([Transactions and isolation](./08-transactions-and-isolation.md)). [Payments](../../ship/07-payments.md#4-handle-every-webhook-twice-safely) has the full function and route.

Stripe notes that it occasionally sends two *separate* events, with different IDs, for one change. So handlers set state ("status is active until 29 December") and never add to it ("+30 days"). Applying the same fact twice is harmless.

**Order.** Stripe doesn't guarantee events arrive in the order they happened, and says not to sort them by their `created` time. So on each subscription event, fetch the subscription from Stripe's API and write what it says *now*, not the event's copy. One gap remains: two events for one subscription processed at the same instant can leave the slower, slightly older write in place until the next event, or a nightly re-sync, corrects it.

**Answer fast.** Providers wait only seconds for your answer; GitHub gives you 10. Verify, record, write the state and reply. For slow work (welcome emails, provisioning, AI calls), insert a job row in the same transaction and let a background job do it, safely repeatable too. Don't reply while un-awaited work is still running: on serverless it can be cut off, and the provider won't retry an event you answered with 200.

## Trade-offs

| Decision | Simpler | Safer |
|---|---|---|
| Where the change is applied | Inline in the handler: fine when it's one quick database write | Record the event and enqueue a job: needed once the work is slow or calls other services |
| What you write | The event's own payload: no extra API call | The object fetched fresh from the provider: one more call, immune to order and replays |
| How you deduplicate | Event ID only | Event ID, plus handlers that set state, so different events for the same change are harmless too |
| Verification | Hand-rolled HMAC | The provider's library: handles timestamps, several signatures during secret rotation, and constant-time comparison |

## Numbers to remember

- Stripe retries failed live-mode deliveries for up to 3 days with exponential backoff; sandbox deliveries, 3 times over a few hours.
- Stripe's libraries reject signatures more than 5 minutes old by default.
- GitHub expects a 2xx response within 10 seconds, or counts the delivery as failed.

## Where it bites a vibe-coded app

The AI parses the body first, so the signature never matches. When you report the error, it "fixes" it by logging the failure and carrying on:

```ts
export async function POST(req: Request) {
  const body = await req.json(); // parsed: the original bytes are gone
  try {
    stripe.webhooks.constructEvent(JSON.stringify(body), signature, secret); // never matches
  } catch (err) {
    console.warn("signature check failed", err); // logged, then ignored
  }
  if (body.type === "checkout.session.completed") {
    await grantPro(body.data.object.customer_email); // trusts whatever was posted
  }
  return new Response("ok");
}
```

Now anyone can `curl` a made-up `checkout.session.completed` with their own email in it and get Pro for free.

The fix: pass `await req.text()` to `constructEvent` and return 400 when it throws, never continuing past a failed check. Then fetch the subscription from Stripe, and record the event and write the state in one Postgres function: the full handler is in [Payments](../../ship/07-payments.md#4-handle-every-webhook-twice-safely). Paid access is granted only there, never on the post-checkout success page.

## Tell your AI

```text
Find every webhook endpoint in this app (Stripe, Lemon Squeezy, Clerk, GitHub, Resend, anything). For each one, show me:
1. Whether the signature is verified on the raw request body, read as text before any JSON parsing, using the provider's official library or HMAC with timingSafeEqual and a length check.
2. That a failed verification returns 400 and stops. No logging and continuing.
3. Whether the timestamp is checked (and that tolerance isn't 0), or, if the provider doesn't sign one, how replays are handled.
4. Whether the event ID is recorded in the same database transaction as the change it causes (a Postgres function called with rpc() on Supabase), so a duplicate changes nothing and a failure saves nothing.
5. Whether handlers set state rather than add to it, and fetch the current object from the provider's API instead of trusting the event's order or payload.
6. Whether the endpoint returns 500 on any failure, so the provider retries, and does slow work in a background job instead of before replying.
7. That paid access is granted only here, never from the checkout success page.
Don't change any code yet.
```

## Check your code

- [ ] The signature is checked against the raw body with the provider's library, or HMAC plus `timingSafeEqual`.
- [ ] A failed check returns 400 and stops; there's no code path past it.
- [ ] Old timestamps are rejected, with a tolerance above 0.
- [ ] The event ID and the change it causes commit together, in one transaction.
- [ ] Handlers write current state fetched from the provider, and never increment.
- [ ] Any failure returns 500; slow work is queued, not run before replying.

## Check yourself

1. Your handler calls `req.json()` and then verifies `JSON.stringify(body)`. Why does verification fail even for genuine events?
2. Your handler adds 30 days of access on every `invoice.paid`. Stripe delivers one event twice. What happens, and what's the fix?
3. Why should a handler return 500, not 200, when its database write fails?

**Answers**

1. The signature was computed over the exact bytes Stripe sent. Parsing and re-serializing can change spacing, key order and escapes, so the bytes you hash aren't the bytes Stripe signed.
2. The customer gets 60 days. Record the event ID in the same transaction as the change so the repeat does nothing, and set the access end date from the subscription's current period instead of adding to it.
3. A 500 makes the provider retry, and because the transaction rolled back, the retry starts clean. A 200 says you're done, so the event is lost.

## Go deeper

- [Receive Stripe events in your webhook endpoint](https://docs.stripe.com/webhooks) (Stripe): signatures, retries, duplicates and event ordering.
- [Standard Webhooks specification](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md): a vendor-neutral design that signs the ID, timestamp and body together. Copy it if you ever send webhooks.
- [Validating webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) (GitHub): HMAC verification with code in several languages.
