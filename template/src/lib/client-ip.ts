// How many proxies you run in front of this server that APPEND to X-Forwarded-For.
// 1 fits a single load balancer or CDN (Cloudflare, for example). Change it if you add another.
const TRUSTED_PROXY_HOPS = 1;

// The caller's IP address, for rate limiting.
//
// X-Forwarded-For is a list anyone can start: a client may send its own header, and each proxy
// that appends adds the address it saw to the END. Only entries added by proxies you trust are
// safe to use, so count from the right, never take the first entry.
//
// With NO proxy in front of the server, every entry is client-controlled and none can be trusted.
// Read your host's documented client-IP header instead (for example CF-Connecting-IP behind
// Cloudflare) and don't use this fallback.
export function clientIp(headers: Pick<Headers, "get">, hops: number = TRUSTED_PROXY_HOPS): string {
  // Vercel overwrites X-Forwarded-For and sets X-Real-IP to the connecting client's address, so
  // neither can be spoofed there; @vercel/functions' ipAddress() reads the same header.
  // https://vercel.com/docs/headers/request-headers
  if (process.env.VERCEL === "1") return headers.get("x-real-ip")?.trim() || "unknown";

  // 0 would mean "no proxy", and then nothing in the header can be trusted (see above).
  if (!Number.isInteger(hops) || hops < 1) {
    throw new Error("TRUSTED_PROXY_HOPS must be 1 or more. With no proxy, use your host's client-IP header.");
  }

  const entries = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  // Fewer entries than proxies means the header isn't what we expect: share one bucket rather than guess.
  return entries.at(-hops) ?? "unknown";
}
