---
title: "Agents"
description: "The agent loop in which a model calls tools until a task is done, step caps and per-run budgets that stop runaway loops, tools that act with the user's permissions, confirmation before anything irreversible, idempotent tools with keys, running long agents on a queue, and MCP in one paragraph."
level: scale
---

## What it is

An **agent** is a model in a loop: it asks for a tool, gets the result, and decides the next step itself, until it says it's done. Anthropic draws the line: **workflows** are "orchestrated through predefined code paths", while agents "dynamically direct their own processes and tool usage". The **agent loop** is your code that keeps calling the model and running its tools.

## Why it matters

Every step is a model call that resends everything so far, so cost grows faster than the number of steps ([How LLM apps work](./01-how-llm-apps-work.md)). A loop that waits for the model to decide it's finished runs until something else stops it. And each step can act on the world. Anthropic: "The autonomous nature of agents means higher costs, and the potential for compounding errors." If your code can decide the steps, write a workflow.

## How it works

```text
  task --> [ call model ] --tool_use--> known tool? valid input? allowed for this user? --> run as the user
               ^    |                     irreversible? --> save it, stop, ask the user
               |    '--end_turn--> answer                                                     |
               '--------------------- tool_result <-------------------------------------------'

  before every call:  step < cap?   spent + worst case of this call <= run budget?   deadline not passed?
```

**The loop.** Claude's docs describe it: "while `stop_reason == "tool_use"`, run the tools and continue the conversation." Tool calling itself, validation and permissions are in [Structured output and tool calling](./04-structured-output-and-tool-calling.md).

**Stopping conditions.** Anthropic: "it's also common to include stopping conditions (such as a maximum number of iterations) to maintain control." Use four: a **step cap** on model calls per run; a **run budget** in money, checked before each call against that call's worst case ([Cost control](./03-cost-control.md)); a **deadline** passed to every call as an `AbortSignal` ([Retries, timeouts and deadlines](../03-distributed-systems/03-retries-timeouts-and-deadlines.md)); and the user pressing stop. OpenAI's Agents SDK builds in the first: past `max_turns`, "the runner raises MaxTurnsExceeded".

**Tools run with the user's permissions.** Every tool uses the user's client, so Row Level Security decides, as in lesson 04. A tool with the secret key turns any successful prompt injection into an admin ([Prompt injection](./07-prompt-injection.md)).

**Confirmation before anything irreversible.** Refunds, emails, deletes, public posts: the loop doesn't run these. It saves the exact call, ends the run and shows the user what it wants to do. The MCP spec: "there SHOULD always be a human in the loop with the ability to deny tool invocations." On confirm, your server runs the stored call, not a new one from the model.

**Idempotent tools.** The model asks for the same action twice, a job retries, a user double-clicks "confirm". Give every side effect a key derived from something stable, like the confirmed action's ID, and pass it on to Stripe or your email provider ([Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)).

**Long agents on a queue.** Vercel stops functions at 300 seconds on Hobby ([Serverless and edge](../06-architecture-patterns/03-serverless-and-edge.md)). Run long agents as background jobs ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)), saving the messages, step count and spend after every step, so a retried job resumes where it stopped.

**MCP in one paragraph.** The Model Context Protocol, current version 2026-07-28, is "an open protocol that enables seamless integration between LLM applications and external data sources and tools". An app (the host) connects through clients to MCP servers over JSON-RPC 2.0; servers offer resources (data), prompts and tools. It standardizes tools, not their safety. The spec warns: "Tools represent arbitrary code execution and must be treated with appropriate caution", and tool annotations "should be considered untrusted, unless obtained from a trusted server". An MCP server runs with the access you give it, and the model reads its tool descriptions.

## Trade-offs

| Choice | Gains | Costs |
|---|---|---|
| Workflow (your code picks the steps) | Predictable cost and behaviour, easy to test | Can't handle tasks you didn't foresee |
| Agent (the model picks) | Handles open-ended tasks | Cost and steps vary; harder to test |
| Low step cap | Small worst case | Some real tasks stop unfinished |
| Confirm every action | Nothing happens unseen | Users click "yes" without reading |
| Confirm only irreversible actions | Fewer prompts | You must classify every tool, and keep it current |
| Run inline | Simple | Time limits; lost on a crash |
| Run on a queue, saved per step | Survives crashes and retries | More code: state, progress, resume |

## Numbers to remember

- In our test, 200 steps of a stuck loop cost $4.33 at example prices; 1,000 steps cost $105.22. Input per step grew from 124 to 13,927 tokens over the first 200.
- With a cap of 10 steps the same run cost $0.019.
- Vercel stops a function at 300 s on Hobby and 800 s on Pro: long agents go on a queue.

## Where it bites a vibe-coded app

You ask for "an agent that handles support requests". The AI writes the loop the docs describe, and trusts the model to finish:

```ts
import { callAgentModel, type AgentMessage } from "@/lib/model";
import { TOOLS, runToolAsAdmin } from "@/lib/tools";

const SYSTEM = "You are Acme's support agent. Use the tools to resolve the customer's request.";

export async function runAgent(task: string) {
  const messages: AgentMessage[] = [{ role: "user", content: task }];
  while (true) {
    const result = await callAgentModel({ system: SYSTEM, messages, tools: TOOLS, maxTokens: 4_000 });
    if (result.stopReason !== "tool_use") return result.text; // "the model knows when it's done"
    messages.push({ role: "assistant", content: result.content });
    messages.push({ role: "user", content: await Promise.all(result.toolCalls.map(runToolAsAdmin)) });
  }
}
```

We ran this exact code against a local mock model that asks for `search_orders` again after every result, as a model can when a tool keeps failing; the tool returned "search is temporarily unavailable" each time. The mock counted 4 characters a token. A test harness stopped it at 200 calls: 1,402,934 input tokens, $4.33 at $3 and $15 per million. Allowed 1,000 calls: 34,874,384 input tokens, $105.22 for one stuck request. With a real model, it runs until a platform timeout, which a client may retry, or forever in a worker. And every tool ran as admin.

The fix caps steps and money, runs tools as the user, and stops before anything irreversible:

```ts
import type { SupabaseClient } from "@supabase/supabase-js";
import { savePendingAction } from "@/lib/agent-runs";
import { callAgentModel, type AgentMessage, type ToolResultBlock } from "@/lib/model";
import { NEEDS_CONFIRMATION, TOOLS, runTool } from "@/lib/tools";

const SYSTEM = "You are Acme's support agent. Use the tools to resolve the customer's request.";
const MAX_STEPS = 10;                // model calls per run
const MAX_OUTPUT_TOKENS = 1_000;     // per call
const RUN_BUDGET_MICROS = 50_000;    // $0.05 per run, in millionths of a dollar
const INPUT_MICROS = 3;              // example prices: $3 and $15 per million tokens
const OUTPUT_MICROS = 15;

type Outcome =
  | { status: "done"; text: string; steps: number; spentMicros: number }
  | { status: "needs_confirmation" | "step_limit" | "budget"; steps: number; spentMicros: number };

export async function runAgent(
  task: string,
  ctx: { runId: string; supabase: SupabaseClient; signal: AbortSignal }, // the user's own client
): Promise<Outcome> {
  const messages: AgentMessage[] = [{ role: "user", content: task }];
  let spent = 0;
  for (let step = 1; step <= MAX_STEPS; step++) {
    // The most the next call can cost, input counted high (a token per byte). Stop before it if that won't fit.
    const inputBytes = new TextEncoder().encode(SYSTEM + JSON.stringify(TOOLS) + JSON.stringify(messages)).length;
    const worstCase = inputBytes * INPUT_MICROS + MAX_OUTPUT_TOKENS * OUTPUT_MICROS;
    if (spent + worstCase > RUN_BUDGET_MICROS) return { status: "budget", steps: step - 1, spentMicros: spent };

    const result = await callAgentModel({ system: SYSTEM, messages, tools: TOOLS, maxTokens: MAX_OUTPUT_TOKENS, signal: ctx.signal });
    spent += result.inputTokens * INPUT_MICROS + result.outputTokens * OUTPUT_MICROS;
    if (result.stopReason !== "tool_use") return { status: "done", text: result.text, steps: step, spentMicros: spent };

    // Anything irreversible waits for the user: save the exact call, end the run, ask.
    const risky = result.toolCalls.find((call) => NEEDS_CONFIRMATION.has(call.name));
    if (risky) {
      await savePendingAction(ctx.runId, risky, [...messages, { role: "assistant", content: result.content }]);
      return { status: "needs_confirmation", steps: step, spentMicros: spent };
    }

    messages.push({ role: "assistant", content: result.content });
    const results: ToolResultBlock[] = [];
    for (const call of result.toolCalls) results.push(await runTool(call, ctx.supabase)); // validated, as the user
    messages.push({ role: "user", content: results });
  }
  return { status: "step_limit", steps: MAX_STEPS, spentMicros: spent };
}
```

Against the same mock, it stopped at the step cap after 10 calls, having spent $0.019. With the cap raised to 1,000, the budget stopped it after 12 calls at $0.025: the 13th call's worst case wouldn't fit in what was left of the $0.05.

The saved action, and a confirmation that works once:

```sql
create table public.agent_actions (
  id         uuid primary key default gen_random_uuid(),
  run_id     uuid not null,
  user_id    uuid not null,
  tool_name  text not null,
  tool_input jsonb not null,           -- exactly what the user is shown and confirms
  status     text not null default 'pending' check (status in ('pending', 'confirmed', 'rejected')),
  created_at timestamptz not null default now()
);
alter table public.agent_actions enable row level security;
create policy "users read their actions" on public.agent_actions for select to authenticated
  using (user_id = (select auth.uid()));
create policy "users decide their pending actions" on public.agent_actions for update to authenticated
  using (user_id = (select auth.uid()) and status = 'pending')
  with check (user_id = (select auth.uid()) and status in ('confirmed', 'rejected'));
grant select, update (status) on public.agent_actions to authenticated;

-- One click wins: only this user's pending action, under 15 minutes old, becomes confirmed.
create function public.confirm_agent_action(p_id uuid)
returns setof public.agent_actions
language sql
security invoker
set search_path = ''
as $$
  update public.agent_actions
     set status = 'confirmed'
   where id = p_id and status = 'pending' and created_at > now() - interval '15 minutes'
  returning *;
$$;
revoke execute on function public.confirm_agent_action from public, anon;
grant execute on function public.confirm_agent_action to authenticated;
```

On Supabase's Postgres 17 image, with a stand-in for `auth.uid()`: another user's confirm returned 0 rows; the owner's first returned the action, the second 0; a 20-minute-old action 0; changing `tool_input` was refused; of two confirms at the same moment, one won. Your server inserts the row with the secret key, then runs the returned `tool_input` with the user's client and `agent-action:<id>` as the idempotency key.

What's left. The run budget lives in memory, so a retried job starts at zero: save `spent` with the run, and reserve each call against the user's budget too, since one user can start many runs. A crash between confirm and action leaves it confirmed and undone: hand confirmed actions to a queue that retries with the same key.

## Tell your AI

```text
Review every agent loop in this app. Don't change any code yet.
1. Show each loop. What stops it: a step cap, a per-run budget checked before each call, a deadline (AbortSignal), a user cancel? Flag any while(true) or loop that ends only when the model says so.
2. For each tool: which client runs it (the user's, or the secret key)? Is its input validated with zod?
3. Which tools are irreversible (money, email, deletes, public posts)? Do they run only after the user confirms a saved action, and can a confirmation be used only once?
4. Does every side effect carry an idempotency key derived from a stable ID, passed on to the provider?
5. Can a run outlast the platform's maxDuration? If so, does it run on a queue, saving messages, step count and spend after each step?
6. List any MCP servers the app connects to, what access each has, and whether their tool calls go through the same checks.
```

## Check your code

- [ ] Every agent loop has a step cap, a per-run budget checked before each call, and a deadline.
- [ ] Spend is saved with the run and also reserved against the user's budget.
- [ ] Tools run with the user's client and validate their input.
- [ ] Irreversible actions are saved, shown to the user and confirmed once, then run with an idempotency key.
- [ ] Long runs go on a queue and resume from saved state.
- [ ] MCP servers get the least access they need, and their tools pass the same checks as yours.

## Check yourself

1. The model in your agent keeps calling a failing tool. Without a step cap, what stops the loop?
2. Why does the loop end the run before a refund, instead of asking the model to confirm with the user?
3. Your budget check is in memory and the job is retried after a crash. What goes wrong?

**Answers**

1. Only something outside your code: a platform timeout (which a client may retry), the provider's spend limit, or nothing at all in a worker.
2. The model's "the user said yes" is text anyone can influence. A confirmation has to come from the user, through your UI, for a call your server saved.
3. The retry starts with nothing spent, so each retry gets the whole budget again. Save spend with the run.

## Go deeper

- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Anthropic): workflows versus agents, and when an agent is worth it.
- [How tool use works](https://platform.claude.com/docs/en/agents-and-tools/tool-use/how-tool-use-works) (Anthropic): the agent loop and its stop reasons.
- [Model Context Protocol specification](https://modelcontextprotocol.io/specification/latest) (MCP): hosts, clients and servers, and the security principles for tools.
