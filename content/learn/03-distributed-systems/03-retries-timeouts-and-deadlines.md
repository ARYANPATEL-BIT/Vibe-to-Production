---
title: "Retries, timeouts and deadlines"
description: "A timeout on every outside call with AbortSignal, which failures to retry (429 and 5xx) and which never to, honouring Retry-After, backoff with jitter, retrying at one layer only, and deadlines that pass the remaining time down the chain."
level: builder
---

## What it is

A **timeout** is how long you'll wait for one call before giving up. A **retry** is trying again after a failure; **backoff** makes each wait longer than the last, and **jitter** randomizes it. A **deadline** is the moment the whole operation must be finished by, shared by every call inside it. Think of a train you must catch: the departure time is the deadline, and each errand on the way gets whatever time is left, not a fresh hour each.

## Why it matters

Without a timeout, one slow provider holds your function until the platform kills it: in a local test on Node 24, `fetch` waited 307 seconds for a server that never answered. With careless retries you charge customers twice ([Why distributed is hard](./01-why-distributed-is-hard.md)), hammer a service that's already struggling, and turn one click into dozens of calls ([Backpressure and load shedding](../02-scaling/09-backpressure-and-load-shedding.md)).

## How it works

**1. A timeout on every outside call.** `fetch` has no timeout option of its own. Pass a signal:

- `AbortSignal.timeout(ms)` (Node 17.3+ and 16.14+): in our test on Node 24, a timed-out `fetch` rejected with a `TimeoutError` DOMException. A manual `controller.abort()` gives `AbortError` instead, so you can tell them apart.
- `AbortSignal.any([a, b])` (Node 20.3+ and 18.17+) aborts when either signal does, with the first one's reason. Combine a timeout with `req.signal`, so a closed tab stops the work too.
- SDKs have their own setting: stripe-node's `timeout` defaults to 80 seconds.

**2. Retry only what is safe to repeat.** That means requests that are idempotent by nature (`GET`, `PUT`, `DELETE`) or that carry an idempotency key ([Idempotency keys](./02-idempotency-keys.md)). A `POST` without a key is never retried automatically.

**3. Retry the right failures.**

| Result | Retry? |
|---|---|
| Network error or timeout | Yes, if safe: the outcome is unknown |
| `408`, `429`, `502`, `503`, `504` | Yes: "not now", not "no" |
| `500` | Idempotent requests only. Stripe stores a `500` under the idempotency key and replays it, so for a keyed `POST` a `500` means "unknown": settle it with the webhook or by retrieving the object |
| `409` on a keyed `POST` | Yes: the same key is still being processed |
| Other `4xx` (`400`, `401`, `403`, `404`, `422`) | Never: the same request fails the same way |

**4. Honour `Retry-After`.** A `429` (RFC 6585) or `503` may say how long to wait, either in seconds (`120`) or as a date (RFC 9110). Wait at least that long. If it's longer than the time you have left, stop now and report it.

**5. Back off, with jitter.** Wait a random time between zero and a limit that doubles each attempt, up to a cap ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md) explains why).

**6. Retry at one layer only.** Retries multiply:

```text
  browser: 3 tries
    each reaches your route: 3 tries
      each reaches the provider's SDK: 3 tries
  = 3 x 3 x 3 = 27 calls for one click
```

Pick one layer, usually the one closest to the failing call, and add a retry budget for busy paths ([Backpressure and load shedding](../02-scaling/09-backpressure-and-load-shedding.md)). stripe-node retries once by default (`maxNetworkRetries: 1`) and attaches its own idempotency key to every `POST`, reused on its own retries, so those are safe. Wrapping it in your own retry loop is what multiplies attempts. Each pass of your loop is a new SDK call with a *new* key, so to Stripe it's a new charge, unless you pass your own `idempotencyKey`.

**7. Deadlines, not fresh timeouts.** Give the whole operation one deadline and pass each call the *remaining* time:

```text
  request arrives      deadline = now + 8 s
  stock check          gets 8 s, takes 3 s
  payment call         gets the 5 s left, not a fresh 8 s
  nothing left         stop and answer, instead of working for nobody
```

When one service calls another, send the remaining milliseconds, not the deadline's clock time: two machines' clocks disagree. gRPC does exactly this, converting the deadline into a timeout with the time already spent taken off.

## Trade-offs

| Setting | Too low | Too high |
|---|---|---|
| Timeout | Healthy but slow calls fail | Workers and users stuck waiting |
| Attempts | Brief blips become errors | Multiplied load, longer waits |
| Backoff cap | Retries pile onto a struggling service | Users wait for a result that's already late |
| Deadline | Work refused that would have finished | Work finishes after the user gave up |

## Numbers to remember

- Node 24's `fetch` with no timeout: 307 seconds before failing, in a local test.
- Three layers of three attempts: 27 calls.
- stripe-node: 1 retry and an 80-second timeout by default.
- Stripe says to retry network errors with the same key and parameters only within 24 hours of the original request.

## Where it bites a vibe-coded app

"Make the call to the payments service more reliable." The AI writes:

```ts
async function createCharge(body: string) {
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(PAYMENTS_URL, { method: "POST", body }); // no timeout, no key
      if (!res.ok) throw new Error(`HTTP ${res.status}`); // retries 400 and 401 too
      return await res.json();
    } catch {
      await new Promise((r) => setTimeout(r, 1000)); // fixed delay, ignores Retry-After
    }
  }
  throw new Error("Payment failed"); // it may not have
}
```

No timeout, so one hung call takes minutes. A `POST` without a key, so a lost reply means a second charge. It retries errors that can never succeed, every client retries in step, `Retry-After` is ignored, and the browser retries "Payment failed" on top.

The fix is one helper that applies all seven rules (TypeScript, Node 20.3+):

```ts
// "idempotent": GET, PUT, DELETE. "keyed": a POST carrying an idempotency key. Anything else: don't retry.
type Kind = "idempotent" | "keyed";

type Options = {
  kind: Kind;
  deadline: number;      // Date.now() + the time this whole operation may take
  attempts?: number;     // total tries, including the first
  perAttemptMs?: number; // so one slow try can't use up the whole deadline
  signal?: AbortSignal;  // e.g. req.signal, so a closed tab stops the work
};

// 500 is retried only for idempotent requests: Stripe stores a 500 under the key and replays it,
// so for a keyed POST a 500 means "outcome unknown". Settle it; don't send it again.
const RETRY_STATUS: Record<Kind, Set<number>> = {
  idempotent: new Set([408, 429, 500, 502, 503, 504]),
  keyed: new Set([408, 409, 429, 502, 503, 504]), // 409: the same key is still being processed
};

export async function callWithRetry(
  call: (signal: AbortSignal) => Promise<Response>,
  { kind, deadline, attempts = 3, perAttemptMs = 5_000, signal }: Options,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const remaining = deadline - Date.now();
    // AbortSignal.timeout() throws on a negative number, and there's no time left anyway.
    if (remaining <= 0) throw new DOMException("Deadline passed", "TimeoutError");
    const timeout = AbortSignal.timeout(Math.min(perAttemptMs, remaining));

    let res: Response;
    try {
      res = await call(signal ? AbortSignal.any([signal, timeout]) : timeout);
    } catch (err) {
      // Network error or timeout: the request may or may not have happened.
      if (signal?.aborted || attempt >= attempts) throw err;
      await sleepUntilRetry(backoffMs(attempt), deadline, err);
      continue;
    }

    if (!RETRY_STATUS[kind].has(res.status) || attempt >= attempts) return res;
    const wait = retryAfterMs(res.headers.get("retry-after")) ?? backoffMs(attempt);
    if (Date.now() + wait >= deadline) return res; // can't wait that long: give up now
    await res.body?.cancel(); // free the connection
    await sleepUntilRetry(wait, deadline);
  }
}

// Full jitter: a random wait between 0 and 200 ms x 2^attempt, capped at 5 s.
function backoffMs(attempt: number): number {
  return Math.random() * Math.min(5_000, 200 * 2 ** attempt);
}

// Retry-After is either whole seconds ("120") or an HTTP date (RFC 9110).
function retryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

async function sleepUntilRetry(ms: number, deadline: number, lastError?: unknown): Promise<void> {
  if (Date.now() + ms >= deadline) throw lastError ?? new DOMException("Deadline passed", "TimeoutError");
  await new Promise((resolve) => setTimeout(resolve, ms));
}
```

One deadline for the whole route, and the same idempotency key on every attempt:

```ts
export async function POST(req: Request) {
  const deadline = Date.now() + 8_000; // well inside the function's time limit
  const key = req.headers.get("idempotency-key");
  if (!key || !/^[A-Za-z0-9_-]{16,64}$/.test(key)) return new Response("Bad Idempotency-Key", { status: 400 });
  const order = await req.text(); // validate it too

  const stock = await callWithRetry((signal) => fetch(STOCK_URL, { signal }), {
    kind: "idempotent", deadline, signal: req.signal,
  });
  if (!stock.ok) return new Response("Couldn't check stock", { status: 503 });

  try {
    // Gets only the time the stock check left over.
    const charge = await callWithRetry(
      (signal) => fetch(PAYMENTS_URL, { method: "POST", body: order, headers: { "Idempotency-Key": key }, signal }),
      { kind: "keyed", deadline, signal: req.signal },
    );
    return new Response(charge.body, { status: charge.status });
  } catch {
    // Out of time or attempts: the charge may exist. Say so, and settle it by webhook or lookup.
    return Response.json({ status: "pending" }, { status: 202 });
  }
}
```

Against a local mock server on Node 24 (timings vary between runs, because the waits are random):

```text
503 twice (Retry-After: 1), then 200               HTTP 200             attempts: 3   2.1 s
429 with an HTTP-date Retry-After, then 200        HTTP 200             attempts: 2   1.0 s
500 on an idempotent GET                           HTTP 500             attempts: 3   1.2 s
500 on a keyed POST                                HTTP 500             attempts: 1   0.0 s
keyed POST: 409 in progress twice, then 201        HTTP 201             attempts: 3   2.0 s
409 on an idempotent GET                           HTTP 409             attempts: 1   0.0 s
400                                                HTTP 400             attempts: 1   0.0 s
503 with Retry-After: 30, 5 s deadline             HTTP 503             attempts: 1   0.0 s
server never answers, 1 s per try, 2.5 s deadline  threw TimeoutError   attempts: 3   2.5 s
caller aborts after 0.3 s                          threw AbortError     attempts: 1   0.3 s
deadline already passed                            threw TimeoutError   attempts: 0   0.0 s
```

Don't wrap stripe-node in it. Call Stripe once per operation with your own `idempotencyKey`, and let the SDK's single retry do the rest. The timeout only stops work that receives the signal, so pass it on.

## Tell your AI

```text
Review every call this app makes to a database, payment provider, email or SMS service, AI provider or other API:
1. Does it have a timeout (AbortSignal.timeout or the SDK's timeout option)? How long?
2. Is it retried? At which layers: browser, our code, the SDK? Multiply the attempts and show me the total.
3. Which results are retried? Only network errors, timeouts, 408, 429, 502, 503, 504; 500 only for idempotent requests; never other 4xx. A keyed POST to Stripe that gets a 500 must be settled by webhook or lookup, not retried.
4. Is every retried write either idempotent or sent with the same idempotency key on every attempt? Is any SDK (like stripe-node) wrapped in our own retry loop?
5. Does it honour Retry-After, back off with jitter, and stop at a deadline shared by the whole request, passing each call the remaining time?
Propose one retry helper with no new library. Don't change any code yet.
```

## Check your code

- [ ] Every outside call has a timeout, and the signal reaches `fetch` or the SDK.
- [ ] Only idempotent or keyed requests are retried, with the same key each time.
- [ ] Other `4xx` are never retried; a keyed `500` is settled, not resent.
- [ ] `Retry-After` is honoured, and backoff has jitter and a cap.
- [ ] Retries happen at one layer; no SDK is wrapped in a second retry loop.
- [ ] One deadline per request, and each call gets the remaining time.

## Check yourself

1. Your route retries 3 times, the SDK retries 3 times, and the browser retries 3 times. How many calls can one click make?
2. A Stripe `POST` with an idempotency key returns `500`. Why not retry it with the same key?
3. A route has 8 seconds. The first call takes 6. How long should the second call's timeout be?

**Answers**

1. Up to 27: 3 × 3 × 3.
2. Stripe stored that `500` under the key, so a retry returns the same `500`. The charge may or may not exist: check with the webhook or by retrieving the PaymentIntent.
3. At most the 2 seconds left, less whatever you need to answer. A fresh 8 seconds would run past the deadline.

## Go deeper

- [Deadlines](https://grpc.io/docs/guides/deadlines/) (gRPC): deadlines vs timeouts, and passing the remaining time to the next service.
- [AbortSignal.timeout()](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static) (MDN): the timeout signal and the error it gives.
- [Timeouts, retries and backoff with jitter](https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter) (Amazon Builders' Library): why retries multiply across layers, and backoff with jitter.
