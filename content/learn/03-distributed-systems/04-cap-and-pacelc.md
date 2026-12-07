---
title: "CAP and PACELC"
description: "What the CAP theorem actually says about network partitions, why 'pick 2 of 3' is a myth, PACELC's trade-off between latency and consistency when nothing is broken, and the questions to ask about a managed database or global store instead of labelling it."
level: builder
---

## What it is

The **CAP theorem** is about data copied across several servers. When a **network partition** happens, meaning some servers can't reach others, the system must choose: answer every request (**availability**) or never return out-of-date data (**consistency**). It can't guarantee both. **PACELC** adds the everyday case: Else, with no partition, every copy-based system still trades **latency** (speed) against consistency. Picture two branches of a bank whose phone line goes down: either both keep serving customers and risk paying out the same money twice, or one stops serving until the line is back.

## Why it matters

Blog posts and AI tools sort databases into "CP" and "AP" boxes and pick by the label. The label hides what actually affects you: what a user sees when they write in one place and read in another, and what happens during an outage. Choose on labels and you get the real failures: banned users who keep access for a minute, counters that lose counts, a purchase that "isn't there" on the next page.

## How it works

**What CAP actually says.** Eric Brewer proposed it in 2000; Seth Gilbert and Nancy Lynch proved it in 2002. Their definitions are strict:

- **Consistency** means *atomic* (linearizable): every read returns the latest completed write, as if there were one copy. This is not the "C" in ACID.
- **Availability** means "every request received by a non-failing node in the system must result in a response". Not 99.9% uptime: every working server answers.
- **Partition tolerance** means it keeps working when messages between servers are lost.

```text
  Partition: London and Mumbai can't talk.
  A user writes "plan = pro" in London.
  Another request reads the plan in Mumbai. Mumbai can either:
    answer "free" (stays available, gives up consistency), or
    refuse or wait (stays consistent, gives up availability)
```

Mumbai can't know about a write it never received. That's the whole theorem.

**Why "pick 2 of 3" is a myth.** You don't get to choose partitions; networks fail. So the choice exists only while a partition is happening. Brewer himself wrote that "the '2 of 3' formulation was always misleading", and that because partitions are rare, there is "little reason to forfeit C or A when the system is not partitioned". The choice can also differ per operation: Gilbert and Lynch describe systems that keep a shopping cart available but keep checkout consistent.

**PACELC: the trade-off you pay every day.** Daniel Abadi pointed out that CAP says nothing about normal operation, yet that's where most design choices come from. As soon as data is copied, each write either waits for the copies (slower) or doesn't (copies lag behind): "As soon as a DDBS [distributed database system] replicates data, a tradeoff between consistency and latency arises." So PACELC asks two questions: if Partitioned, Availability or Consistency? Else, Latency or Consistency? Read replicas are the everyday case: fast reads that can be stale ([Replication and read replicas](../02-scaling/04-replication-and-read-replicas.md)).

**A single Postgres server.** CAP is about one service spread over several nodes. A single server is the "centralized" case Gilbert and Lynch use to show that, with no partition, you can have consistency and availability together. If it goes down, or your app can't reach it, that's an outage, not a CAP trade-off: as Gilbert and Lynch record from Brewer's 2000 talk, a partition containing one node is the same as that node failing. CAP tells you nothing about backups, isolation levels ([Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md)), query speed or failover. The trade-offs begin when you add copies: replicas that lag, and failover that can lose writes the primary had already confirmed.

**Ask questions, not labels.** Martin Kleppmann argues we should stop calling systems CP or AP. CAP's model is a single read-write value, and many real systems fit neither box. Ask any managed database, cache or "global" store:

1. After a write, can a read elsewhere return the old value? For how long?
2. Can I request a strongly consistent read for the queries that need one? What does it cost?
3. If regions or replicas can't talk, which side keeps accepting writes, and what happens to conflicting writes afterwards?
4. On failover, can writes I was told succeeded be lost?
5. Is there an atomic increment or compare-and-set, or only get and put?

The answers are in the provider's docs, under consistency, replication or durability. If the docs don't say, assume the weaker answer.

## Trade-offs

Decide per piece of data, not per product:

| Data | If it's a minute stale | Store it where |
|---|---|---|
| Public pages, product listings, docs | Harmless | Anywhere fast: CDN, cache, edge store |
| A user's own just-saved changes | Confusing | The primary, or use the row the write returned |
| Access: bans, roles, plan | A security hole | One strongly consistent primary |
| Money, stock, usage counters | Lost money | Atomic operations in one primary database |

## Numbers to remember

- Cloudflare Workers KV: changes "may take up to 60 seconds or more to be visible in other global network locations".
- Partitions are rare; the latency cost of keeping copies consistent is paid on every write.
- Synchronous replication makes every write wait for the slowest copy it waits on.

## Where it bites a vibe-coded app

"Make the ban check and usage limit fast at the edge." The AI moves both into Workers KV, Cloudflare's global key-value store:

```ts
interface Env {
  ACCOUNTS: KVNamespace;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const userId = await getUserId(req);
    // Read from the copy nearest this user: fast, and possibly a minute old.
    if (await env.ACCOUNTS.get(`banned:${userId}`)) {
      return new Response("Account suspended", { status: 403 });
    }
    // Read, add one, write back: two requests can both read 49 and both write 50.
    const used = Number((await env.ACCOUNTS.get(`ai-uses:${userId}`)) ?? 0);
    if (used >= 50) return new Response("Daily limit reached", { status: 429 });
    await env.ACCOUNTS.put(`ai-uses:${userId}`, String(used + 1));
    return handle(req);
  },
} satisfies ExportedHandler<Env>;
```

This isn't a CP or AP label; it's what Cloudflare's own docs say. Changes "may take up to 60 seconds or more" to reach other locations, and "key does not exist" answers are cached too, so a ban written in London can be missed in Mumbai for a minute or more. KV is "not ideal for applications where you need support for atomic operations", so the counter loses increments.

The fix: keep access checks and counters in your primary database, using an atomic update ([Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md)), or the store's strongly consistent option: Cloudflare's docs point to Durable Objects. Use KV for data that can be a minute stale, such as public config and cached pages.

## Tell your AI

```text
List every place this app stores or reads data outside our primary database: read replicas, caches, edge or "global" key-value stores, CDN-cached responses, multi-region databases.

For each, tell me:
1. What data is there, and what it's used for: display only, access decisions (bans, roles, plan), or money and counters?
2. From the provider's docs: after a write, how long can a read elsewhere return the old value? Is "not found" cached? Is a strongly consistent read available? Are there atomic increments?
3. During a network split or failover, can writes be lost or conflict?
Then flag every access check, balance, stock level or counter that reads from a store that can be stale or lacks atomic updates, and propose moving it to the primary.
Don't label anything CP or AP. Don't change any code yet.
```

## Check your code

- [ ] Access checks (bans, roles, plan) read from one strongly consistent primary.
- [ ] Counters, balances and stock change through atomic operations, never read-then-write on a store without them.
- [ ] Every cache, replica or edge store holds only data that can safely be stale for its documented delay.
- [ ] For each managed store, you've written down its answers to the five questions above.
- [ ] Nothing in the code or docs relies on a "CP" or "AP" label.

## Check yourself

1. A friend says "CAP means you pick two of consistency, availability and partition tolerance." What's wrong?
2. Your app runs on one Postgres server. What does CAP tell you about it?
3. Why does PACELC matter even if your network never partitions?

**Answers**

1. Partitions aren't optional; networks fail. The choice is only between consistency and availability, only while a partition is happening, and it can differ per operation.
2. Very little. With one server there's nothing to keep in sync: it's consistent, and if it's unreachable you have an outage, not a trade-off. CAP becomes relevant when you add replicas or regions.
3. Any copied data makes every write choose: wait for the copies (slower) or don't (stale reads). That's paid all the time, not just during failures.

## Go deeper

- [CAP twelve years later: how the "rules" have changed](https://www.infoq.com/articles/cap-twelve-years-later-how-the-rules-have-changed/) (Eric Brewer): why "2 of 3" misleads, and managing partitions.
- [Consistency tradeoffs in modern distributed database system design](https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf) (Daniel Abadi, PDF): the paper that introduced PACELC.
- [Please stop calling databases CP or AP](https://martin.kleppmann.com/2015/05/11/please-stop-calling-databases-cp-or-ap.html) (Martin Kleppmann): what the definitions really require, and better questions to ask.
