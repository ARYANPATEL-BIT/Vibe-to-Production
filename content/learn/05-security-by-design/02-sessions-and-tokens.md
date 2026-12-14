---
title: "Sessions and tokens"
description: "Cookie sessions versus JWTs, access and refresh tokens, why a JWT can't be revoked before it expires, HttpOnly, Secure and SameSite cookies, CSRF and what SameSite and the server-action Origin check do and don't cover, and which Supabase call to trust on the server."
level: builder
---

## What it is

A **session** is how a server remembers you're signed in, even though every HTTP request stands alone ([HTTP](../00-foundations/06-http.md)). There are two designs. A **cookie session** stores a random ID in a cookie, and the server looks it up in its database on every request. A **token**, usually a **JWT** (JSON Web Token), is a signed note saying who you are and when it expires; the server checks the signature instead of looking anything up. A session ID is a coat-check ticket: the cloakroom keeps the record. A JWT is a stamped wristband: the bouncer checks the stamp, not a list.

## Why it matters

Get sessions wrong and anyone can claim to be anyone, signed-out or banned users keep working, a script injected into your page steals every visitor's session, or another website makes your users' browsers act for them. These are the bugs that turn into "an attacker took over accounts", not "a page was slow".

## How it works

Hosted auth (Supabase, Firebase, Clerk) combines both designs: a short-lived **access token** (a JWT) for every request, and a long-lived **refresh token** to get a new one.

```text
sign in     Auth server issues: access token (JWT, 1 hour)  +  refresh token (single use)
request     browser --cookie--> your server: check signature and expiry. No database lookup.
refresh     before the hour is up: refresh token --> Auth server --> new access token + new refresh token
sign out    Auth server deletes the session and its refresh tokens.
            The access token already issued? Still valid until it expires.
```

**Why a JWT can't be revoked early.** Checking one asks nobody, so nobody can say "not any more". Supabase's sign-out reference says it plainly: "There is no way to revoke a user's access token jwt until it expires." Sign a user out everywhere (`signOut()` defaults to scope `global`), or delete their sessions to lock out an account you've banned, and the token they already hold keeps working on your server and in Row Level Security until it expires: **up to an hour** on Supabase's default. To shorten the window:

- Lower the JWT expiry in the Auth settings. Supabase advises against going below 5 minutes.
- Call `getUser()` before sensitive actions. It asks the Auth server, which knows the session has ended.
- For the most sensitive tables, Supabase's sessions guide suggests checking the token's `session_id` claim against `auth.sessions`.

**Refresh tokens.** Supabase's never expire on a timer but work only once. Reusing one is allowed for 10 seconds; outside that, Supabase revokes the whole session and every refresh token in it. Time-boxed sessions and inactivity timeouts need the Pro plan.

**Which Supabase call to trust on the server** (`@supabase/supabase-js` 2.118):

| Call | What it checks | Network call | Use it for |
|---|---|---|---|
| `getSession()` | Nothing: reads the cookie as is | No | Never for access decisions on the server |
| `getClaims()` | Signature and expiry, against your project's public keys | No, with asymmetric signing keys; with the legacy shared secret it falls back to `getUser()` | Every request: pages, actions, routes |
| `getUser()` | Asks the Auth server whether the user and session are current | Yes, every call | Sensitive actions: deleting accounts, changing email, payouts |

**How `@supabase/ssr` (0.12) stores the session.** In a cookie named `sb-<project-ref>-auth-token`, holding `base64-` plus the encoded session, split into `.0`, `.1` and so on when it passes 3,180 characters. Its defaults are `SameSite=Lax`, a 400-day cookie lifetime, no `Secure` flag, and `HttpOnly` off: Supabase's browser client needs to read the tokens, and its guide calls HttpOnly "not necessary". So an XSS bug can steal sessions, which makes the output-encoding and header rules in [Security](../../ship/02-security.md#5-input-validation-and-injection) more important, not less. Pass `cookieOptions: { secure: true }` to the client in production, and keep the HSTS header on.

**Cookie flags.** `HttpOnly` hides a cookie from page JavaScript. `Secure` sends it only over HTTPS. `SameSite` decides whether it goes along on requests started by other sites.

**CSRF** (cross-site request forgery) is another site making your user's browser send a request to your app, with their cookies attached. Three layers cover different parts:

- **`SameSite=Lax`** keeps the cookie off cross-site `POST`s and `fetch` calls, but still sends it when someone follows a link to your site. So a `GET` must never change data. And sibling subdomains count as the *same site* (MDN): a hijacked `blog.example.com` can attack `app.example.com`.
- **Next.js server actions** compare the `Origin` header with the `Host`. In a test on Next.js 16.4.4, an action called with `Origin: https://evil.example` was aborted ("Invalid Server Actions request"). One called with no `Origin` ran, which is fine: browsers send `Origin` on cross-site `POST`s, and a script with no `Origin` has no victim's cookies.
- **Route handlers get no such check.** The same test's `POST` route ran for `evil.example`. Check `Origin` yourself on any route that uses cookies and changes data (the shape of a route is in [Choosing an API style](../01-building-blocks/02-choosing-an-api-style.md)):

```ts
import { env } from "@/lib/env";

// Route handlers get no Origin check from Next.js. Add one to any that use cookies and change data.
export async function POST(request: Request) {
  if (request.headers.get("origin") !== new URL(env.NEXT_PUBLIC_SITE_URL).origin) {
    return new Response("Forbidden", { status: 403 });
  }
  // ...authenticate, authorize, validate, then do the work
  return new Response("ok");
}
```

## Trade-offs

| | Cookie session (ID in a database) | JWT access token + refresh token |
|---|---|---|
| Revoke instantly | Yes: delete the row | No: valid until expiry |
| Cost per request | A database or cache lookup | A signature check, no lookup |
| Works across services and mobile apps | Needs a shared session store | Yes: anything with the public key can verify |
| Stale data | Never: read fresh each time | Claims such as roles are as old as the token |
| What a stolen copy gives | Access until the session is deleted | Access until the token expires |

## Numbers to remember

- Supabase access tokens: 1 hour by default; don't go below 5 minutes.
- Refresh tokens: single use, with a 10-second grace period for reuse.
- A signed-out or locked-out user keeps access for up to the remaining token lifetime unless you check with `getUser()` or `auth.sessions`.
- `@supabase/ssr` cookies: 400-day lifetime, split into 3,180-character chunks. Browsers allow about 4 KB per cookie.

## Where it bites a vibe-coded app

Asked for an admin-only action, the AI reads the role from the session it finds in the cookie:

```ts
"use server";
import { createClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/admin";

// Trusts whatever the cookie says. Anyone can write their own cookie.
export async function deleteAnyUser(targetId: string) {
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (session?.user.app_metadata.role !== "admin") throw new Error("Forbidden");
  await supabaseAdmin.auth.admin.deleteUser(targetId);
}

// Same mistake by hand: decoding the token is not verifying it.
export async function isAdmin(accessToken: string) {
  const claims = JSON.parse(atob(accessToken.split(".")[1] ?? "")) as { app_metadata?: { role?: string } };
  return claims.app_metadata?.role === "admin";
}
```

Tested with `@supabase/ssr` 0.12.7 against a local stand-in Auth server with a real signing key:

| Cookie sent | `getSession()` says | `getClaims()` says |
|---|---|---|
| Real token for alice | alice | alice |
| Token for "admin", signed with the attacker's own key | admin | rejected: invalid signature |
| Token for "admin" with `alg: none` | admin | rejected |
| Real alice token, `user.id` in the cookie changed to "admin" | admin | alice |

The fix: verify, check the role in your own database, and ask the Auth server before anything sensitive.

```ts
"use server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/admin";

export async function deleteAnyUser(targetId: unknown) {
  const supabase = await createClient();

  // Sensitive action: getUser() asks the Auth server, so a session that was
  // signed out a minute ago is refused now, not when its token expires.
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) throw new Error("Not signed in");

  // The role comes from your database, read with the user's session (RLS applies).
  const { data: staff } = await supabase.from("staff").select("role").eq("user_id", user.id).maybeSingle();
  if (staff?.role !== "admin") throw new Error("Forbidden");

  const id = z.uuid().safeParse(targetId);
  if (!id.success) throw new Error("Invalid user");
  await supabaseAdmin.auth.admin.deleteUser(id.data); // the one place the secret key is needed
}
```

For everyday checks, the template's `getUserId()` uses `getClaims()`. Roles copied into the token are as stale as the token: Supabase's RLS guide warns that changes aren't reflected in `auth.jwt()` "until the user's JWT is refreshed".

## Tell your AI

```text
Audit how this app decides who is signed in.
1. List every server-side call to supabase.auth.getSession(), and any code that decodes a JWT itself (atob, jwt-decode, Buffer.from on a token) without verifying its signature. Replace each with getClaims(), or getUser() for sensitive actions.
2. List every sensitive action (delete account, change email or password, payouts, role changes, exporting data) and show whether it calls getUser() first.
3. Show where roles and plans come from: the database, verified claims, or the cookie or request body. Only the first two are acceptable.
4. List every route handler (not server action) that changes data while relying on cookies, and whether it checks the Origin header against our site URL.
5. List every GET handler that changes data.
6. Report our JWT expiry and refresh token settings if they're in config.
Don't change any code yet.
```

## Check your code

- [ ] No server code uses `getSession()` or a decoded-but-unverified token to decide access.
- [ ] Sensitive actions call `getUser()` first.
- [ ] Roles and plans come from the database or verified claims.
- [ ] Route handlers that use cookies and change data check `Origin`; no `GET` changes data.
- [ ] Auth cookies are `SameSite=Lax` or `Strict`, and `Secure` in production (`@supabase/ssr` doesn't set it by default), with HSTS on.
- [ ] You know your revocation window, and it's acceptable for your app.

## Check yourself

1. You ban a user and delete their sessions. Can they still call your API? For how long?
2. Why is `getSession()` fine in the browser but not on the server?
3. Your Next.js app uses `SameSite=Lax` cookies and server actions. Which part still needs its own CSRF check?

**Answers**

1. Yes, until their current access token expires: up to an hour on the default settings. `getUser()` before sensitive actions, a shorter expiry, or a `session_id` check against `auth.sessions` closes the gap.
2. In the browser it only decides what to show, and the user can see their own session anyway. On the server it decides access, and its contents come straight from a cookie the visitor controls.
3. Any route handler that changes data using cookies, and any `GET` that changes data. Server actions already compare `Origin` with `Host`.

## Go deeper

- [User sessions](https://supabase.com/docs/guides/auth/sessions) (Supabase): access and refresh tokens, expiry, reuse detection and when sessions end.
- [Advanced guide to server-side auth](https://supabase.com/docs/guides/auth/server-side/advanced-guide) (Supabase): how sessions live in cookies, and what `getClaims()` and `getUser()` check.
- [Cross-Site Request Forgery Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) (OWASP): SameSite, Origin checks and tokens, and what each covers.
