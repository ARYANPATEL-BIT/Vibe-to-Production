---
title: "Writing a design doc"
description: "What goes in a DESIGN.md and why, diagrams as plain text, when a decision needs an architecture decision record (ADR), keeping the doc true as the code changes, and handing it to an AI agent as context."
level: builder
---

## What it is

A design doc is a short file that says what a system must handle, how it's built, and why it's built that way. Here it's called `DESIGN.md` and lives at the root of your repository, next to `SPEC.md`. The spec says what the product does. The design doc says how the parts fit together. It holds the answers from [The design method](./01-the-design-method.md), written down so nobody has to work them out again.

## Why it matters

Code shows what was built. It can't show what you decided against, or which number you were designing for. Six months later you'll have forgotten, and a coding agent never knew: each session starts fresh. So it guesses, and it guesses the most common answer on the internet, not yours.

A design doc is also the cheapest place to be wrong. Changing a table in a paragraph takes a minute. Changing it after launch takes a [migration](../04-reliability-and-ops/05-zero-downtime-migrations.md).

## How it works

**What goes in, and the question each section answers.** These are the sections the [design prompt](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/prompts/07-design.md) writes:

| Section | The question it answers | Skip it and |
|---|---|---|
| Requirements | What must be true, with numbers? | Nobody can say whether the design is good enough |
| Estimates | How much load, data and money? | Every "for scale" argument sounds equally right |
| API surface | What can be called, and by whom? | An endpoint ships with no owner check |
| Data model | What do we store, and who may read it? | Access rules get invented per feature |
| Diagram | How does one request travel? | Each reader imagines a different system |
| Key decisions | What did we choose, and what did it cost us? | Good decisions are undone by accident |
| Risks | What breaks first, and how will we know? | The first warning is a customer |
| What not to build yet | What did we leave out, until which number? | Someone adds it next week |

**Keep it short.** One to three pages suits a small product. In an essay on design docs at Google, Malte Ubl puts larger projects at "around 10-20ish pages" and describes a "1-3 page 'mini design doc'" for smaller work. He also warns against pasting in full interfaces and schemas, because they "quickly get out of date". Name the tables and the rules between them, and let the migrations hold the columns.

**Draw diagrams as text.** A picture exported from a drawing tool can't be searched, reviewed line by line or edited by your agent, so it stops matching the code. A text diagram changes in the same commit as the code:

```text
  browser --> Next.js on Vercel (iad1) --> Supabase Postgres (us-east-1)
                  |                              |
                  |                              '--> queue: send_email --> worker --> Resend
                  '--> Stripe Checkout
                                 Stripe --> /api/webhooks/stripe --> Postgres
```

Give each arrow a direction, name the region, and draw the webhooks, which people forget because nobody clicks them.

**Write an ADR for one-way doors.** `DESIGN.md` describes the system as it is now, so you edit it freely. An **architecture decision record** explains one decision that would be hard to reverse, and you never rewrite it: when you change your mind, you add a new one that replaces it. [Choosing an architecture](../06-architecture-patterns/07-choosing-an-architecture.md) has the format and a full example.

| Put it in `DESIGN.md` | Write an ADR too |
|---|---|
| Which host runs a stateless app | The database, the auth provider, the region your data lives in |
| A cache, and how long it keeps things | How money and credits are stored |
| The job queue's retry settings | The shape of a public API customers build on |

**Keep it true.** A wrong design doc is worse than none, because people and agents act on it. Three habits hold it in place:

1. **Same pull request.** A change that adds a table, an outside service, a queue or a public endpoint also changes `DESIGN.md`. Make it a line in your review checklist.
2. **Numbers carry a date.** "About 400 daily users (December 2026)" tells the next reader when to stop trusting it.
3. **Check it against the code** every month or so, and before anything big, with the prompt below.

**Hand it to your agent.** Writing the file isn't enough: an agent reads what its instructions point to. This repo's [`AGENTS.md`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/agent-rules/AGENTS.md) template and its review prompt name `SPEC.md`, not `DESIGN.md`, so add the pointer yourself:

```markdown
## Design
- Read DESIGN.md before adding a table, an outside service, a background job or a public endpoint.
- Read docs/adr/ before proposing an architecture change. Change a decision only by proposing a new ADR.
- If the code and DESIGN.md disagree, stop and tell me. Don't pick one.
- Anything under "What not to build yet" needs my OK and the number that justifies it.
```

Point to the file instead of pasting it in. Instructions are loaded into every session, and Anthropic's docs for Claude Code suggest staying under 200 lines per file because longer ones "consume more context and reduce adherence".

To start or redo the doc, run the design prompt, or `/vibe:design` if you use the plugin. It asks about your users and budget, shows its arithmetic, and writes `DESIGN.md` and the ADRs.

## Trade-offs

| Choice | You gain | You pay |
|---|---|---|
| No doc | Nothing to maintain | Every session and every new person starts from zero |
| A short doc in the repo | Changes with the code, readable by people and agents | A few minutes on some pull requests |
| A wiki or shared document | Easy for non-developers to comment on | Agents don't see it, and it drifts from the code |
| A doc generated from the code | Always current | Says what exists, never why |

## Numbers to remember

- 1 to 3 pages for a small product or a single feature.
- One ADR per one-way door, one or two pages each.
- Two dates matter: when the numbers were written, and when the doc was last checked against the code.

## Where it bites a vibe-coded app

You ask for a design doc. The AI writes this, and nobody opens it again:

```markdown
## Architecture
The system uses a scalable, secure, modern architecture with a robust caching layer.
Emails are sent through a background queue for reliability.
```

The first sentence has no number, so it can't be wrong, and it can't help either. The second was a plan. The queue was never built, and receipts go out inside the request. Two months later you ask another session why receipts go missing. It reads the doc, believes there's a queue with retries, and spends an hour on the email provider.

The fix is to write sentences that can be checked: "Receipts are sent inside the checkout request. No retry. Move them to a queue before 50 orders a day." That one is true, it names the risk, and it tells the next agent exactly what to do.

## Tell your AI

```text
Check DESIGN.md against this codebase. Don't change any code or files yet.
1. List every factual claim in DESIGN.md: tables, services, endpoints, regions, queues, caches, limits. For each, say true, false or not found, with the file and line that proves it.
2. List what exists in the code and isn't in DESIGN.md: tables, outside services, scheduled jobs, webhooks, public endpoints.
3. List every sentence that can't be checked, such as "scalable" or "secure", and suggest a version with a number or a rule, or propose deleting it.
4. Compare the requirements and estimates with any real numbers I give you. Say which are out by more than 10 times.
5. List decisions in the code that would be hard to reverse and have no ADR in docs/adr/. Where you don't know the reason, say so instead of inventing one.
Then propose the edits to DESIGN.md as a diff and wait for my OK. If the code is wrong and the doc is right, say that instead of changing the doc.
```

## Check your code

- [ ] `DESIGN.md` is in the repository, and `AGENTS.md` or `CLAUDE.md` tells agents when to read it.
- [ ] It has numbers, with dates.
- [ ] The diagram is text and includes webhooks and background jobs.
- [ ] Every one-way door has an ADR.
- [ ] "What not to build yet" has a number for each item.
- [ ] The last pull request that added a table or a service also changed the doc.

## Check yourself

1. What's the difference between editing `DESIGN.md` and changing an ADR?
2. Why can an outdated design doc do more harm than no doc?
3. Why shouldn't you paste the whole schema into it?

**Answers**

1. `DESIGN.md` describes today's system, so you edit it. An accepted ADR is history, so you leave it and add a new one that supersedes it.
2. Agents and people trust it. With no doc they'd read the code; with a wrong one they act on something that isn't there.
3. The migrations already hold it, and a copy goes out of date at the next one. Name the tables, who owns them and the rules that matter.

## Go deeper

- [Design Docs at Google](https://www.industrialempathy.com/posts/design-docs-at-google/) (Malte Ubl): what goes in one, how long it should be, and when not to write one.
- [How Claude remembers your project](https://code.claude.com/docs/en/memory) (Anthropic): `CLAUDE.md`, `AGENTS.md`, imports and keeping instructions short.
