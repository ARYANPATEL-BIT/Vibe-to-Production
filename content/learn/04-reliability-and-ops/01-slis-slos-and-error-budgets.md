---
title: "SLIs, SLOs and error budgets"
description: "Measuring reliability from the user's side: SLIs, choosing an SLO, how much downtime 99%, 99.9% and 99.99% allow in a 30-day month, error budgets as the rule for when to ship features and when to fix reliability, and why an SLA must not be stricter than your providers'."
level: builder
---

## What it is

An **SLI** (service level indicator) is a number that measures how well your app is serving users, usually "good requests divided by all requests". An **SLO** (service level objective) is the target for that number, such as 99.9% over 30 days. The **error budget** is what the target leaves over: 100% minus the SLO, the share of requests allowed to fail. An **SLA** (service level agreement) is a promise to customers with a consequence attached, usually a refund. Think of a bus timetable: the SLI is how many buses were on time, the SLO is the target the depot sets itself, and the SLA is the refund printed on the ticket.

## Why it matters

Without a target, "is the app reliable enough?" has no answer, so every outage turns into an argument, and so does every feature launched during one. Aim for 100% and you never ship, because every change is a risk. Aim for nothing and users leave before you notice. And if you print a number in your terms of service without measuring it, you've promised something you can't check, often stricter than anything your own providers promise you.

## How it works

**Measure from the user's side.** An uptime monitor pinging `/api/health` tells you the server answers. It doesn't tell you whether people can sign in or save their work ([Observability](../../ship/06-observability.md)). A useful SLI counts real requests:

```text
  SLI  =  good requests / valid requests

  good:   answered without a 5xx error, and faster than the limit you chose (say 1 s)
  valid:  real user requests (not bots, not your health checks)
```

Pick one or two SLIs for what users care about most, such as page loads and saving data, not one for every endpoint. Google's SRE workbook prefers measuring as close to the user as you can, for example from the browser, because that's what the user experienced.

**Choose the target from what users need**, not from what last month happened to be. Not 100%: nothing reaches it, and chasing it stops all change. The SRE book's advice is to avoid absolutes and keep a margin.

**What each target allows.** In a 30-day month (43,200 minutes), computed rather than remembered:

```text
  SLO       error budget   if every failure were full downtime
  99%       1%             432 minutes   = 7 hours 12 minutes
  99.9%     0.1%           43.2 minutes
  99.99%    0.01%          4.32 minutes  = about 4 minutes 19 seconds
```

The budget is really counted in requests, not minutes. The workbook's example: at 99.9%, 3 million requests in four weeks leave a budget of 3,000 failed ones. A partial outage that fails 10% of requests for an hour spends what a full outage would in 6 minutes.

**An error budget is a decision rule, not a dashboard.** Agree in advance, in writing, what happens at each state, before anyone is arguing about a real outage:

```text
  budget left        ship features as normal
  budget spent       stop feature releases; fix reliability (bugs, alerts, tests,
                     rollbacks) until the SLI is back above the SLO
                     exceptions: security fixes and fixes for the outage itself
```

That's the shape of Google's own example policy. For a solo founder it's a promise to yourself: when the budget is gone, the next week goes on the cause, not the roadmap.

**SLO vs SLA.** An SLO is your internal target. An SLA is a contract: miss it and you owe something. The SRE book's test: if there's no explicit consequence, it's an SLO. Keep your SLA looser than your SLO, so you see trouble coming before you owe anyone money.

**Your providers cap what you can promise.** Your app needs your host and your database at the same time, so it can't be more available than both together ([Redundancy and failover](./02-redundancy-and-failover.md) does the arithmetic). And on their smaller plans, most providers promise nothing at all: Supabase's 99.9% uptime SLA is for Enterprise customers only, its pricing page lists it as "Not included" on Free, Pro and Team, and Vercel's 99.99% SLA is an Enterprise agreement.

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| Uptime ping as the SLI | Free, five minutes to set up | Misses broken logins, slow pages, errors behind a 200 |
| Request-based SLI | Measures what users experienced | Needs request counts from your host, logs or error tracker |
| Tight SLO (99.99%) | Users rarely notice failures | About 4 minutes a month: very little room to ship |
| Looser SLO (99% to 99.9%) | Room to move fast | Users notice more failures |
| Publishing an SLA | Enterprise customers expect one | Refunds when you miss; must sit below your providers' terms |

## Numbers to remember

- A 30-day month is 43,200 minutes. 99% allows 432 of them, 99.9% allows 43.2, 99.99% allows 4.32.
- Each extra nine divides the budget by 10.
- At low traffic, the budget is tiny: a 99.9% SLO over 500 requests allows no failures at all.
- Supabase: 99.9% uptime SLA, Enterprise only. Vercel: 99.99%, in its Enterprise SLA. Free and Pro plans: no SLA from either.

## Where it bites a vibe-coded app

"Add a reliability section to the pricing page." The AI writes:

```text
Enterprise-grade reliability: 99.99% uptime guaranteed.
If we miss it, you get 10% of your monthly fee back.
```

It's running on Vercel Hobby and Supabase Pro, which promise nothing, so the app has promised what its own providers won't. Four minutes a month is less than one slow database migration, and nobody measures it anyway: the only monitor pings `/api/health`, which stays green while sign-in fails.

The fix: measure good and total requests, pick an SLO users need, and let the budget decide what you work on. A small helper (TypeScript):

```ts
// slo: the target as a fraction, e.g. 0.999. good/total: request counts for the window (say, 30 days).
export function errorBudget(slo: number, good: number, total: number) {
  if (!(slo > 0 && slo < 1)) throw new Error("slo must be between 0 and 1, like 0.999");
  if (!Number.isInteger(good) || !Number.isInteger(total) || good < 0 || good > total) {
    throw new Error("good and total must be whole numbers, with 0 <= good <= total");
  }
  // Rounded first: in floating point, (1 - 0.999) * 3,000,000 is 3000.0000000000027.
  const allowedBad = Math.floor(Math.round((1 - slo) * total * 1e6) / 1e6);
  const bad = total - good;
  return {
    sli: total === 0 ? 1 : good / total,
    allowedBad,
    bad,
    remaining: allowedBad - bad,
    decision: bad === 0 || bad < allowedBad ? "ship features" : "freeze features, fix reliability",
  } as const;
}
```

Run on Node 24 with the workbook's 3 million requests:

```text
errorBudget(0.999, 2_998_200, 3_000_000)  allowedBad 3000  bad 1800  remaining 1200   ship features
errorBudget(0.999, 2_996_400, 3_000_000)  allowedBad 3000  bad 3600  remaining -600   freeze features, fix reliability
errorBudget(0.999, 499, 500)              allowedBad 0     bad 1     remaining -1     freeze features, fix reliability
```

The last line is the low-traffic trap: with 500 requests, one failure spends the whole month. Use a longer window or a looser target until traffic grows. And take "guaranteed" off the pricing page unless you have an Enterprise SLA behind it.

## Tell your AI

```text
Help me set up an SLO for this app. Don't change any code yet.
1. List the two or three user journeys that matter most (sign in, load the main page, save data, pay).
2. For each, propose an SLI as good requests / valid requests: what counts as good (no 5xx, under what latency), what counts as valid, and where we can get the counts (host logs, error tracker, analytics, our own logging).
3. Propose an SLO for each and show what it allows in a 30-day month in minutes and in failed requests at our current traffic.
4. Draft a one-paragraph error budget policy: what we do when budget is left, and what stops when it's spent.
5. Search the codebase and site copy for any uptime promise, "guarantee" or SLA wording, and check it against the plans we actually pay for at Vercel, Supabase and any other provider.
```

## Check your code

- [ ] At least one SLI counts real user requests, not only a health-check ping.
- [ ] Each SLO has a window (such as 30 days) and you know what it allows in minutes and requests.
- [ ] A written error budget policy says what stops when the budget is spent.
- [ ] Nothing on your site promises more uptime than your providers' plans promise you.
- [ ] Any SLA you sign is looser than your own SLO.

## Check yourself

1. How many minutes of full downtime does 99.9% allow in a 30-day month?
2. Your health check has been green all month, but sign-in failed for 2% of users for a day. Did you meet a 99.9% SLO on sign-in?
3. Why is "99.99% uptime guaranteed" a bad line for an app on Supabase Pro?

**Answers**

1. 43.2 minutes: 0.1% of 43,200.
2. Only just. If traffic is even, a day is 1/30 of the month, so 2% for a day is about 0.067% of the month's sign-ins: two thirds of the 0.1% budget gone in one day. The health check never saw it, which is why SLIs count real requests.
3. Supabase's uptime SLA is Enterprise only, so on Pro it promises nothing, and 99.99% allows just 4.32 minutes a month. You'd be guaranteeing more than your own database provider will.

## Go deeper

- [Service Level Objectives](https://sre.google/sre-book/service-level-objectives/) (Google SRE book): SLIs, SLOs and SLAs, and how to choose targets.
- [Implementing SLOs](https://sre.google/workbook/implementing-slos/) (Google SRE workbook): SLIs as good events over valid events, and error budgets in requests.
- [Example error budget policy](https://sre.google/workbook/error-budget-policy/) (Google SRE workbook): what stops when the budget is spent.
