---
title: "Choosing an architecture"
description: "The factors that actually decide an architecture (team size, your numbers and how reversible the choice is), one-way and two-way doors, choosing boring technology, and architecture decision records (ADRs): what goes in one and where they live."
level: builder
---

## What it is

An app's **architecture** is the set of choices that are expensive to change later: how it's split up, where it runs, and where its data lives. An **architecture decision record** (ADR) is a short document that records one of those choices, why it was made, and what it costs. Michael Nygard proposed the format in 2011. An ADR is the minutes of a meeting, kept for the person who joins next year, or the AI agent that opens your repo next week.

## Why it matters

Without a record, every decision looks arbitrary to whoever comes next. Nygard describes their two options: "Blindly accept the decision", or "Blindly change it". Both are expensive. Coding agents make it worse: each session starts with no memory of why the app is built the way it is, so it either repeats a rejected idea or quietly undoes a good one. And without a clear way to decide, the default is whatever the AI has seen most often, which tends to be infrastructure built for companies a thousand times your size.

## How it works

**Three factors decide most of it.**

1. **Team size.** Service boundaries follow team boundaries. One team has one communication structure, so it usually needs one deploy ([Microservices](./02-microservices.md)).
2. **Your numbers.** Estimate them before choosing ([Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md)): 10,000 daily users making 50 requests each is about 25 requests a second at peak. One app and a managed Postgres database handle that comfortably ([Monoliths and modular monoliths](./01-monolith-and-modular-monolith.md)). Add a piece only when a number demands it.
3. **How reversible the choice is.** Jeff Bezos's 2015 letter to Amazon's shareholders splits decisions in two. Some are "consequential and irreversible or nearly irreversible – one-way doors", and need care: "If you walk through and don't like what you see on the other side, you can't get back to where you were before." But "most decisions aren't like that – they are changeable, reversible – they're two-way doors", and those "can and should be made quickly". The trap he names: "a tendency to use the heavy-weight Type 1 decision-making process on most decisions".

```text
  one-way doors: slow down, write an ADR          two-way doors: decide this week
  ----------------------------------------         -----------------------------------
  where user data lives (legal, latency)           which UI component library
  the auth provider (every account moves)          the log or error tracking tool
  the data model for money and orders              a cache in front of a slow query
  a public API others build on                     the host for a stateless web app
```

**Choose boring technology.** Dan McKinley's "Choose Boring Technology" gives every company "about three innovation tokens": each new, unproven tool spends one. Boring tools are worth it because "the capabilities of these things are well understood" and, "more importantly, their failure modes are well understood". He adds that "'Boring' should not be conflated with 'bad.'" Postgres, a single Next.js app and a managed host are boring on purpose. Spend a token where your product is different from everyone else's, not on the plumbing.

**What goes in an ADR.** Nygard's sections, in his order:

- **Title**: "short noun phrases", numbered, such as "ADR 2: Supabase for the database and sign-in".
- **Context**: "the forces at play, including technological, political, social, and project local". "The language in this section is value-neutral." Your numbers go here.
- **Decision**: "stated in full sentences, with active voice. 'We will …'"
- **Status**: "proposed" until it's agreed, then "accepted"; later perhaps "deprecated" or "superseded", with a link to its replacement.
- **Consequences**: what's true after the decision. "All consequences should be listed here, not just the 'positive' ones."

"The whole document should be one or two pages long", and "One ADR describes one significant decision for a specific project."

**Where they live.** In the repository, next to the code they describe, so they're reviewed in the same pull requests. Nygard used `doc/arch/adr-NNN.md`. Any one folder works if you keep it consistent; this repo's prompts use `docs/adr/`. Number them in order and never reuse a number. When a decision changes, don't edit the old ADR. In Nygard's words, "we will keep the old one around, but mark it as superseded", and write a new one.

**A worked example: this course's template.** Its stack is Next.js 16 on Vercel, Supabase for Postgres and sign-in, Upstash Redis for rate limiting, and Sentry for errors. Recorded as ADRs, that's four decisions: ADR 1, Next.js on Vercel; ADR 2, Supabase; ADR 3, Upstash Redis; ADR 4, Sentry. Here's ADR 2. Every consequence comes from the template's README or an earlier lesson:

```markdown
# ADR 2: Supabase for the database and sign-in

## Context

We are one or two developers building a notes app on Next.js (ADR 1). We need user
accounts and a relational database. We expect about 10,000 daily users within a year,
roughly 25 requests a second at peak, and a budget near zero until there's revenue.
Each user must see only their own notes. We don't want to run database servers or
write password handling ourselves.

## Decision

We will use Supabase for Postgres and for sign-in with magic links. Every table will
have Row Level Security and explicit grants. Server code will query the database with
the signed-in user's session, and use the secret key only where it can't act as the user.

## Status

Accepted.

## Consequences

- The database is standard Postgres: schema, SQL and data can move to another Postgres
  host. That part is a two-way door.
- Sign-in is close to a one-way door. Accounts live in Supabase's auth schema, so
  leaving means migrating every user and every place that reads the session.
- Access control lives in the database. A missing policy or grant is a data leak, so
  every migration is checked with two test accounts.
- Supabase Auth limits sign-in requests per IP, so the server must forward each
  visitor's IP, with a secret key; otherwise all visitors share 30 requests per 5 minutes.
- The built-in email sender sends 2 emails an hour, only to our own team, so production
  needs custom SMTP before launch.
```

## Trade-offs

| Factor | Points to one app on managed services | Points to more pieces |
|---|---|---|
| Team | One team, a few people | Several teams that must deploy separately |
| Numbers | Peak load one app and one database handle | A measured bottleneck one app can't fix |
| Reversibility | A two-way door: decide fast, revisit later | A one-way door: slow down, write an ADR, get a second opinion |
| Technology | Boring tools with known failure modes | A new tool where it's your product's edge, paid for with a token |

## Numbers to remember

- About three innovation tokens per company, in McKinley's estimate.
- An ADR is one or two pages, about one decision. Numbers are never reused.
- 10,000 daily users at 50 requests each is about 25 requests a second at peak: one app's job.

## Where it bites a vibe-coded app

You ask the AI to "make this production-ready" for an app with 50 users. It proposes:

```text
  Kubernetes cluster        "for scaling"
  Kafka                     "for events between services"
  Elasticsearch             "for search" (12 searchable notes per user)
  MongoDB next to Postgres  "for flexible data"
  separate auth service     "for security"
```

That's five innovation tokens spent at once, none backed by a number, and two of them one-way doors (a second database, an auth service). Nothing records why, either. A month later another session sees Kafka, assumes it's load-bearing, and routes more features through it, or decides it's unused and removes it.

The fix: decide from the numbers, then write the decisions down. Run the [design prompt](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/prompts/07-design.md), also available as `/vibe:design`. It estimates your load, writes a `DESIGN.md` with the simplest design that meets it, and records each one-way-door decision as an ADR in `docs/adr/`. Then tell every agent session to read `docs/adr/` before proposing architecture changes, and to change a decision only by proposing a new ADR that supersedes the old one.

## Tell your AI

```text
Write architecture decision records for this project's existing stack. Don't change any code.
1. Read the codebase, SPEC.md and DESIGN.md if they exist. List the decisions that would be hard to reverse: database, auth provider, hosting and region, how money and orders are stored, any public API, and anything else that would take more than a week to undo.
2. For each, write docs/adr/adr-NNN.md, numbered from 001 and never reused, with Michael Nygard's sections: Title (a short noun phrase), Context (the forces and numbers behind it, neutrally), Decision ("We will ..."), Status (accepted, or proposed if we haven't agreed), and Consequences (every one, including the bad ones and what would be hard to undo).
3. Where you don't know why a decision was made, say so in Context rather than inventing a reason, and ask me.
4. List any part of the stack no number justifies, and what it would take to remove it.
```

## Check your code

- [ ] Every one-way-door decision has an ADR in `docs/adr/`.
- [ ] Each ADR has Title, Context, Decision, Status and Consequences, including the bad ones.
- [ ] Context cites the numbers, not "for scale".
- [ ] Changed decisions are new ADRs that supersede old ones; accepted ADRs aren't rewritten.
- [ ] Every new, unproven tool in the stack has a reason you'd still defend.

## Check yourself

1. Which is the one-way door: moving a stateless Next.js app to another host, or moving 10,000 users to another auth provider?
2. Why does Nygard want the old ADR kept when a decision is reversed?
3. An AI proposes Kafka for an app with 200 users. What should the ADR's Context contain before anyone accepts it?

**Answers**

1. The auth provider: every account and session has to move, and users may have to sign in again. A stateless app can be redeployed elsewhere and moved back.
2. So the history stays readable: the next person sees what was decided, why it changed, and what replaced it, instead of a decision that silently appeared.
3. The numbers that require it: event volume, how many consumers need each event, and why a Postgres queue can't do it. Without them, it's a token spent on plumbing.

## Go deeper

- [Documenting Architecture Decisions](https://www.cognitect.com/blog/2011/11/15/documenting-architecture-decisions) (Michael Nygard): the original ADR format, numbering and superseding.
- [Choose Boring Technology](https://mcfunley.com/choose-boring-technology) (Dan McKinley): innovation tokens, and why known failure modes matter.
- [2015 Letter to Shareholders](https://s2.q4cdn.com/299287126/files/doc_financials/annual/2015-Letter-to-Shareholders.PDF) (Jeff Bezos, Amazon, PDF): one-way and two-way doors, and Type 1 and Type 2 decisions.
