---
title: "Circuit breakers and graceful degradation"
description: "Stopping one slow or failing dependency from stalling the whole app: circuit breakers (closed, open, half-open) combined with timeouts, what an in-memory breaker does on serverless, fallbacks that still log and alert, degrading a feature instead of the page, and bulkheads."
level: builder
---

## What it is

A **circuit breaker** wraps calls to one dependency, such as your AI or email provider. When too many calls fail in a row, it **opens** and fails every call at once, without trying, for a while. Then it lets one trial call through to see if the dependency has recovered. **Graceful degradation** means the page still works without that feature: the dashboard loads without its AI summary instead of not loading. A **bulkhead** caps how much of your capacity one dependency can use. It's named after the walls inside a ship's hull that stop one leak flooding the rest. An electrical breaker is the model: it cuts power to one circuit so the house doesn't burn, and you reset it once the fault is fixed.

## Why it matters

A dependency that's down is easy: calls fail fast. A dependency that's *slow* is worse. Every request waits for it, up to its timeout, while holding a function instance, a database connection and the user's patience ([Backpressure and load shedding](../02-scaling/09-backpressure-and-load-shedding.md)). One slow AI provider can make every page that mentions AI hang, even though your own code and database are fine. Timeouts cap how long each call waits ([Retries, timeouts and deadlines](../03-distributed-systems/03-retries-timeouts-and-deadlines.md)). A breaker stops paying that wait over and over for a dependency you already know is broken.

## How it works

**Three states.**

```text
            failures in a row reach the threshold
  CLOSED  --------------------------------------->  OPEN
  calls go through,                                 every call fails at once,
  failures counted                                  nothing is sent
     ^                                                 |
     |  trial succeeds                                 |  wait (say 30 s)
     |                                                 v
     '------------------------------------------  HALF-OPEN
                trial fails: back to OPEN           one trial call is let through
```

A timeout counts as a failure. Without one, a hung call never fails, and the breaker never opens.

**One breaker per dependency.** The AI provider being slow shouldn't stop email. Choose what counts as a failure: timeouts, network errors, 5xx and 429 do; a 400 for a bad request you sent doesn't, because that's your bug, not their outage.

**Fallbacks degrade the feature, not the page.** Decide for each feature what the page shows without it: the dashboard without its summary, cached recommendations, "AI suggestions are unavailable right now". Core flows such as signing in and saving data shouldn't depend on optional services at all ([Reliability](../../ship/05-reliability.md#7-depend-on-fewer-things)).

**A fallback must still log and alert.** A page that quietly hides the summary also hides the outage: users see a slightly emptier page, and you see nothing. Log every fallback and every state change, and alert on the breaker opening ([Observability](../../ship/06-observability.md)).

**Bulkheads.** Cap how many calls to one dependency can be in flight at once, and skip the feature when the cap is reached, instead of queueing ([Backpressure and load shedding](../02-scaling/09-backpressure-and-load-shedding.md) shows the same limit for batches). A slow dependency can then hold at most that many requests, however much traffic arrives.

**On serverless, the breaker is per instance.** Its state lives in memory, so each running copy of your function has its own breaker, and a cold start begins closed ([Clients and servers](../00-foundations/02-clients-and-servers.md)). What it still does: once a warm instance has seen enough failures, every later request to that instance fails fast. What it can't do: with 10 instances and a threshold of 5, up to 50 slow calls happen before all of them have opened, and new instances keep relearning. If you run many short-lived instances, or the dependency is expensive or rate-limited, keep the breaker's state in a shared store such as Redis. If that store is unreachable, let calls through and log it: the breaker **fails open**. That's the opposite of the rate limiter in [Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md), which fails closed on login and paid routes, because a breaker is an optimisation, and losing it only costs speed, while a rate limit is a guard, and losing it removes protection.

## Trade-offs

| Technique | Protects | Costs |
|---|---|---|
| Timeout alone | Each call's maximum wait | Every request still waits the full timeout during an outage |
| Circuit breaker | Requests after the first failures | Tuning; per-instance state on serverless; some good calls refused while open |
| Shared breaker state | Consistent across instances | Another dependency, and a round trip per call |
| Fallback | The page, when a feature fails | Can hide an outage unless it logs and alerts |
| Bulkhead | Your capacity, from one slow dependency | The feature is skipped for some users even when the dependency is merely busy |

## Numbers to remember

- A breaker opens only after failures complete. With a 3-second timeout, nothing trips before 3 seconds, and everything that started in those 3 seconds still waits.
- Per-instance breakers: up to instances × threshold slow calls before all are open.
- In the simulation below, a breaker cut calls to a slow provider from 100 to 32, and a bulkhead of 5 cut them to 9.

## Where it bites a vibe-coded app

"Add an AI summary to the dashboard." The AI writes:

```ts
// app/dashboard/page.tsx: the whole page waits for this line
const summary = await summarize(recentActivity); // no timeout, no fallback, no limit
```

The day the AI provider slows down, every dashboard load waits for it, the dashboard is down, and so is anything else those function instances were serving. The fix is a timeout, a breaker for this dependency, and a page that renders without the summary. The breaker, in TypeScript:

```ts
type State = "closed" | "open" | "half-open";

export class BreakerOpenError extends Error {
  constructor(name: string) {
    super(`Circuit "${name}" is open`);
    this.name = "BreakerOpenError";
  }
}

type Options = {
  failureThreshold: number; // failures in a row that open the circuit
  openMs: number;           // how long to fail fast before trying again
  timeoutMs: number;        // per call: a slow call counts as a failure
};

// One breaker per dependency, per server instance (it lives in this instance's memory).
export class CircuitBreaker {
  private state: State = "closed";
  private failures = 0;
  private openedAt = 0;
  private trialRunning = false;

  constructor(
    private readonly name: string,
    private readonly opts: Options,
    private readonly onStateChange: (name: string, from: State, to: State) => void,
  ) {}

  async call<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.state === "open") {
      if (Date.now() - this.openedAt < this.opts.openMs) throw new BreakerOpenError(this.name);
      this.move("half-open");
    }
    const isTrial = this.state === "half-open";
    if (isTrial) {
      if (this.trialRunning) throw new BreakerOpenError(this.name); // one trial call at a time
      this.trialRunning = true;
    }
    try {
      const result = await fn(AbortSignal.timeout(this.opts.timeoutMs));
      this.failures = 0;
      if (isTrial) this.move("closed");
      return result;
    } catch (error) {
      this.failures++;
      if (isTrial || (this.state === "closed" && this.failures >= this.opts.failureThreshold)) {
        this.openedAt = Date.now();
        this.move("open");
      }
      throw error;
    } finally {
      if (isTrial) this.trialRunning = false;
    }
  }

  private move(to: State) {
    if (to !== this.state) this.onStateChange(this.name, this.state, to);
    this.state = to;
  }
}
```

Using it, with a fallback that logs:

```ts
const aiBreaker = new CircuitBreaker(
  "ai-summary",
  { failureThreshold: 5, openMs: 30_000, timeoutMs: 3_000 },
  (name, from, to) => log.error("circuit breaker changed state", { breaker: name, from, to }), // alert on this
);

// The page renders without the summary rather than waiting for it.
export async function summaryOrNull(text: string): Promise<string | null> {
  try {
    return await aiBreaker.call((signal) => summarize(text, { signal }));
  } catch (error) {
    log.warn("serving page without AI summary", { breaker: "ai-summary", error: String(error) });
    return null;
  }
}
```

Pass the signal on to your provider's client, or the timeout stops your wait but not the call. If your `summarize` throws on a 400, filter those out before they count as failures.

**Simulation.** One local test on Node 24: a mock AI server that takes 10 seconds to answer, and 100 page requests arriving one every 100 ms:

```text
no timeout                             median 10.04 s   slowest 10.05 s   served without summary   0/100   calls to AI 100
3 s timeout                            median  3.04 s   slowest  3.05 s   served without summary 100/100   calls to AI 100
3 s timeout + breaker                  median  0.03 s   slowest  3.04 s   served without summary 100/100   calls to AI  32
3 s timeout + breaker + bulkhead of 5  median  0.03 s   slowest  3.05 s   served without summary 100/100   calls to AI   9
```

The breaker opened once the first five calls timed out, but the 32 requests that had started by then still waited 3 seconds. With only 40 requests in the same test, the breaker didn't move the median at all. The bulkhead helps from the first second, because it refuses the 6th concurrent call instead of waiting for failures. A separate test checked the transitions: closed to open after the threshold, a failed trial back to open, a second call refused while the trial ran, and a successful trial closing it.

## Tell your AI

```text
Find every call this app makes to an outside service (AI, email, SMS, payments, search, analytics, other APIs). Don't change any code yet. For each:
1. Does it have a timeout, and is the signal passed to the provider's client?
2. Which pages or routes wait for it? Would a 10-second delay make a core page (sign in, main page, saving data) hang?
3. What should the page show without it? Propose a fallback that degrades the feature, not the page, and logs every time it's used.
4. Should it have a circuit breaker (one per dependency) and a cap on concurrent calls? Which failures count (timeouts, network errors, 5xx, 429) and which don't (other 4xx)?
5. We run on serverless, so in-memory breaker state is per instance. Tell me whether that's enough for each dependency or whether it needs shared state, and if so, that it must fail open when the store is down.
```

## Check your code

- [ ] Every outside call has a timeout, and the signal reaches the provider's client.
- [ ] Each optional dependency has a fallback that keeps the page working.
- [ ] Every fallback and every breaker state change is logged, and an opened breaker alerts you.
- [ ] Core flows don't wait on optional services.
- [ ] Concurrent calls to a slow dependency are capped.
- [ ] You know your breaker is per instance, and chose shared state on purpose if you need it.

## Check yourself

1. Why doesn't a breaker help if the call it wraps has no timeout?
2. Your app runs on 20 serverless instances, each with its own breaker that opens after 5 failures. How many slow calls can happen before every instance has opened?
3. Your breaker keeps its state in Redis, and Redis goes down. Should calls go through or be refused, and why is that the opposite of a login rate limiter?

**Answers**

1. A hung call never fails, so the breaker never counts a failure and never opens. The timeout is what turns slowness into a failure.
2. Up to 20 × 5 = 100, and more as new instances start with a closed breaker.
3. Let them through, and log it. The breaker only saves time; without it the app is slower but correct. A login rate limiter protects against brute force, so losing it would remove a protection: it fails closed.

## Go deeper

- [CircuitBreaker](https://martinfowler.com/bliki/CircuitBreaker.html) (Martin Fowler): the pattern, its states, and logging state changes.
- [Circuit Breaker pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker) (Azure Architecture Center): states, fallbacks, concurrency and monitoring.
- [Bulkhead pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/bulkhead) (Azure Architecture Center): isolating pools so one failure doesn't sink the rest.
