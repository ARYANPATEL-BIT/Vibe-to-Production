---
title: "Practice problems"
description: "Eight short system design exercises with model answers: a waitlist with invites, a referral program, comments, a public API with keys, usage-based billing, a user data export, a CSV import, and a weekly AI summary email."
level: builder
---

## What it is

Eight small design problems a founder might actually meet, each with numbers and a short model answer. The answers are sketches: the hard part, the decision, and the lessons behind it.

## Why it matters

Reading designs feels like learning. Making one shows you what you skipped. Every problem here hides a mistake that costs money or leaks data.

## How it works

Read the problem, cover the rest, and go through [the design method](./01-the-design-method.md) on paper. Then compare. A different answer is fine if your numbers support it.

### 1. A waitlist with invites

20,000 people join in launch week. Inviting friends moves you up the list. You let in 500 people a day.

```text
Day one     assume 60%: 12,000 / 86,400 s = 0.14 a second, x 5 = 0.7 at peak
Emails      20,000 confirmations + 20,000 invitations = 40,000
Letting in  20,000 / 500 a day = 40 days
```

**Model answer.** The hard parts are email and cheating. Queue the confirmations and use your own sender, as in [Launch-day traffic spike](../09-case-studies/02-launch-day-traffic-spike.md). Count a referral only once the friend's email is confirmed, and cap the places one person can gain, because addresses are free to make ([Abuse and fraud prevention](../05-security-by-design/08-abuse-and-fraud-prevention.md)). Work out the position with a query instead of storing it, or every referral rewrites thousands of rows. Invitations are hashed, single-use and expire ([SaaS with teams and billing](../09-case-studies/03-saas-with-teams-and-billing.md)). And 40 days is long: let people in faster.

### 2. A referral program

5,000 customers pay $20 a month. When a friend you referred pays, you both get $10 of credit. Assume 1 in 10 customers refers someone each month.

```text
Referrals   5,000 x 10% = 500 a month
Credit      500 x 2 x $10 = $10,000 a month
New income  500 x $20     = $10,000 in their first month, so you earn from month two
A cheat     50 fake friends pay $20 each, then get refunds:
            spends $0, holds 50 x 2 x $10 = $1,000 of credit
```

**Model answer.** Give the credit after the refund period ends, triggered by a verified webhook and never by the success page ([Payments](../../ship/07-payments.md)). Each reward is a ledger entry keyed on the referral, so a repeated webhook adds nothing, and a later refund or chargeback adds a reversing entry ([Credits and wallet](../09-case-studies/09-credits-and-wallet.md)). Allow one referrer per customer, cap rewards per month, and refuse a friend who pays with the referrer's card.

### 3. Comments on articles

50,000 article views a day, 2,000 new comments.

```text
Reads     50,000 / 86,400 s = 0.58 a second, x 5 = 2.9 at peak
Writes    2,000 / 86,400 s  = 0.02 a second
Storage   2,000 x 365 x 500 bytes (assume) = 365 MB a year
```

**Model answer.** One table with the author's ID, an optional parent ID and one level of replies ([Data modeling](../01-building-blocks/06-data-modeling.md)). Page with a cursor, as in [Activity feed](../09-case-studies/06-activity-feed.md). Show what strangers type as text, never HTML ([Security](../../ship/02-security.md#5-input-validation-and-injection)). Row Level Security lets people write and change only their own comments ([Authorization models](../05-security-by-design/04-authorization-models.md)). Limit comments per account, hold links from new ones, and add a report button. Not yet: live updates, endless nesting.

### 4. A public API with keys

200 customers make 1,000 calls a day each. One customer's script gets stuck in a loop at 50 calls a second.

```text
Normal      200 x 1,000 = 200,000 / 86,400 s = 2.3 a second, x 5 = 12 at peak
The loop    50 x 86,400 s = 4,320,000 calls a day
            4,320,000 / 200,000 = 22 times everyone else together
```

**Model answer.** A key is a readable prefix plus 32 random bytes, shown once and stored as a SHA-256 hash. The prefix helps secret scanners spot a leaked key. Allow two live keys, so customers can swap without downtime ([Secrets management](../05-security-by-design/06-secrets-management.md)). Give each customer, not each key, a token bucket ([Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md)). An API call has no signed-in user, so your Row Level Security policies match nobody. Take the customer ID from the key's own row, never from the request, and send every query through one data access layer ([Backend for frontend](../06-architecture-patterns/04-backend-for-frontend.md)). Publishing is a one-way door: version it and write an ADR.

### 5. Usage-based billing

300 customers pay $0.01 per document processed, 1,000,000 documents a month.

```text
Events     1,000,000 / 2.6 million s = 0.38 a second
Income     1,000,000 x $0.01         = $10,000 a month
Losing 1%  10,000 x $0.01            = $100 a month
Storage    1,000,000 x 100 bytes (assume) = 100 MB a month
```

**Model answer.** Write one usage row in the same transaction that marks the document done, with the document's ID as a unique key, so a retry can't bill twice ([Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)). A worker sends the totals to Stripe with a fixed identifier for each customer and day ([Distributed transactions and sagas](../03-distributed-systems/07-distributed-transactions-and-sagas.md)). Stripe only promises to spot a repeated identifier for 24 hours, so compare your totals with Stripe's before invoices go out. Show customers their usage and let them set a cap: a surprise bill becomes a chargeback.

### 6. "Download all my data"

10,000 users, and 1% ask each month. An export averages 50 MB, and the largest is 5 GB.

```text
Exports    10,000 x 1% = 100 a month
Egress     100 x 50 MB = 5 GB x $0.09 = $0.45 a month (Supabase, past the included amount)
Average    50 MB / 4.5 MB = 11 times what a Vercel function may return without streaming
Largest    5,000 MB / 20 MB a second (assume) = 250 s just to read the files
```

**Model answer.** Save an export row, queue a job, and write the file to a private bucket ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)). Exports are what account thieves want, so ask for a fresh sign-in, email the owner, link to a signed-in page instead of the file, and hand out a 60-second URL there ([File sharing](../09-case-studies/07-file-sharing.md)). Allow one a day, and delete it after a week. Keep one list of where personal data lives, and use it for deletion too ([Data pipelines](../07-data-at-scale/03-data-pipelines.md)).

### 7. Importing a CSV

A customer uploads 50,000 contacts, about 200 bytes each.

```text
File          50,000 x 200 bytes = 10 MB, over Vercel's 4.5 MB body limit
One by one    50,000 x 5 ms (assume)             = 250 s
In batches    50,000 / 1,000 = 50 x 0.1 s (assume) = 5 s
```

**Model answer.** Upload straight to storage ([Object storage and uploads](../01-building-blocks/11-object-storage-and-uploads.md)), then let a job parse it into a staging table. Show the customer the bad rows before anything changes. Then upsert the good ones in batches, on team ID plus email, so a repeated import duplicates nothing. Remove repeats within the file first: Postgres refuses an upsert that touches one row twice. The team ID comes from the job, never from a column in the file ([Multi-tenancy](../05-security-by-design/05-multi-tenancy.md)).

### 8. A weekly AI summary email

5,000 teams get a summary of their week: 8,000 tokens in, 500 out, at example prices of $3 and $15 per million.

```text
One summary   8,000 x $3/M + 500 x $15/M = $0.024 + $0.0075 = $0.0315
Every team    5,000 x $0.0315  = $157.50 a week
Batch API     50% off          = $78.75 a week
Skip quiet teams (assume 40%)  = $78.75 x 60% = $47.25 a week
In a loop     5,000 x 10 s (assume) = 50,000 s = 13.9 hours
```

**Model answer.** Use a batch API ([Cost control](../08-ai-systems/03-cost-control.md)) and skip teams with nothing to report. Key each email on team, week and recipient, and check preferences when sending ([Notification system](../09-case-studies/05-notification-system.md)). A summary may use only what every recipient can open. Outsiders' text may steer the model, so render no links or images from its output ([Prompt injection](../08-ai-systems/07-prompt-injection.md)).

## Trade-offs

| Way to practise | Good for | Weak at |
|---|---|---|
| On paper, then compare | Seeing what you forget | Nobody argues back |
| With an AI as the interviewer | Follow-up questions | It may praise a weak answer |
| On your own product | Useful the same day | No model answer |

## Numbers to remember

- In these problems, normal load never passes 12 requests a second.
- The hard part was money, trust or a limit every time.

## Where it bites a vibe-coded app

Give an AI problem 2 as "add a referral program" and you tend to get the short version:

```text
/signup?ref=42   ->   after signup: credits = credits + 10 for user 42 and for the new user
```

It has no payment check, limit or record, and the code is guessable. A script that signs up 1,000 addresses earns user 42 1,000 x $10 = $10,000 of credit. The fix is the model answer above, and the estimate showed the problem before any code existed.

## Tell your AI

```text
Be my system design interviewer. Give me one small problem about my product: [what it does]. Include the numbers I need.
1. Wait for my answer. Don't give hints unless I ask.
2. Then ask up to 3 follow-ups, chosen from: what if it runs twice, what if two people do it at once, what if it stops halfway, what if someone cheats, what does it cost at 10 times the size.
3. Check my arithmetic and show any mistake.
4. Finish with the one thing that would have hurt most in production, the simplest fix, and what I planned that I don't need yet. Don't soften it.
```

## Check your code

- [ ] Every reward, charge or email has a unique key, so a repeat does nothing.
- [ ] Money and access change only after a verified webhook.
- [ ] Owner and team IDs come from the session, the key or the job, never from the request or a file.
- [ ] Anything that could pass a time or size limit runs as a job.
- [ ] You worked out what one cheat or runaway script could cost.

## Check yourself

1. Problems 2 and 5 both rely on a unique key. What does each key stop?
2. Why does problem 6 link to a signed-in page instead of the file?
3. Which problem would you get wrong by designing for load?

**Answers**

1. In 2, a repeated webhook giving the reward twice. In 5, a retried job billing the same document twice.
2. Emails get forwarded. A link to a page still needs a sign-in; a link to the file needs nothing.
3. All of them. The damage comes from cheating, repeats, leaks and limits, not load.

## Go deeper

- [Behind GitHub's new authentication token formats](https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/) (GitHub): why API keys have a prefix and a checksum.
- [Record usage for billing](https://docs.stripe.com/billing/subscriptions/usage-based/recording-usage-api) (Stripe): meter events, their identifiers and the time limits on reporting.
