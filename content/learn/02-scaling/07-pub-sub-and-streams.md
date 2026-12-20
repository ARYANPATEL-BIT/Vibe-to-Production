---
title: "Pub/sub and streams"
description: "Queues versus pub/sub versus logs and streams: who receives each message, what happens while a consumer is offline, retention and replay, consumer groups and ordering, with Postgres LISTEN/NOTIFY, Supabase Broadcast, Redis pub/sub and Streams, and Kafka."
level: scale
---

## What it is

Three ways to pass messages between parts of a system look alike and behave very differently. A **queue** gives each message to one worker, and keeps it until a worker finishes it ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)). **Pub/sub** (publish/subscribe) hands each message to every subscriber connected right now, and keeps nothing. A **log**, or **stream**, appends every message to a list that's kept for a set time, and each reader keeps its own place in it. A queue is the ticket rail in a kitchen, pub/sub is a radio broadcast, and a log is the newspaper archive.

## Why it matters

The difference only shows when something is offline. A pub/sub message sent while a worker restarts reaches nobody, and nothing reports it: no error, no retry, no log line. Every deploy, crash and network blip opens such a gap. The opposite mistake costs too: a queue gives each message to one consumer, so it can't tell both the email worker and the analytics job about the same order.

## How it works

```text
  Queue        producer --> [ m3 m2 m1 ] --> worker A takes m1, worker B takes m2
                            offline workers? messages wait until someone finishes them

  Pub/sub      producer --> channel --> every subscriber connected now gets a copy
                            offline subscribers? the message is gone

  Log/stream   producer --> [ m1 m2 m3 m4 m5 ... ]  kept for a set time or size
                                   ^ group "emails" has read to here
                                               ^ group "analytics" has read to here
                            offline group? it carries on from its place when it returns
```

**Who receives each message.** In a queue, one worker. In pub/sub, every current subscriber. In a log such as Redis Streams, every **consumer group**, and within a group, one member: each group sees every message, and a group's members share the work.

**Retention and replay.** A log keeps messages after they're read, so a new consumer can start from the beginning, and a fixed bug can reprocess last week. Kafka keeps events for a time set per topic; Redis Streams keep entries until you trim them.

**Ordering.** Several workers on one queue finish jobs in no fixed order. Kafka sends events with the same key to the same **partition** (one slice of a topic) and keeps each partition in order, so all of one customer's events stay in sequence. There's no order across partitions.

**The tools you'll meet:**

- **Postgres LISTEN/NOTIFY** is pub/sub inside your database. A notification is sent only when its transaction commits, and never if it rolls back. Only sessions listening at that moment receive it. Payloads must be under 8,000 bytes by default. Undelivered notifications wait in a queue of up to 8 GB, and once it's full, transactions that call `NOTIFY` fail at commit. `LISTEN` needs a direct or session-mode connection: through a transaction-mode pooler the notification can reach the wrong client ([Connection pooling](./03-connection-pooling.md)).
- **Supabase Realtime Broadcast** is pub/sub to browsers ([Real-time updates](../01-building-blocks/04-real-time.md)). It has a short replay: a client joining a private channel can fetch up to 100 recent messages (25 by default), from at most the last 72 hours. Messages sent from the database are kept for this automatically; a client's own only if it sends them with `persist`. That's a catch-up for a reconnecting screen, not a queue.
- **Redis pub/sub** is "at-most-once", in Redis's own words: a subscriber that's disconnected loses the message for good. **Redis Streams** are a log with consumer groups. An entry stays **pending** until its consumer acknowledges it with `XACK`, and `XAUTOCLAIM` lets another consumer take entries a crashed one left behind.
- **Kafka** and similar services are logs built for very high volume, for when many systems read the same events.

In tests on Postgres 17 and Redis 8:

```text
  NOTIFY while no worker was listening      the worker that listened afterwards got nothing
  NOTIFY in a transaction that rolled back  never delivered
  NOTIFY with an 8,000-byte payload         ERROR:  payload string too long
  Redis PUBLISH with the subscriber offline returned 0 receivers; nothing arrived on reconnect
  Redis XADD with the consumer offline      the entry waited; read later, it stayed pending after
                                            a "crash", another consumer claimed it, XACK cleared it
```

## Trade-offs

| Tool | Kind | Consumer offline | Replay | Use for |
|---|---|---|---|---|
| Supabase Queues (`pgmq`) | Queue | Messages wait | No | Work that must happen |
| Postgres LISTEN/NOTIFY | Pub/sub | Lost | No | A doorbell: "look at the table now" |
| Supabase Broadcast | Pub/sub | Lost, apart from a short replay | Up to 100 messages | Live screens that reload state on reconnect |
| Redis pub/sub | Pub/sub | Lost | No | Fan-out of live events across server copies |
| Redis Streams | Log | Entries wait, pending until acknowledged | Until trimmed | Work plus fan-out, if you already run Redis |
| Kafka-style log | Log | Events wait, within retention | Within retention | Many systems reading the same high-volume events |

## Numbers to remember

- `NOTIFY` payloads: under 8,000 bytes by default. Its waiting queue: 8 GB, and a full one makes `NOTIFY` fail at commit.
- Supabase Broadcast replay: 25 messages by default, 100 at most, private channels only, kept 72 hours.
- In a test, a worker that drains the queue on start-up picked up 2 jobs queued during its downtime within 30 ms of starting.

## Where it bites a vibe-coded app

"When an order comes in, tell the worker to send the receipt." The AI adds a trigger, and a worker that `LISTEN`s:

```sql
create function public.notify_new_order() returns trigger
language plpgsql
as $$
begin
  perform pg_notify('new_order', new.id::text);  -- the only record that a receipt is owed
  return new;
end;
$$;

create trigger orders_notify after insert on public.orders
  for each row execute function public.notify_new_order();
```

It works in testing. Then you deploy, the worker restarts for twenty seconds, and every order placed in that gap is announced to nobody. No error, no retry, no receipt. The same happens with Broadcast or Redis pub/sub.

The fix: anything that can't be lost goes in a queue, in the same transaction as the order ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)), or in a stream. `NOTIFY` becomes a doorbell that carries no data. In that lesson's `place_order` function, add one line after the `pgmq.send`:

```sql
  perform pgmq.send('emails', jsonb_build_object('kind', 'receipt', 'order_id', v_order_id));
  perform pg_notify('emails', '');  -- the doorbell: no data, just "look at the queue now"
```

That lesson's worker already runs every minute from Supabase Cron, and misses nothing. Only add a doorbell if a minute is too slow, with a long-running worker that also reads the queue on start, on reconnect and on a timer:

```ts
// worker.ts: a long-running process (Railway, Fly.io, a VM), with node-postgres 8.x.
// LISTEN needs a direct or session-mode connection, never the transaction pooler.
// Job and handleJob (send one email, then archive the job) are yours to write.
import { Client } from "pg";

const db = new Client({ connectionString: process.env.DIRECT_DATABASE_URL });
let draining = false;
let rangAgain = false;

// Read the queue until it's empty. The queue is the truth; the doorbell only says "look now".
async function drain(): Promise<void> {
  if (draining) {
    rangAgain = true; // one drain at a time; go round again when this one finishes
    return;
  }
  draining = true;
  try {
    do {
      rangAgain = false;
      for (;;) {
        const { rows } = await db.query<Job>("select msg_id, read_ct, message from pgmq.read('emails', 120, 10)");
        if (rows.length === 0) break;
        for (const job of rows) await handleJob(db, job); // archive on success, back off on failure
      }
    } while (rangAgain);
  } finally {
    draining = false;
  }
}

function crash(error: unknown): never {
  console.error(error);
  process.exit(1); // the host restarts the worker, and start-up drains what it missed
}

async function main() {
  db.on("error", crash); // connection lost: restart rather than sit there deaf
  db.on("notification", () => void drain().catch(crash));
  await db.connect();
  await db.query("listen emails"); // listen first, then drain, so nothing slips in between
  await drain(); // jobs that arrived while the worker was down or deploying
  setInterval(() => void drain().catch(crash), 60_000); // in case a doorbell is missed
}

main().catch(crash);
```

In a test against Supabase's Postgres 17 image with `pgmq` 1.5.1, this worker sent order 1 a quarter of a second after it was placed, and orders 2 and 3, placed while it was stopped, as soon as it started again. An order that rolled back produced no job. One assumption to check: your host must restart the worker when it exits.

## Tell your AI

```text
List every place this app sends a message from one part to another: pg_notify / NOTIFY / LISTEN, Supabase Realtime (Broadcast, Postgres Changes), Redis PUBLISH/SUBSCRIBE or Streams, webhooks to ourselves, queues (pgmq, Inngest, Trigger.dev, QStash), and Kafka or similar.
For each, tell me:
1. Whether it's a queue, pub/sub or a log, and who receives each message.
2. What happens to a message sent while the receiver is restarting, deploying or disconnected. Is it lost, and would anyone notice?
3. Whether anything that must happen (emails, payments, fulfilment, webhooks) depends on pub/sub alone.
4. For LISTEN: which connection it uses (it must be direct or session mode), and whether the worker reads the queue on start, on reconnect and on a timer.
Propose moving must-happen work to a queue written in the same transaction, with NOTIFY kept only as a doorbell.
Don't change any code yet.
```

## Check your code

- [ ] Nothing that must happen travels only by `NOTIFY`, Broadcast or Redis pub/sub.
- [ ] Must-happen work is queued in the same transaction as the data it depends on.
- [ ] Any `NOTIFY` is a doorbell with no data the receiver depends on.
- [ ] Workers read the queue on start, on reconnect and on a timer, not only when notified.
- [ ] `LISTEN` uses a direct or session-mode connection, never the transaction pooler.
- [ ] Screens that use Broadcast reload current state from the database after reconnecting.

## Check yourself

1. Your email worker and your analytics job both need to know about every new order. Why doesn't one queue work, and what does?
2. A worker misses orders only during deploys. What's the likely cause?
3. Why does the doorbell worker run `LISTEN` before its first drain, not after?

**Answers**

1. A queue gives each message to one consumer, so only one of them would see each order. Use a log with a consumer group each, or a queue per consumer, written in the order's transaction.
2. Orders travel over pub/sub, such as `NOTIFY` or Broadcast, which reaches only listeners connected at that moment. A restarting worker isn't connected, so those messages are gone.
3. A job queued after the drain but before `LISTEN` would ring no bell and wait for the timer. Listening first means every later job rings it.

## Go deeper

- [NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html) (PostgreSQL): delivery on commit, payload limits and the notification queue.
- [Redis pub/sub](https://redis.io/docs/latest/develop/pubsub/) (Redis): at-most-once delivery, and when to use Streams instead.
- [Introduction](https://kafka.apache.org/intro) (Apache Kafka): events, topics, partitions, retention and ordering in a log.
