---
title: "Reviewing a design"
description: "A design review checklist covering data access, secrets, rate limits, idempotency, transactions, backups, migrations, observability, cost and AI risks, plus what AI-written designs typically over-build and under-build."
level: builder
---

## What it is

A design review is reading a design to find what's missing before it's built. You aren't judging whether it's clever. You're asking, risk by risk, "where does the design answer this?" A pilot's checklist works the same way: it doesn't teach flying, it catches what a busy person skips.

This lesson is that checklist. Each line points to the lesson that covers the risk in full.

## Why it matters

Reviewing code finds the bug in front of you. It rarely finds the thing that isn't there: the backup nobody set up, the limit nobody asked for, the second click nobody imagined. Those are missing from the design first, and at that point adding one costs a sentence.

It matters more when an AI wrote the design. The result is fluent and complete-looking, so it reads as if someone had thought about everything.

## How it works

**Read for two things, in this order.** First, what could be removed: every part must point to a number or a requirement ([The design method](./01-the-design-method.md)). Then, what's missing, with the checklist. Removing first means you don't review parts that shouldn't exist.

For each line, write the sentence in the design that answers it. "Yes, it's handled" doesn't count. No sentence means a gap, or a reason it doesn't apply.

| Risk | Ask the design | Lesson |
|---|---|---|
| Data access | For every table and action: who may read or change this row, and does the database enforce it with RLS? | [Authorization models](../05-security-by-design/04-authorization-models.md) |
| Customers seeing each other's data | Where does the team or tenant ID come from? Never from the request alone | [Multi-tenancy](../05-security-by-design/05-multi-tenancy.md) |
| Attackers | What would someone try with the browser console and a free account? | [Threat modeling](../05-security-by-design/01-threat-modeling.md) |
| Secrets | Which keys exist, where does each live, and can you replace one without downtime? | [Secrets management](../05-security-by-design/06-secrets-management.md) |
| Rate limits | Which endpoints cost money, send messages or guess passwords, and what is each limit keyed on? | [Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md) |
| Abuse | What does a script with 100 free accounts get? | [Abuse and fraud prevention](../05-security-by-design/08-abuse-and-fraud-prevention.md) |
| Running twice | What happens when each write, job and webhook runs a second time? | [Idempotency keys](../03-distributed-systems/02-idempotency-keys.md) |
| Outside calls | Does each one have a timeout, and a rule for when to retry? | [Retries, timeouts and deadlines](../03-distributed-systems/03-retries-timeouts-and-deadlines.md) |
| Two at once | Which rows can two people change together: stock, seats, credits? | [Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md) |
| Half-finished work | If it stops between your database and Stripe, who finishes the job? | [Distributed transactions and sagas](../03-distributed-systems/07-distributed-transactions-and-sagas.md) |
| Slow work | What runs outside the request, and who notices when it fails? | [Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md) |
| Queries | Is every list limited, and every common filter indexed? | [Indexes](../01-building-blocks/07-indexes.md) |
| Connections | How many database connections at peak, against the plan's limit? | [Connection pooling](../02-scaling/03-connection-pooling.md) |
| Backups | How much data can you lose, how long does a restore take, and when did you last do one? | [Backups and disaster recovery](../04-reliability-and-ops/04-backups-and-disaster-recovery.md) |
| Migrations | Can old and new code run side by side while the schema changes? | [Zero-downtime migrations](../04-reliability-and-ops/05-zero-downtime-migrations.md) |
| Going back | How do you undo a bad deploy, and what doesn't that undo? | [Deploys, rollbacks and feature flags](../04-reliability-and-ops/08-deploys-rollbacks-and-feature-flags.md) |
| Failure | What does the user see when each dependency is slow or down? | [Circuit breakers and graceful degradation](../04-reliability-and-ops/03-circuit-breakers-and-graceful-degradation.md) |
| Observability | How would you find one user's failed request, and what wakes you up? | [Logs, metrics and traces](../04-reliability-and-ops/06-logs-metrics-and-traces.md), [Alerting and on-call](../04-reliability-and-ops/07-alerting-and-on-call.md) |
| Cost | What does one active user cost, and what can one abuser cost? | [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md) |
| Deletion | When a user leaves, which copies of their data remain? | [Data pipelines](../07-data-at-scale/03-data-pipelines.md) |
| AI spending | Is the worst-case cost reserved before each model call? | [Cost control](../08-ai-systems/03-cost-control.md) |
| AI input | What can a hostile document make the model reveal or do? | [Prompt injection](../08-ai-systems/07-prompt-injection.md) |
| AI quality | How will you know a prompt change made answers worse? | [Evals and observability](../08-ai-systems/08-evals-and-observability.md) |

**Where this fits with the commands.** Three reviews look at three different things:

```text
  DESIGN.md ----> code for one change ----> the whole app
      |                   |                      |
  this checklist     /vibe:review            /vibe:audit
  before building    before each merge       before launch, then monthly
```

[`/vibe:review`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/prompts/03-review.md) and [`/vibe:audit`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/prompts/04-security-audit.md) read code, so they can't judge something that was never built. Their prompts also tell the agent to read `AGENTS.md` and `SPEC.md`, not `DESIGN.md`. If you want the code checked against the design, say so when you run them.

Use a fresh session for all three. The one that wrote the design already believes it.

**Reviewing a design an AI wrote.** The "Where it bites" sections of this curriculum collect what AI tools write by default, and they lean the same way again and again. AI designs prepare for *load*, which you can measure and mostly don't have. They skip what happens when something runs twice, fails halfway or is attacked, which happens at ten users.

| Typically over-built | Seen in |
|---|---|
| Five services for an app with ten users | [Monoliths and modular monoliths](../06-architecture-patterns/01-monolith-and-modular-monolith.md) |
| Kubernetes, Kafka, Elasticsearch and a second database for 50 users | [Choosing an architecture](../06-architecture-patterns/07-choosing-an-architecture.md) |
| A separate API server that only your own pages call | [Backend for frontend](../06-architecture-patterns/04-backend-for-frontend.md) |
| Functions in several regions, far from the one database | [Redundancy and failover](../04-reliability-and-ops/02-redundancy-and-failover.md) |
| A cache and extra indexes before anything was measured | [Finding the bottleneck](../02-scaling/01-finding-the-bottleneck.md) |
| Partitioned tables long before they're big | [Partitioning and sharding](../02-scaling/05-partitioning-and-sharding.md) |

| Typically under-built | Seen in |
|---|---|
| Server actions and functions that never check the owner | [Choosing an API style](../01-building-blocks/02-choosing-an-api-style.md) |
| Read, check, then write, so two requests both pass | [Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md) |
| A payment retried without a key | [Why distributed is hard](../03-distributed-systems/01-why-distributed-is-hard.md) |
| Webhooks that carry on after a failed signature check | [Webhooks](../01-building-blocks/03-webhooks.md) |
| Long jobs inside a request | [Serverless and edge](../06-architecture-patterns/03-serverless-and-edge.md) |
| AI loops and endpoints with no spending limit | [Agents](../08-ai-systems/06-agents.md) |
| Backups that don't exist, or were never restored | [Backups and disaster recovery](../04-reliability-and-ops/04-backups-and-disaster-recovery.md) |

So cut from the first table and spend the time on the second.

## Trade-offs

| Who reviews | Good at | Misses |
|---|---|---|
| You, with the checklist | What the business can't survive | Technical gaps you don't recognise |
| A fresh AI session | Going through every line without getting bored | Wrong assumptions shared with the author; it may invent problems to look useful |
| A professional | Judgement, and risks nobody listed | Nothing is certain, and it costs money. Worth it for health, finance or children's data |

## Numbers to remember

- Two passes: remove, then add.
- Every line of the checklist gets one sentence of evidence, or a reason it doesn't apply.
- Fix first whatever leaks data, loses money or can't be undone. The rest can wait for a number.

## Where it bites a vibe-coded app

You ask the session that wrote the design, "Is this production-ready?" It answers:

```text
Yes! The design is secure and scalable.
  [x] Authentication     Supabase Auth
  [x] Security           HTTPS, encrypted at rest
  [x] Scalability        Redis cache, read replica
  [x] Backups            handled by Supabase
```

Every line names a product, and none answers a question. Authentication says who someone is, not which rows they may read. Encryption at rest does nothing against a missing access rule ([Encryption](../05-security-by-design/07-encryption.md)). "Handled by Supabase" is false on the Free plan, which has no daily backups.

The fix: a fresh session, the checklist, and evidence for each line. Make it quote the design's own words. If it can't quote a sentence, that's a gap. Then check its serious findings yourself, because a reviewer that's told to find problems will always find some.

## Tell your AI

```text
Review DESIGN.md as a skeptical senior engineer who didn't write it. Read SPEC.md and docs/adr/ too. Don't edit anything, and don't praise it.

1. Remove first. For every part of the diagram, quote the requirement or estimate that needs it. List the parts that have none, and the simpler option.
2. Then look for gaps. For each risk below, quote the sentence in DESIGN.md that answers it, or write GAP, or say why it doesn't apply:
   row-level access, tenant isolation, secrets and rotation, rate limits and what they're keyed on, abuse with free accounts, every write and webhook running twice, timeouts and retries, two requests changing the same row, work that stops halfway between two systems, slow work inside requests, unbounded queries and missing indexes, database connections at peak, backups and a tested restore, migrations while old code runs, rollback, what users see when a dependency is down, logs and alerts, cost per user and per abuser, deleting a user's data everywhere.
   If it uses AI: worst-case cost per call and per user, hostile text reaching the model, what tools the model can call, how answers are tested.
3. Check the arithmetic in the estimates yourself and list any mistakes.
4. Output a table: risk, quote or GAP, what goes wrong in plain words, smallest fix. Put anything that leaks data, loses money or can't be undone at the top.
5. Say what you couldn't judge from the documents alone.
```

## Check your code

- [ ] The review ran in a fresh session, or by someone who didn't write the design.
- [ ] Every part of the design that has no number or requirement behind it is gone.
- [ ] Every checklist line has a quoted sentence, a fix or a reason it doesn't apply.
- [ ] You checked the serious findings yourself.
- [ ] The fixes went into `DESIGN.md`, not only into the chat.
- [ ] `/vibe:review` still runs on each change, and `/vibe:audit` before launch.

## Check yourself

1. Why look for parts to remove before looking for gaps?
2. A design says "Security: Supabase Auth". Which checklist lines does that answer?
3. What do AI designs tend to over-build, and what do they skip?

**Answers**

1. You'd otherwise spend effort securing, monitoring and backing up parts that shouldn't exist.
2. None fully. It says how people sign in. Who may read each row, what happens to secrets and how sign-in is rate limited are all still open.
3. They over-build for load: services, caches, replicas. They skip things going wrong: ownership checks, double runs, half-finished work, spending limits and restores.

## Go deeper

- [Launch Coordination Checklist](https://sre.google/sre-book/launch-checklist/) (Google SRE book): Google's own list from 2005, with capacity, failure modes, growth and outside dependencies.
- [Production Checklist](https://supabase.com/docs/guides/deployment/going-into-prod) (Supabase): the settings behind several of the lines above.
