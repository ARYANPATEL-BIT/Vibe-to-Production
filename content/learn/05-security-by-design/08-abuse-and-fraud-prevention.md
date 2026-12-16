---
title: "Abuse and fraud prevention"
description: "Stopping signup and free-tier abuse, AI cost abuse, email bombing through magic links and password resets, account enumeration, card testing against checkout and spam in user content, with CAPTCHAs, rate limits and per-user spend caps."
level: builder
---

## What it is

**Abuse** is using your features as built, at a scale or for a purpose you didn't intend: a thousand free accounts, a sign-in form used to flood an inbox. **Fraud** adds stolen identities or stolen cards. Neither needs a bug. Defenses make each attempt cost the attacker more and you less: **rate limits** (how often), **CAPTCHAs** (a check that a person is there), **verification** (an email, a card, a phone), and **spend caps** (a hard limit on what anyone can cost you).

## Why it matters

Abuse arrives as a bill or a ban, not an error. A script on your AI endpoint costs real money by morning. Email bombing gets your domain marked as spam, so customers stop getting your emails. Card testing brings fees, disputes and a decline rate card networks notice. And "no account with that email" hands attackers a list of customers to try leaked passwords on.

## How it works

| Abuse | What the attacker wants | First defenses |
|---|---|---|
| Signup and free-tier abuse | Free usage, again and again | Email verification, CAPTCHA on signup, limits per IP and per payment method |
| AI cost abuse | Free model calls, resold or scripted | Per-user and per-plan spend caps, cost-based limits |
| Email bombing | Your sender floods a victim's inbox | Limits per IP and per target address, CAPTCHA |
| Account enumeration | A list of who has an account | Identical answers for known and unknown addresses |
| Card testing | Which stolen cards still work | Stripe's protections, login before paying, CAPTCHA, limits |
| Spam in user content | Links and ads shown to your users | Limits per account, holds on new accounts, reporting |

**Rate limits, layered.** By user when signed in, by IP when not, and by *target* for anything that sends email or SMS, failing closed when the limiter is down ([Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md), [Security](../../ship/02-security.md#6-rate-limiting-and-abuse)).

**Supabase Auth's own limits.** Its rate-limits page lists, by default: magic links and OTPs "a 60 seconds window before a new request is allowed for the same user"; sign-ups and sign-ins "30 requests per 5 minutes" per IP; and emails "2 emails per hour with the built-in email provider, on every plan", 30 an hour once you set up custom SMTP in the dashboard. The email limit is per project, which makes it a target: whoever spends it locks everyone out of sign-in until the hour is up.

**Which IP Supabase sees.** If sign-in runs on your server, as the template's server action does, Supabase Auth sees your server's address, not the visitor's. Its IP forwarding page exists "so requests from a server-side framework or proxy aren't rate limited by your server's address". To forward the real address, the request "must use a secret API key"; "Publishable API keys and legacy `anon` and `service_role` API keys are not supported"; forwarding "must be explicitly enabled" in Authentication > Rate Limits; and you send the visitor's IP in `Sb-Forwarded-For`. Supabase's example copies the raw `x-forwarded-for` header, which the client can start; send only the address you've worked out the safe way ([Load balancers, proxies and gateways](../01-building-blocks/13-load-balancers-proxies-and-gateways.md)). Without forwarding, every visitor counts against your server's address and its 30 requests per 5 minutes. The template forwards it: [`sign-in-email.ts`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/template/src/lib/supabase/sign-in-email.ts) sends the visitor's IP from `clientIp()`.

**Email bombing.** Limit per IP and per target address. The template's [`login/actions.ts`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/template/src/app/login/actions.ts) does both, at 10 a minute each, and Supabase adds its 60 seconds per user. The gap: `victim+1@gmail.com` and `victim+2@gmail.com` are different addresses to both limits, but one inbox, and since `signInWithOtp` "signs them up by default", each also becomes a user. A CAPTCHA stops the scripted version.

**Account enumeration.** Known and unknown addresses must get the same message, status and, ideally, timing. OWASP's forgot-password guidance: "Return a consistent message for both existent and non-existent accounts", and "ensure that responses return in a consistent amount of time". Supabase Auth's source helps: password reset returns `200 {}` for unknown addresses, and with sign-ups on, magic links sign unknown addresses up and return the same `200 {}`. With sign-ups off, unknown addresses get a `signup_disabled` error, which the template used to show as a different message; it now answers "sent" and logs the error without the address. Timing can still differ, since unknown addresses go through sign-up; we didn't measure it.

**CAPTCHAs.** Cloudflare Turnstile is free for up to 20 widgets with "unlimited challenges". The widget alone does nothing: "You must call the Siteverify API to complete your Turnstile implementation." Tokens last 300 seconds and "are intended for single use". Supabase Auth supports hCaptcha and Turnstile: turn it on under Bot and Abuse Protection, then pass the token with the call. Its docs list sign-in, sign-up and password reset; its source also checks `/otp`, so magic links are covered:

```ts
await supabase.auth.signInWithOtp({ email, options: { captchaToken, emailRedirectTo } });
```

But Supabase Auth skips this check for requests made with a secret key, which the template's sign-in now uses, so verify the token on your server with Siteverify before sending the link.

**Spend caps.** Per-user caps don't stop a thousand free accounts, so add one for the whole free tier too, charged at the most a call can cost:

```ts
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

const redis = Redis.fromEnv();
// Budgets in US cents per day, charged before the call at the most it can cost.
const perUser = new Ratelimit({ redis, limiter: Ratelimit.fixedWindow(50, "1 d"), prefix: "spend:user", timeout: 1000 });
const freeTier = new Ratelimit({ redis, limiter: Ratelimit.fixedWindow(2_000, "1 d"), prefix: "spend:free", timeout: 1000 });

export async function allowAiCall(userId: string, plan: "free" | "pro", maxCostCents: number): Promise<boolean> {
  if (plan === "free") {
    const all = await freeTier.limit("all", { rate: maxCostCents }); // $20 a day across every free user
    if (!all.success || all.reason === "timeout") return false; // a timeout reports success: fail closed
  }
  const user = await perUser.limit(`user:${userId}`, { rate: maxCostCents }); // $0.50 a user a day
  return user.success && user.reason !== "timeout";
}
```

And set a hard limit in every AI provider's dashboard: it holds even if your code is wrong.

**Card testing.** Stripe defines it as "fraudulent activity where someone tries to determine whether stolen card information is valid", and notes that testers prefer saving a card, because "card validation and authorisations during card setup don't typically show up on cardholder statements". Its advice: use Checkout or the Payment Element, which come with "rate limiters, AI models, CAPTCHA triggers"; require "login or session validation before they can make a payment"; limit customers created per IP address; and use Radar's CVC rules.

**Spam in user content.** Limit posts and links per account, hold new accounts' links for review, render text as text ([Security](../../ship/02-security.md#5-input-validation-and-injection)), and add a report button.

## Trade-offs

| Defense | Stops | Costs |
|---|---|---|
| Rate limits | Scripts from one place, runaway loops | Little; distributed bots spread across many IPs |
| CAPTCHA (Turnstile) | Most scripted signups and form abuse | A step for real users; a server-side check to write |
| Email verification | Fake addresses, some throwaway accounts | Friction at signup; emails to send |
| Card on file for trials | Repeat free trials | Fewer signups; attracts card testers, so add Stripe's protections |
| Spend caps | Surprise bills, whatever got past the rest | Real users hit the cap; you set and watch the numbers |

## Numbers to remember

- Supabase Auth, by default: 60 seconds between magic links per user; 30 sign-in requests per 5 minutes per IP; 2 emails an hour with the built-in sender, 30 with custom SMTP set in the dashboard.
- Turnstile: free for 20 widgets, 10 hostnames each; tokens valid 300 seconds, single use.
- Spend caps: one per user and one for the whole free tier.

## Where it bites a vibe-coded app

Asked for "forgot password", the AI writes:

```ts
"use server";
import { headers } from "next/headers";
import { supabaseAdmin } from "@/lib/admin";
import { rateLimit } from "@/lib/ratelimit";
import { createClient } from "@/lib/supabase/server";

export async function sendResetLink(formData: FormData) {
  const email = String(formData.get("email"));
  const ip = (await headers()).get("x-forwarded-for") ?? "unknown"; // whatever the client says
  if (!(await rateLimit(`reset:ip:${ip}`)).ok) return { error: "Too many attempts" };

  const { data: user } = await supabaseAdmin.from("profiles").select("id").eq("email", email).maybeSingle();
  if (!user) return { error: "No account with that email" }; // tells anyone who your customers are

  const supabase = await createClient();
  await supabase.auth.resetPasswordForEmail(email);
  return { sent: true };
}
```

It tells anyone whether an address is a customer. Its only limit is per IP, keyed on a header the client writes, so a script changes the header and floods a victim with reset emails. The fix: no lookup, the same answer every time, and limits per IP (read safely) and per address:

```ts
"use server";
import { headers } from "next/headers";
import { clientIp } from "@/lib/client-ip";
import { log } from "@/lib/log";
import { rateLimit } from "@/lib/ratelimit";
import { requestId } from "@/lib/request-id";
import { createClient } from "@/lib/supabase/server";
import { emailSchema } from "@/lib/validation";

export async function sendResetLink(formData: FormData) {
  const parsed = emailSchema.safeParse({ email: formData.get("email") });
  if (!parsed.success) return { error: "Enter a valid email address" };
  const email = parsed.data.email.toLowerCase();

  const byIp = await rateLimit(`reset:ip:${clientIp(await headers())}`);
  const byEmail = await rateLimit(`reset:email:${email}`); // stops one inbox being flooded
  if (!byIp.ok || !byEmail.ok) return { error: "Too many attempts. Try again in a minute." };

  const supabase = await createClient();
  const { error } = await supabase.auth.resetPasswordForEmail(email); // 200 for unknown addresses too
  if (error) log.error("reset link failed", { requestId: await requestId(), code: error.code });
  return { sent: true }; // "If that email has an account, we've sent a link."
}
```

## Tell your AI

```text
Review abuse protection in this app. Don't change any code yet.
1. List every route or action that sends email or SMS, creates an account, calls a paid API (AI, SMS, maps) or takes a payment. For each: its rate limits and their keys (user, IP, target address), how the IP is read, and whether it fails closed when the limiter is down.
2. For sign-in, sign-up and password reset: show every response for an address with an account and one without, including errors such as signup_disabled. They must be identical to the user.
3. Do we call Supabase Auth from our server? If so, is IP forwarding set up (secret key, setting on, Sb-Forwarded-For from our trusted client-IP function)? If not, say so.
4. Is a CAPTCHA verified on the server for sign-up, sign-in and reset? Show the siteverify call or the captchaToken passed to Supabase.
5. For AI features: per-user and whole-free-tier spend caps, charged at worst-case cost, plus the provider dashboard limit.
6. For payments: are we on Checkout or the Payment Element, is login required before paying, and are customer creations limited per IP?
```

## Check your code

- [ ] Email-sending routes are limited per IP and per target address, and fail closed.
- [ ] Sign-in, sign-up and reset give the same answer whether or not the account exists, errors included.
- [ ] If Supabase Auth is called from your server, IP forwarding is set up, or you've accepted the shared limit.
- [ ] A CAPTCHA is verified on the server for sign-up, sign-in and reset once bots find you.
- [ ] AI calls have a per-user cap, a free-tier cap and a provider dashboard limit.
- [ ] Checkout uses Stripe's recommended integration, behind login.

## Check yourself

1. Your magic-link form is limited per IP. How can someone still flood one person's inbox?
2. Why isn't a per-user AI spend cap enough on a free plan?
3. Your sign-in shows "Couldn't send the link" only for addresses without an account. What's the problem?

**Answers**

1. From many IPs, or with plus-address variants. Add a limit per target address, and a CAPTCHA.
2. Each new account gets a fresh cap. A free-tier cap limits the total, however many accounts there are.
3. Account enumeration: the message tells anyone which addresses are customers. Show "check your inbox" for both, and log the error without the address.

## Go deeper

- [Protect yourself from card testing](https://docs.stripe.com/risk/fraud/card-testing) (Stripe): what card testing looks like and how to limit it.
- [Auth rate limits](https://supabase.com/docs/guides/auth/rate-limits) (Supabase): every default limit, what each counts by, and IP forwarding.
- [Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) (OWASP): consistent messages and timing, and rate limiting reset requests.
