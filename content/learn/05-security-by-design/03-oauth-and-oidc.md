---
title: "OAuth and OpenID Connect"
description: "OAuth for delegated access versus OpenID Connect for login, the authorization code flow with PKCE, state, exact redirect URI matching, open redirects after login and how to validate a next parameter, and the account takeover risk of linking accounts by email."
level: builder
---

## What it is

**OAuth 2.0** lets an app act on your account somewhere else without your password: "let this app read my Google Calendar". The app gets an **access token** limited to what you approved. **OpenID Connect** (OIDC) is "a simple identity layer on top of the OAuth 2.0 protocol": it adds an **ID token** saying who you are, and that's what "Sign in with Google" uses. OAuth is a valet key that opens the car but not the boot; OIDC is the ID card the valet checks first.

## Why it matters

Every "Sign in with…" button sends your users away to another site and back again, carrying something worth stealing. Most of the dangerous mistakes happen on the way back: a code or token delivered to the wrong place, a login link that lands users on a phishing page, or two accounts merged because their emails matched.

## How it works

**The authorization code flow with PKCE** (Proof Key for Code Exchange, RFC 7636), which RFC 9700 says public clients MUST use:

```text
 Your app                       Browser                         Google (or Supabase Auth)
 1. make a random code_verifier; keep it.
    challenge = SHA-256(verifier)
    state = random value tied to this browser
 2. redirect --------------------------------------------> /authorize?client_id&redirect_uri
                                                            &code_challenge&state
 3.                             user signs in, approves
 4. /callback?code=...&state=... <------------------------- redirect to the registered URI only
 5. check state; POST code + code_verifier ---------------> token endpoint checks
                                                            SHA-256(verifier) == challenge
 6. <------------------------------------------------------ access token, refresh token, ID token
```

- **PKCE** means a stolen code is useless: whoever swaps it for tokens must also have the verifier, which never left your app. Use the `S256` method; `plain` exists only for old software.
- **`state`** ties the callback to the browser that started the login, so an attacker can't sign your user into the attacker's account (a login CSRF). RFC 9700 lets clients rely on PKCE for this instead.
- **Exact redirect URI matching.** RFC 9700 says authorization servers MUST compare the registered and requested redirect URIs as exact strings. Wildcards are how codes end up on an attacker's page.

**What Supabase does for you.** With `signInWithOAuth`, Supabase Auth is the OAuth client to Google, and your app is Supabase's client. With the SSR package, your app gets a PKCE `code` at its callback route. Supabase's PKCE code is valid for 5 minutes, works once, and must be exchanged in the same browser that started the login. Your `redirectTo` must match the project's **Redirect URLs** list. That list accepts globs (`*` for one path segment, `**` for anything), and a URL that doesn't match isn't refused: Supabase falls back to your Site URL. Supabase recommends exact paths in production and keeping `**` for local development and preview deployments.

**Open redirects after login.** A redirect parameter like `?next=/settings` is convenient, and dangerous when it isn't checked: `https://yourapp.com/login?next=//evil.com` is a real link to your site, so after a real sign-in, your app forwards the user to the attacker's lookalike page ("session expired, enter your password again"). RFC 9700 says clients "MUST NOT expose open redirectors", because they also leak credentials: browsers "reattach fragments to the destination URL of a redirect", so on setups that still put tokens in the URL fragment (the old implicit flow), the token travels to the attacker's site with the user.

**Account linking.** A user signs up with email and password, then later clicks "Sign in with Google" with the same address. Should they get the same account? Supabase links automatically by email, and its server code (`linking.go` in supabase/auth, November 2026) links only on addresses the provider marks verified. But the same code treats every address as verified when the project's "Confirm email" setting is off. The danger is pre-account takeover: an attacker signs up with your customer's email and a password before they do; the customer later signs in with Google; the accounts merge; the attacker's password still works. Supabase's docs name the risk ("Linking an identity to a user with an unverified email address could lead to pre-account takeover attacks"); keep email confirmation on in production. In your own code, OIDC is explicit: only `iss` and `sub` together identify a user, and email "MUST NOT be used as unique identifiers".

## Trade-offs

| Option | Good | Costs |
|---|---|---|
| Social login (OIDC) only | No passwords to leak; the provider handles MFA | Users who lose that account lose yours |
| Automatic linking by verified email | One account per person, no support tickets | Only as safe as every provider's verification, and yours |
| Manual linking (signed-in user clicks "connect Google") | No surprise merges | An extra step; Supabase's version is in beta and off by default |
| Glob in the redirect allow list | Preview deployments just work | Every matching URL can receive login redirects |
| Exact redirect URLs | Nothing else can receive a code | One entry per environment |

## Numbers to remember

- Supabase PKCE codes: 5 minutes, single use, same browser.
- PKCE method: `S256`, never `plain`.
- Of 27 bypass strings, a `startsWith("/")` check followed by a relative redirect let 11 leave the site. The validator below let none through, and none of 200,000 random inputs.

## Where it bites a vibe-coded app

Asked to "send people back where they were after login", the AI writes:

```ts
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get("code");
  const next = request.nextUrl.searchParams.get("next") ?? "/dashboard";
  if (code) {
    const supabase = await createClient();
    await supabase.auth.exchangeCodeForSession(code);
  }
  // "//evil.com" is a full address to a browser: this sends a freshly signed-in user anywhere.
  return NextResponse.redirect(new URL(next, request.url));
}
```

`new URL()` parses the way browsers do. A leading `//` means "another site", `\` counts as `/`, and tabs and newlines are deleted, so `/\evil.com`, `/%09/evil.com` and `%2F%2Fevil.com` all escape too: in a test, 18 of 27 bypass strings landed on `evil.com`. Adding `startsWith("/")` stops `https://evil.com` but still let 11 through.

The fix: accept only a path on your own site, check where it really points, and redirect to an absolute URL built from your configured site address, never the request's `Host` header.

```ts
// Where to send someone after sign-in. Returns a URL on our own site, or the fallback.
// `siteUrl` comes from config (NEXT_PUBLIC_SITE_URL), never from the request's Host header.
export function safeRedirect(next: string | null, siteUrl: string, fallback = "/dashboard"): URL {
  const home = new URL(fallback, siteUrl);
  if (!next) return home;

  // Only a path on this site: one leading slash, no backslashes, no control characters.
  // Browsers treat "\" like "/" and delete tabs and newlines, so "/\evil.com" and
  // "/<tab>/evil.com" both turn into "//evil.com", which means "the site evil.com".
  if (!next.startsWith("/") || next.startsWith("//")) return home;
  if (next.includes("\\") || /[\u0000-\u001F\u007F]/.test(next)) return home;

  // Parse it the way the browser will, and check where it really points.
  let url: URL;
  try {
    url = new URL(next, siteUrl);
  } catch {
    return home;
  }
  if (url.origin !== new URL(siteUrl).origin) return home;
  return url; // absolute, so the browser has nothing left to resolve
}
```

```ts
import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { safeRedirect } from "@/lib/safe-redirect";
import { createClient } from "@/lib/supabase/server";

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const code = params.get("code");
  const supabase = await createClient();
  const { error } = code ? await supabase.auth.exchangeCodeForSession(code) : { error: true };

  if (error) return NextResponse.redirect(new URL("/login?error=link", env.NEXT_PUBLIC_SITE_URL));
  return NextResponse.redirect(safeRedirect(params.get("next"), env.NEXT_PUBLIC_SITE_URL));
}
```

Why it returns a full URL: `/.//evil.com` passes the prefix checks, and the parser tidies its path to `//evil.com`. Returned as a bare path, the browser would read that as another site; as `https://yourapp.com//evil.com` it's just an odd path on yours. Tested against `//evil.com`, `/\evil.com`, `/%5C/evil.com`, `/%09/evil.com`, `/%0A/evil.com`, `////evil.com`, `/.//evil.com`, `https:evil.com`, `http:evil.com`, `%2F%2Fevil.com`, `//evil%E3%80%82com` (a full stop from another alphabet) and `javascript:`: none left the site, and real paths with queries and fragments survived. The template's own callback is simpler still: it ignores redirect parameters and always goes to `/dashboard`.

## Tell your AI

```text
Review sign-in and OAuth in this app. Don't change any code yet.
1. Find every redirect whose destination comes from the request: next, redirect, redirect_to, redirectTo, returnTo, callbackUrl, in route handlers, server actions, the proxy/middleware and client code (router.push, window.location). For each, show the validation. Anything not built from our configured site URL after checking the origin is an open redirect.
2. Test each against: //evil.com, /\evil.com, /%09/evil.com, /.//evil.com, https:evil.com, http:evil.com, %2F%2Fevil.com, javascript:alert(1). Show the final URL each produces.
3. List our Supabase redirect allow list entries from config and flag any glob in production.
4. Tell me whether email confirmation is on, and whether we link or look up accounts by email anywhere in our own code.
5. For any OAuth client we wrote ourselves: confirm PKCE with S256, a state check, and exact redirect URIs.
```

## Check your code

- [ ] No redirect uses a request parameter without a same-origin check; the destination is built from the configured site URL.
- [ ] Each bypass string above lands on your own site.
- [ ] Production redirect URLs in Supabase are exact paths, not `**`.
- [ ] Email confirmation is on in production.
- [ ] Your own tables key users on the auth user ID (`sub`), never on email.

## Check yourself

1. What does OIDC add to OAuth?
2. An attacker intercepts the `code` from a PKCE login. Why can't they use it?
3. Your callback checks `next.startsWith("/")`. Name a value that still sends users elsewhere, and why.

**Answers**

1. An ID token that says who the user is. OAuth alone grants access to something; OIDC tells you who logged in.
2. Exchanging the code needs the code verifier, which stayed in the user's browser. The server checks its hash against the challenge sent at the start.
3. `//evil.com`: it starts with `/`, but browsers read a leading `//` as "another site". `/\evil.com` and `/%09/evil.com` do the same, because `\` counts as `/` and tabs are deleted.

## Go deeper

- [RFC 9700: Best Current Practice for OAuth 2.0 Security](https://www.rfc-editor.org/rfc/rfc9700.html) (IETF): PKCE, exact redirect matching and open redirectors.
- [Unvalidated Redirects and Forwards Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html) (OWASP): safe ways to send users onward.
- [Auth identities](https://supabase.com/docs/guides/auth/identities) (Supabase): how Supabase links identities, and the pre-account takeover risk.
