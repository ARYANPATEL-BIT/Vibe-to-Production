---
title: "The design method"
description: "One repeatable sequence for designing any system: requirements, estimates, API, data model, a diagram, deep dives, bottlenecks and failure modes, and what not to build yet, applied step by step to a file-sharing product."
level: foundation
---

## What it is

The design method is eight questions you answer in the same order for every product, before anyone writes code. Each answer narrows the next one, so by the time you pick technology there's usually little left to argue about. It works like a recipe: the dishes differ, but you always read the order before you turn on the oven.

Every [case study](../09-case-studies/index.md) in this curriculum follows most of this sequence. This lesson shows the sequence itself.

## Why it matters

Most bad designs start in the middle. Someone picks a database or a queue, then bends the product to fit. The expensive mistakes are also the ones made first: who owns a row, what money looks like in the tables, which promise the API makes. Those are [one-way doors](../06-architecture-patterns/07-choosing-an-architecture.md), and an hour of questions is cheaper than a migration.

The order also protects you from your AI. Ask for "a scalable architecture" and you get a list of products. Ask these eight questions and you get a design with a reason behind each part.

## How it works

```text
  1 requirements --> 2 estimates --> 3 API --> 4 data model --> 5 diagram
        ^                                                          |
        |   a number or a hard part changes an earlier answer      v
        +------------------------------------------------- 6 deep dives
                                                                   |
      8 what not to build yet  <--  7 bottlenecks and failures  <--+
```

**1. Requirements.** What must it do, for whom, and how well? Split it into what it does (functional) and how fast, safe and available it must be (non-functional). Write numbers, even guessed ones. "Private" isn't a requirement; "a revoked link stops working within a minute" is.

**2. Estimates.** Turn those numbers into requests a second, storage, bandwidth and money ([Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md)). You're looking for the one line that's far bigger than the rest, because that's what the design is about.

**3. API.** List every action and who may call it. The "who" column is your access control, written before there's any code to get it wrong.

**4. Data model.** Tables, keys, constraints, and who can read and write each row ([Data modeling](../01-building-blocks/06-data-modeling.md)). Put a rule in the database whenever the database can enforce it.

**5. Diagram.** Draw the parts and one request travelling through them. If a box has no arrow you can explain, delete it.

**6. Deep dives.** Pick the two or three parts that could sink the product and work them out properly. They're rarely the parts you enjoy. Ask what happens when two people do it at once, when it runs twice, and when someone lies to it.

**7. Bottlenecks and failure modes.** What runs out first: money, connections, disk, or your attention? Then go along every arrow in the diagram and ask what the user sees when it's slow or down ([Circuit breakers and graceful degradation](../04-reliability-and-ops/03-circuit-breakers-and-graceful-degradation.md)).

**8. What not to build yet.** List what you left out, and the number that would change your mind. Without that list, the next person, or the next AI session, adds it back.

Expect to go round more than once. A deep dive often adds a table, or kills a requirement.

**The method on a real case.** Here's [File sharing](../09-case-studies/07-file-sharing.md), one line per step. The case study has the working and the SQL.

| Step | What it produced |
|---|---|
| 1. Requirements | Upload up to 200 MB, share by link, revoke within a minute, 2 GB per user. 10,000 users, 20,000 downloads a day of 10 MB |
| 2. Estimates | 20,000 / 86,400 s = 0.23 downloads a second. Storage $104 a month, bytes leaving storage $652.50 |
| 3. API | Seven rows. "Anyone with the link" may call only two of them, and workers' calls are never open to browsers |
| 4. Data model | Files, share links that store a hash of the token, and a quota row per user |
| 5. Diagram | Files go straight from the browser to storage. The server only decides |
| 6. Deep dives | Links you can take back, a quota the browser can't argue with, scanning uploads |
| 7. Bottlenecks | Money, not load: one 200 MB file downloaded 50,000 times costs $900. So every link has a download limit |
| 8. Not yet | A cache, read replicas, a second region. At 0.23 a second, times 5 for the busy hour, that's 1.2 requests a second |

Step 2 did most of the work. Traffic turned out to be tiny and downloads turned out to be the bill, so the design spends its effort on limits instead of speed. Someone who started with "how do we scale it?" would have built a cache and missed the $900 link.

## Trade-offs

| How much design | Good for | Risk |
|---|---|---|
| None, just prompt | A throwaway prototype, a screen | One-way doors chosen by accident |
| The eight steps on one or two pages | A new product, a feature with money or private data | An hour or two before the first code |
| A long document with every detail | Several teams that must agree | Out of date before it's finished |

## Numbers to remember

- 1 day is about 100,000 seconds, and a busy hour is about 5 times the average.
- Design for about 10 times your 12-month estimate, not for "millions of users".
- Two or three deep dives. If everything is a deep dive, you haven't found the hard part.

## Where it bites a vibe-coded app

You ask for "a file-sharing app, production-ready". The AI starts at step 5:

```text
  Next.js + S3 + CloudFront
  Redis            "to cache file metadata"
  a worker fleet   "to process uploads"
  Postgres with a read replica
```

It looks like a design, and it answers none of the questions that matter. Who may open a link? Can you take one back? What does a popular file cost? There's a cache for about one request a second and no download limit, so the first file that gets shared widely is the first surprise on your bill.

The fix isn't a better list of products. Go back to step 1 and make every box point to a requirement or a number. Here that deletes the cache, the replica and the fleet, and adds a limit, an expiry and a hash.

## Tell your AI

```text
Take me through designing [what you're building] one step at a time. Don't write code, and don't name any product or technology before step 5.

1. Requirements: ask me at most 5 questions, then write what it does, how fast, safe and available it must be, and the numbers to design for. Mark every number I didn't give you as an assumption.
2. Estimates: requests per second (average and peak), storage, bandwidth and monthly cost, with the arithmetic shown. Name the one line that's far bigger than the others.
3. API: every action, and who may call it.
4. Data model: tables, keys, constraints, and who can read and write each row.
5. Diagram: plain text, with one request travelling through it. For every box, name the requirement or number that needs it. Delete boxes that have none.
6. Deep dives: the 2 or 3 hardest parts. For each: what if two people do it at once, what if it runs twice, what if someone lies to it?
7. Bottlenecks and failures: what runs out first, and what the user sees when each arrow is slow or down.
8. What not to build yet: each thing you left out, and the number that would make it worth it.

Stop after each step and wait for my OK. If a later step changes an earlier answer, say so and go back.
```

When you want the result as a document, the [design prompt](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/prompts/07-design.md), or `/vibe:design`, writes it to `DESIGN.md`.

## Check your code

- [ ] Every requirement can be tested, and the important ones have a number.
- [ ] The estimates show their arithmetic, and you can name the biggest line.
- [ ] Every action says who may call it.
- [ ] Every box in the diagram points to a requirement or a number.
- [ ] Each deep dive covers two at once, twice, and a caller who lies.
- [ ] "What not to build yet" isn't empty, and each item has a number.

## Check yourself

1. Why do estimates come before the API and the data model?
2. In File sharing, what would you have built wrongly if you'd skipped step 2?
3. An AI's diagram has a Redis box. What do you ask?

**Answers**

1. They show which part is hard. If downloads are the bill, the data model needs a download limit; if writes are, it needs something else.
2. Probably a cache, for about one request a second, and no limit on downloads, which is where the money goes.
3. Which requirement or number needs it, and what happens without it. If nobody can say, it moves to "what not to build yet".

## Go deeper

- [Yagni](https://martinfowler.com/bliki/Yagni.html) (Martin Fowler): "you aren't gonna need it", and the four costs of building something too early.
- [The System Design Primer](https://github.com/donnemartin/system-design-primer): free, with a similar step-by-step approach and many worked problems.
