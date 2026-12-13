---
title: "Alerting and on-call"
description: "Alerting on symptoms users feel instead of every error, page versus ticket, SLO burn-rate alerts, alert fatigue, on-call for a solo founder with one channel to the phone and runbooks, and dead-man's-switch alerts for jobs that silently stop."
level: builder
---

## What it is

An **alert** is a message your monitoring sends when something needs a person. A **page** is an alert that interrupts you now, on your phone, day or night. A **ticket** can wait for working hours. Being **on-call** means being the one who answers pages. A **dead-man's switch** alerts when an expected signal *stops* arriving, like the handle a train driver must keep pressing. A smoke alarm is the model for a good page: rare, loud, and when it goes off, you act.

## Why it matters

Too few alerts and customers find your outages for you. Too many and you stop reading them, which is worse, because you still think you're covered. Google's SRE book warns that frequent low-priority alerts cause "serious alerts to be treated with less attention than necessary". And some failures produce no errors at all: a nightly job that never starts sends nothing.

## How it works

**Alert on symptoms, not causes.** The SRE book says monitoring answers two questions: "what's broken, and why?" *What's broken* is a symptom users feel: sign-in failing, pages slow, the site down. *Why* is a cause: a database error, a provider timeout. Page on symptoms, and look at causes once you're investigating. The book's test for a page: urgent, actionable, and "actively or imminently user-visible".

**Page, ticket or neither.**

```text
  page     phone, now        sign-in or saving failing fast (SLO burn), site down
  ticket   next morning      a new error type, a slow budget burn, a job that didn't run
  neither  dashboard only    single errors, 4xx from bots, CPU at 60%
```

**Burn-rate alerts.** [SLIs, SLOs and error budgets](./01-slis-slos-and-error-budgets.md) defined the error budget. **Burn rate**, in the SRE workbook's words, is "how fast, relative to the SLO, the service consumes the error budget". At a burn rate of 1, you use exactly the whole budget by the end of the window. The workbook's recommended alerts for a 99.9% SLO, from its Table 5-8:

```text
  Severity   Long window   Short window   Burn rate   Error budget consumed
  Page       1 hour        5 minutes      14.4        2%
  Page       6 hours       30 minutes     6           5%
  Ticket     3 days        6 hours        1           10%
```

The arithmetic for the first row, with the workbook's formula (budget consumed = burn rate × window ÷ period) and a 30-day period of 720 hours: 14.4 × 1 ÷ 720 = 0.02, so 2% of the month's budget spent in one hour. At 99.9%, the budget is 0.1% of requests, so a burn rate of 14.4 means 1.44% of requests failing.

An alert needs both windows burning that fast: the long one shows enough budget is gone to matter, and the short one, which the workbook suggests be 1/12 as long, shows it's still happening.

**Low traffic.** The workbook warns that at 10 requests an hour, one failure is a 10% error rate. Until traffic is steady, page on an uptime check of a real page, such as sign-in, and use burn rate only for tickets.

**Dead-man's switches** watch backups, scheduled jobs and queue workers. The job pings a unique URL when it finishes, and the monitor alerts if no ping arrives within the period plus a grace time. With a 1-hour period and 5 minutes' grace, it alerts 1 hour 5 minutes after the last ping. Ping at the end, only after success; a job that pings at the start and then crashes looks healthy. The [backup workflow's heartbeat](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/guardrails/README.md#optional-nightly-database-backup) from [Backups and disaster recovery](./04-backups-and-disaster-recovery.md) pings only after the upload succeeds.

**On-call for a solo founder.** You're the whole rotation, so protect it:

- **One channel to your phone.** All pages arrive one way, with a notification that breaks through. On free plans that's usually email or chat: Sentry's free plan alerts by email (Slack and other integrations need a paid plan), and Better Stack's free plan sends Slack and email. Phone calls and SMS are paid or credit-based at Better Stack, Healthchecks.io and UptimeRobot. Give page alerts a loud mail rule, and send the rest to a folder you read each morning.
- **A runbook for each page:** what it means, the first three things to check, how to roll back ([Deploys, rollbacks and feature flags](./08-deploys-rollbacks-and-feature-flags.md)), and who to tell. At 3 a.m., a list beats thinking.
- **Count your pages.** The SRE book's limit is two incidents per 12-hour shift, with a median of zero. Delete or fix any alert that wakes you for something that needs no action.

## Trade-offs

| Alert on | Catches | Misses or costs |
|---|---|---|
| Every error | Everything, at first | Muted within a week |
| New error types, as a digest | New bugs, without repeats | Old bugs getting worse |
| Uptime check | The site being down | Broken sign-in behind a 200 |
| SLO burn rate | What users feel, scaled by impact | Needs request counts; noisy at low traffic |
| Dead-man's switch | Jobs that silently stop | One more check per job |

## Numbers to remember

- Burn rate 14.4 for an hour spends 2% of a 30-day budget; at 99.9%, that's 1.44% of requests failing.
- Short window: 1/12 of the long one.
- SRE book: at most 2 incidents per 12-hour shift; median zero.
- Free plans: Sentry has email alerts and 1 cron monitor; Healthchecks.io monitors 20 jobs; Better Stack has 10 monitors and heartbeats.

## Where it bites a vibe-coded app

"Email me whenever something goes wrong." The AI adds this to every `catch`, or an alert rule on every event:

```ts
} catch (error) {
  await sendEmail({ to: "me@example.com", subject: "ERROR", text: String(error) });
  throw error;
}
```

Within a week it's 300 emails a day: bots sending junk, expired sign-in links, and every tab left open across a deploy calling a server action the new build doesn't have ([Deploys, rollbacks and feature flags](./08-deploys-rollbacks-and-feature-flags.md)). You add a filter that skips the inbox. On Saturday, sign-in breaks for everyone. Its emails land in the filtered folder with the rest, and you hear about it on Monday from a customer.

The fix: replace per-error emails with a digest of new issue types, page on an uptime check of the sign-in page and on its SLO's burn rate, and give every scheduled job a heartbeat. If you count good and total requests yourself, from your logs or a table, the burn-rate check is short:

```ts
// Multiwindow, multi-burn-rate alerts, using the SRE workbook's recommended
// parameters for a 99.9% SLO (Table 5-8). Both windows must burn fast for an alert:
// the long one shows it's serious, the short one shows it's still happening.
const RULES = [
  { alert: "page", longHours: 1, shortHours: 5 / 60, burnRate: 14.4 },
  { alert: "page", longHours: 6, shortHours: 0.5, burnRate: 6 },
  { alert: "ticket", longHours: 72, shortHours: 6, burnRate: 1 },
] as const;

export type Counts = { good: number; total: number };
export type Alert = (typeof RULES)[number]["alert"] | "none";

// Burn rate: how many times faster than "exactly on budget" errors are arriving.
export function burnRate(errorBudget: number, { good, total }: Counts): number {
  return total === 0 ? 0 : (total - good) / total / errorBudget;
}

// countsFor(hours) returns good and total requests for the last `hours` (from your logs or host).
export function checkBurn(errorBudget: number, countsFor: (hours: number) => Counts): Alert {
  for (const rule of RULES) {
    const long = burnRate(errorBudget, countsFor(rule.longHours));
    const short = burnRate(errorBudget, countsFor(rule.shortHours));
    // The tiny allowance stops floating point turning exactly 14.4 into 14.399999.
    if (long >= rule.burnRate - 1e-9 && short >= rule.burnRate - 1e-9) return rule.alert;
  }
  return "none";
}
```

Run it every few minutes from a scheduled job, which gets its own heartbeat. One local test on Node 24, simulating 2,000 requests a minute against a 99.9% SLO (`checkBurn(0.001, ...)`):

```text
normal: 0.05% errors                     burn 5m   0.5 1h   0.5 6h   0.5 3d   0.5  -> none
sign-in broken 90 min: 2%                burn 5m  20.0 1h  20.0 6h   5.4 3d   0.9  -> page
slow leak 8 hours: 0.7%                  burn 5m   7.0 1h   7.0 6h   7.0 3d   1.2  -> page
background 3 days: 0.15%                 burn 5m   1.5 1h   1.5 6h   1.5 3d   1.5  -> ticket
30 min at 5%, ended 10 min ago           burn 5m   0.5 1h  25.3 6h   4.6 3d   0.8  -> none
```

The slow leak pages through the 6-hour rule, not the 1-hour one. The last line is the short window at work: the hour still burns at 25, but the last 5 minutes are back to normal, so nothing pages for an outage that's already over.

## Tell your AI

```text
Review how this app alerts me. Don't change anything yet.
1. List every alert, email, webhook or notification our code or tools send when something fails, and roughly how many a day each would send.
2. Sort them into page (users are affected now), ticket (next working day) and remove, with a reason for each.
3. Propose an uptime check on a real user page, not only /api/health, and a burn-rate alert for sign-in using the SRE workbook's 99.9% table: page at 14.4 over 1 h and 5 min, or 6 over 6 h and 30 min; ticket at 1 over 3 days and 6 h. Tell me where our request counts would come from.
4. List every scheduled job (cron, GitHub Actions, pg_cron, queue workers) and whether it pings a dead-man's switch after it succeeds.
5. Draft a five-line runbook for each page.
```

## Check your code

- [ ] No code emails or messages you on every error.
- [ ] Pages fire only for symptoms users feel, through one channel that reaches your phone.
- [ ] New error types go to a digest or ticket, not a page.
- [ ] Every scheduled job pings a heartbeat after it succeeds.
- [ ] Every page has a runbook.
- [ ] You've triggered each alert once on purpose and seen it arrive.

## Check yourself

1. Against a 99.9% SLO, 2% of requests have failed for the last hour and are still failing. Page, ticket or nothing?
2. Why does a burn-rate alert need a short window as well as a long one?
3. Your backup job pings its heartbeat at the start of each run. What does that miss?

**Answers**

1. Page. A 2% error rate against a 0.1% budget is a burn rate of 20, above 14.4 in both the 1-hour and the 5-minute window.
2. The long window shows enough budget is gone to matter; the short one shows it's still going on. Without it, the alert keeps firing for up to an hour after the problem stops.
3. A run that starts and then fails still pinged, so the monitor thinks it worked. Ping only after the backup has been uploaded.

## Go deeper

- [Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/) (Google SRE workbook): burn rates, multiple windows, and the tables above.
- [Monitoring distributed systems](https://sre.google/sre-book/monitoring-distributed-systems/) (Google SRE book): symptoms versus causes, and why every page must be actionable.
- [Healthchecks.io documentation](https://healthchecks.io/docs/): how a dead-man's switch check works, with period and grace time.
