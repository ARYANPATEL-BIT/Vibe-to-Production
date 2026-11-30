---
title: "Replication and read replicas"
description: "How a primary database streams changes to read replicas, replication lag and the read-your-own-writes problem, which reads must stay on the primary, failover, and why a replica is not a backup."
level: scale
---

## What it is

**Replication** keeps copies of a database up to date. The **primary** accepts all writes and records each change in its **write-ahead log** (WAL), a running list of every change. **Replicas** receive that log and replay it, so they hold the same data and can answer reads, but not writes. **Replication lag** is how far behind a replica is. It's an assistant copying a whiteboard into the next room: the copy is useful, but always a moment behind the original.

## Why it matters

Replicas let you serve more reads than one server can, run heavy reports without slowing the app, and keep a standby ready if the primary fails. They also bring a new class of bug. A user changes something, the next page reads from a replica that hasn't caught up, and the change seems to have vanished. Worse, a check that decides access reads old data and lets through someone you just locked out.

## How it works

```text
  writes ---> PRIMARY ---- WAL stream (asynchronous) ----> REPLICA 1 ---> reads
                 |                                    \--> REPLICA 2 ---> reads
                 '-- commits without waiting for replicas
```

**Asynchronous replication** is the default in Postgres and on Supabase: the primary confirms a write as soon as it's saved locally, and replicas catch up afterwards. Writes stay fast, and replicas are "eventually consistent", in Postgres's words. In one local test, with both servers on the same laptop, 224 of 500 reads sent to the replica straight after a write still returned the old value. The new value arrived about a millisecond later. Across regions and under heavy writes, the gap grows.

**Read your own writes.** A user who saves a change and reads it back from a replica may see the old version. Three fixes, best first:

- Use the row the write returns (`returning *`) instead of reading it again.
- Send a user's reads to the primary for a short while after they write.
- Keep that whole flow on the primary.

**Which reads must stay on the primary:**

- Reads right after a write in the same flow.
- Anything that decides access: roles, team membership, bans, plan and entitlements.
- Anything about money or stock: balances, payment status, inventory at checkout.
- A read followed by a write that depends on it ([Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md)).

Good replica work is reading that tolerates a few seconds of staleness: dashboards, reports, search, exports and public pages.

**Long queries on a replica can be cancelled.** If replaying a change from the primary conflicts with a query still running on the replica, Postgres waits a limited time, then cancels the query. Keep replica queries short, or expect retries.

**Failover** promotes a replica to primary when the primary fails. Postgres doesn't do this itself; a managed service or a tool does. Writes the old primary confirmed but hadn't yet sent are lost. And if the old primary comes back still acting as primary, two servers accept writes, which Postgres's docs warn ends in data loss.

**A replica is not a backup.** A `DELETE` without a `WHERE`, a bad migration or a compromised key reaches every replica within moments. A backup is a copy from *before* the mistake that you can restore ([Reliability](../../ship/05-reliability.md)). In the same local test, a `delete from plans` on the primary left the replica with 0 rows.

**On Supabase**, read replicas need a paid plan, at least the Small compute size, Postgres 15 or later, and AWS: they're **not available on the Free plan**. Each replica has its own database and API endpoints. A load-balancer endpoint sends Data API `GET` requests to replicas and everything else to the primary, and Auth always uses the primary. Replicas are billed by the hour on top of the primary.

**A free way to learn.** Run two Postgres containers in Docker. Copy the primary with `pg_basebackup -R`, which sets the copy up to follow it, then write to one, read from the other, and watch `pg_stat_replication`. The Postgres docs below cover each step.

## Trade-offs

| Choice | Gains | Costs |
|---|---|---|
| Bigger primary | No code changes, no lag | A ceiling; downtime to resize |
| Read replicas | More read capacity; reports isolated from the app | Lag bugs; routing decisions in code; a bill per replica |
| Asynchronous replication | Fast writes | Lag; recent writes lost on failover |
| Synchronous replication | Confirmed writes survive failover | Every write waits for a replica |

## Numbers to remember

- Replica lag is usually small but never zero. In one local test, 45% of immediate reads after a write were stale.
- Supabase: replicas need Small compute or larger, a paid plan and Postgres 15+. Up to 2 replicas below XL compute, 5 at XL and above.
- Supabase's rule of thumb: scale when CPU stays above 70%; under about 80% reads, upgrade compute instead.

## Where it bites a vibe-coded app

"Send reads to the replica to scale." The AI routes every `select` there, including the one that checks the user's plan (postgres.js):

```ts
// Runs right after the Stripe webhook upgraded the user on the primary.
const [sub] = await replica`select plan from subscriptions where user_id = ${userId}`;
if (sub?.plan !== "pro") redirect("/upgrade");
```

The user pays, returns to the app, and is told to upgrade. The reverse is worse: you cancel someone's plan or remove a teammate, and for the length of the lag the replica still lets them in. The same happens with Supabase's load-balancer endpoint, because a `GET` for the user's plan goes to a replica.

The fix: decide per query, and send anything about access or money to the primary.

```ts
// Access and money: always the primary.
const [sub] = await primary`select plan from subscriptions where user_id = ${userId}`;
if (sub?.plan !== "pro") redirect("/upgrade");

// Reporting that can be a few seconds old: the replica.
const stats = await replica`select date_trunc('day', created_at) as day, count(*) from orders group by 1 order by 1`;
```

And keep backups you have restored, whatever replicas you run.

## Tell your AI

```text
Find every place this app reads from a database replica or a load-balanced endpoint (separate connection strings or clients, Supabase's load-balancer URL, ORM read/write splitting). For each read, tell me:
1. Is it right after a write in the same user flow? Would the user notice stale data?
2. Does it decide access (roles, membership, bans, plan, entitlements) or money (balances, payment status, stock)? Those must read the primary.
3. Is it followed by a write that depends on it?
Then confirm we have backups that don't depend on replicas, and when we last restored one.
Don't change any code yet.
```

## Check your code

- [ ] Access checks and anything about money read from the primary.
- [ ] A user's reads straight after their own write use the returned row or the primary.
- [ ] Only work that tolerates staleness (reports, dashboards, search) goes to replicas.
- [ ] Replica queries are short, or retried if cancelled.
- [ ] You have backups, separate from replicas, and you've restored one.
- [ ] You've optimized queries and checked CPU before adding replicas.

## Check yourself

1. A user edits their profile and the next page shows the old name. What's the likely cause?
2. You remove an admin, but they keep admin access for a few seconds. Why?
3. Someone runs `delete from orders` by mistake. You have two replicas. Are you safe?

**Answers**

1. The page read from a replica that hadn't replayed the change yet. Use the row the update returned, or read from the primary right after a write.
2. The permission check reads a replica, which still has the old role until it catches up. Access checks belong on the primary.
3. No. The delete replicated to both replicas within moments. You need a backup or point-in-time recovery from before the delete.

## Go deeper

- [High availability, load balancing, and replication](https://www.postgresql.org/docs/current/high-availability.html) (PostgreSQL): streaming replication, standby servers and failover.
- [Hot standby](https://www.postgresql.org/docs/current/hot-standby.html) (PostgreSQL): what you can run on a replica, and why queries get cancelled.
- [Read replicas](https://supabase.com/docs/guides/platform/read-replicas) (Supabase): routing, the load balancer and when to use replicas.
