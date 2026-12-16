import "server-only";
import { isIP } from "node:net";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { z } from "zod";
import { env } from "@/lib/env";
import { createClient } from "@/lib/supabase/server";

// Supabase Auth limits sign-ins per IP address (30 per 5 minutes by default). Called from this server,
// it sees the server's address, so every visitor would share one bucket. With IP forwarding turned on
// (Authentication > Rate Limits) and a secret key, it counts the address in Sb-Forwarded-For instead.
// https://supabase.com/docs/guides/auth/rate-limits/ip-forwarding
//
// The secret key acts as service_role and skips Row Level Security, so this file exports one function,
// never the client. One more side effect: Supabase Auth skips its own CAPTCHA check for secret-key
// requests, so if you add a CAPTCHA, verify the token on this server before calling sendSignInEmail.

// Only the PKCE code verifier cookies, which /auth/confirm needs to finish sign-in. The visitor's session
// cookies are never read or written, so this client starts with no session and can't save one.
const PKCE_VERIFIER_COOKIE = /-code-verifier(\.\d+)?$/;

const secretKeySchema = z.string().startsWith("sb_secret_").optional();

export async function sendSignInEmail(email: string, emailRedirectTo: string, ip: string) {
  const secretKey = secretKeySchema.parse(process.env.SUPABASE_SECRET_KEY || undefined);
  if (!secretKey) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("SUPABASE_SECRET_KEY is not set. Sign-in needs it to forward visitors' IP addresses.");
    }
    // Locally, without the key: no forwarding, every request comes from your own machine anyway.
    const supabase = await createClient();
    return supabase.auth.signInWithOtp({ email, options: { emailRedirectTo } });
  }

  const cookieStore = await cookies();
  const supabase = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, secretKey, {
    // Only a valid address from clientIp(). Anything else ("unknown") is left out, and Supabase Auth
    // counts the request against this server's address: stricter, never looser.
    global: { headers: isIP(ip) ? { "Sb-Forwarded-For": ip } : {} },
    cookies: {
      getAll() {
        return cookieStore.getAll().filter(({ name }) => PKCE_VERIFIER_COOKIE.test(name));
      },
      setAll(cookiesToSet) {
        cookiesToSet
          .filter(({ name }) => PKCE_VERIFIER_COOKIE.test(name))
          .forEach(({ name, value, options }) => cookieStore.set(name, value, options));
      },
    },
  });
  return supabase.auth.signInWithOtp({ email, options: { emailRedirectTo } });
}
