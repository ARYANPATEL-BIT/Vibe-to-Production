---
title: "Deploys, rollbacks and feature flags"
description: "Preview deployments, atomic deploys and instant rollback and what rollback doesn't undo, canary and blue-green in plain words, version skew between an open browser tab and a new deploy, feature flags and kill switches, and flag debt."
level: builder
---

## What it is

A **deploy** puts a new version of your app live. A **preview deployment** is a copy of one change at its own URL, so you can click through it first. An **atomic deploy** sends new requests to the new version all at once, and only after it has finished building. An **instant rollback** points traffic back at a previous version that's still built and waiting. A **feature flag** is a switch your code reads while it runs, to turn a feature on or off without deploying.

## Why it matters

Most outages follow a change, and the faster you can undo one, the smaller it stays ([Incident response and postmortems](./09-incident-response-and-postmortems.md)). But your database, your environment variables and your users' open tabs don't roll back with the code.

## How it works

**Previews.** Vercel builds a preview for every push to a branch other than production, and for every pull request. Previews use the variables you scope to Preview, so point them at a staging database, never production ([Reliability](../../ship/05-reliability.md#3-environments)).

**Rollback on Vercel.**

```text
  deployment N-1   still built   <-- Instant Rollback points the domain back here
  deployment N     live
  database         one, shared   already changed by N's migration: rollback doesn't touch it
```

Hobby can roll back only to the immediately previous deployment; Pro and Enterprise to any earlier production deployment. Three things it doesn't do:

- **It doesn't undo the database.** If deployment N's migration dropped or renamed a column, it stays that way, and the old code fails too, with `column "name" does not exist`. That's why each migration must keep the previous code working ([Zero-downtime migrations](./05-zero-downtime-migrations.md)).
- **It doesn't apply your current environment variables.** Vercel's docs say it "won't update environment variables if you change them in the project settings and will roll back to a previous build", and that variable changes only apply to new deployments. If you rotated a leaked key and then roll back past the rotation, the old deployment still has the revoked key.
- **It doesn't keep deploying.** After a rollback, Vercel turns off auto-assignment of production domains, so new pushes don't go live until you promote one.

**Blue-green and canary.** **Blue-green** keeps two production environments "as identical as possible": you deploy to the idle one, switch traffic over, and switch back to undo. A **canary** release sends the new version to a small share of users first and widens it if the numbers hold. Vercel's Rolling Releases do this on Pro (for one project) and Enterprise, and Vercel recommends turning on Skew Protection with them.

**Version skew.** For a while after a deploy, tabs opened earlier run the old JavaScript against the new server. Next.js gives each server action an ID. Its docs say IDs are cached for up to 14 days and regenerated on a new build or when the build cache is cleared, so after some deploys, the ID an old tab holds is gone. Fixes, by plan:

- **Vercel Pro and Enterprise: Skew Protection** sends old tabs' requests to the deployment they came from, for 12 hours on Pro and a day on Enterprise by default. It's on by default for projects created after 19 November 2024, and Next.js 14.1.4 or newer needs no configuration.
- **Any plan: reload stale tabs.** Next.js 16 exports `unstable_isUnrecognizedActionError` from `next/navigation`. The template's [`global-error.tsx`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/template/src/app/global-error.tsx) now reloads once when it sees this error, and doesn't report it to Sentry. `unstable_` means the name may change in a later version.
- **Self-hosting:** set `deploymentId` for each build. When it doesn't match, Next.js turns navigations into full page reloads. It doesn't send old tabs to old servers: that routing is your host's job.

**Feature flags and kill switches.** A table or an environment variable is enough. On Vercel, changing a variable needs a new deployment, so variables suit release flags, which keep finished work hidden until launch day. A **kill switch** turns off a costly or misbehaving feature in seconds, so it must be read while the app runs, from a row you can flip in the SQL editor:

```sql
create table public.feature_flags (
  key text primary key check (key ~ '^[a-z0-9_]+$'),
  enabled boolean not null default false,
  note text,               -- what it does, who owns it, when to remove it
  updated_at timestamptz not null default now()
);
alter table public.feature_flags enable row level security;
create policy "anyone can read flags" on public.feature_flags
  for select to anon, authenticated using (true);
revoke all on public.feature_flags from anon, authenticated;
grant select on public.feature_flags to anon, authenticated;

insert into public.feature_flags (key, enabled, note)
values ('ai_summary', true, 'Kill switch for AI summaries. Owner: you. Remove by 2027-03-01.');

-- The kill switch, run by you in the SQL editor. No deploy.
update public.feature_flags set enabled = false, updated_at = now() where key = 'ai_summary';
```

```ts
import { log } from "@/lib/log";
import { createClient } from "@/lib/supabase/server";

// Read on each request, so flipping the row takes effect without a deploy.
// If the read fails, `fallback` decides: false for a kill switch on something costly or risky.
export async function flag(key: string, fallback: boolean): Promise<boolean> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("feature_flags").select("enabled").eq("key", key).maybeSingle();
  if (error || !data) {
    log.warn("feature flag unreadable, using fallback", { key, fallback, code: error?.code });
    return fallback;
  }
  return data.enabled === true;
}

// In the dashboard page:
export async function summaryIfEnabled(summarize: () => Promise<string>): Promise<string | null> {
  return (await flag("ai_summary", false)) ? summarize() : null;
}
```

Tested on Postgres 17: `anon` could read the flags, writes from `anon` and `authenticated` were refused with `permission denied`, and the update turned the flag off. Anyone can read this table, so never put secrets or customer names in it. Every flag is debt: two code paths to test, forever. Give each one an owner and a removal date, and delete it once it's done its job.

## Trade-offs

| Technique | Protects against | Costs |
|---|---|---|
| Preview deployments | Shipping a change nobody clicked through | A staging database and Preview variables |
| Instant rollback | A bad code deploy | Doesn't undo migrations or apply current variables; pauses auto-deploys |
| Canary (Rolling Releases) | A bad deploy reaching everyone | Pro or Enterprise; two versions live at once |
| Skew Protection | Old tabs breaking after a deploy | Pro or Enterprise; limited age |
| Reloading stale tabs | Old tabs crashing | Loses what the user had typed |
| Environment variable flag | Launching unfinished work | A redeploy to change it |
| Database flag | A feature misbehaving right now | A read per request; flag debt |

## Numbers to remember

- Vercel rollback: Hobby, the previous deployment only; Pro and Enterprise, any earlier production deployment.
- Skew Protection's default age: 12 hours on Pro, 1 day on Enterprise. Not on Hobby.
- Server action IDs: cached for up to 14 days; a clean build changes them.

## Where it bites a vibe-coded app

"Change the heading on the sign-in page and deploy." The action is untouched, yet open pages break. We ran it locally, as one test, with the template on Next.js 16.4.4: build A, open `/login` in headless Edge, submit and capture the request; build B from clean with the new heading; serve B; then submit again from the same open tab, and replay the captured request. Lines from the output:

```text
=== build A: browser submit ===
  POST http://localhost:3100/login
  next-action: 60f5eb8d2c6926e151c4cd5d48002aadebc2325e09
response from A: 200 | body: "0:{...}\n1:{\"error\":\"Enter a valid email address\"}\n"

=== build B, stale tab from A: browser submit ===
page text after submit: "Something went wrong\n\nWe've been notified and are looking into it. Please try again."
 "console.error: UnrecognizedActionError: Server Action \"60f5eb8d2c6926e151c4cd5d48002aadebc2325e09\" was not found on the server. ..."
response from B to stale tab: 409 | x-nextjs-action-not-found: 1 | body: ""

=== replay of captured A request against B (fetch) ===
status: 409 Conflict
body: "Server Action unavailable."
Error: Failed to find Server Action "60f5eb8d2c6926e151c4cd5d48002aadebc2325e09". This request might be from an older or newer deployment.

h1 after reload on B: Sign in to your account
response from B after reload: 200
```

The open tab still holds build A's action ID, which build B doesn't have. The page falls over to the error screen, the email the user typed is gone, and every open tab sends an error report. In the same test, a rebuild that reused the build cache kept the old IDs, even after the action's code changed. That's why it seems to break after some deploys and not others.

The fix, now in the template's `global-error.tsx`:

```tsx
const RELOADED_AT = "reloaded-after-deploy";

// At most one automatic reload a minute, so a stale cached page can't cause a reload loop.
function mayReload(): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT) ?? 0) < 60_000) return false;
    sessionStorage.setItem(RELOADED_AT, String(Date.now()));
    return true;
  } catch {
    return false; // storage blocked: don't risk a loop
  }
}

// Last-resort error screen. The customer sees a calm message;
// you get the full error in Sentry.
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  // A tab opened before a deploy called a server action the new build doesn't have.
  // That isn't a bug: reload to get the new version instead of reporting it.
  const staleTab = unstable_isUnrecognizedActionError(error);

  useEffect(() => {
    if (staleTab && mayReload()) {
      window.location.reload();
      return;
    }
    Sentry.captureException(error);
  }, [error, staleTab]);
```

Repeating the test with it: the stale tab's submit hit the same 409, the page reloaded itself into build B within three seconds, and the next submit returned 200. Typed input is still lost; on a long form, catch the error in the form itself.

## Tell your AI

```text
Review how we deploy and undo deploys. Don't change anything yet.
1. Which Vercel plan are we on, which deployments can we roll back to, and is Skew Protection on?
2. List migrations since the previous production deployment. Would that deployment's code still work against today's schema? Flag drops, renames and type changes.
3. Which environment variables changed recently? What would each recent deployment run with if we rolled back to it?
4. What happens when a tab opened before a deploy calls a server action? Check global-error.tsx and any error.tsx for unstable_isUnrecognizedActionError.
5. List every feature flag: where it lives, whether it can change without a deploy, who owns it, and whether it can be removed. Propose a kill switch for our most expensive or riskiest feature, read at runtime, with a safe fallback.
```

## Check your code

- [ ] Every migration keeps the previous deployment's code working.
- [ ] You've done an Instant Rollback once, and know to promote a deployment afterwards.
- [ ] Old tabs reload instead of crashing after a deploy, or Skew Protection is on.
- [ ] Kill switches are read at runtime, not from environment variables.
- [ ] Every flag has an owner and a removal date.
- [ ] Previews use a staging database.

## Check yourself

1. You deploy a migration that renames a column, then hit Instant Rollback. Does the app work?
2. You rotate a leaked API key in Vercel's settings, redeploy, then roll back to yesterday's deployment. Which key does it use?
3. Why is an environment variable a poor kill switch on Vercel?

**Answers**

1. No. Rollback restores the old code, not the old schema, and the old code still asks for the old column name. Rename with expand and contract instead.
2. Yesterday's. A rolled-back deployment keeps the variables it was built with: if you revoked the old key it breaks, and if you didn't, the leaked key is in use again.
3. Changes apply only to new deployments, so turning it off takes a redeploy: minutes, when you need seconds.

## Go deeper

- [Instant Rollback](https://vercel.com/docs/instant-rollback) (Vercel): which deployments you can roll back to, and what happens to environment variables and domains.
- [deploymentId](https://nextjs.org/docs/app/api-reference/config/next-config-js/deploymentId) (Next.js): how Next.js detects version skew, and what it needs from your host.
- [Feature Toggles](https://martinfowler.com/articles/feature-toggles.html) (Pete Hodgson, on martinfowler.com): the kinds of flags, and what each one costs to keep.
