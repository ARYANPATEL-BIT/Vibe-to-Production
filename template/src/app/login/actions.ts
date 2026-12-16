"use server";

import { headers } from "next/headers";
import { clientIp } from "@/lib/client-ip";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { rateLimit } from "@/lib/ratelimit";
import { requestId } from "@/lib/request-id";
import { sendSignInEmail } from "@/lib/supabase/sign-in-email";
import { emailSchema } from "@/lib/validation";

export type LoginState = { error?: string; sent?: boolean };

export async function sendMagicLink(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const parsed = emailSchema.safeParse({ email: formData.get("email") });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message };
  const email = parsed.data.email.toLowerCase();

  // Limit by IP (stops bots) and by email (stops someone flooding one inbox).
  const ip = clientIp(await headers());
  const byIp = await rateLimit(`login:ip:${ip}`);
  const byEmail = await rateLimit(`login:email:${email}`);
  if (!byIp.ok || !byEmail.ok) return { error: "Too many attempts. Try again in a minute." };

  // Sent with the visitor's IP (the same value as above), so Supabase Auth's per-IP limit counts
  // each visitor separately instead of everyone as this server.
  const { error } = await sendSignInEmail(email, `${env.NEXT_PUBLIC_SITE_URL}/auth/confirm`, ip);

  if (error) {
    // With sign-ups turned off, Supabase refuses addresses it doesn't know ("signup_disabled",
    // or "otp_disabled" with shouldCreateUser: false) and sends a link to the ones it does.
    // Answer both the same way, or this form tells anyone which emails have accounts.
    // The log line keeps a misconfiguration visible to you; it never includes the address.
    if (error.code === "signup_disabled" || error.code === "otp_disabled") {
      log.info("magic link refused for an unknown address", { requestId: await requestId(), code: error.code });
      return { sent: true };
    }
    log.error("magic link failed", { requestId: await requestId(), reason: error.message });
    return { error: "Couldn't send the link. Please try again." };
  }

  // Same answer whether or not the account exists, so nobody can probe for emails.
  return { sent: true };
}
