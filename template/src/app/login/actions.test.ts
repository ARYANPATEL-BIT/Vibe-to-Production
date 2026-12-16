import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginState } from "./actions";

// A stand-in for Supabase Auth with sign-ups turned off. On /otp, known addresses get a link;
// unknown ones get the error Supabase Auth returns (status 422, code "signup_disabled");
// one address gets the per-user "wait 60 seconds" error. On /token?grant_type=pkce, it checks the
// code verifier against the challenge /otp received, as Supabase Auth does, and returns a session.
let server: Server;
let sendMagicLink: (prev: LoginState, form: FormData) => Promise<LoginState>;
let confirm: (request: NextRequest) => Promise<unknown>;

type Received = { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> };
let received: Received[] = [];
let lastChallenge: string | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      received.push({ path: req.url ?? "", headers: req.headers, body });
      const reply = (status: number, json: object) => {
        res.writeHead(status, { "Content-Type": "application/json", "X-Supabase-Api-Version": "2024-01-01" });
        res.end(JSON.stringify(json));
      };

      if (req.url?.startsWith("/auth/v1/token?grant_type=pkce")) {
        const verifier = String(body.code_verifier ?? "");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!lastChallenge || challenge !== lastChallenge) return reply(400, { code: "bad_code_verifier", message: "code challenge does not match previously saved code verifier" });
        const now = Math.floor(Date.now() / 1000);
        return reply(200, {
          access_token: "test-access-token",
          token_type: "bearer",
          expires_in: 3600,
          expires_at: now + 3600,
          refresh_token: "test-refresh-token",
          user: { id: "00000000-0000-0000-0000-000000000001", aud: "authenticated", role: "authenticated", email: "known@example.com", app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
        });
      }

      lastChallenge = typeof body.code_challenge === "string" ? body.code_challenge : undefined;
      const email = body.email;
      if (email === "known@example.com") return reply(200, {});
      if (email === "busy@example.com") {
        return reply(429, { code: "over_email_send_rate_limit", message: "For security purposes, you can only request this after 60 seconds." });
      }
      return reply(422, { code: "signup_disabled", message: "Signups not allowed for this instance" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost:3000");
  // Imported after the env is set: env.ts reads it once, at import. The first import is slow.
  ({ sendMagicLink } = await import("./actions"));
  ({ GET: confirm } = await import("../auth/confirm/route"));
}, 30_000);

afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
});

// Next.js handles `import "server-only"` itself; under Vitest it's an empty module.
vi.mock("server-only", () => ({}));

// The request's headers, and one browser's cookie jar shared by every request in a test.
let requestHeaders: Record<string, string>;
let jar: Map<string, string>;
vi.mock("next/headers", () => ({
  headers: async () => new Headers(requestHeaders),
  cookies: async () => ({
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => (value ? jar.set(name, value) : jar.delete(name)),
  }),
}));

// Everything the action writes to the console, as text.
let logged: () => string;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv("SUPABASE_SECRET_KEY", "");
  received = [];
  lastChallenge = undefined;
  jar = new Map();
  requestHeaders = { "x-forwarded-for": "203.0.113.7", "x-request-id": "req-42" };
  const spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  logged = () => spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" "))).join("\n");
});

async function send(email: string) {
  const form = new FormData();
  form.set("email", email);
  return sendMagicLink({}, form);
}

// redirect() throws; its digest names the destination.
async function openLink(code: string): Promise<string> {
  try {
    await confirm(new NextRequest(`http://localhost:3000/auth/confirm?code=${code}`));
  } catch (error) {
    const digest = String((error as { digest?: string }).digest ?? "");
    if (digest.startsWith("NEXT_REDIRECT")) return digest.split(";")[2] ?? "";
    throw error;
  }
  return "no redirect";
}

const otpRequests = () => received.filter((r) => r.path.startsWith("/auth/v1/otp"));

describe("sendMagicLink with sign-ups turned off", () => {
  it("gives the same answer for an address with an account and one without", async () => {
    expect(await send("known@example.com")).toEqual({ sent: true });
    expect(await send("nobody@example.com")).toEqual({ sent: true });
  });

  it("logs the refusal at info level with the request ID and code, but not the address", async () => {
    await send("Nobody@Example.com");
    const lines = logged().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ level: "info", requestId: "req-42", code: "signup_disabled" });
    expect(logged().toLowerCase()).not.toContain("nobody");
    expect(logged()).not.toContain("example.com");
  });

  it("still reports other failures", async () => {
    expect(await send("busy@example.com")).toEqual({ error: "Couldn't send the link. Please try again." });
    expect(JSON.parse(logged())).toMatchObject({ level: "error", requestId: "req-42" });
  });
});

describe("sendMagicLink forwarding the visitor's IP to Supabase Auth", () => {
  beforeEach(() => vi.stubEnv("SUPABASE_SECRET_KEY", "sb_secret_test"));

  it("sends clientIp()'s value in Sb-Forwarded-For, with the secret key", async () => {
    expect(await send("known@example.com")).toEqual({ sent: true });
    const [otp] = otpRequests();
    expect(otp?.headers["sb-forwarded-for"]).toBe("203.0.113.7");
    expect(otp?.headers.apikey).toBe("sb_secret_test");
  });

  it("never forwards a spoofed X-Forwarded-For entry", async () => {
    // The client starts the header with a made-up address; our one proxy appends the real one.
    requestHeaders["x-forwarded-for"] = "6.6.6.6, 203.0.113.7";
    await send("known@example.com");
    const [otp] = otpRequests();
    expect(otp?.headers["sb-forwarded-for"]).toBe("203.0.113.7");
    expect(JSON.stringify(otp?.headers)).not.toContain("6.6.6.6");
  });

  it("leaves the header out when there's no valid address", async () => {
    requestHeaders = { "x-request-id": "req-42" }; // clientIp() returns "unknown"
    await send("known@example.com");
    expect(otpRequests()[0]?.headers).not.toHaveProperty("sb-forwarded-for");
  });

  it("never reads or writes the visitor's session cookies", async () => {
    jar.set("sb-127-auth-token", "base64-eyJzZXNzaW9uIjoiZXhpc3RpbmcifQ");
    await send("known@example.com");
    expect(otpRequests()[0]?.headers.authorization).toBe("Bearer sb_secret_test");
    expect(jar.get("sb-127-auth-token")).toBe("base64-eyJzZXNzaW9uIjoiZXhpc3RpbmcifQ");
    const added = [...jar.keys()].filter((name) => name !== "sb-127-auth-token");
    expect(added.length).toBeGreaterThan(0);
    expect(added.every((name) => /-code-verifier(\.\d+)?$/.test(name))).toBe(true);
  });

  it("keeps the magic link working: /auth/confirm finds the code verifier and signs the visitor in", async () => {
    await send("known@example.com");
    expect(otpRequests()[0]?.body.code_challenge_method).toBe("s256");
    expect(await openLink("auth-code-1")).toBe("/dashboard");
    expect(jar.has("sb-127-auth-token")).toBe(true);
  });

  it("refuses to run in production without the secret key", async () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("NODE_ENV", "production");
    const { sendSignInEmail } = await import("@/lib/supabase/sign-in-email");
    await expect(sendSignInEmail("known@example.com", "http://localhost:3000/auth/confirm", "203.0.113.7")).rejects.toThrow(
      "SUPABASE_SECRET_KEY is not set",
    );
    expect(received).toHaveLength(0);
    vi.stubEnv("NODE_ENV", "test");
  });
});
