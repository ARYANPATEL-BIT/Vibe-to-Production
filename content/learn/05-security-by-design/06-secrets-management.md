---
title: "Secrets management"
description: "What counts as a secret, which keys may reach the browser and why NEXT_PUBLIC_ values end up in your JavaScript, Supabase's publishable and secret keys versus the legacy anon and service_role keys, least-privilege and restricted keys, rotating a key without downtime, and the first hour after a key leaks."
level: builder
---

## What it is

A **secret** is any value that lets whoever holds it act as your app: a database key that skips your access rules, a payment key that can issue refunds, an AI key that bills you, a webhook signing secret that makes forged events look real. Some keys are **public by design**: they identify your project, and something else decides what they can do. **Secrets management** is deciding where each secret lives, who and what can read it, and how you replace it. A secret is a house key; a public key is your street address.

## Why it matters

A leaked secret skips everything else in this course. Row Level Security and rate limits assume the caller is who they claim to be; a database secret key says "I'm the server". Leaks are boring: a commit, a screenshot, a chat with an AI tool, or the JavaScript every visitor downloads.

## How it works

**Where a value ends up.** In Next.js, only variables named `NEXT_PUBLIC_...` reach the browser, and they don't stay variables: the docs say the value "will be inlined into any JavaScript sent to the browser" at build time, and is "frozen with the value evaluated at build time". Any other variable used in client code is replaced with an empty string.

```text
  .env.local / host dashboard
        |
        +-- SUPABASE_SECRET_KEY ------------> server code only (actions, routes, jobs)
        |
        +-- NEXT_PUBLIC_SUPABASE_URL -------> copied into .next/static/*.js
        +-- NEXT_PUBLIC_..._PUBLISHABLE_KEY    at build time --> every visitor
```

The basic rules are in [Security](../../ship/02-security.md#1-secrets).

**Which keys may reach the browser.**

| Key | Browser? | What it can do |
|---|---|---|
| Supabase publishable key (`sb_publishable_...`) | Yes | Acts as `anon`, or `authenticated` with a user's session. RLS decides everything |
| Supabase secret key (`sb_secret_...`) | Never | Acts as `service_role`: "Policies never apply to a secret key" |
| Supabase legacy `anon` / `service_role` JWTs | Same as publishable / secret | The same roles, as long-lived JWTs |
| Stripe publishable key (`pk_...`) | Yes | Collects card details for your account |
| Stripe secret (`sk_...`) or restricted (`rk_...`) key | Never | Charges, refunds, payouts, within its permissions |
| AI provider keys, webhook signing secrets, email API keys | Never | Spend money, forge events, send mail as you |

Supabase's secret keys refuse to work in a browser: "Supabase matches on the `User-Agent` header and returns HTTP 401 Unauthorized." That's a seatbelt, not a lock. The same docs warn that "an attacker can still use the key from other tools", such as `curl`. The legacy JWT keys are being retired: Supabase's docs said early 2027 as of December 2026. Creating new keys doesn't switch the old ones off; they "stay valid until you disable them".

**Least privilege.** Give each component its own key, with only what it needs:

- Supabase lets you create several secret keys. Its docs: "Use a separate secret key for each backend component. If one component leaks its key, you only rotate that one."
- Stripe secret keys "start with `sk_` and keys with limited permissions start with `rk_`. Grant only the permissions your integration needs." A server that only creates checkout sessions doesn't need refunds.
- Most code needs no secret: the template's database access runs as the signed-in user.

OWASP's cheat sheet prefers a secrets manager to environment variables "where feasible". On serverless hosts, encrypted environment variables are the practical baseline; never log them.

**Rotating without downtime: overlap.** Rotation means replacing a key with a new one. Done in one step, everything still holding the old key breaks. OWASP describes the safe pattern: "introduce a new credential, migrate consumers during a bounded overlap period", then "revoke the old credential once migration is complete".

```text
  1. create key B          A and B both work
  2. deploy B everywhere    host env vars, jobs, scripts, CI; redeploy so the new value is read
  3. watch A's usage drop   provider logs, your error tracker
  4. delete key A          only B works
```

Supabase secret keys work this way: create a new one, switch, delete the old. Stripe's dashboard rotation keeps "both the old and new keys" working "for up to 7 days". The legacy Supabase keys don't: they share one JWT secret, and Supabase's rotation guide says retiring a compromised one "deactivates both legacy keys". Move to the new key system before you need to rotate.

**The first hour after a leak.** Assume it's being used.

1. **Revoke and replace.** Create a new key, deploy it, delete the leaked one. If someone is actively using the leak, delete it first and accept a few minutes of breakage. For a leaked Supabase `service_role` key, Supabase's guide also says to revoke the legacy JWT secret, because anything that trusts it "can accept the leaked key".
2. **Look at what it did.** Check the provider's logs for that key, then look for anything left behind, such as a new admin user or API key.
3. **Remove it from where it leaked, and fix the cause.** Rewriting git history doesn't un-leak a key that was pushed: clones, forks and scanners already have it. GitHub's advice is to rotate first; removing it from history is "often unnecessary if you've already revoked the credential".

**What GitHub catches for free.** Secret scanning "runs automatically for free" on public repositories, not on a free account's private ones. Push protection for users is on by default but only "stops you from pushing secrets to public repositories". Supabase secret keys are in GitHub's partner program, so a public leak is reported to Supabase. Private repos need their own scanner, like the [guardrails](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/guardrails/README.md).

## Trade-offs

| Where secrets live | Good | Costs |
|---|---|---|
| Host environment variables | Free, built in, per environment | Copied by hand between services; anyone with dashboard access reads them |
| `.env.local` on your machine | Simple for development | One `git add .` from a leak; keep it in `.gitignore` |
| A secrets manager | Central audit log, access control, automatic rotation | Another service, and its own credentials to protect |
| Supabase Vault | Secrets the database itself needs, encrypted at rest | Readable by any role with access to `vault.decrypted_secrets` |

## Numbers to remember

- `NEXT_PUBLIC_` values are fixed at build time: changing one means a rebuild, and removing one from your code leaves it in builds you've already deployed.
- Prefixes worth searching for: `sb_secret_`, `sk_live_`, `rk_live_`, and long JWTs starting `eyJ`.
- Stripe's rotation overlap: up to 7 days.

## Where it bites a vibe-coded app

A query fails with a permission error. The AI "fixes" it by switching to the secret key, in a client component, with a `NEXT_PUBLIC_` name so it isn't empty in the browser:

```tsx
"use client";

import { createClient } from "@supabase/supabase-js";

// "Fixed" a permission error by switching to the secret key. It now ships to every visitor.
const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_SECRET_KEY!);
```

We built the template with that component and two dummy values: `NEXT_PUBLIC_SUPABASE_SECRET_KEY=sb_secret_vtpdemo_NOT_A_REAL_KEY_1111`, and a server-only `SUPABASE_SECRET_KEY=sb_secret_vtpdemo_NOT_A_REAL_KEY_2222` used by an API route. Searching the build output (Next.js 16.4.4):

```text
sb_secret_vtpdemo_NOT_A_REAL_KEY_1111
  files in .next/static: 1  static\chunks\2cckzfmbffjqr.js
  context: ...let sc=new sh("https://demo-project.supabase.co","sb_secret_vtpdemo_NOT_A_REAL_KEY_1111",void 0)...
sb_secret_vtpdemo_NOT_A_REAL_KEY_2222
  files in .next/static: 0
  files anywhere in .next: 0
```

Every visitor downloads that chunk, and anyone can copy the key into `curl`. The fix: the permission error was RLS doing its job, so fix the policy. If server code really needs the secret key, put it in a file only server code can import:

```ts
import "server-only";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";

// The secret key bypasses Row Level Security. Only server code may import this file:
// "server-only" turns an import from a client component into a build error.
const secretKey = z.string().startsWith("sb_secret_").parse(process.env.SUPABASE_SECRET_KEY);

export const supabaseAdmin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, secretKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
```

Imported from the client component, the build stopped: `You're importing a module that depends on "server-only".` Next.js handles the `server-only` import itself; installing the npm package is optional. If a real key was ever in a `NEXT_PUBLIC_` variable and deployed, rotate it.

## Tell your AI

```text
Audit secrets in this project. Don't change any code yet, and never print a secret's value: show the variable name and file:line only.
1. List every environment variable the code reads, where it's read (server or client), and whether it's a secret. Flag any secret with a NEXT_PUBLIC_, VITE_, EXPO_PUBLIC_ or PUBLIC_ prefix, and any secret read in a "use client" file or a module a client component imports.
2. List every use of a Supabase secret or service_role key, Stripe secret key and AI key. Say whether each could use a narrower key (the publishable key with RLS, a Stripe restricted key) instead.
3. Check that files using secret keys start with import "server-only".
4. Search the git history for committed .env files and key prefixes (sb_secret_, sk_live_, rk_live_, eyJ). Report commits, not values.
5. Write a rotation runbook for each secret: where it's set, how to create a second key, the redeploy step, and how to confirm the old key is unused before deleting it.
```

## Check your code

- [ ] No secret has a public prefix or is read in client code; `.next/static` contains no `sb_secret_`, `sk_live_` or `rk_live_`.
- [ ] Files that use secret keys start with `import "server-only"`.
- [ ] Each backend component has its own key, with the narrowest permissions available.
- [ ] Every secret has a rotation runbook, and you've tried it once on a development key.
- [ ] Legacy Supabase keys are disabled once nothing uses them.
- [ ] Private repos run a secret scanner in CI and before each commit.

## Check yourself

1. Supabase's secret key returns 401 in a browser. Why is it still a disaster in a `NEXT_PUBLIC_` variable?
2. You deleted a pushed commit containing a key and force-pushed. Are you safe?
3. How do you replace a key that five services use without breaking any of them?

**Answers**

1. The value is in your JavaScript, and the 401 only applies to browser requests. From `curl`, it acts as `service_role` and skips every policy.
2. No. Anyone who cloned, forked or scanned the repository has it. Revoke and replace it; cleaning history is optional.
3. Overlap: create a second key, deploy it to all five, confirm the old key's usage has stopped, then delete the old key.

## Go deeper

- [API keys](https://supabase.com/docs/guides/getting-started/api-keys) (Supabase): publishable and secret keys, legacy keys, and what each can bypass.
- [Rotate a leaked API key](https://supabase.com/docs/guides/security/rotate-leaked-api-keys) (Supabase): replacing a secret or `service_role` key, and the legacy JWT secret.
- [Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html) (OWASP): least privilege, overlap rotation, detection and incident response.
