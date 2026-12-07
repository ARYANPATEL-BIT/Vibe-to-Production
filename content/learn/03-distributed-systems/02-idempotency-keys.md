---
title: "Idempotency keys"
description: "Making any write safe to retry: a key the client sends and the server claims before doing the work, a fingerprint of the request, keys scoped to the user, expiry, 409 for a duplicate still in progress, 422 for a key reused with a different request, and passing keys on to Stripe and other providers."
level: builder
---

## What it is

An **idempotency key** is a unique ID the client creates for one operation, such as "buy 500 credits, attempt 7f3a…", and sends with every retry of it. The server remembers each key with the result it produced. When a key comes back, the server returns the stored result instead of doing the work again. A **fingerprint** is a hash of the request's contents, stored with the key, so the server can tell a true repeat from a key reused for something else. It works like a cloakroom ticket: show the same ticket twice and you get the same coat, not a second one.

## Why it matters

Retries are how apps survive "unknown" outcomes ([Why distributed is hard](./01-why-distributed-is-hard.md)), and every retry of a write risks doing it twice. [APIs and REST](../01-building-blocks/01-apis-and-rest.md) showed the simplest fix: a unique constraint on the order. This lesson builds the general version, for any write, including work outside your database, and covers what the simple version misses: a duplicate arriving *while the first is still running*, and a request that died halfway.

## How it works

**Claim the key first, then do the work.** The server's first step is one atomic insert that records the key as `in_progress`. Only the request that inserted it may do the work:

```text
  request with key K
    insert K (in_progress) ... inserted? ----> do the work, store the result, mark K done
                               already there?
                                 different fingerprint ---> 422 "key reused for a different request"
                                 still in progress ------> 409 "in progress, retry shortly"
                                 done -------------------> the stored response, unchanged
```

The status codes follow the IETF's `Idempotency-Key` header specification, which is still a draft.

**Scope, format and expiry.**

- **Scope keys to the user.** The key is unique per user, `primary key (user_id, key)`, and the user comes from the session, never the request. Otherwise one user's key can block or read another's.
- **Validate the key.** Accept 16 to 64 letters, digits, `-` or `_`: enough for a UUID, and short enough that the key you derive from it for a provider fits.
- **Fingerprint the validated parameters**, not the raw body, so a change in whitespace doesn't look like a different request.
- **Expire keys.** Delete them after 24 hours. After that, the same key counts as a new request, as at Stripe, so clients must stop retrying well before then.

**When the work is in your database**, claiming the key, doing the work and marking it done go in one transaction: a Postgres function called with `rpc()` ([Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md)). It uses the `idempotency_keys` table below and an `orders` table with `user_id`, `product_id` and `quantity`, like the one in [APIs and REST](../01-building-blocks/01-apis-and-rest.md) without its `idempotency_key` column:

```sql
create function public.place_order_once(p_key text, p_product_id bigint, p_quantity integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_hash text := encode(sha256(convert_to(p_product_id || ':' || p_quantity, 'UTF8')), 'hex');
  v_row  public.idempotency_keys;
  v_body jsonb;
begin
  if v_user is null then
    raise exception 'not signed in';
  end if;

  -- 1. Claim the key. A concurrent duplicate waits here until this transaction ends.
  insert into public.idempotency_keys (user_id, key, request_hash)
  values (v_user, p_key, v_hash)
  on conflict (user_id, key) do nothing;

  if not found then
    select * into v_row from public.idempotency_keys where user_id = v_user and key = p_key;
    if v_row.request_hash <> v_hash then
      return jsonb_build_object('code', 422, 'body', jsonb_build_object('error', 'key reused for a different request'));
    end if;
    if v_row.status = 'in_progress' then
      return jsonb_build_object('code', 409, 'body', jsonb_build_object('error', 'request in progress'));
    end if;
    return jsonb_build_object('code', v_row.response_code, 'body', v_row.response_body);
  end if;

  -- 2. The work.
  insert into public.orders (user_id, product_id, quantity)
  values (v_user, p_product_id, p_quantity)
  returning jsonb_build_object('order_id', id) into v_body;

  -- 3. Mark the key done in the same transaction.
  update public.idempotency_keys
     set status = 'done', response_code = 201, response_body = v_body
   where user_id = v_user and key = p_key;

  return jsonb_build_object('code', 201, 'body', v_body);
end;
$$;
revoke execute on function public.place_order_once from public, anon;
grant execute on function public.place_order_once to authenticated;
```

On Postgres 17, with two calls using the same key at once and the first held open for 3 seconds, the second waited at the insert, then returned the first's `order_id`: one order. When the first rolled back, the waiting call did the work itself. The function computes the fingerprint itself, so callers can't fake it.

**When the work is outside (Stripe, email)**, the claim commits first, then you call the provider, then you mark the key done. Pass the provider a key derived from yours, like `credits:<user>:<key>`, so your retries are deduplicated there too.

Stripe's docs: keys up to 255 characters, removable once at least 24 hours old; different parameters under a used key get an `idempotency_error`, and a duplicate during the first gets `idempotency_key_in_use`. Stripe also stores 500 responses under the key, so retrying a 500 with the same key replays the same 500. For Stripe, a 500 means the outcome is unknown: settle it with the webhook or by retrieving the object, not by retrying.

**A request that dies halfway** leaves its key `in_progress`, so every retry gets 409. A claim older than the longest a request can run may be taken over, in one atomic `update`, so only one retry wins. Takeover is safe only when the provider deduplicates by key: the retry calls Stripe with the same derived key and gets the first result back. Without that, an email provider with no idempotency key for example, a takeover can send twice.

## Trade-offs

| Decision | Simpler | Safer |
|---|---|---|
| Key per order row (unique constraint) | One column; fine for one table | A key table: works for any write, stores responses, handles in-progress duplicates |
| Raw-body fingerprint | No parsing | Fingerprint of validated parameters: formatting changes don't cause false 422s |
| Retry a stuck key | Never: the user sees 409 until the key expires | Takeover after the longest request time: needs a provider that deduplicates by key |
| Stripe 500 | Retry with the same key: replays the same 500 | Treat as unknown; settle by webhook or by retrieving the object |

## Numbers to remember

- Client keys: 16–64 characters from `A-Z a-z 0-9 - _`. `credits:` + a 36-character user ID + `:` + 64 is 109 characters, under Stripe's 255.
- Keep keys 24 hours; take over a stuck claim only after the longest a request can run (2 minutes below).
- 409 for in progress, 422 for a reused key, 400 for a missing or malformed one.

## Where it bites a vibe-coded app

Asked to "make the credits purchase idempotent", the AI checks, charges, then records:

```ts
// Two taps arrive together: both find no key, both charge.
const { data: seen } = await supabase.from("idempotency_keys").select("key").eq("key", key).maybeSingle();
if (seen) return Response.json({ ok: true });
await stripe.paymentIntents.create({ amount: 4900, currency: "usd", customer: customerId });
await supabase.from("idempotency_keys").insert({ key });
```

We ran these check-then-act steps in two simultaneous Postgres 17 sessions: both reported "charged", and only then did the unique constraint reject the second key. It stopped a row, not the money. The key also isn't per user, no result is stored, and Stripe gets no key.

The fix claims first. Tested on Postgres 17 with concurrent sessions:

```sql
create table public.idempotency_keys (
  user_id       uuid not null references auth.users (id) on delete cascade,
  key           text not null check (key ~ '^[A-Za-z0-9_-]{16,64}$'),
  request_hash  text not null,
  status        text not null default 'in_progress' check (status in ('in_progress', 'done')),
  response_code integer,
  response_body jsonb,
  claimed_at    timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  primary key (user_id, key)
);
alter table public.idempotency_keys enable row level security;
revoke all on public.idempotency_keys from anon, authenticated;

-- Only your server, with the secret key, may call these two; it passes the signed-in user's ID.
create function public.claim_idempotency_key(p_user_id uuid, p_key text, p_request_hash text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_row public.idempotency_keys;
begin
  insert into public.idempotency_keys (user_id, key, request_hash)
  values (p_user_id, p_key, p_request_hash)
  on conflict (user_id, key) do nothing;
  if found then
    return jsonb_build_object('outcome', 'claimed');
  end if;

  -- Take over a claim whose request died. One statement, so only one caller can win.
  update public.idempotency_keys
     set claimed_at = now()
   where user_id = p_user_id and key = p_key
     and request_hash = p_request_hash
     and status = 'in_progress'
     and claimed_at < now() - interval '2 minutes'
  returning * into v_row;
  if found then
    return jsonb_build_object('outcome', 'claimed');
  end if;

  select * into v_row from public.idempotency_keys where user_id = p_user_id and key = p_key;
  if v_row.request_hash <> p_request_hash then
    return jsonb_build_object('outcome', 'mismatch');
  elsif v_row.status = 'in_progress' then
    return jsonb_build_object('outcome', 'in_progress');
  end if;
  return jsonb_build_object('outcome', 'replay', 'code', v_row.response_code, 'body', v_row.response_body);
end;
$$;

create function public.complete_idempotency_key(p_user_id uuid, p_key text, p_code integer, p_body jsonb)
returns void
language sql
set search_path = ''
as $$
  update public.idempotency_keys
     set status = 'done', response_code = p_code, response_body = p_body
   where user_id = p_user_id and key = p_key and status = 'in_progress';
$$;

revoke execute on function public.claim_idempotency_key, public.complete_idempotency_key from public, anon, authenticated;
grant execute on function public.claim_idempotency_key, public.complete_idempotency_key to service_role;

-- Expire keys hourly (Supabase Cron).
select cron.schedule('expire-idempotency-keys', '0 * * * *',
  $$delete from public.idempotency_keys where created_at < now() - interval '24 hours'$$);
```

The route (Next.js 16, stripe-node 23). `admin` is a server-only client with the secret key:

```ts
const KEY_FORMAT = /^[A-Za-z0-9_-]{16,64}$/;
const PACKS = { credits_500: 4900 } as const; // prices live on the server

export async function POST(req: Request) {
  const key = req.headers.get("idempotency-key");
  if (!key || !KEY_FORMAT.test(key)) {
    return Response.json({ error: "Send an Idempotency-Key of 16-64 letters, digits, - or _" }, { status: 400 });
  }
  const user = await getUser(); // from the session cookie, never the body
  if (!user) return new Response("Not signed in", { status: 401 });
  const { pack } = (await req.json()) as { pack: string };
  if (pack !== "credits_500") return Response.json({ error: "Unknown pack" }, { status: 400 });

  const hash = createHash("sha256").update(JSON.stringify({ pack })).digest("hex");
  const { data, error } = await admin.rpc("claim_idempotency_key", { p_user_id: user.id, p_key: key, p_request_hash: hash });
  if (error) return new Response("Try again", { status: 503 });
  const claim = data as Claim;
  if (claim.outcome === "replay") return Response.json(claim.body, { status: claim.code });
  if (claim.outcome === "in_progress") return Response.json({ error: "In progress" }, { status: 409, headers: { "Retry-After": "2" } });
  if (claim.outcome === "mismatch") return Response.json({ error: "Key reused for a different request" }, { status: 422 });

  const done = (code: number, body: object) =>
    admin.rpc("complete_idempotency_key", { p_user_id: user.id, p_key: key, p_code: code, p_body: body });
  try {
    const intent = await stripe.paymentIntents.create(
      {
        amount: PACKS[pack], currency: "usd", customer: user.stripeCustomerId,
        payment_method: user.defaultPaymentMethod, off_session: true, confirm: true,
        metadata: { user_id: user.id, idempotency_key: key }, // lets the webhook find this key
      },
      { idempotencyKey: `credits:${user.id}:${key}` }, // derived from ours: a retry or takeover reuses it
    );
    const body = { payment_intent: intent.id, status: intent.status };
    await done(201, body);
    return Response.json(body, { status: 201 });
  } catch (err) {
    if (err instanceof Stripe.errors.StripeCardError) {
      const body = { error: err.message }; // a definite "no": store it, so a retry gets the same answer
      await done(402, body);
      return Response.json(body, { status: 402 });
    }
    // Timeout, network error or Stripe 500: unknown. The key stays in progress; the webhook settles it.
    return Response.json({ status: "pending" }, { status: 202 });
  }
}
```

In our tests, a second claim got `in_progress`, a repeat after completing got the stored response, a different fingerprint got `mismatch`, and another user's identical key was separate. Two sessions racing to take over a 5-minute-old claim: exactly one won, in 5 rounds out of 5. A 30-second-old claim wasn't taken, and `anon` and `authenticated` were refused both functions.

Credits are granted by your payment webhook, which also marks the key done from the `metadata` ([Payments](../../ship/07-payments.md#4-handle-every-webhook-twice-safely)). If Stripe failed before creating anything, no webhook comes, and a takeover only replays the stored 500. So a scheduled job looks for the PaymentIntent by its metadata; if there is none, it marks the key done with an error response, and the client starts over with a new key.

## Tell your AI

```text
Find every endpoint or server action that creates something, moves money, grants credits or sends a message.

For each:
1. Does it accept an Idempotency-Key header, validated as 16-64 characters of A-Z a-z 0-9 - _ and scoped to the signed-in user?
2. Is the key claimed with one atomic insert BEFORE the work, not checked first and saved after?
3. Is the response stored, with a fingerprint of the validated parameters, so a repeat gets the same response, a duplicate in progress gets 409 and a reused key gets 422?
4. If the work is in our database, are the claim, the work and "done" one transaction (a Postgres function called with rpc)?
5. If it calls Stripe or another provider, is a key derived from ours passed to it? Is a Stripe 500 or timeout treated as unknown and settled by webhook or lookup, not retried?
6. Can a stuck key be taken over, in one UPDATE, only for providers that deduplicate by key?
7. Do keys expire after 24 hours?
Don't change any code yet.
```

## Check your code

- [ ] The key is claimed with one atomic insert before any work starts.
- [ ] Keys are unique per user, validated, and fingerprinted on the validated parameters.
- [ ] Repeats return the stored response; in progress returns 409; a reused key returns 422.
- [ ] Database work and marking the key done commit in one transaction.
- [ ] Providers get a key derived from yours, and a Stripe 500 is settled by webhook or lookup.
- [ ] Takeover of a stuck key is one atomic `update`, used only where the provider deduplicates.
- [ ] Old keys are deleted on a schedule.

## Check yourself

1. Why must the key be inserted before the charge, not after?
2. A retry arrives while the first request is still waiting on Stripe. What should it get, and why not the work?
3. Why is taking over a stuck key safe with Stripe but not with an email provider that ignores keys?

**Answers**

1. Inserting first makes the database pick one winner. Checking first and saving after lets two simultaneous requests both see "no key" and both charge.
2. A 409 with `Retry-After`. The first request may still succeed; doing the work again would duplicate it.
3. The takeover calls Stripe with the same derived key, so Stripe returns the first result. A provider without keys just sends again.

## Go deeper

- [The Idempotency-Key HTTP Header Field](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) (IETF draft): the header, fingerprints and the error codes.
- [Implementing Stripe-like idempotency keys in Postgres](https://brandur.org/idempotency-keys) (Brandur Leach): locking keys and recovering requests that died halfway.
- [Making retries safe with idempotent APIs](https://builder.aws.com/content/3Ev0BENTyBr0XxzRk5FDZzgNYos/making-retries-safe-with-idempotent-apis) (Amazon Builders' Library): client request tokens and parameter mismatches at AWS.
