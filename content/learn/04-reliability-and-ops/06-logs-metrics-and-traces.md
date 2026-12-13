---
title: "Logs, metrics and traces"
description: "Structured logs with a request ID that ties one request's lines together, the three metrics that matter (rate, errors, duration), traces and spans in plain words, OpenTelemetry, what never to log, retention and sampling, and free tools to start with."
level: builder
---

## What it is

A **log** is a timestamped line your code writes when something happens. A **metric** is a number counted over time, such as requests per minute. A **trace** follows one request through every step it takes, and each step is a **span**, with a start time and a duration. Together they're called **telemetry**. Think of a delivery company: logs are the drivers' notes, metrics are the daily totals on the depot's whiteboard, and a trace is one parcel's tracking history.

## Why it matters

When a customer says "it didn't work", you have whatever your app wrote down. Without useful logs, you guess. With logs full of the wrong things, you have a second problem: log storage is read by more people and tools than your database, and often kept by another company, so [Observability](../../ship/06-observability.md#3-logs-that-help) lists what must never go in it. And without a few metrics, you can't measure the SLO from [SLIs, SLOs and error budgets](./01-slis-slos-and-error-budgets.md) or alert on it ([Alerting and on-call](./07-alerting-and-on-call.md)).

## How it works

**Structured logs.** One JSON object per line, with a level, a message and named fields, so you can search for `userId` or `requestId` instead of reading prose. The template's [`log.ts`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/template/src/lib/log.ts) writes them.

**A request ID ties one request's lines together.** In your host's log viewer, lines from many requests are mixed together. If every line from one request carries the same ID, one search shows that request's whole story:

```text
  browser ---> proxy: new ID ef3d4149-...   ---> server action ---> log lines, each with
               (an x-request-id sent by the                         "requestId":"ef3d4149-..."
                client is overwritten)
          <--- response header  x-request-id: ef3d4149-...
```

The template's [`proxy.ts`](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/template/src/proxy.ts) makes a fresh ID for every request with `crypto.randomUUID()`. It overwrites any ID the client sent, so nobody can make their lines look like part of someone else's request. Your code reads it with `requestId()` from `@/lib/request-id`.

**Three metrics.** For each route that matters: **rate** (requests per minute), **errors** (the share that failed) and **duration** (how long they took, as p95 and p99, from [Finding the bottleneck](../02-scaling/01-finding-the-bottleneck.md)). Google's SRE book adds **saturation**, "how 'full' your service is", to make its four golden signals. Rate and errors give you the SLI. Duration catches pages that work, but slowly.

**Traces and spans.** A trace is a tree of spans:

```text
  POST /dashboard   trace 0af7651916cd43dd8448eb211c80319c      840 ms
  |- proxy: session check                                 35 ms
  '- server action createNote                            790 ms
     |- rate limit (Upstash)                              40 ms
     '- insert note (Supabase)                           730 ms   <- here
```

Between services, the trace's ID travels in a standard header defined by W3C Trace Context: `traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01`.

**OpenTelemetry** is the vendor-neutral standard for producing logs, metrics and traces, so you can switch tools without rewriting your code. Next.js's docs say it's "already instrumented": register a provider in `instrumentation.ts` (the guide uses `@vercel/otel`) and each request gets a root span named like `GET /dashboard`. The template's Sentry setup already records traces for 10% of requests once a DSN is set.

**Sampling.** Traces are large, so you keep a sample. **Head sampling** decides when the request starts: the template's `tracesSampleRate: 0.1` keeps one in ten. **Tail sampling** decides after the trace is complete, so it can keep every slow or failed one, but something has to hold every span until then.

**Retention.** Vercel keeps runtime logs for 1 hour on Hobby, 1 day on Pro, 3 days on Enterprise and 30 days with Observability Plus. Longer means a log drain (Pro and Enterprise) or a log service. In India, CERT-In's 2022 directions require body corporates to keep logs of all their ICT systems "for a rolling period of 180 days", within India. If that applies to you, free retention doesn't meet it. This isn't legal advice: check with a lawyer.

**What never to log:** passwords, session cookies and tokens, API keys, connection strings, card data, whole request bodies or headers, private messages. OWASP's Logging Cheat Sheet has the full list. Log IDs and outcomes instead: who, which record, what happened, which error code.

## Trade-offs

| Tool | Answers | Costs |
|---|---|---|
| Logs | What happened in one request | Volume; leaks if you log the wrong fields; short free retention |
| Metrics | How much, how often, over time | Cheap to store; no detail about any one request |
| Traces | Where one request spent its time | Setup; sampled, so a given request may be missing |
| Log drain or service | Longer retention, better search | Another company holds your logs; Pro plan on Vercel |
| Redaction in the logger | Catches secrets under known key names | Misses them under other names or inside strings |

## Numbers to remember

- Vercel runtime logs: Hobby 1 hour, Pro 1 day, Enterprise 3 days, Observability Plus 30 days. At most 256 lines and 1 MB per request, 256 KB per line.
- Free plans today: Sentry Developer has 5,000 errors, 5 million spans, 5 GB of logs, 1 user and a 30-day lookback. Grafana Cloud has 10,000 metric series, 50 GB of logs and 50 GB of traces a month, 14-day retention and 3 users. Better Stack keeps 3 GB of logs for 3 days. Axiom and others: check current limits.
- At 10% head sampling, a given failing request's trace is probably missing. Its log lines, with their request ID, are what you'll have.

## Where it bites a vibe-coded app

"Sign-in is failing, add logging so we can debug it." The AI writes:

```ts
// app/api/notes/route.ts, after "add logging so we can debug this"
export async function POST(request: Request) {
  const body = await request.clone().json();
  console.log("incoming request", { url: request.url, headers: Object.fromEntries(request.headers), body });
  return Response.json({ ok: true });
}
```

Every request now writes its cookies into your logs, including Supabase's `sb-…-auth-token`, which holds the user's session tokens, plus any `Authorization` header and the body with the email and password. Everyone on your Vercel team can read it, a log drain copies it to another company, and the debug line stays long after the bug is fixed. Anyone who copies a session token can act as that user.

The fix: log chosen fields, with the request ID.

```ts
import { log } from "@/lib/log";
import { requestId } from "@/lib/request-id";
import { noteSchema } from "@/lib/validation";

export async function POST(request: Request) {
  const parsed = noteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    // Which rule failed, not what the user typed.
    log.warn("note rejected", { requestId: await requestId(), issue: parsed.error.issues[0]?.code });
    return Response.json({ error: "Invalid note" }, { status: 400 });
  }
  // ...save it, then log what happened, not the content:
  log.info("note created", { requestId: await requestId(), length: parsed.data.content.length });
  return Response.json({ ok: true });
}
```

As a safety net, the template's logger also replaces values under keys that usually hold secrets, and strings shaped like bearer tokens or JWTs, with `[redacted]`. In one local test, we ran the AI's debug line through it, with real header names from a browser request and a Supabase-style cookie (trimmed):

```text
  "url": "http://localhost:3100/auth/confirm?token_hash=pkce_7f3a9c2e&type=email",
  "headers": { "accept": "text/x-component", ..., "cookie": "[redacted]", "authorization": "[redacted]" },
  "body": { "email": "a@example.com", "password": "[redacted]" },
  "accessToken": "[redacted]"
```

The cookie, the `Authorization` header, the password and the token are gone. The email and the magic link's `token_hash` are not: redaction by key name can't know that a `url` holds a secret, and it can't see one inside an error message or under a key like `data`. Choosing fields is what keeps those out.

## Tell your AI

```text
Review this app's logging. Don't change anything yet.
1. Find every console.* and log.* call. Flag any that logs a whole request, body, headers, cookies, a session or user object, a URL with a query string, or a provider's error object without checking what's in it.
2. For each one, propose the few fields we actually need instead: IDs, outcome, error code, counts.
3. Check that every server action and route handler passes requestId (from @/lib/request-id) in its log lines.
4. For sign-in and our main write path, tell me where we can get rate, errors and duration today.
5. Tell me how long our logs are kept on our current Vercel plan, and whether anything sends them to another service.
```

## Check your code

- [ ] No log line includes a whole body, headers, cookies or a session.
- [ ] Every log line written during a request carries its request ID.
- [ ] Errors are logged as a code or message, not whole provider responses.
- [ ] You know how long your logs are kept, and it's long enough to investigate.
- [ ] You can get rate, errors and duration for your most important routes.
- [ ] Trace sampling is set on purpose.

## Check yourself

1. You find one error line at 14:02 with `"requestId":"ef3d4149-…"`. What can you do next?
2. Why does the template's proxy overwrite an `x-request-id` header sent by the client?
3. The logger redacts keys like `password` and `token`. Why should you still not log request bodies?

**Answers**

1. Search for that ID and read every line from the same request, from the proxy through the action, without guessing which of the lines around 14:02 belong to it.
2. If clients chose the ID, anyone could make their lines look like part of another request and muddle an investigation. An ID made on the server for every request can be trusted.
3. Redaction only catches secrets under names it knows. A body holds personal data, like the email, and can hold secrets under other names or inside strings, like the `token_hash` in a link.

## Go deeper

- [Observability primer](https://opentelemetry.io/docs/concepts/observability-primer/) (OpenTelemetry): logs, spans and traces, and how they fit together.
- [Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html) (OWASP): what to log, and the data to keep out of logs.
- [Runtime logs](https://vercel.com/docs/logs/runtime) (Vercel): retention and limits per plan.
