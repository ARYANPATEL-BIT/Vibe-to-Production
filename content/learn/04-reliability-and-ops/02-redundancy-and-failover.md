---
title: "Redundancy and failover"
description: "Single points of failure, what Vercel and Supabase already make redundant and what they don't, why availability multiplies across dependencies in series, availability zones versus regions, why most apps should stay in one region, and status pages."
level: builder
---

## What it is

**Redundancy** means having more than one of something, so losing one doesn't stop the app. **Failover** is switching to the spare when the main one fails, automatically or by hand. A **single point of failure** is any part with no spare: when it stops, everything that depends on it stops too. A plane has two engines so it can fly on one, but it still has one pilot's seat.

## Why it matters

Every service your app needs on each request is a place it can go down, and their failures add up. You can't remove all of them, and paying for redundancy you don't need costs money and adds new ways to fail. What you can do is know where your single points of failure are, which ones your providers already cover, and what your app does when one of them is down ([Reliability](../../ship/05-reliability.md#7-depend-on-fewer-things)).

## How it works

**Availability zones and regions.** In AWS's words, regions are "separate geographic areas", and availability zones are "multiple, isolated locations within each Region", close enough to talk in a millisecond or two ([Latency and bandwidth](../00-foundations/08-latency-and-bandwidth.md)). A fire or power cut takes out one zone; a region failing whole is a much bigger event.

**What your providers already do.**

- **Vercel**: functions have "multiple availability zone redundancy by default", and static files are deployed to every region. Functions run in one region unless you choose more: Hobby gets one, Pro up to five. Automatic failover to another region when the default is out of service is an Enterprise feature.
- **Supabase**: "each Supabase project is deployed to one primary region", as one primary database. Its docs offer read replicas for resilience to a disk failure, on paid plans ([Replication and read replicas](../02-scaling/04-replication-and-read-replicas.md)). They don't describe an automatic standby for the primary. On most plans, your database is a single point of failure, and only backups protect the data itself ([Backups and disaster recovery](./04-backups-and-disaster-recovery.md)).
- **Nobody covers** your email provider, your payment provider, your AI provider, your domain's DNS, or a bad deploy or migration. Those are yours.

**Dependencies in series multiply.** If a page needs the host *and* the database *and* the payment provider, it works only when all of them work at once:

```text
  host 99.99%  x  database 99.9%                     =  0.9999 x 0.999          = 99.89%
  host 99.99%  x  database 99.9%  x  another 99.9%   =  0.9999 x 0.999 x 0.999  = 99.79%

  in a 30-day month:   99.89% allows about 47.5 minutes down
                       99.79% allows about 90.7 minutes down
```

Each dependency you add lowers the ceiling, and these are the best case: the 99.99% and 99.9% are Enterprise SLAs, and smaller plans promise nothing ([SLIs, SLOs and error budgets](./01-slis-slos-and-error-budgets.md)).

**Spares in parallel multiply the other way.** If you have two independent email providers and switch automatically, email fails only when both fail at once: 1 − (0.001 × 0.001) = 99.9999% from two 99.9% services. That only holds if the failover really works and the two don't share a cause, such as one bad API key format you send to both.

**Why most apps should stay in one region.** Put your functions in the same region as your database, and keep them both there. Running in several regions sounds safer, but the database is still in one place, so code in the other regions pays a long round trip on every query ([Where code runs](../00-foundations/03-where-code-runs.md)). Making the data itself multi-region means replication, failover and the consistency trade-offs in [CAP and PACELC](../03-distributed-systems/04-cap-and-pacelc.md), at many times the cost. For most apps, the failures that actually happen are a bad deploy, a broken migration or one provider's outage. Practised rollbacks, backups and graceful degradation ([Circuit breakers and graceful degradation](./03-circuit-breakers-and-graceful-degradation.md)) protect you from those, and a second region doesn't.

**Status pages.** Vercel and Supabase both publish status pages with each component listed by region. Subscribe to the ones for your providers (Vercel's offers email, SMS, Slack, webhooks and RSS), so you hear about their outages before your users tell you.

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| One region, functions next to the database | Fast queries, simple, cheap | A region outage takes you down |
| Functions in several regions, one database | Lower latency for visitors far away, for pages that don't query | Every query from far regions pays the long trip |
| Read replica | Reads survive a primary disk failure; more read capacity | Paid plans; replication lag; writes still need the primary |
| Second provider for email or SMS | Keeps a critical message flowing | Two integrations to maintain and test |
| Multi-region database | Survives a region outage | Expensive, complex, consistency trade-offs |

## Numbers to remember

- In series, multiply: 99.99% × 99.9% = 99.89%, about 47.5 minutes a month.
- Two independent 99.9% spares with working failover: 99.9999%.
- Vercel: multi-AZ functions by default; Hobby 1 region, Pro 5; regional failover on Enterprise.
- Supabase: one primary region per project; replicas on paid plans; uptime SLA on Enterprise only.
- Upstash: a 99.99% SLA, only with its Prod Pack add-on or Enterprise. Stripe's general Services Agreement has no uptime SLA.

## Where it bites a vibe-coded app

"Make the app highly available." Your Supabase project is in AWS's `us-east-1`. The AI, on a Pro plan, adds:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "regions": ["iad1", "fra1", "hnd1"]
}
```

Visitors in Europe and Asia now reach functions in Frankfurt and Tokyo, and every database query from there crosses an ocean, often 50 to 150 ms each ([Where code runs](../00-foundations/03-where-code-runs.md)). A page with five queries in a row gets slower, not faster. It isn't failover either: if one region goes down, Vercel doesn't move its traffic elsewhere unless you're on Enterprise with failover regions set. The real single point of failure, the one database, is untouched.

The fix is one region, next to the data:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "regions": ["iad1"]
}
```

`iad1` is Washington, D.C., Vercel's default and the closest to `us-east-1` in North Virginia. Then spend the effort where failures actually come from: write down each dependency, its SLA on your plan (often none), and what the app does without it.

## Tell your AI

```text
Map this app's single points of failure. Don't change any code yet.
1. List every service a request depends on: host, database, auth, storage, cache, email, payments, AI, DNS, anything else.
2. For each: which plan we're on, whether that plan has an uptime SLA (check the provider's own SLA page, and say "none" if it doesn't), and what our app does when it's down.
3. Which ones are needed on every request (in series), and what's their combined availability if each met its SLA?
4. Which region runs our functions (vercel.json "regions" or project settings) and which region is the database in? Flag any function that queries the database from a different region.
5. Suggest the cheapest change for the most important gap. Don't propose multi-region unless I have customers who need it.
```

## Check your code

- [ ] Functions run in the same region as the database.
- [ ] You have a list of dependencies with each one's SLA on your plan, or "none".
- [ ] Non-essential services (AI, analytics, chat) failing doesn't take down core pages.
- [ ] You're subscribed to your providers' status pages.
- [ ] Your database is protected by backups you've restored, whatever else you run.

## Check yourself

1. Your app needs Vercel (99.99%) and Supabase (99.9%) on every request. What's the best availability you can expect, and why is it "best"?
2. You add a function region in Tokyo, but your database stays in North Virginia. What happens to Tokyo visitors' pages that query the database?
3. What's the difference between an availability zone and a region?

**Answers**

1. 0.9999 × 0.999 ≈ 99.89%, about 47.5 minutes down a month. It's the best case: those figures are Enterprise SLAs, smaller plans have none, and your own deploys and code add failures on top.
2. They get slower. Each query travels from Tokyo to Virginia and back, and pages with several queries pay it several times. Keep functions that query in the database's region.
3. A zone is an isolated location inside a region; a region is a separate geographic area holding several zones. Cloud designs plan for losing one zone, and Vercel's functions already span several. Losing a whole region is a much bigger event.

## Go deeper

- [Regions and Zones](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-regions-availability-zones.html) (AWS): what regions and availability zones are.
- [Static stability using Availability Zones](https://builder.aws.com/content/3K9SiqiJ369TGkkGzqPM95BuYWI/static-stability-using-availability-zones) (Amazon Builders' Library): designing so that losing a zone doesn't need a scramble.
- [Configuring regions for Vercel Functions](https://vercel.com/docs/functions/configuring-functions/region) (Vercel): default region, limits per plan and failover.
