import { afterEach, describe, expect, it, vi } from "vitest";
import { clientIp } from "./client-ip";

const headers = (values: Record<string, string>) => new Headers(values);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("clientIp on Vercel", () => {
  it("uses x-real-ip and ignores a spoofed x-forwarded-for", () => {
    vi.stubEnv("VERCEL", "1");
    const h = headers({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "1.2.3.4" });
    expect(clientIp(h)).toBe("203.0.113.7");
  });

  it("returns unknown when x-real-ip is missing", () => {
    vi.stubEnv("VERCEL", "1");
    expect(clientIp(headers({ "x-forwarded-for": "1.2.3.4" }))).toBe("unknown");
  });
});

describe("clientIp on a host that appends", () => {
  it("takes the rightmost entry, not the client-supplied leftmost one", () => {
    vi.stubEnv("VERCEL", "");
    expect(clientIp(headers({ "x-forwarded-for": "1.2.3.4, 203.0.113.7" }))).toBe("203.0.113.7");
  });

  it("with 2 proxies, takes the second entry from the right", () => {
    vi.stubEnv("VERCEL", "");
    const h = headers({ "x-forwarded-for": "1.2.3.4, 203.0.113.7, 10.0.0.5" });
    expect(clientIp(h, 2)).toBe("203.0.113.7");
  });

  it("returns unknown when there are fewer entries than proxies", () => {
    vi.stubEnv("VERCEL", "");
    expect(clientIp(headers({ "x-forwarded-for": "203.0.113.7" }), 2)).toBe("unknown");
  });

  it("trims whitespace and skips empty entries", () => {
    vi.stubEnv("VERCEL", "");
    expect(clientIp(headers({ "x-forwarded-for": " 1.2.3.4 ,, 203.0.113.7 " }))).toBe("203.0.113.7");
  });

  it("refuses 0 hops instead of trusting the client-controlled leftmost entry", () => {
    vi.stubEnv("VERCEL", "");
    expect(() => clientIp(headers({ "x-forwarded-for": "1.2.3.4" }), 0)).toThrow();
  });

  it("returns unknown when the header is missing", () => {
    vi.stubEnv("VERCEL", "");
    expect(clientIp(headers({}))).toBe("unknown");
  });
});
