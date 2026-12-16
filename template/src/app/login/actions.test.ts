import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginState } from "./actions";

// A stand-in for Supabase Auth's /otp endpoint with sign-ups turned off. Known addresses get a link;
// unknown ones get the error Supabase Auth returns (status 422, code "signup_disabled");
// one address gets the per-user "wait 60 seconds" error.
let server: Server;
let sendMagicLink: (prev: LoginState, form: FormData) => Promise<LoginState>;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { email } = JSON.parse(body) as { email: string };
      const reply = (status: number, json: object) => {
        res.writeHead(status, { "Content-Type": "application/json", "X-Supabase-Api-Version": "2024-01-01" });
        res.end(JSON.stringify(json));
      };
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
}, 30_000);

afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
});

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7", "x-request-id": "req-42" }),
  cookies: async () => ({ getAll: () => [], set: () => {} }),
}));

// Everything the action writes to the console, as text.
let logged: () => string;
beforeEach(() => {
  vi.restoreAllMocks();
  const spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  logged = () => spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" "))).join("\n");
});

async function send(email: string) {
  const form = new FormData();
  form.set("email", email);
  return sendMagicLink({}, form);
}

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
