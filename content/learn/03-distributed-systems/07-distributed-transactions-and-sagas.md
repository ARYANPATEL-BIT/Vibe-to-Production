---
title: "Distributed transactions and sagas"
description: "The dual-write problem when one action touches your database and Stripe, email or a search index, why two-phase commit doesn't work across SaaS APIs, sagas with orchestration or choreography, compensations like refunds, and the outbox pattern."
level: scale
---

## What it is

A **distributed transaction** is one action that changes several systems that don't share a database: your orders table, Stripe, your email provider, a search index. The **dual-write problem** is that you can't make those changes all-or-nothing: each system commits on its own, so a failure halfway leaves some done and some not. A **saga** is the practical answer: a sequence of steps, each committed separately, with a **compensation** for each step that can undo its effect in business terms, such as a refund. Think of booking a trip: if the hotel is full after the flight is booked, you don't un-happen the flight booking, you cancel it.

## Why it matters

Inside Postgres, a [transaction](../01-building-blocks/08-transactions-and-isolation.md) makes several changes atomic. The moment a flow also calls Stripe or sends an email, that guarantee stops at your database's edge. A failure in the middle charges customers for orders that don't exist, reserves stock nobody paid for, or emails a receipt for a payment that failed. These states don't fix themselves, and they're found by customers before you.

## How it works

**Two-phase commit (2PC)** is the classic way to commit across systems. A coordinator asks every participant to *prepare* (promise it can commit, holding its locks), then tells them all to commit. Postgres supports it with `PREPARE TRANSACTION`, but its docs say the feature "is not intended for use in applications", and recommend leaving it disabled with `max_prepared_transactions = 0`, the default. On Postgres 17 it answered `ERROR: prepared transactions are disabled`. It doesn't help with SaaS APIs anyway: Stripe and email providers don't take part in your transactions. A prepared transaction also keeps holding its locks until someone decides, so a lost coordinator blocks everyone.

**Sagas** come from a 1987 paper by Hector Garcia-Molina and Kenneth Salem. Each step T₁, T₂, … has a compensation C₁, C₂, …, and the system guarantees either all the steps run, or the steps that ran are followed by their compensations in reverse. A compensation "undoes, from a semantic point of view" the step, but "does not necessarily return the database to the state" before it. A refund is a new payment in the other direction, not an erased charge; Stripe keeps its processing fee. And some steps can't be compensated at all. The paper's own example: "to compensate for the letter, send a second letter explaining the problem."

So order steps by how hard they are to undo. Microsoft's saga guide names three kinds:

- **Compensable**: can be undone, like reserving stock (release it).
- **Pivot**: the point of no return. After it, the saga only goes forward.
- **Retryable**: after the pivot, idempotent steps retried until they succeed, like sending the receipt.

```text
  reserve stock  ->  charge card  ->  confirm order  ->  send receipt
  (release it)       (refund it)      PIVOT             retried until sent, never undone

  stock fails:   nothing else ran -> mark order failed
  charge fails:  release stock
  confirm fails: refund, then release stock (in reverse order)
```

**Orchestration or choreography.** An **orchestrator**, one piece of code, tells each step what to do and keeps the saga's state. In **choreography**, each service reacts to events from the others, with no central owner. For one app with one database, orchestrate: one worker and one table make the state visible.

**The outbox.** The saga's state and the events that trigger the next step must be saved in the same transaction as the business change, or a crash between them loses the step. Saving a job in the same transaction as the order, as [Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md) does with `pgmq`, *is* the outbox pattern. A relay or worker then delivers it, possibly more than once, which is why every step must be idempotent ([Idempotency keys](./02-idempotency-keys.md)).

## Trade-offs

| Approach | Guarantees | Cost |
|---|---|---|
| Calls in sequence in one route | Nothing: a failure halfway is permanent | Least code |
| Two-phase commit | Atomic, if every participant supports it | SaaS APIs don't; blocked locks if the coordinator dies |
| Orchestrated saga | Complete, or compensated | A state table, a worker, a compensation per step |
| Choreographed saga | The same, spread across services | No single place to see where an order is |

## Numbers to remember

- Stripe keeps its processing fees when you refund, and a refund can fail (`refund.failed`), so compensations need retries too.
- An authorized card payment must be captured before the hold expires; Stripe says that's usually 7 days for online card payments, less for some Visa payments. Authorize-then-capture lets you cancel instead of refund.
- `max_prepared_transactions` defaults to 0 in Postgres: two-phase commit is off.

## Where it bites a vibe-coded app

The AI writes checkout as one route:

```ts
export async function POST(req: Request) {
  const { productId } = (await req.json()) as { productId: number };
  const order = await createOrder(productId);       // committed
  await stripe.paymentIntents.create(chargeFor(order)); // charged
  await reserveStock(productId);                    // throws: sold out
  await sendReceipt(order.id);                      // never runs
  return Response.json(order);
}
```

When the stock step throws, the customer has been charged and nothing is reserved. If the function times out after the charge, nobody even knows.

The fix is an orchestrated saga. The order route only creates the order and its saga row, in one transaction, with a job queued. A worker moves the saga forward one step at a time:

```sql
create table public.order_sagas (
  order_id   bigint primary key,
  status     text not null default 'running'
             check (status in ('running', 'compensating', 'done', 'compensated')),
  step       text not null default 'reserve_stock'
             check (step in ('reserve_stock', 'charge', 'confirm', 'send_email', 'finished')),
  last_error text,
  attempts   integer not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.order_sagas enable row level security;  -- no policies: only the server's worker touches it

-- Move a saga on one step, only if it's still where this worker found it.
-- One statement, so two workers can't both advance the same saga.
create function public.advance_saga(p_order_id bigint, p_from text, p_to text) returns boolean
language sql
set search_path = ''
as $$
  with moved as (
    update public.order_sagas
       set step = p_to, attempts = 0, last_error = null, updated_at = now(),
           status = case when p_to = 'finished' then 'done' else status end
     where order_id = p_order_id and status = 'running' and step = p_from
    returning 1
  )
  select exists (select 1 from moved);
$$;

revoke execute on function public.advance_saga from public, anon, authenticated;
grant execute on function public.advance_saga to service_role;
```

```ts
// One step of the worker. Every outside call uses a key built from the order and the step,
// so a retry after a crash can't charge or email twice.
async function runStep(saga: Saga): Promise<void> {
  const key = (step: string) => `order-${saga.order_id}/${step}`;
  switch (saga.step) {
    case "reserve_stock": await reserveStock(saga.order_id); break; // idempotent per order
    case "charge":
      await stripe.paymentIntents.create(await chargeFor(saga.order_id), { idempotencyKey: key("charge") });
      break;
    case "confirm": await confirmOrder(saga.order_id); break;       // the pivot
    case "send_email": await sendReceipt(saga.order_id, { idempotencyKey: key("receipt") }); break;
  }
  await admin.rpc("advance_saga", { p_order_id: saga.order_id, p_from: saga.step, p_to: NEXT[saga.step] });
}
```

A permanent failure before the pivot (sold out, card declined) sets `status = 'compensating'`, and the worker runs the compensations in reverse: refund with its own key, then release the stock. A temporary failure just leaves the step to be retried. On Postgres 17, two workers calling `advance_saga` for the same step at once got `true` and `false`.

**Simulation, not real Stripe.** We modelled this saga in Node with mock Stripe and email services that deduplicate by key, and injected each fault. A "crash after" means the step's effect happened, then the worker died before saving:

```text
no failure                               done         net charge 4900  stock 4  emails 1  runs  4  OK
permanent at reserve_stock               compensated  net charge    0  stock 5  emails 0  runs  2  OK
permanent at charge                      compensated  net charge    0  stock 5  emails 0  runs  4  OK
crash_after at reserve_stock             done         net charge 4900  stock 4  emails 1  runs  5  OK
crash_after at charge                    done         net charge 4900  stock 4  emails 1  runs  5  OK
crash_after at confirm                   done         net charge 4900  stock 4  emails 1  runs  5  OK
crash_after at send_email                done         net charge 4900  stock 4  emails 1  runs  5  OK
fails after charge; refund fails 3x      compensated  net charge    0  stock 5  emails 0  runs  9  OK
```

As a control, the same crash after charging with a provider that ignores keys ended with a net charge of 9,800, and the check flagged it: the keys are what make the retries safe.

## Tell your AI

```text
Find every flow that changes our database AND calls an outside service (payments, email, SMS, search, storage, webhooks we send) in one request or job.
For each, tell me:
1. What state is left if it fails after each step, or the function times out?
2. Can each step be undone, and how (refund, release, cancel)? Which step is the point of no return?
Then propose an orchestrated saga: a state table updated with one conditional UPDATE per step, a worker that resumes from it, an idempotency key per order and step for every outside call, steps ordered so compensable ones come first and emails come last, and compensations retried until they succeed. Queue the first step in the same transaction as the order.
Don't change any code yet.
```

## Check your code

- [ ] No route calls several outside services in sequence with no saved state between them.
- [ ] Each saga's current step lives in the database, and a worker resumes it after a crash.
- [ ] Every outside call has an idempotency key per order and step.
- [ ] Every step before the pivot has a compensation, and compensations are retried.
- [ ] Emails and other unrecallable actions come after the pivot.
- [ ] The first job is queued in the same transaction as the order.

## Check yourself

1. Why can't two-phase commit include Stripe?
2. Why does the receipt email come last?
3. A refund fails with `refund.failed`. What should the saga do?

**Answers**

1. Two-phase commit needs every participant to prepare and hold its changes until told to commit. Stripe's API has no prepare step: a charge happens when you call it.
2. A sent email can't be unsent. If it came before a step that might fail, the only compensation would be a second email saying "sorry, ignore that".
3. Keep the saga in `compensating`, record the error, and retry with the same refund key; alert a person if it keeps failing, because the customer is owed money.

## Go deeper

- [Sagas](https://www.cs.cornell.edu/andru/cs711/2002fa/reading/sagas.pdf) (Garcia-Molina and Salem, 1987, PDF): the original paper, including compensations that can't truly undo.
- [Saga design pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/saga) (Microsoft): orchestration, choreography, and compensable, pivot and retryable steps.
- [Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html) (microservices.io): saving messages in the same transaction as the data.
