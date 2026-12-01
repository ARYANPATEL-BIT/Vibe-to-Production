import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { log } from "@/lib/log";

// Rate limits live in Redis, not in memory: serverless functions do not share memory,
// so an in-memory counter resets on every cold start and protects nothing.
const configured = Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);

// @upstash/ratelimit 2.x stops waiting for Redis after this long and reports the request as
// allowed, with reason "timeout". Its default is 5000 ms; we give up sooner and block instead.
const TIMEOUT_MS = 1000;

const limiter = configured
  ? new Ratelimit({
      redis: Redis.fromEnv(),
      limiter: Ratelimit.slidingWindow(10, "60 s"), // 10 requests per minute per key
      prefix: "rl",
      timeout: TIMEOUT_MS,
    })
  : null;

export async function rateLimit(key: string): Promise<{ ok: boolean }> {
  if (limiter) {
    const { success, reason } = await limiter.limit(key);
    // Fail closed: these limits guard login and writes, so a slow or unreachable Redis
    // must not let every request through. Logged as an error so an outage gets noticed.
    if (reason === "timeout") {
      log.error("rate limiter timed out; request blocked", { timeoutMs: TIMEOUT_MS });
      return { ok: false };
    }
    return { ok: success };
  }
  // Fail closed in production: no limiter configured means no requests get through.
  if (process.env.NODE_ENV === "production") {
    throw new Error("Rate limiting is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.");
  }
  return { ok: true };
}
