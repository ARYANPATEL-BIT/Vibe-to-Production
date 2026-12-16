---
title: "Serverless and edge"
description: "Serverless functions versus an always-on server, cold starts, Vercel's limits on duration, memory and request size, how functions are billed, why Next.js 16 deprecates the edge runtime and what it can't run, and when a long-running server or background worker fits better."
level: builder
---

## What it is

A **serverless function** is code your host starts when a request arrives and stops when traffic dies down ([Clients and servers](../00-foundations/02-clients-and-servers.md)). An **always-on server** is one process that keeps running and handles request after request. A **cold start** is the extra wait when the host has to start a fresh copy of your function before it can answer. The **edge runtime** is a cut-down JavaScript environment, built on web standards instead of Node.js, that some hosts run close to visitors. Serverless is a taxi: there when you call it, paid by the ride. A server is your own car: paid for whether you drive it or not.

## Why it matters

On Vercel, every API route, server action and server-rendered page runs as a serverless function, which suits a web app's requests. But functions have limits on time, memory and request size, and AI-written code ignores them: a long job runs fine on your laptop, where nothing stops it, then dies halfway in production. The edge runtime adds a second trap: much of npm doesn't run on it.

## How it works

```text
  request --> is a copy already running?
                |-- yes --> run your code --> response
                '-- no  --> start a copy (cold start) --> run your code --> response

  the clock runs from the start of the request
  past the limit: the host stops it --> 504 FUNCTION_INVOCATION_TIMEOUT
```

**The limits.** Vercel's limits page, last updated August 2026, with Fluid compute (on by default for new projects since April 2025):

| Limit | Hobby | Pro and Enterprise |
|---|---|---|
| Maximum duration | 300 s, default and maximum | 300 s default, up to 800 s; 1,800 s in beta |
| Memory and CPU | 2 GB, 1 vCPU | 2 GB default, up to 4 GB and 2 vCPU |
| Request body | 4.5 MB | 4.5 MB; 20 MiB in beta |
| Response body | 4.5 MB, unless streamed | 4.5 MB, unless streamed |

Past the duration, "a 504 error code (`FUNCTION_INVOCATION_TIMEOUT`) is returned". A larger request body is refused with `413: FUNCTION_PAYLOAD_TOO_LARGE`, so large uploads go straight to storage ([Object storage and uploads](../01-building-blocks/11-object-storage-and-uploads.md)). In Next.js, `export const maxDuration = 300` in a route file sets its limit, up to your plan's maximum.

**Cold starts.** With Fluid compute, one copy can handle several requests at once, and Vercel says this can "reduce cold starts"; it also pre-warms functions on production deployments. They still happen after a quiet spell or a deploy, so keep startup code small.

**The cost model.** Vercel bills functions on three meters: **Active CPU**, where "You are only billed during actual code execution and not during I/O operations"; **provisioned memory**, "Billed for the entire instance lifetime in GB-hours"; and **invocations**, one per request. Hobby includes 4 hours of Active CPU, 360 GB-hours of memory and 1 million invocations a month. A function waiting on an AI model uses little CPU but holds its memory the whole time. If a Hobby team goes over its limits, it usually has to wait until 30 days have passed before functions run again.

**The edge runtime.** It has web APIs like `fetch`, `Request` and `crypto`, but in Next.js's words, "Native Node.js APIs are not supported", and npm packages work only "as long as they implement ES Modules and do not use native Node.js APIs". There's no file system, and database drivers that open their own TCP connection don't run there, so data has to come over HTTP, as supabase-js does. Next.js 16 is moving away from it: on a route, `export const runtime = 'edge'` is deprecated ("Remove the `runtime` export from your route files"), and Vercel says, "We recommend migrating from edge to Node.js for improved performance and reliability." Next.js 16 also renamed `middleware.ts` to `proxy.ts`; "Proxy defaults to using the Node.js runtime", and the `runtime` option can't be set there. Older tutorials still use it, and AI tools learned from them.

**When a server or a worker fits better.**

- Work that takes longer than the limit, or must finish even if the user leaves: a queue and a worker ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)).
- Connections that stay open for a long time: a managed real-time service, or a server ([Real-time updates](../01-building-blocks/04-real-time.md)).
- Heavy, steady load, where an always-on machine costs less than paying per use, or work that needs a big machine: a long-running server or container.

## Trade-offs

| | Serverless (Node.js) | Edge runtime | Always-on server or worker |
|---|---|---|---|
| Cost with no traffic | Close to zero | Close to zero | You pay anyway |
| Sudden spike | More copies start for you | More copies start for you | Up to what you've provisioned |
| Long jobs | 300 s on Hobby, 800 s on Pro | Must start responding within 25 s | No limit |
| npm packages | All | Only ones that avoid Node.js APIs | All |
| Database | Pooled connections or HTTP | HTTP, no TCP drivers | Direct or pooled connections |
| In Next.js 16 | The default | Deprecated on routes | Outside Next.js |

## Numbers to remember

- Vercel's maximum duration: 300 s on Hobby, 800 s on Pro. Edge functions must start responding within 25 s.
- Request and response bodies: 4.5 MB.
- Hobby includes 4 hours of Active CPU, 360 GB-hours of memory and 1 million invocations a month.

## Where it bites a vibe-coded app

**A long job inside a request.** You ask for a button that transcribes all your videos. The AI writes:

```ts
// app/api/transcribe-all/route.ts
export const maxDuration = 300;

export async function POST(request: Request) {
  const { videoIds } = (await request.json()) as { videoIds: string[] };
  for (const id of videoIds) {
    await transcribe(id); // say 20 s each, with a real model
  }
  return Response.json({ done: videoIds.length });
}
```

Locally, 40 videos take about 13 minutes and finish: `next dev` doesn't enforce the limit. On Hobby, Vercel stops the function at 300 seconds with `FUNCTION_INVOCATION_TIMEOUT`: about 15 done, 25 not, and no record of which. Clicking again pays for those 15 twice. (We didn't deploy this; the limit and the error come from Vercel's docs, and 20 seconds is an example.)

The fix: the route only queues the work and answers at once. A worker handles one video per job, inside its own limit, and retries failures ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)):

```ts
// app/api/transcribe-all/route.ts
import { z } from "zod";
import { getUserId, createClient } from "@/lib/supabase/server";

const body = z.object({ videoIds: z.array(z.uuid()).min(1).max(100) });

export async function POST(request: Request) {
  const userId = await getUserId();
  if (!userId) return Response.json({ error: "Sign in first" }, { status: 401 });

  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid video list" }, { status: 400 });

  // A database function, written like place_order in the queues lesson: it checks the user owns
  // each video and queues one job per video, all in one transaction.
  const supabase = await createClient();
  const { data: batchId, error } = await supabase.rpc("queue_transcriptions", { p_video_ids: parsed.data.videoIds });
  if (error) return Response.json({ error: "Couldn't queue the videos" }, { status: 500 });

  return Response.json({ batchId }, { status: 202 }); // the page shows progress as jobs finish
}
```

**A Node.js API in the edge runtime.** Asked to make a route faster, the AI adds a line from an older tutorial:

```ts
// app/api/report/route.ts
import { readFile } from "node:fs/promises";

// From an older tutorial: "edge is faster".
export const runtime = "edge";

export async function GET() {
  const html = await readFile(`${process.cwd()}/public/report.html`, "utf8");
  return new Response(html, { headers: { "Content-Type": "text/html" } });
}
```

We built the template with this route on Next.js 16.4.6. Lines from the output, with file paths shortened:

```text
✓ Compiled successfully in 20.4s
  Collecting page data using 9 workers ...
⚠ The Edge Runtime is deprecated. You can use the "nodejs" runtime instead. Learn more: https://nextjs.org/docs/messages/edge-runtime-deprecated
Error: Failed to collect configuration for /api/report
  [cause]: Error: Failed to load external module node:fs/promises: TypeError: Native module not found: node:fs/promises
Warning: A Node.js API is used (process.cwd at line: 7) which is not supported in the Edge Runtime.
Warning: A Node.js module is loaded ('node:fs/promises' at line 1) which is not supported in the Edge Runtime.
Error: Failed to collect page data for /api/report
```

The fix is deleting the `runtime` line. The same route then built, with exit code 0, and runs on Node.js.

## Tell your AI

```text
Review where this app's server code runs and what limits apply. Don't change any code yet.
1. List every route handler, server action and page that does slow work: AI calls, file processing, loops over many items, external APIs. Estimate the worst-case time for each, and compare it with our host's maximum duration on our plan (check the host's current limits page).
2. For anything that could exceed the limit, or must finish even if the user leaves, propose moving it to a queue and worker, with one job per item.
3. List every `export const runtime` in the project. Flag every "edge" one, and list the Node.js-only APIs or packages it uses (fs, net, child_process, database drivers).
4. List request bodies that could exceed 4.5 MB (uploads, imports) and propose uploading straight to storage instead.
5. Tell me which functions hold memory while waiting on slow APIs, and roughly what that costs on our plan.
```

## Check your code

- [ ] No request does work that could run past the maximum duration; long work is queued.
- [ ] Each route that needs more time sets `maxDuration`, and it's within your plan's maximum.
- [ ] No route sets `runtime = "edge"`.
- [ ] Uploads go straight to storage, not through a function.
- [ ] You know which plan's limits you're on, and you've written them down.

## Check yourself

1. A route works locally on a 12-minute job but fails on Vercel Hobby. Why, and what's the fix?
2. Why does a function waiting 20 seconds for an AI model still cost money if Active CPU billing skips I/O?
3. An AI adds `export const runtime = "edge"` to a route that uses `fs`. What happens on Next.js 16?

**Answers**

1. `next dev` doesn't enforce the time limit, and Hobby stops functions at 300 seconds. Queue the work and process each item in its own job.
2. Provisioned memory is billed for the whole time the instance is alive, waiting included.
3. The build warns that the edge runtime is deprecated and that a Node.js module is loaded, then fails to collect the route's data. Remove the `runtime` line so it runs on Node.js.

## Go deeper

- [Vercel Functions limits](https://vercel.com/docs/functions/limitations) (Vercel): duration, memory, request and response sizes, and what happens past each.
- [Fluid compute](https://vercel.com/docs/fluid-compute) (Vercel): how one instance handles several requests, and what that does to cold starts.
- [Edge Runtime Deprecated](https://nextjs.org/docs/messages/edge-runtime-deprecated) (Next.js): why `runtime = 'edge'` warns, and how to remove it.
