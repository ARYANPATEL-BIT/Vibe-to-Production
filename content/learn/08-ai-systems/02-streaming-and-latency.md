---
title: "Streaming and latency"
description: "Streaming model output over server-sent events, time to first token, long generations against serverless time limits, stopping the model call when the user closes the tab so you stop paying, provider prompt caching, and sending easy requests to a smaller, cheaper model."
level: builder
---

## What it is

**Latency** is how long a user waits. For an AI feature there are two waits: until the first words appear, and until the answer is finished. **Streaming** sends the answer to the browser as the model writes it, so the first wait is the one users feel. **Prompt caching** lets the provider reuse its work on a prompt that starts like a recent one. **Model routing** sends easy requests to a smaller, cheaper model.

## Why it matters

At an example 50 tokens a second, a 1,000-token answer takes 20 seconds to write. Behind a spinner, users give up or click again, and the second click costs as much as the first. A stream is one function call, so it ends when your host's time limit does. And when a user closes the tab mid-answer, whether the model keeps writing, and billing you, depends on one line of your code.

## How it works

```text
  browser --POST /api/chat--> route handler --request--> model provider
  browser <== data: {...} === route handler <== tokens == model provider
          |-- time to first token --|-- tokens arrive ---------------| done

  tab closes:  browser -x   req.signal aborts --> model request cancelled --> no more tokens
```

**Streaming over SSE.** The route returns a `text/event-stream` response and writes each chunk as a `data:` line; the browser reads it with `fetch`, since `EventSource` can't send a POST ([Real-time updates](../01-building-blocks/04-real-time.md)).

**Time to first token** grows with how much the provider has to read first, and with how busy it is. Short prompts and prompt caching bring it down; streaming doesn't.

**Time limits.** A stream runs inside one function invocation, so it ends at your host's maximum duration: on Vercel, 300 seconds on Hobby and up to 800 on Pro ([Serverless and edge](../06-architecture-patterns/03-serverless-and-edge.md)). Stop the model yourself a little before that, so you can tell the client and save what was written. Work that can take longer, like a 20-page report, belongs in a background job that saves its result ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)).

**Stopping when the user leaves.** A route handler gets a standard `Request`, whose `signal` is an `AbortSignal`: an object that tells code to stop. Pass it to the model call and the request to the provider is cancelled when the browser disconnects. Combine it with a timeout using `AbortSignal.any`, as in [Retries, timeouts and deadlines](../03-distributed-systems/03-retries-timeouts-and-deadlines.md). Next.js's route handler docs don't describe when `req.signal` fires, so we tested it: on `next start` with Next.js 16.4.6, it aborted about 10 to 20 ms after the client disconnected. Test it on your host too, and behind any proxy you add. Two limits remain. Tokens generated before the cancel arrives are billed. And whether a provider bills anything after a stream is cancelled is its own rule: Anthropic's streaming docs don't say, so check your provider's docs.

**Prompt caching.** The provider stores its work on the start of a prompt. When the next request begins with exactly the same text, that part is cheaper and faster: Anthropic says caching "significantly reduces processing time and costs". The two big providers differ, as of December 2026:

| | Anthropic | OpenAI |
|---|---|---|
| Turned on | You opt in: "Add a single `cache_control` field at the top level of your request", or mark where the cache ends | "Prompt caching is enabled by default for supported OpenAI models" |
| Shortest prompt cached | 512 to 4,096 tokens, depending on the model | 1,024 tokens for GPT-5.6 and later |
| Reading from the cache | 0.1 times the input price, lower on some models | 0.1 times the input price on most GPT-5.6 and later models |
| How long it lasts | 5 minutes by default, "refreshed for no additional cost each time the cached content is used"; 1 hour as an option | 30 minutes by default on GPT-5.6 and later |
| What must match | "100 percent identical prompt segments" | "the entire rendered prefix" |

On Anthropic, writing to the cache costs 1.25 times the input price (2 times for the 1-hour cache), so it pays off only when the same prefix is read again. Two consequences. Put what stays the same first (instructions, tool definitions, reference documents) and the user's message last; a timestamp or user name near the top changes the prefix and every request misses. And prompts shorter than the minimum aren't cached at all: Anthropic says they're "processed without caching, and no error is returned", so check the cached-token counts in the responses rather than assuming.

**Routing to a smaller model.** Classifying a ticket or extracting a date rarely needs the biggest model. The arithmetic, with example prices:

```text
monthly cost = requests x (input tokens x input price + output tokens x output price)

100,000 requests, 1,500 in + 300 out, all on a large model at $3 / $15 per million:   $900
the same on a small model at $0.30 / $1.50 per million:                                $90
70% routed to the small model:  0.7 x $90 + 0.3 x $900 =                               $333
```

Route by something you can check: the feature, the input length, or a cheap first pass. Measure quality on real examples first: a wrong cheap answer that gets retried costs more than a right one.

## Trade-offs

| Technique | Saves | Costs |
|---|---|---|
| Streaming | Perceived wait; abandoned requests | More code: partial answers, cancellation, time limits |
| Passing `req.signal` to the model call | Tokens nobody reads | Partial answers to save; a cancelled answer can't be resumed |
| Prompt caching | Input cost and time to first token on repeated prefixes | Prompt structure to keep stable; cache writes cost extra on Anthropic |
| Smaller model for easy requests | Cost and latency per request | A router to build, and quality to measure |
| Background job for long work | Time-limit failures | Progress UI and somewhere to store the result |

## Numbers to remember

- Total time ≈ time to first token + output tokens ÷ tokens per second.
- Vercel: 300 s on Hobby, up to 800 s on Pro. Stop the model a little before.
- Cached input: 0.1 times the input price on most current Anthropic and OpenAI models, as of December 2026. Minimums: 512 to 4,096 tokens on Anthropic, 1,024 on OpenAI's GPT-5.6 and later.

## Where it bites a vibe-coded app

You ask the AI to save each answer to the chat history. It collects the whole answer and saves it at the end. Writing to a stream after the tab has closed throws an error, so it wraps each write in a `try`:

```ts
import { generateText, saveMessage } from "@/lib/model";

export async function POST(req: Request) {
  const { prompt } = await req.json();
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let answer = "";
      for await (const text of generateText(prompt, { maxTokens: 500 })) {
        answer += text;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text })}\n\n`));
        } catch {} // the tab closed: ignore
      }
      await saveMessage(answer);
      try { controller.close(); } catch {}
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
  });
}
```

Nothing stops the loop now. We ran it locally with Next.js 16.4.6 on `next start` against a mock model server that streams a 500-token answer and logs when each token is generated. The client read 20 tokens and disconnected; the mock went on to generate the other 480, in both runs. With a real provider, that's 96% of the answer generated, and billed, for nobody. The same route without the `try` stopped after one more token, but only by accident: its next write threw and ended the loop. A model that pauses before its next token keeps going until then.

The fix passes the request's signal, plus a deadline, to the model call:

```ts
import { generateText, saveAnswer } from "@/lib/model";
import { getUserId } from "@/lib/supabase/server";

export const maxDuration = 300; // the Hobby maximum on Vercel

export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });
  const { prompt } = await req.json(); // validate, rate-limit and reserve budget first (lesson 03)

  // Stop the model when the client disconnects, or 20 s before the platform would cut us off.
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(280_000)]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let answer = "";
      try {
        for await (const text of generateText(prompt, { maxTokens: 1_000, signal })) {
          answer += text;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text })}\n\n`));
        }
        controller.close();
      } catch {
        if (!req.signal.aborted) {
          // Timed out or the model failed, and the client is still there: tell it, then end.
          controller.enqueue(encoder.encode(`event: stopped\ndata: {}\n\n`));
          controller.close();
        }
      } finally {
        await saveAnswer(userId, answer, { complete: !signal.aborted }); // and settle its cost (lesson 03)
      }
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
  });
}
```

`generateText` here is your model client's streaming call; it must pass `signal` to its `fetch` or SDK request. In the same mock-server runs, this route stopped the model 10 to 20 ms after the client left, with 0 or 1 tokens generated after it, and saved the partial answer. A copy with the timeout set to 1 second sent 61 tokens, then `event: stopped`, and saved those. Show the partial answer as stopped, and charge it to the user's budget at what it cost ([Cost control](./03-cost-control.md)).

## Tell your AI

```text
Review every streaming AI route in this app. Don't change any code yet.
1. For each route: is req.signal passed to the model call, combined with a timeout below the route's maxDuration? Show the line.
2. Is there any try/catch around writes to the stream, or a loop that keeps reading the model after the client has gone?
3. What happens to a partial answer: is it saved, marked incomplete, and charged to the user's budget?
4. Do long tasks that could pass the platform's time limit run in a background job instead?
5. Prompt structure: is the stable part (instructions, tools, documents) first and identical across requests, and the user's input last? Is anything that changes per request near the start?
6. Is prompt caching on (opt-in on Anthropic), and do we log cached input tokens from the responses?
```

## Check your code

- [ ] Every model call gets `req.signal` and a timeout, combined with `AbortSignal.any`.
- [ ] No code keeps reading the model after the client disconnects.
- [ ] Partial answers are saved as incomplete and charged at what they cost.
- [ ] The timeout fires before the platform's limit, and the client hears about it.
- [ ] Prompts start with the stable part; cached-token counts are logged.
- [ ] Easy requests go to a smaller model, after you've measured the quality.

## Check yourself

1. A user closes the tab two seconds into a 30-second answer. What decides whether you pay for the other 28 seconds?
2. You added prompt caching but the bill didn't move. Name two likely reasons.
3. Why set your own timeout when the platform already stops the function at its limit?

**Answers**

1. Whether your code cancels the model call: pass `req.signal` to it and don't keep reading after the client leaves. Tokens generated before the cancel arrives are still billed.
2. Something near the start of the prompt changes on every request, such as a timestamp, or the prompt is shorter than the minimum cacheable length. On Anthropic, caching also has to be turned on.
3. At the platform's limit the function is killed: no message to the client, no saved answer, no settled budget.

## Go deeper

- [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) (Anthropic): turning caching on, minimum lengths, lifetimes and prices.
- [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) (OpenAI): automatic caching, prefix matching and retention.
- [AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) (MDN): the signal object, `AbortSignal.timeout()` and `AbortSignal.any()`.
