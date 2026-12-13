import { afterEach, describe, expect, it, vi } from "vitest";
import { log, redactFields } from "./log";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("redactFields", () => {
  it("redacts values under secret-looking keys, at any depth and in arrays", () => {
    expect(
      redactFields({
        password: "hunter2",
        user: { email: "a@example.com", apiKey: "sk_live_123", sessions: [{ refresh_token: "r1" }] },
        headers: { Authorization: "Basic abc", Cookie: "sb-x-auth-token=abc", accept: "*/*" },
      }),
    ).toEqual({
      password: "[redacted]",
      user: { email: "a@example.com", apiKey: "[redacted]", sessions: "[redacted]" },
      headers: { Authorization: "[redacted]", Cookie: "[redacted]", accept: "*/*" },
    });
  });

  it("redacts bearer tokens and JWTs under any key", () => {
    expect(
      redactFields({
        note: "Bearer abc.def",
        jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
        list: ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln", "fine"],
      }),
    ).toEqual({ note: "[redacted]", jwt: "[redacted]", list: ["[redacted]", "fine"] });
  });

  it("keeps ordinary fields and serializes errors instead of logging {}", () => {
    expect(redactFields({ userId: "u1", code: "23505", count: 3, ok: true, error: new TypeError("bad input") })).toEqual({
      userId: "u1",
      code: "23505",
      count: 3,
      ok: true,
      error: { name: "TypeError", message: "bad input" },
    });
  });

  it("survives cycles and deep nesting, and keeps repeated (non-circular) objects", () => {
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    const shared = { id: 1 };
    const deep = { a: { b: { c: { d: { e: { f: "too far" } } } } } };
    expect(redactFields({ loop, first: shared, second: shared, deep })).toEqual({
      loop: { name: "loop", self: "[circular]" },
      first: { id: 1 },
      second: { id: 1 },
      deep: { a: { b: { c: { d: "[too deep]" } } } },
    });
  });
});

describe("log", () => {
  it("writes one JSON line with the request ID and redacted fields", () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    log.info("note created", { requestId: "req-1", userId: "u1", token: "t" });
    expect(out).toHaveBeenCalledOnce();
    const line = String(out.mock.calls[0]?.[0]);
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toMatchObject({ level: "info", msg: "note created", requestId: "req-1", userId: "u1", token: "[redacted]" });
  });
});
