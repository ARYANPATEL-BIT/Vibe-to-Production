---
title: "Quorums, consensus and locks"
description: "Majority quorums and why R + W > N alone isn't strong consistency, Raft in plain words (leader, terms, majority, log), why clusters have 3 or 5 nodes, split brain, and distributed locks: why a lock with an expiry needs a fencing token, the Redlock debate, and letting the database enforce it."
level: deep
---

## What it is

A **quorum** is the number of copies that must answer before an operation counts: usually a majority. **Consensus** is getting several servers to agree on one value, or one order of changes, even when some fail. A **distributed lock** is a flag in a shared store that says "only one worker may do this right now". A jury is the analogy: a verdict needs enough jurors to agree, and two halves of a jury can't each deliver a verdict.

## Why it matters

Managed services hide these mechanisms, but you choose them when you pick a setting or write "only one worker should run this". The common mistake is a lock with an expiry guarding something that must happen once, like a payout. It works in testing and fails the first time a worker pauses.

## How it works

**Quorums.** With N copies, a write waits for W of them and a read asks R of them. If R + W > N, every read overlaps at least one copy that has the latest write. Overlap alone isn't strong consistency. Daniel Abadi says plainly that a quorum protocol "is not sufficient". Attiya, Bar-Noy and Dolev showed what it takes. Every value carries the writer's timestamp, and a write waits for a majority. A read takes the newest value from a majority, then *writes it back* to a majority before returning. Without the write-back, one reader can see the new value and a later reader the old one.

**Raft in plain words.** Raft, from Diego Ongaro and John Ousterhout, keeps a replicated log in the same order on every server; its paper notes companies deploying Raft-based systems:

```text
  Term 4: S1 is leader
  client -> S1: "set x = 3"
  S1 appends it to its log, sends it to S2..S5
  S2 and S3 confirm -> 3 of 5 have it -> committed -> applied, answer the client
  S1 goes silent -> S4 times out, starts term 5, asks for votes
  S4 gets 3 votes (only from servers whose log isn't newer than its own) -> leader for term 5
```

- **One leader** takes all writes and copies its log to the followers.
- **Terms** number each leadership. A server that sees a higher term steps down, which retires stale leaders.
- **A majority commits.** An entry counts once a majority stores it; a candidate needs a majority of votes, so there's at most one leader per term.
- **Reads need care too.** For linearizable reads without writing to the log, the paper has a new leader commit a no-op entry, and check with a majority that it's still leader before answering.

**Why 3 or 5.** A majority of N is ⌊N/2⌋+1. Three nodes need 2, so they survive one failure. Four need 3: still one failure, at more cost. Five need 3 and survive two, which is why the Raft paper calls five "a typical number". Even sizes add a node without adding tolerance.

**Split brain** is two sides of a partition both acting as leader, both accepting writes. Majorities prevent it: only one side can hold a majority.

**Distributed locks.** The usual Redis lock is `SET lock:payouts <random value> NX PX 10000`: set it only if nobody holds it, and expire it after 10 seconds so a crashed holder can't block everyone. The expiry is the problem. The holder can pause for longer than that: a garbage-collection pause, or a network delay (Kleppmann cites packets delayed for about 90 seconds at GitHub). Then the lock expires, a second worker takes it, and the first wakes up still believing it holds the lock.

```text
  A: takes lock (token 33) -- pauses ................................ wakes, writes with 33 -> REJECTED
  B:                              lock expired, takes it (token 34), writes with 34 -> accepted
  storage remembers the highest token it has seen: 34
```

The fix Martin Kleppmann describes is a **fencing token**: a number that grows with every lock grant, sent with every write. The place being written rejects any token lower than one it has already seen. His article argues Redlock, Redis's multi-server lock, provides no such token and relies on timing assumptions. Salvatore Sanfilippo (antirez), who wrote Redis, replied: a unique random value, checked with a check-and-set where you write, does the same job as an increasing token; and *any* lock with an expiry has the pause problem, not just Redlock. He agreed Redis should use a monotonic clock. Read both. Redis's own lock page now says "You should implement fencing tokens."

For apps, both sides land in the same place: **the thing being written must enforce correctness itself.** A lock with an expiry is fine for efficiency, not for correctness.

## Trade-offs

| Guard | Safe if the holder pauses? | Cost |
|---|---|---|
| Redis lock with expiry | No | One key; good for "don't do this work twice" |
| Fencing token checked at the write | Yes, for writes to that store | A counter, and a check in every write |
| Unique constraint | Yes | Needs a natural key, like the invoice ID |
| `pg_try_advisory_xact_lock` | Yes, for that transaction | Held only until commit; transaction-scoped |
| Raft-based store (etcd, ZooKeeper) | With fencing | Another service to run |

## Numbers to remember

- Majority of N: ⌊N/2⌋+1. Tolerates ⌊(N−1)/2⌋ failures: 3 → 1, 5 → 2.
- R + W > N gives overlap, not linearizability.
- Raft suggests election timeouts of 150–300 ms.

## Where it bites a vibe-coded app

Asked to stop the nightly payout job running twice, the AI wraps it in a Redis lock (node-redis 6):

```ts
const ok = await redis.set("lock:payouts", workerId, { NX: true, PX: 10_000 });
if (ok === "OK") {
  await payOutstandingInvoices(); // takes longer than 10 s one night, or the worker pauses
  await redis.del("lock:payouts"); // may delete the next worker's lock, too
}
```

**Local demo** (Redis 8.12 in Docker, Postgres 17): worker A takes a 1-second lock, then pauses 1.5 seconds; worker B starts 1.2 seconds in. Real output:

```text
worker A: got the lock (token 1)
worker B: got the lock (token 2)
worker B: paid invoice 42
worker A: paid invoice 42
```

Invoice 42 was paid twice.

The fixes, best first. **Let the database enforce it.** One payout per invoice, whoever runs:

```sql
create table public.payouts (
  invoice_id bigint primary key,  -- a second payout for the same invoice is refused
  amount_cents integer not null check (amount_cents > 0),
  paid_at timestamptz not null default now()
);
```

Pay with the invoice ID as the provider's idempotency key ([Idempotency keys](./02-idempotency-keys.md)). In a test, two sessions inserting invoice 42 at once left one row; the second got `duplicate key`.

For "only one run at a time", take a transaction-scoped advisory lock:

```sql
begin;
select pg_try_advisory_xact_lock(hashtext('nightly-payouts'));  -- false: another run holds it, so stop
-- ... the job's database work ...
commit;  -- the lock is released here, even if the worker crashes
```

Two sessions at once: one got `true`, the other `false`. Use the `_xact_` form: a session lock behind a transaction-mode pooler can be "held" by several clients at once ([Connection pooling](../02-scaling/03-connection-pooling.md)). It only covers that transaction, so outside calls inside it hold a connection the whole time.

**Or use a fencing token.** Take the lock and the token in one step, so a pause can't reorder them, and check the token where you write:

```ts
const ACQUIRE = `
  if redis.call("SET", KEYS[1], ARGV[1], "NX", "PX", ARGV[2]) then
    return redis.call("INCR", KEYS[2])
  end
  return false`;
const token = await redis.eval(ACQUIRE, { keys: ["lock:payouts", "lock:payouts:token"], arguments: [randomUUID(), "10000"] });
```

```sql
create table public.fenced_jobs (
  name text primary key,
  last_token bigint not null default 0
);
insert into public.fenced_jobs (name) values ('nightly-payouts');  -- without this row, every write matches nothing

-- Accepted only if no newer lock holder has written.
update public.fenced_jobs set last_token = $1
 where name = 'nightly-payouts' and last_token < $1;
```

The same demo with the token: `worker B: write accepted with token 4`, then `worker A: write REJECTED, token 3 is stale`. A fencing token stops a stale holder writing *after* a newer one; if A had written first, both writes would pass. That's why "pay once" still needs the unique constraint.

## Tell your AI

```text
Find every lock in this app: Redis SET NX, Redlock, setnx, "lock" rows, pg_advisory_lock, in-memory flags, and every job that must run once (payouts, emails, billing, cron).
For each:
1. What happens if the holder pauses past the lock's expiry and a second worker takes it? Could anything happen twice?
2. Replace correctness locks with something the database enforces: a unique constraint on the natural key (invoice_id, order_id, period), a conditional UPDATE, or pg_try_advisory_xact_lock inside a transaction. Never a session advisory lock through the transaction pooler.
3. If a lock must stay, take a fencing token in the same atomic step (one Lua script) and make every write check it.
4. Make every outside call (payments, email) use an idempotency key from the natural key.
Don't change any code yet.
```

## Check your code

- [ ] No lock with an expiry is the only thing stopping a duplicate payout, email or charge.
- [ ] Must-happen-once work has a unique constraint or conditional update on its natural key.
- [ ] Advisory locks are the `_xact_` kind, inside a transaction.
- [ ] Any remaining lock issues a fencing token atomically, and writes check it.
- [ ] Outside calls in these jobs carry an idempotency key.

## Check yourself

1. A cluster has 4 nodes. How many failures can it survive, and why isn't that better than 3?
2. Worker A holds a lock, pauses past its expiry, and wakes up. Why can't it just check "do I still hold the lock?" before writing?
3. Why isn't R + W > N enough for linearizable reads?

**Answers**

1. One. A majority of 4 is 3, so losing 2 leaves no majority. Three nodes also survive one failure, more cheaply.
2. It can pause again between the check and the write. Only the store receiving the write can reject it, using a token.
3. A read can find the newest value on one copy that the write reached, and a later read can hit copies it hasn't reached yet and return the old value. Readers must write back what they return to a majority first.

## Go deeper

- [How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) (Martin Kleppmann): the pause problem, fencing tokens, and the case against Redlock.
- [Is Redlock safe?](https://antirez.com/news/101) (Salvatore Sanfilippo): the reply, from Redis's author.
- [In search of an understandable consensus algorithm](https://raft.github.io/raft.pdf) (Ongaro and Ousterhout, PDF): Raft, with leaders, terms, majorities and linearizable reads.
