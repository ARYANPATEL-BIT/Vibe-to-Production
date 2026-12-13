---
title: "Incident response and postmortems"
description: "What to do when production breaks: detect, stop the damage by rolling back first, communicate, fix, then write a blameless postmortem, with incident roles when you're alone, a timeline, and when a data exposure creates legal duties to notify."
level: foundation
---

## What it is

An **incident** is anything that is hurting users or their data right now and needs you to act: an outage, a bad deploy, data lost or exposed. **Incident response** is what you do from noticing to fixed. A **postmortem** is the write-up afterwards, in Google's words "a written record of an incident, its impact, the actions taken to mitigate or resolve it", plus its causes and follow-up actions. **Blameless** means it looks for causes "without indicting any individual or team". It's a fire drill: who does what is settled before the alarm, not during it.

## Why it matters

Under pressure, people and AI agents fix forward: a quick hotfix, a migration run by hand, another deploy, and one incident becomes two. Evidence disappears while you work: Vercel keeps runtime logs for an hour on Hobby ([Logs, metrics and traces](./06-logs-metrics-and-traces.md)). And if personal data was exposed, some laws start a clock the moment you become aware of it.

## How it works

**The order.** Google's SRE workbook lists it: assess the impact, mitigate it, find the root cause, and once it's over, fix the cause and write the postmortem. In its words, "Google always aims to first stop the impact of an incident, and then find the root cause."

```text
  detect    an alert, a customer, a provider's status page     write down the time
  stop it   roll back, turn a flag off, disable a route        before you know why
  tell      affected users: status page or email
  fix       the smallest change, with a test that fails without it
  learn     a blameless postmortem within a few days
```

**Stop the damage first.** If a deploy started it, roll back, remembering that a rollback doesn't undo migrations ([Deploys, rollbacks and feature flags](./08-deploys-rollbacks-and-feature-flags.md)). If one feature is the problem, turn off its kill switch. If data is leaking, close the leak first.

**Keep the evidence.** Before it expires, export the logs that cover the incident: request IDs, which records were read, by whom. Don't delete the rows or accounts involved until you've written down what happened.

**Roles, even alone.** The workbook names three. The **Incident Commander** "commands and coordinates", the **Operations Lead** applies the fixes, and the **Communications Lead** is "the public face of the incident response team", sending regular updates. Alone, you're all three, so switch on purpose: every 30 minutes, stop fixing and send an update. Let your AI agent be the operations hands, never the commander. The [incident prompt](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/prompts/06-incident.md), also available as `/vibe:incident`, sets it up that way: it tells you to roll back first and asks before running migrations, deleting anything or deploying.

**Keep a timeline** as you go, in UTC, one line per event:

```text
  14:02 UTC  page: sign-in burn rate 20
  14:05      Vercel logs: 500s on /login since deploy 8f3c2a1 at 13:51
  14:07      Instant Rollback to 41b9e07
  14:10      sign-in errors back to normal
  14:25      email to the 31 users who saw errors
```

It's the postmortem's spine and, after a data exposure, your record of when you became aware.

**The postmortem.** The SRE book's triggers include user-visible downtime beyond a threshold, "data loss of any kind", a rollback or other intervention by whoever's on call, a long resolution time, and a monitoring failure. Cover what happened, the impact, the timeline, the causes, what went well, and action items, each with an owner. It "assumes that everyone involved in an incident had good intentions", including your past self and your AI agent. The useful question is what let a bad migration reach production unreviewed, not who typed it.

**When a data exposure creates legal duties.** This isn't legal advice: read the law that applies to your users, and pay a lawyer for anything real ([Legal and privacy](../../ship/08-legal-and-privacy.md)). From the laws' own text:

- **GDPR** (users in the EU). A personal data breach is "a breach of security leading to the accidental or unlawful destruction, loss, alteration, unauthorised disclosure of, or access to, personal data". Article 33(1): notify the supervisory authority "without undue delay and, where feasible, not later than 72 hours after having become aware of it", unless the breach "is unlikely to result in a risk to the rights and freedoms of natural persons". Later than 72 hours, include "reasons for the delay". Information may come "in phases" (33(4)), and you must document every breach, notified or not (33(5)). Article 34(1): when it's "likely to result in a high risk", tell the people affected "without undue delay". Your vendors, as processors, must tell you "without undue delay" (33(2)).
- **India, DPDP Act 2023**, section 8(6): after a personal data breach, the Data Fiduciary "shall give the Board and each affected Data Principal, intimation of such breach in such form and manner as may be prescribed". The Act sets no deadline itself; the form and timing are in the DPDP Rules, 2025, so read their breach rule before relying on any deadline. The Act's Schedule sets the penalty for failing to give notice: it "may extend to two hundred crore rupees".
- **India, CERT-In** directions of 28 April 2022: service providers, intermediaries, data centres and body corporates must report listed cyber incidents, which include "Data Breach" and "Data Leak", to CERT-In "within 6 hours of noticing such incidents".

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| Roll back first | Damage stops in minutes | New features gone for now; migrations stay |
| Fix forward | Keeps the new version | Under pressure, often a second incident |
| Telling users early | Trust; fewer support emails | Admitting it before you know everything |
| A written postmortem | The same failure doesn't repeat | An hour or two of writing |
| Notifying in phases | Meets "without undue delay" | Updates as you learn more |

## Numbers to remember

- GDPR: the authority within 72 hours of becoming aware, where feasible; affected people without undue delay when the risk is high.
- CERT-In: 6 hours to report listed incidents, including data breaches and leaks.
- DPDP Act: notice to the Board and each affected person; the timing is in the Rules; penalty up to ₹200 crore.
- Vercel runtime logs: 1 hour on Hobby, 1 day on Pro. Export first.

## Where it bites a vibe-coded app

A customer emails: "I can see other people's invoices." You paste it into your agent. It finds the policy, fixes it, runs the migration and replies "Fixed!"

```sql
-- the bug, live for three weeks
create policy "read invoices" on public.invoices for select to authenticated using (true);

-- the agent's fix
drop policy "read invoices" on public.invoices;
create policy "users read own invoices" on public.invoices for select to authenticated
  using ((select auth.uid()) = user_id);
```

In a test on Postgres 17, with a stand-in for Supabase's `auth.uid()`, user B saw user A's invoice under the first policy and only their own under the second. The fix is right. Everything around it is missing: nobody wrote down when you became aware, nobody exported the logs showing who read what, nobody worked out whose data was exposed and for how long, and nobody decided whether to notify. If you have users in the EU, the 72 hours started with that email.

After closing the leak:

```text
  1. write down when you learned of it, in UTC, and start the timeline
  2. export the logs now; find in git history when the bad policy shipped
  3. work out what was exposed: which tables and columns, whose rows, since when
  4. decide on notice: which laws apply, to whom, by when; get advice
  5. postmortem: why could a policy with using (true) reach production?
     action item: a test that signs in as user B and must not see user A's rows
```

That test is the [two-account test](../../ship/03-data-access.md#the-two-account-test-do-this-before-every-launch).

## Tell your AI

```text
Help me prepare for incidents. Don't change anything yet.
1. Draft docs/incidents/RUNBOOK.md: how to roll back on our Vercel plan, how to turn off each kill switch, how to export logs from wherever we keep them, and how to reach our users (status page, email list).
2. For each table with personal data, tell me how we'd find out who read which rows during a given window. If we can't, say so.
3. Ask me where our users are. For each law that might apply, quote its breach-notice duty from the law's own text, with a link, and say plainly where you're unsure. Remind me this isn't legal advice.
4. Draft a postmortem template: summary, impact, timeline in UTC, causes, what went well, action items with owners.
```

## Check your code

- [ ] You can roll back in under five minutes, and you've done it once.
- [ ] A runbook says where your logs are and how to export them before they expire.
- [ ] Every page alert links to its runbook.
- [ ] You know which breach-notice laws apply to your users, from their own text.
- [ ] Past incidents have postmortems, and their action items got done.

## Check yourself

1. A deploy at 13:51 broke sign-in, and you don't know why yet. What do you do first?
2. On Vercel Hobby, why export logs before you investigate?
3. Under GDPR, when do the 72 hours start?

**Answers**

1. Roll back to the previous deployment and check sign-in works, then investigate. If that deploy ran a migration the old code can't handle, rollback won't help: turn off the feature or make the smallest fix instead.
2. Runtime logs are kept for an hour, so the record of what happened disappears while you work on it.
3. When you become aware of the breach ("after having become aware of it"), not when it began or when your investigation ends.

## Go deeper

- [Incident response](https://sre.google/workbook/incident-response/) (Google SRE workbook): roles, mitigating first, and worked examples.
- [Postmortem culture](https://sre.google/sre-book/postmortem-culture/) (Google SRE book): blameless postmortems and when to write one.
- [Regulation (EU) 2016/679](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng) (EUR-Lex): the GDPR's official text, including Articles 33 and 34.
