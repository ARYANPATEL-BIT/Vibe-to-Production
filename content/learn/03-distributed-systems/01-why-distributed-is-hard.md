---
title: "Why distributed is hard"
description: "What makes a normal app a distributed system (your server, database, Stripe, email and AI provider), partial failure, the fallacies of distributed computing, and why a call that times out, and may have succeeded, is the dangerous case."
level: foundation
---

## What it is

A **distributed system** is any system whose work is spread across machines that talk over a network. That's already your app: your server, your database, Stripe, your email provider and your AI provider are separate computers, run by different companies, joined by networks nobody fully controls. **Partial failure** means one part breaks while the others keep running, and the parts that still work often can't tell what happened. It's like ordering by post: when no reply comes, you can't know whether your letter was lost, the shop is slow, or the parcel is already on its way.

## Why it matters

Inside one program, a function call returns or throws. Across a network there's a third ending: you stop waiting, and you don't know what happened on the other side. Code that treats that third ending as a plain failure charges customers twice, sends the same email three times, and grants credits twice. Code that treats it as success leaves orders marked paid that were never charged.

## How it works

**Your app's network map.** Every arrow is a separate machine, reached over a network:

```text
  browser ---> your server ---> database (Supabase)
                   |----------> payments (Stripe)
                   |----------> email (Resend)
                   '----------> AI provider
```

Each arrow can be slow, fail, or end in "unknown", and each fails on its own. The charge can succeed while your database write fails, leaving a customer who paid and has no order.

**Three outcomes, not two.** Amazon's Builders' Library breaks one request and its reply into eight steps: the client sends, the network delivers, the server checks the request and changes its state, the server replies, the network carries the reply back, and the client checks it and updates itself. If anything goes wrong after the server changed its state, the client sees exactly what it would see if the request had never arrived.

```text
  Your server                          Stripe
    | --- create charge -------------> |  request arrives
    |                                  |  card charged       <- the money moved
    |   (timeout fires after 5 s)      |  reply sent ...
    x   gives up: "it failed"          |  ... and nobody is listening
```

A **timeout** tells you only that you stopped waiting. So every remote call ends in one of three ways:

- **Success:** you got an answer. Use it.
- **Failure:** you got a clear "no", like a declined card or a 400. Show it.
- **Unknown:** a timeout, a dropped connection or a crash mid-request. It may have happened.

**Unknown is the dangerous one.** You have three honest ways to handle it:

- **Repeat it safely.** Send it again with an **idempotency key**, an ID for this one operation that the other side remembers, so a repeat returns the first result instead of doing the work twice ([Idempotency keys](./02-idempotency-keys.md)).
- **Find out.** Look the object up, or wait for the provider's [webhook](../01-building-blocks/03-webhooks.md).
- **Say so.** Show "we're confirming your payment", not "payment failed": a user told it failed will pay again by hand.

Retrying without a key is safe only for requests that are harmless to repeat ([APIs and REST](../01-building-blocks/01-apis-and-rest.md)).

**The fallacies of distributed computing.** In the 1990s, L. Peter Deutsch and others at Sun Microsystems listed the false assumptions programmers make about networks; James Gosling later added the eighth:

1. The network is reliable.
2. Latency is zero.
3. Bandwidth is infinite.
4. The network is secure.
5. Topology doesn't change.
6. There is one administrator.
7. Transport cost is zero.
8. The network is homogeneous.

AI-written code makes the first two in almost every outside call: it awaits Stripe like a local function, with no timeout and no plan for "unknown". [Retries, timeouts and deadlines](./03-retries-timeouts-and-deadlines.md) covers how long to wait; this lesson is about what to do when you stop.

## Trade-offs

| When the outcome is unknown | Right for | Risk |
|---|---|---|
| Retry without a key | Reads, and writes that are harmless twice ("set status to paid") | Duplicates for anything else |
| Retry with the same idempotency key | Writes to providers that accept keys (Stripe, Resend) | Providers forget keys eventually: Stripe after at least 24 hours |
| Look it up | Providers you can search by your own ID, stored in metadata | More code, and the lookup can time out too |
| Wait for the webhook | Payments and anything the provider reports | You need a "pending" state in the UI |
| Report failure | Only when you know nothing happened | The user retries by hand: a duplicate no key can catch |

## Numbers to remember

- A remote call has three outcomes: success, failure, unknown.
- In a local test on Node 24, `fetch` with no timeout waited 307 seconds for a server that never replied before giving up.
- Stripe keeps idempotency keys for at least 24 hours; after that, the same key is a new request.

## Where it bites a vibe-coded app

The AI adds a timeout, then "handles" it by sending the charge again:

```ts
async function charge(amount: number) {
  const send = () =>
    fetch(PAYMENTS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount }),
      signal: AbortSignal.timeout(5_000),
    });
  try {
    return await send();
  } catch {
    return await send(); // "network blip, try again": the first charge may already have gone through
  }
}
```

**Local demo.** A mock payment API in Node 24 records each charge as soon as the request arrives, then replies 3 seconds later. The client times out after 1 second and retries once, as above. Real output:

```text
no key                     client saw {"error":"TimeoutError"} charges recorded: 2
new key on every attempt   client saw {"error":"TimeoutError"} charges recorded: 2
one key for both attempts  client saw {"id":1,"amount":4900}   charges recorded: 1
```

Without a key, the customer was charged twice and saw an error, so they'll likely pay a third time. A key made inside `send()` is a new key on every attempt, and charged twice too. The mock saves the charge before it pauses; a repeat that arrives while the first is still running is harder, and [Idempotency keys](./02-idempotency-keys.md) covers it.

The fix: create the key once per payment, outside the retry, and send it on every attempt:

```ts
async function charge(amount: number) {
  const key = crypto.randomUUID(); // one key for this payment, reused by every attempt
  const send = () =>
    fetch(PAYMENTS_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ amount }),
      signal: AbortSignal.timeout(5_000),
    });
  try {
    return await send();
  } catch {
    return await send(); // safe: the provider returns the first charge instead of making a new one
  }
}
```

With Stripe's SDK, pass `{ idempotencyKey }` as the request options. Better still, save the key with the order before calling, so a retry after a crash reuses it.

## Tell your AI

```text
List every call this app makes to another service: database, payments, email, SMS, AI, webhooks we send, other APIs.

For each one, tell me:
1. Does it have a timeout? How long?
2. What happens if it times out or the connection drops after the other side did the work? Could the user be charged, emailed or credited twice, or told "failed" when it worked?
3. Is it retried anywhere (our code, the SDK, the browser)? If it's a write, is the same idempotency key sent on every attempt, created once outside the retry?
4. Can we find out what happened instead: look the object up by an ID we stored, or wait for a webhook?
Show me the list before changing any code.
```

## Check your code

- [ ] Every outside call has a timeout.
- [ ] No `catch` block repeats a write unless the request carries an idempotency key.
- [ ] The key is created once per operation, outside the retry, and stored with the order before the call.
- [ ] A timed-out payment shows "confirming", not "failed", and is settled by a lookup or webhook.
- [ ] The UI blocks double submits while a request is in flight.

## Check yourself

1. Your server's call to Stripe times out. What do you know about the charge?
2. Why does creating the idempotency key inside the retry function not help?
3. Name two of the fallacies of distributed computing that a plain `await fetch(...)` assumes.

**Answers**

1. Nothing. It may have succeeded, failed, or never arrived. Retry with the same key, or look the payment up.
2. Each attempt sends a different key, so the provider sees two unrelated requests and does both.
3. "The network is reliable" (no plan for failure) and "latency is zero" (no timeout, as if the call were local).

## Go deeper

- [Challenges with distributed systems](https://builder.aws.com/content/3F08f7GPFiZMCgXD8gny6OjxR0Z/challenges-with-distributed-systems) (Amazon Builders' Library): the eight steps of a request and why "unknown" must be handled.
- [Designing robust and predictable APIs with idempotency](https://stripe.com/blog/idempotency) (Stripe): the ways a call can fail, and how keys make retries safe.
