---
title: "Event-driven architecture"
description: "Events as past-tense facts versus commands, events inside one app versus between services, choreography versus orchestration, changing event schemas without breaking consumers, duplicates and ordering, the outbox, following one request across handlers, and the Postgres trigger or database webhook that keeps re-firing itself."
level: scale
---

## What it is

An **event** is a record that something happened, named in the past tense: `order.paid`, `user.signed_up`. It's a fact, so nobody can refuse it. A **command** asks for something to happen, like `charge_card`: it has one handler, which can say no. In an **event-driven architecture**, a **producer** announces events and **consumers** react to them, instead of calling each other directly. A command is a letter to one person; an event is a notice on the board, read by whoever cares.

## Why it matters

Events let you add behaviour without touching the code that caused it: an email and an analytics row can react to `order.paid` while checkout stays the same. The price: the flow disappears from the code. Martin Fowler: "it can be hard to see such a flow as it's not explicit in any program text." Events also arrive twice, out of order, and outlive the code that wrote them. And a handler that writes to the data it listens to can trigger itself forever.

## How it works

**Events or commands.** An event that one consumer must act on for the producer's sake is what Fowler calls "a passive-aggressive command". If checkout needs the card charged, that's a saga step, not an event.

**Inside one app, or between services.** An in-memory event emitter is just function calls: if the function stops after the commit, the handler never ran and nothing remembers it should have. So even in a monolith, write the event to an **outbox** table, or a Postgres queue, in the same transaction as the change ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)). Between services, a relay then delivers it through a queue or a log ([Pub/sub and streams](../02-scaling/07-pub-sub-and-streams.md)).

```text
  one transaction                                  later, possibly twice, in any order
  +---------------------------------+
  | update orders set status='paid' |    relay     +--> fulfilment: apply if newer, else skip
  | insert into outbox (event)      | -----------> +--> email:      send with an idempotency key
  +---------------------------------+              +--> analytics:  count it
```

**Choreography or orchestration.** Services reacting to each other's events is choreography; one piece of code directing each step is orchestration ([Distributed transactions and sagas](../03-distributed-systems/07-distributed-transactions-and-sagas.md)). Use events for side effects in any order, like emails; orchestrate steps that depend on each other.

**Change schemas by adding.** Consumers you've forgotten depend on an event's shape. So add fields; never rename or remove them, or change what one means. Consumers, in Fowler's words, "only take the elements you need, ignore anything you don't." A new value counts too: a consumer that checks `status` against a fixed list breaks the day you add `refunded`. To break the shape, publish a new type, like `order.status_changed.v2`, alongside the old one until every consumer has moved.

**Duplicates and ordering.** Delivery is at least once ([Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)), and order isn't guaranteed outside one ordered partition ([Pub/sub and streams](../02-scaling/07-pub-sub-and-streams.md)). One consumer-side fix handles both: record each event's ID, give each event the version of the record it describes, apply only newer versions, and set state instead of adding to it:

```sql
create table public.fulfilment_orders (
  order_id bigint primary key,
  order_version integer not null,
  status text not null
);
create table public.processed_events (
  event_id uuid primary key,
  processed_at timestamptz not null default now()
);

-- One transaction: skip a duplicate, skip anything older than what's applied, set state.
create function public.apply_order_event(p_event_id uuid, p_order_id bigint, p_order_version integer, p_status text)
returns text
language plpgsql
set search_path = ''
as $$
begin
  insert into public.processed_events (event_id) values (p_event_id)
  on conflict (event_id) do nothing;
  if not found then
    return 'duplicate';
  end if;

  insert into public.fulfilment_orders as f (order_id, order_version, status)
  values (p_order_id, p_order_version, p_status)
  on conflict (order_id) do update
    set order_version = excluded.order_version, status = excluded.status
    where f.order_version < excluded.order_version;
  if not found then
    return 'stale';
  end if;
  return 'applied';
end;
$$;
revoke execute on function public.apply_order_event from public, anon, authenticated;
grant execute on function public.apply_order_event to service_role;
```

On Postgres 17 we delivered "paid, version 2", the same event again, "cancelled, version 3", then a late "paid, version 2" with a new ID: `applied`, `duplicate`, `applied`, `stale`. The order stayed `cancelled`.

The consumer reads the event tolerantly and calls that function (supabase-js 2, zod 4):

```ts
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { log } from "@/lib/log";

// order.status_changed. Producers may add fields, never rename or remove them.
// z.object() drops keys it doesn't know, so a producer that adds one can't break this consumer.
const OrderStatusChanged = z.object({
  id: z.uuid(), // the event's own ID: a redelivery has the same one
  type: z.literal("order.status_changed"),
  orderId: z.number().int(),
  orderVersion: z.number().int(), // the order's version after the change
  to: z.string(), // not an enum: a status added next year must not fail here
  requestId: z.string().nullish(), // the request that caused it, for following it through the logs
});

export async function onOrderStatusChanged(db: SupabaseClient, raw: unknown): Promise<string> {
  const parsed = OrderStatusChanged.safeParse(raw);
  if (!parsed.success) return "rejected"; // the worker moves it to the dead-letter queue for a person
  const event = parsed.data;

  const { data, error } = await db.rpc("apply_order_event", {
    p_event_id: event.id,
    p_order_id: event.orderId,
    p_order_version: event.orderVersion,
    p_status: event.to,
  });
  if (error) throw new Error(`apply_order_event failed: ${error.message}`); // the queue retries it
  log.info("order event", { eventId: event.id, orderId: event.orderId, requestId: event.requestId, outcome: data });
  return String(data);
}
```

**Following one request.** Put the causing request's ID in every event and log it in every handler, so one search shows a click and everything it set off, minutes later and elsewhere ([Logs, metrics and traces](../04-reliability-and-ops/06-logs-metrics-and-traces.md)). With OpenTelemetry, carry `traceparent` too.

## Trade-offs

| | Direct call | Events, choreographed | Orchestrated steps |
|---|---|---|---|
| Adding a new reaction | Change the caller | Add a consumer | Change the orchestrator |
| Seeing the whole flow | Read the function | Read every consumer | Read the orchestrator |
| A consumer is down | The caller fails | Its events wait, if delivery is durable | The step retries |
| Duplicates and order | Rare | Every consumer handles both | The orchestrator handles them |
| Best for | Steps the caller needs now | Side effects in any order | Steps that depend on each other |

## Numbers to remember

- A self-triggering update ran 692 levels deep on the official Postgres 17 image, 576 on Supabase's, before the default 2 MB `max_stack_depth` stopped it.
- pg_net, under Supabase's database webhooks: a 2,000 ms default timeout, responses kept for 6 hours, and "at most 200 requests per second".
- Retries: none documented, and pg_net tried each request once in our tests.

## Where it bites a vibe-coded app

"When an order's status changes, publish an event, and keep `updated_at` current." The AI writes one AFTER UPDATE trigger that does both:

```sql
create function public.order_changed() returns trigger
language plpgsql set search_path = '' as $$
begin
  insert into public.outbox (topic, payload)
  values ('order.status_changed', jsonb_build_object('order_id', new.id, 'status', new.status));
  update public.orders set updated_at = now() where id = new.id;  -- fires this trigger again
  return null;
end;
$$;
create trigger orders_changed after update on public.orders
  for each row execute function public.order_changed();
```

Its own `update` fires the trigger again, and again. Postgres's docs: "It is the trigger programmer's responsibility to avoid infinite recursion". On Postgres 17 (the official image), marking an order paid gave:

```text
ERROR:  stack depth limit exceeded
HINT:  Increase the configuration parameter "max_stack_depth" (currently 2048kB), after ensuring the platform's stack depth limit is adequate.
```

Everything rolled back: the order stayed `pending`, the outbox empty. Its ID sequence, which doesn't roll back, had moved 692 places.

With a **Supabase database webhook** it's worse. Webhooks are "a convenience wrapper around triggers using the pg_net extension", and "HTTP requests are not started until the transaction is committed." A handler that updates the same row commits a new transaction, which sends the next webhook: Postgres never sees a loop. On Supabase's Postgres 17 image (pg_net 0.20.4), a trigger calling `net.http_post` as a webhook does, with a handler stamping `updated_at`, made 16 calls in about 15 seconds, as fast as our slow test handler answered, until we dropped the trigger. In production, you pay for each call.

Don't count on retries: the docs don't mention them, and pg_net sent each request once. A closed port left one `Could not connect to server` row in `net._http_response`; a handler answering 500 got one call. Work that must happen goes through a queue.

**The fix: fire only on the change you care about**, and stamp the row before it's written:

```sql
create function public.touch_order() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();         -- changes the row being written: no second UPDATE
  new.version := old.version + 1;  -- the version consumers use to spot stale events
  return new;
end;
$$;
create trigger orders_touch before update on public.orders
  for each row execute function public.touch_order();

create function public.order_status_changed() returns trigger
language plpgsql set search_path = '' as $$
begin
  insert into public.outbox (topic, payload)
  values ('order.status_changed', jsonb_build_object(
    'id', gen_random_uuid(), 'type', 'order.status_changed',
    'orderId', new.id, 'orderVersion', new.version, 'from', old.status, 'to', new.status,
    -- The caller's request ID, if it ran set_config('app.request_id', ..., true). nullif, because
    -- once a session has set it, later transactions read '' instead of null.
    'requestId', nullif(current_setting('app.request_id', true), '')));
  return null;
end;
$$;
create trigger orders_status_changed after update on public.orders
  for each row when (old.status is distinct from new.status)
  execute function public.order_status_changed();
```

This needs `version integer not null default 1` on `orders`. On Postgres 17, a status change wrote one event; repeating the same status, or touching only `updated_at`, wrote none.

The other common fix, `when (pg_trigger_depth() < 1)` ("not from inside another trigger"), is worse. We tested both reasons:

- It skips real changes. When a `payments` trigger set an order to paid, the depth guard wrote **no event**; the `WHEN` version did.
- It doesn't stop the webhook loop: each handler update starts at depth 0. The loop above ran with this guard on.

One gap remains: the `WHEN` condition must be false for the trigger's own writes. A trigger that changes the column it watches can still loop.

## Tell your AI

```text
Review how this app reacts to changes. Don't change any code yet.
1. List every trigger, database webhook and event handler. For each, list the tables it writes. Flag any that writes to the table that fires it, and any webhook whose handler writes to the table the webhook watches.
2. For each AFTER trigger, propose a WHEN clause comparing OLD and NEW on the columns it cares about. Don't use pg_trigger_depth() as a guard. Move timestamp stamping into BEFORE triggers that set NEW.
3. For each event: is it written in the same transaction as the change (an outbox or pgmq), or sent after commit, where it can be lost? Does anything that must happen depend on a database webhook, which isn't retried?
4. For each consumer: does it record the event ID to skip duplicates, skip events older than the version it has, and set state rather than add to it?
5. For each event type: list its fields and every consumer. Flag consumers that would break if a field were added or a new value appeared.
6. Check every event carries the request ID that caused it, and every handler logs it.
```

## Check your code

- [ ] No trigger or webhook handler writes to its own table without a `WHEN` condition that's false for that write.
- [ ] Timestamps and versions are set in BEFORE triggers, not by a second `UPDATE`.
- [ ] Events are written in the same transaction as the change.
- [ ] Consumers skip duplicate IDs and stale versions, and ignore unknown fields and values.
- [ ] Every event carries its own ID, the record's version and the request ID.

## Check yourself

1. Is `charge_customer` an event or a command, and why does the name matter?
2. Why doesn't `pg_trigger_depth()` stop a database webhook loop?
3. A consumer receives "paid, version 2" after "cancelled, version 3". What should it do?

**Answers**

1. A command: it asks for something, has one handler and can fail. Calling it an event hides that the producer depends on it.
2. The handler's update is a new transaction, so its triggers start at depth 0. Only a condition on what changed stops it.
3. Skip it: its version is older. Applying it would revive a cancelled order.

## Go deeper

- [What do you mean by "Event-Driven"?](https://martinfowler.com/articles/201701-event-driven.html) (Martin Fowler): event notification, event-carried state transfer, event sourcing and CQRS, and their traps.
- [CREATE TRIGGER](https://www.postgresql.org/docs/17/sql-createtrigger.html) (PostgreSQL): `WHEN` conditions, `UPDATE OF`, and when each is evaluated.
- [Database Webhooks](https://supabase.com/docs/guides/database/webhooks) (Supabase): what a webhook sends, and how it's built on pg_net.
