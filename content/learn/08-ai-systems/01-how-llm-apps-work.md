---
title: "How LLM apps work"
description: "What tokens are and why they set your AI bill and limits, the context window, why every model call is stateless so your app resends the whole conversation, non-determinism and temperature, time to first token versus total time, and why the model call belongs on your server, never in the browser with an API key."
level: foundation
---

## What it is

A **large language model** (LLM) is a program that, given some text, predicts what comes next, one small piece at a time. Your app uses one through an API: your server sends instructions (the **system prompt**), the conversation so far and the user's new message, and gets a reply back. The pieces the model reads and writes are **tokens**: a common word is often one token, a rare word several. Think of a brilliant contractor with no memory: every call, you read them the whole file again.

## Why it matters

Almost everything about an AI feature is measured in tokens: what you pay, in and out; how much the model can read at once; how fast the answer arrives. And because the model remembers nothing between calls, your app pays to resend the conversation every turn, so a chat that's cheap on its first message can cost ten times as much per message a few turns later.

## How it works

```text
  turn 1   server --> [ system | Q1 ] -------------------------> model --> A1
  turn 2   server --> [ system | Q1 A1 | Q2 ] -----------------> model --> A2
  turn 3   server --> [ system | Q1 A1 Q2 A2 | Q3 ] -----------> model --> A3
                      '-- input tokens, paid again every turn --'           '-- output tokens

  the model keeps nothing between calls: your database holds the conversation
```

**Tokens.** Each model family splits text with its own **tokenizer**. The rule of thumb from [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md), 1 token ≈ 4 characters of English, is a starting point. In a local test with OpenAI's `o200k_base` tokenizer (js-tiktoken 1.0.21), an English sentence came to 4.7 characters per token, the same sentence in Hindi 3.8, and a small JSON object 3.2. Other models count the same text differently: Anthropic's pricing page says the count "depends on the model's tokenizer, the language, and the type of content", and that its tokenizer from Claude 4.7 on produces about 30 percent more tokens for the same text. Output costs more than input: five times as much per token on Anthropic's current models, as of December 2026.

**Every call is stateless.** OpenAI's docs put it plainly: "each text generation request is independent and stateless". To hold a conversation, your app stores the messages and sends them all again with each new one. Letting the provider store the conversation doesn't make it free: OpenAI's docs say "all previous input tokens for responses in the chain are billed as input tokens".

**The context window** is the most a model can work with in one call. Anthropic defines it as "all the text a language model can reference when generating a response, including the response itself". The system prompt, the history, tool definitions and the answer all count. As of December 2026, Anthropic's current models take up to 1 million tokens; send more and the API returns `400` with "prompt is too long".

**Same prompt, different answers.** The model picks each token by sampling from likely options, so two identical requests can return different text. That's the general rule. **Temperature** is a setting some providers offer for how adventurous that sampling is; some now reject it (Anthropic, from API version 2026-10-21). So design for variation: try prompts over several runs, and check the shape of answers in code ([Structured output and tool calling](./04-structured-output-and-tool-calling.md)).

**Two timings.** **Time to first token** is the wait before anything arrives: the provider queues your request and reads all of its input first. **Total time** adds the writing, which grows with the length of the answer:

```text
total time ≈ time to first token + output tokens / tokens per second
1,000 output tokens at an example 50 tokens a second = 20 s after the first token
```

Streaming shows the answer as it's written, so users wait for the first token, not the last ([Streaming and latency](./02-streaming-and-latency.md)).

**The model is an untrusted component.** Its output depends on everything it reads, including text someone planted in a message, document or web page to steer it. That's **prompt injection**, and no system prompt fully prevents it. Treat model output like user input ([Security](../../ship/02-security.md#11-ai-features-in-your-app)).

**The call happens on your server.** Your server holds the API key, checks who the user is, and enforces limits and budgets ([Cost control](./03-cost-control.md)). OpenAI's key-safety guide: "Never deploy your key in client-side environments like browsers or mobile apps." A key in a `NEXT_PUBLIC_` variable is copied into every visitor's JavaScript, as [Secrets management](../05-security-by-design/06-secrets-management.md) showed by searching a real build.

## Trade-offs

| How you send history | Input per turn | What the model remembers | Catch |
|---|---|---|---|
| Everything, every turn | Grows every turn | All of it, until the window fills | Cost climbs fast; long chats eventually fail |
| Newest messages within a token budget | Levels off | Recent turns only | Forgets early details |
| Budget plus a short summary of older turns | Levels off, plus summary calls | Recent turns and the gist | Summaries cost tokens and lose detail |
| Provider stores the conversation | You send only the new message | All of it | Still billed for all previous input; ties you to one provider |

## Numbers to remember

- About 4 characters of English per token; in our `o200k_base` test, 4.7 for English, 3.8 for Hindi, 3.2 for JSON.
- In the chat below, input per turn went from 185 tokens to 6,768 over 30 turns.
- Output tokens cost five times input tokens on Anthropic's current models, as of December 2026.
- Anthropic's current context windows: 1 million tokens, answer included, as of December 2026.

## Where it bites a vibe-coded app

You ask for a support chat. The AI loads the whole conversation for every message and asks for the longest answer it can:

```ts
import { loadMessages } from "@/lib/messages";
import { callChat } from "@/lib/model";
import { getUserId } from "@/lib/supabase/server";

const SYSTEM = "You are the support assistant for Acme Invoices.";

export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });
  const { conversationId, prompt } = await req.json();

  const history = await loadMessages(userId, conversationId); // every message, however long the chat
  const reply = await callChat({
    system: SYSTEM,
    messages: [...history, { role: "user", content: prompt }],
    maxTokens: 64_000, // "so answers never get cut off"
  });
  return Response.json({ text: reply.text });
}
```

We counted a chat like this locally with `o200k_base`: a 159-token system prompt, a two-line question and a 200-token answer per turn. The first message sent 185 input tokens; the 10th sent 2,228; the 30th sent 6,768. Over 30 turns the app paid for 104,306 input tokens to answer questions that totalled 780. A user who keeps one chat open for weeks eventually passes the context window, and every message fails. And at an example $15 per million output tokens, `maxTokens: 64_000` lets a single answer cost $0.96.

The fix: limit what a user can send, send only the newest messages that fit a budget, and cap the answer:

```ts
import { z } from "zod";
import { loadMessages } from "@/lib/messages";
import { callChat } from "@/lib/model";
import { getUserId } from "@/lib/supabase/server";
import { trimHistory } from "@/lib/trim-history";

const SYSTEM = "You are the support assistant for Acme Invoices.";
const Body = z.object({ conversationId: z.uuid(), prompt: z.string().min(1).max(4_000) });
const estimateTokens = (text: string) => Math.ceil(text.length / 3); // rough, on the high side for English

export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });
  const body = Body.safeParse(await req.json().catch(() => null));
  if (!body.success) return new Response("Bad request", { status: 400 });

  const history = await loadMessages(userId, body.data.conversationId); // only this user's conversation
  const messages = trimHistory([...history, { role: "user", content: body.data.prompt }], 6_000, estimateTokens);
  const reply = await callChat({ system: SYSTEM, messages, maxTokens: 1_000 });
  return Response.json({ text: reply.text });
}
```

```ts
// lib/trim-history.ts
export type Message = { role: "user" | "assistant"; content: string };

// Keep the newest messages that fit in maxTokens. The newest is always kept,
// so cap the length of what users can send, too.
export function trimHistory(messages: Message[], maxTokens: number, countTokens: (text: string) => number): Message[] {
  const kept: Message[] = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const tokens = countTokens(messages[i].content);
    if (kept.length > 0 && total + tokens > maxTokens) break;
    kept.unshift(messages[i]);
    total += tokens;
  }
  if (kept.length > 1 && kept[0].role === "assistant") kept.shift(); // start on a question
  return kept;
}
```

With a 1,000-token history budget in the same count, input levelled off at about 1,100 tokens a turn, and 30 turns sent 30,518 input tokens instead of 104,306. The cost: the model forgets the oldest turns. If users need it to remember early details, keep a short summary of the dropped turns and send that instead. A rough count is fine for a budget; it doesn't need to match the provider's tokenizer.

## Tell your AI

```text
Review how this app calls AI models. Don't change any code yet.
1. List every model call: which file, whether it runs on the server, and where the API key comes from. Flag any key in a NEXT_PUBLIC_ variable or used in client code.
2. For each call: what's sent (system prompt, history, documents, tools) and roughly how many tokens each part is. Does any part grow without limit, such as chat history?
3. Is there a cap on user input length, on history sent, and on output tokens (max tokens)? Show the values.
4. Is the call behind a signed-in user, and does it load only that user's data?
5. Where is model output used? List every place it reaches the database, HTML, a redirect or another API.
```

## Check your code

- [ ] Every model call runs on your server; no AI key in `NEXT_PUBLIC_` variables or client code.
- [ ] User input has a length limit, history is trimmed to a token budget, and output has a max tokens cap.
- [ ] The route checks the signed-in user and loads only their conversation.
- [ ] Nothing depends on the model giving the same answer twice.
- [ ] Model output is validated before it's used anywhere.

## Check yourself

1. The first message in a chat costs $0.002. Why might the 40th message in the same chat cost ten times that?
2. Why does the same prompt sometimes get a different answer, and what should your code do about it?
3. Why can't you call the provider straight from the browser, if the key is in an environment variable?

**Answers**

1. Each message resends the whole conversation, so input grows every turn. Trim history to a budget.
2. The model samples each token from likely options. Test over several runs, and validate the output's shape in code.
3. A `NEXT_PUBLIC_` value is copied into the JavaScript every visitor downloads. Keep the key and the call on your server.

## Go deeper

- [Context windows](https://platform.claude.com/docs/en/build-with-claude/context-windows) (Anthropic): what counts toward the window, how each turn resends the history, and what happens when it's full.
- [Conversation state](https://developers.openai.com/api/docs/guides/conversation-state) (OpenAI): managing history yourself or on the provider, and how earlier input is billed.
- [Best practices for API key safety](https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety) (OpenAI): why keys stay off browsers and mobile apps, and how to route calls through your backend.
