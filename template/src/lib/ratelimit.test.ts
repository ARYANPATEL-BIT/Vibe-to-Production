import { afterEach, describe, expect, it, vi } from "vitest";

// A Redis that never answers, as during an outage or a network partition.
vi.mock("@upstash/redis", () => ({
  Redis: { fromEnv: () => ({ evalsha: () => new Promise(() => {}), eval: () => new Promise(() => {}) }) },
}));

async function loadRateLimit() {
  vi.resetModules();
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://example.upstash.io");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-token");
  return (await import("./ratelimit")).rateLimit;
}

// What the promise has settled to so far, without waiting for it.
const now = <T>(promise: Promise<T>) => Promise.race([promise, Promise.resolve("still waiting" as const)]);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("rateLimit when Redis doesn't answer", () => {
  it("blocks after the timeout instead of letting the request through, and logs an error", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const rateLimit = await loadRateLimit();

    const result = rateLimit("login:ip:203.0.113.7");
    await vi.advanceTimersByTimeAsync(999);
    expect(await now(result)).toBe("still waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(await now(result)).toEqual({ ok: false });
    expect(errors).toHaveBeenCalledOnce();
    expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({
      level: "error",
      msg: "rate limiter timed out; request blocked",
    });
  });
});
