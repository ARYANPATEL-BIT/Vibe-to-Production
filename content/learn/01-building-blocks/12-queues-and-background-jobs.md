---
title: "Queues and background jobs"
description: "Why slow work leaves the request, at-least-once delivery and idempotent jobs, retries with backoff and jitter, dead-letter queues, scheduled jobs, and free ways to run them."
level: builder
---

## What it is

A **background job** is work your app does after answering the user: sending an email, resizing an image, calling an AI model, syncing with another service. A **queue** is the list of jobs waiting, saved somewhere durable, and a **worker** is the code that takes jobs off it and does them. A **scheduled job** runs on a timetable instead: every night, every minute. Think of order tickets in a restaurant: the waiter pins one up and goes back to the tables, and the kitchen works through them.

## Why it matters

Slow work inside a request makes the user wait, and it fails along with the request: if the email provider is down, the order fails too. Serverless functions also stop at a time limit ([Clients and servers](../00-foundations/02-clients-and-servers.md)).

But moving work "out of the request" without a real queue loses it. The usual shortcut starts the work and replies before it finishes; on serverless, that work can be stopped once the response is sent, and nothing records that it should have happened. [Scalability](../../ship/04-scalability.md#4-slow-work-inside-the-request) has the rule; this lesson is how to follow it safely.

## How it works

```text
  Request                         Queue (in Postgres)               Worker, every minute
  place_order()
    one transaction:
      insert the order
      send "receipt for 42"  ---> [ job: receipt 42 ]
  reply to the user                      |
                                         +-- read, hidden for 120 s --> send the email
                                                                          ok?  archive the job
                                                                          failed? retry later
                                                                          5th failure? dead-letter queue
```

**Enqueue in the same transaction as the change.** If the order is saved and the job is queued in separate steps, a crash between them loses the job, and queueing first creates a job for an order that then fails to save, a ghost job. A queue that lives in your database, like Supabase Queues (built on the `pgmq` extension), can take part in the same transaction: both are saved, or neither is ([Transactions and isolation](./08-transactions-and-isolation.md)). With an outside queue, write the job to an "outbox" table in the transaction and have a second step forward it.

**At least once.** A worker reads a job and the queue hides it for a **visibility timeout**. When the job is done, the worker archives or deletes it. If the worker crashes, or takes longer than the timeout, the job reappears and runs again. Supabase calls this "exactly once" delivery *within the visibility window*, but across a crash the job runs twice. So **every job must be idempotent**: running it twice must do no more harm than running it once ([Webhooks](./03-webhooks.md) uses the same idea). Avoid `pop()`, which deletes the job as it reads it: a crash right after loses the job.

**Exactly once isn't possible for outside effects.** Suppose the worker sends the email, then crashes before archiving the job. The job runs again, and a "sent" flag in your own database can't help, because the crash happened before the worker could record anything. The only fix is on the other side: many providers accept an **idempotency key** and do the work once per key. Resend, for example, sends one email per `Idempotency-Key` within 24 hours. Keep your total retry time shorter than the provider's window.

**Retries, backoff and jitter.** Retrying straight away hammers a service that's already struggling. **Exponential backoff** waits longer each time: 30 s, 60 s, 120 s, up to a cap. **Jitter** picks a random wait up to that limit, so a thousand failed jobs don't all retry in the same second. After a set number of tries, the job moves to a **dead-letter queue**, where a person looks at it instead of the worker retrying forever.

**Scheduled jobs** on Supabase use Supabase Cron, built on `pg_cron`. A job can run SQL directly, or call an Edge Function through `pg_net`. Supabase suggests no more than 8 jobs running at once, each under 10 minutes.

**`after()` is not a queue.** Next.js's `after()` runs a callback once the response is sent, for up to the route's maximum duration, and runs even if the response failed. Under it, Vercel's `waitUntil()` keeps the function alive for the promise, and cancels it if the function times out. Neither saves the task anywhere or retries it. Use them for logging and analytics, never for work that must happen.

**Other free options**, all with free tiers (check their current limits): Inngest (50,000 executions a month as of November 2026), Trigger.dev ($5 of free usage a month) and Upstash QStash (1,000 messages a day). They run workers and retries for you, but you still need an outbox to avoid lost and ghost jobs.

## Trade-offs

| Option | Same transaction as your data | Retries and dead-letter | Runs your code | Cost to start |
|---|---|---|---|---|
| `after()` / `waitUntil()` | No | None | In the same request | Free |
| Supabase Queues + Cron | Yes | You build them (below) | Edge Function or SQL | Included in your project |
| Inngest, Trigger.dev, QStash | No: use an outbox | Built in | Their runners call your code | Free tier, then usage |

## Numbers to remember

- A worker's visibility timeout must be longer than the slowest job, or two workers will do it at once.
- Backoff of 30 s × 2^tries, capped at an hour, with 5 tries, retries over roughly half an hour at most: well inside a 24-hour idempotency window.
- Supabase Edge Functions: 150 s on Free, 400 s on paid plans. Supabase Cron: no more than 8 concurrent jobs, under 10 minutes each.

## Where it bites a vibe-coded app

The AI moves the receipt email "to the background" by not awaiting it:

```ts
export async function placeOrder(productId: number) {
  const order = await insertOrder(productId);
  void sendReceipt(order.id); // not awaited: the reply goes out, and this may never finish
  return order;
}
```

Locally the email arrives. In production some receipts never do, and nothing retries.

The fix, on Supabase Queues (`pgmq` 1.5). The order and its job commit together, and the worker gets three calls that only the secret key can use:

```sql
create extension if not exists pgmq;

-- One queue for the work, one for jobs that keep failing.
select pgmq.create('emails');
select pgmq.create('emails_dead');

create table public.orders (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id),
  product_id bigint not null,
  created_at timestamptz not null default now()
);

-- The order and its receipt job commit together, or neither does.
create function public.place_order(p_product_id bigint) returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order_id bigint;
begin
  insert into public.orders (user_id, product_id)
  values ((select auth.uid()), p_product_id)
  returning id into v_order_id;

  perform pgmq.send('emails', jsonb_build_object('kind', 'receipt', 'order_id', v_order_id));
  return v_order_id;
end;
$$;

revoke execute on function public.place_order from public, anon;
grant execute on function public.place_order to authenticated;

-- The worker's three calls. Only the secret key (service_role) may use them.
create function public.claim_emails(p_visibility_seconds integer, p_count integer)
returns setof pgmq.message_record
language sql
security definer
set search_path = ''
as $$
  select * from pgmq.read('emails', p_visibility_seconds, p_count);
$$;

create function public.finish_email(p_msg_id bigint) returns boolean
language sql
security definer
set search_path = ''
as $$
  select pgmq.archive('emails', p_msg_id);
$$;

create function public.fail_email(p_msg_id bigint, p_read_ct integer, p_message jsonb) returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_read_ct >= 5 then
    -- Five tries: park it for a human and stop retrying.
    perform pgmq.send('emails_dead', p_message);
    perform pgmq.archive('emails', p_msg_id);
    return 'dead-lettered';
  end if;
  -- Capped exponential backoff with full jitter: a random wait up to min(1 hour, 30 s x 2^tries).
  perform pgmq.set_vt('emails', p_msg_id, floor(random() * least(3600, 30 * power(2, p_read_ct)))::integer);
  return 'retry';
end;
$$;

revoke execute on function public.claim_emails, public.finish_email, public.fail_email from public, anon, authenticated;
grant execute on function public.claim_emails, public.finish_email, public.fail_email to service_role;
```

The worker is an Edge Function. Supabase Cron calls it every minute through `pg_net`, with the secret key kept in Vault, as Supabase's scheduling docs show:

```sql
select cron.schedule(
  'process-emails',
  '* * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/process-emails',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'secret_key')
    ),
    body := '{}'::jsonb
  );
  $$
);
```

```ts
// supabase/functions/process-emails/index.ts. Set verify_jwt = false for this function:
// withSupabase checks the secret key instead, and rejects the public key.
import { withSupabase } from "npm:@supabase/server@1";
import { Resend } from "npm:resend@6";

const resend = new Resend(Deno.env.get("RESEND_API_KEY"));

export default {
  fetch: withSupabase({ auth: "secret" }, async (_req, ctx) => {
    // Hidden from other runs for 120 s: longer than one email takes.
    const { data: jobs, error } = await ctx.supabaseAdmin.rpc("claim_emails", { p_visibility_seconds: 120, p_count: 10 });
    if (error) return new Response("Couldn't read the queue", { status: 500 });

    for (const job of jobs ?? []) {
      try {
        const { error: sendError } = await resend.emails.send(
          { from: "orders@example.com", to: await customerEmail(job.message.order_id), subject: "Your receipt", html: "..." },
          // Resend sends once per key within 24 hours, even if this job runs twice.
          { idempotencyKey: `receipt/${job.message.order_id}` },
        );
        // Resend returns API errors instead of throwing; a network failure can still throw. The catch handles both.
        if (sendError) throw new Error(sendError.message);
        await ctx.supabaseAdmin.rpc("finish_email", { p_msg_id: job.msg_id });
      } catch {
        await ctx.supabaseAdmin.rpc("fail_email", { p_msg_id: job.msg_id, p_read_ct: job.read_ct, p_message: job.message });
      }
    }
    return Response.json({ processed: jobs?.length ?? 0 });
  }),
};
```

Supabase's own example reads with `sleep_seconds: 0`, but in `pgmq_public.read` that argument is the visibility timeout. Zero makes each job instantly visible to the next run while it's still being sent. Give it more time than a job takes, as above.

## Tell your AI

```text
Find every piece of work this app starts without waiting for it: un-awaited promises, after(), waitUntil(), setTimeout, fire-and-forget fetches, and anything sent to a queue (Supabase Queues, Inngest, Trigger.dev, QStash).

For each, tell me:
1. What happens if the function stops right after the response: is the work recorded anywhere, and does anything retry it?
2. Whether the job is queued in the same transaction as the data it depends on. If not, what happens on a crash between the two (lost job), or if the data change fails after queueing (ghost job)?
3. Whether running the job twice is harmless. For outside effects (emails, payments, webhooks), is the provider's idempotency key used?
4. The visibility timeout versus the job's slowest run, the retry schedule (backoff, jitter, a cap) and where jobs go after the last try.
5. Who can call the worker and the queue functions: only the secret key, never anon or authenticated.
Don't change any code yet.
```

## Check your code

- [ ] No work that must happen is left as an un-awaited promise, `after()` or `waitUntil()`.
- [ ] Jobs are queued in the same transaction as the data change, or through an outbox.
- [ ] Every job is safe to run twice, and outside effects use the provider's idempotency key.
- [ ] Workers read with a visibility timeout longer than the slowest job, and never use `pop()`.
- [ ] Failures back off with jitter, and stop after a set number of tries in a dead-letter queue someone checks.
- [ ] Queue functions and the worker accept only the secret key; queues aren't exposed to browser roles.

## Check yourself

1. Why isn't `after(() => sendReceipt(order.id))` enough for a receipt?
2. The worker sends an email, then crashes before archiving the job. What happens, and what limits the damage?
3. Why add jitter to retry delays?

**Answers**

1. Nothing records the task, and it runs only while the function is allowed to. A timeout, a crash or a failed email call loses the receipt for good.
2. The job becomes visible again and runs a second time. A flag in your database can't stop it, because the crash came before it was written. The email provider's idempotency key makes the second send a no-op.
3. Jobs that failed together would retry together, hitting the struggling service in one burst each time. Random delays spread the retries out.

## Go deeper

- [PGMQ extension](https://supabase.com/docs/guides/queues/pgmq) (Supabase): sending, reading, visibility timeouts and archiving.
- [after](https://nextjs.org/docs/app/api-reference/functions/after) (Next.js): what it runs, for how long, and what it doesn't promise.
- [Timeouts, retries and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) (Amazon Builders' Library): why retries need limits and randomness.
