---
title: "APIs and REST"
description: "What an API is, how REST organizes one into resources and methods, which status codes to return, which requests are safe to retry, and how to paginate and version an API."
level: foundation
---

## What it is

An **API** (application programming interface) is the set of requests one program agrees to answer for another. Your frontend asks your server for "this user's orders"; your server asks Stripe to "create a refund". The API is the contract: which requests exist, what each one must contain, and what comes back. **REST** is the most common way to design one over HTTP: you name things as **resources** with URLs, like `/orders/42`, and use HTTP methods to say what to do with them. It works like a restaurant menu: it lists what you can order and how to ask, without showing you the kitchen.

## Why it matters

Everything that talks to your server, including your own frontend and anyone with a terminal, goes through its API. Three choices are cheap to get right on day one and expensive to change once clients depend on them:

- A list that returns every row works in testing and times out at 100,000 rows.
- A response that changes shape breaks every app that hasn't been updated, and mobile apps stay un-updated for months.
- An order endpoint that creates a new order on every repeated request charges people twice.

## How it works

Resources are nouns; methods are verbs. [HTTP](../00-foundations/06-http.md) explains each method and status code; here is how they combine into an API:

```text
  GET    /orders            list my orders, one page at a time
  POST   /orders            create an order
  GET    /orders/42         read order 42
  PATCH  /orders/42         change part of order 42
  DELETE /orders/42         cancel order 42
  GET    /orders/42/items   the items in order 42
```

**Status codes in practice.** A small set covers almost everything:

- `200` worked; `201` created something; `204` worked, nothing to return.
- `400` or `422` for bad input, saying which field.
- `401` when nobody is signed in; `404` when the record doesn't exist *or belongs to someone else*, so you don't confirm it exists.
- `409` when the request clashes with the current state; `429` when the caller is rate limited.
- `500` for your own bugs.

Clients, monitoring and retries all read the code, so an error sent as `200` is invisible to all three.

**Which requests are safe to retry.** Networks lose replies, not just requests: the server may have finished the work and the answer never arrived. Clients retry, so ask of every endpoint: is doing this twice harmless?

```text
  Client                            Server
    | --- POST /orders -----------> |  creates order 1001, charges the card
    |       x <-- reply lost ------ |
    | --- POST /orders (retry) ---> |  creates order 1002, charges again
```

`GET`, `PUT` and `DELETE` are **idempotent**: repeating them leaves the same result. `POST` isn't. `PATCH` depends on the change: "set the quantity to 3" is safe to repeat, "add 1 to the quantity" isn't.

To make a `POST` safe, the client creates an **idempotency key**, a random ID for this one attempt, and sends the same key with every retry. The server stores the key with whatever it created. When the key comes back, it returns the original result instead of doing the work again. Stripe's API works this way, so send Stripe a key with every charge your server creates.

**Pagination.** A list endpoint returns one page plus a way to ask for the next:

- **Offset**: `?limit=20&offset=40`, "skip 40, give me 20". Simple, and you can jump to page 7. It slows down deep into a big table, because the database still walks past every skipped row, and items shift between pages when new rows arrive.
- **Cursor**: `?limit=20&after=<cursor>`, "give me 20 after this one". The cursor is the sort value of the last item the client saw. Every page is equally fast and nothing is skipped or repeated, but you can only step forwards or back, which is all a feed needs.

A cursor page in SQL. The `id` breaks ties between rows created in the same instant:

```sql
select id, product_id, quantity, created_at
from public.orders
where user_id = '6f1c8e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
  and (created_at, id) < ('2026-11-02 10:15:00+00', 1042)
order by created_at desc, id desc
limit 20;
```

Whatever page size the client asks for, the server enforces a maximum.

**Versioning.** Once other people's code depends on your API, you can add fields but not rename or remove them. Breaking changes go in a new version, in the URL (`/v2/orders`) or a header, as Stripe does with dated versions in `Stripe-Version`. If your only client is your own web app, deployed with the server, skip versioning: both sides change in one deploy. A mobile app or public API changes that.

## Trade-offs

| Decision | One way | The other way |
|---|---|---|
| Pagination | Offset: jump to any page; slow and shifting on big, busy tables | Cursor: fast and stable at any depth; next and previous only |
| Where the version goes | URL (`/v2/`): visible, easy to route and log | Header: cleaner URLs, easy for clients to forget |
| Retrying a `POST` | Idempotency key: one extra column and one lookup | No key: duplicate orders, charges and emails whenever a reply is lost |
| Error messages | Specific for bad input: users can fix it | Vague for sign-in and permission failures: tells attackers nothing |

## Numbers to remember

- Page sizes of 20–100 are normal. Stripe's list endpoints return 10 by default and at most 100.
- Stripe accepts idempotency keys up to 255 characters and may forget them once they're 24 hours old, after which the same key counts as a new request.
- A published API version lives as long as its oldest client. For a mobile app, that's months.

## Where it bites a vibe-coded app

Your checkout calls `POST /api/orders`. The AI writes a plain insert:

```ts
// Every call creates a new order, so every retry or double tap is a duplicate.
const { data: order } = await supabase
  .from("orders")
  .insert({ product_id: productId, quantity })
  .select()
  .single();
```

On a slow connection the user taps "Pay" twice, or the request is retried after a timeout: two orders, two emails, maybe two charges.

The fix: the browser creates a key when the checkout form opens (`crypto.randomUUID()`) and sends it with every attempt. The database refuses a second order with the same key from the same user:

```sql
create table public.orders (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  product_id bigint not null,
  quantity integer not null check (quantity between 1 and 100),
  idempotency_key uuid not null,
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);
```

```ts
const { data: order, error } = await supabase
  .from("orders")
  .insert({ product_id: productId, quantity, idempotency_key: key })
  .select()
  .single();

if (error?.code === "23505") {
  // 23505 is Postgres's "unique violation": this key was already used, so it's a retry.
  const { data: first } = await supabase
    .from("orders")
    .select()
    .eq("user_id", userId)
    .eq("idempotency_key", key)
    .single();
  // A reused key with different contents is a bug, not a retry.
  if (first?.product_id !== productId || first?.quantity !== quantity) {
    return Response.json({ error: "Idempotency key reused for a different order" }, { status: 422 });
  }
  return Response.json(first, { status: 200 });
}
```

The key is unique per user, not across the table. A global key would let someone who learned another user's key block that user's order, and a lookup by key alone could fetch someone else's row if [Row Level Security](../../ship/03-data-access.md) were ever missing. If the order charges a card, pass the same key to Stripe. The price always comes from your server ([Payments](../../ship/07-payments.md#1-never-trust-prices-from-the-browser)).

## Tell your AI

```text
List every API route and server action in this app as a table: method, path, what it does, and the status codes it returns.

Then check:
1. Every POST that creates something, sends a message or moves money: what happens if the same request arrives twice? If it would duplicate anything, add an idempotency key: the client generates a UUID once per attempt and sends it on every retry; the database stores it with a unique constraint on (user_id, key); a repeat returns the original result; a repeat with different contents returns 422.
2. Every endpoint that returns a list: is there a maximum page size enforced on the server? Is it paginated? Suggest cursor pagination on (created_at, id) for feeds and anything that grows without limit.
3. Any endpoint that returns 200 for an error, or 403 for someone else's record instead of 404.
4. Whether anything other than our own web app (a mobile app, partners, scripts) calls this API. If so, tell me which changes would break them.
Show me the plan before changing code.
```

## Check your code

- [ ] Every list endpoint has a server-enforced maximum page size, not just a default.
- [ ] Endpoints that create orders, charges, emails or credits accept an idempotency key, and the database enforces it with a unique constraint scoped to the user.
- [ ] Retries return the original result, and a reused key with different contents is rejected.
- [ ] Errors use 4xx and 5xx codes; someone else's record returns 404.
- [ ] `GET` never changes anything.
- [ ] If anything besides your own web app calls the API, field renames and removals go in a new version.

## Check yourself

1. A user's phone loses signal just after they tap "Place order". The app retries. Why might they be charged twice, and what prevents it?
2. Why does offset pagination get slower on page 5,000 when cursor pagination doesn't?
3. Your only client is your own Next.js app, deployed with the server. Do you need `/v1/` in your URLs?

**Answers**

1. The first request may have succeeded and only the reply was lost, so the retry creates a second order. An idempotency key, sent with both attempts and stored with a unique constraint, makes the server return the first order instead.
2. With an offset, the database still finds and walks past every skipped row before returning the page. A cursor jumps straight to "after this value" using an index.
3. Not yet: both sides deploy together. You need versioning when a client you don't deploy, like a mobile app or a partner's integration, depends on the API's shape.

## Go deeper

- [HTTP request methods](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Methods) (MDN): what each method promises, including which are safe and idempotent.
- [Idempotent requests](https://docs.stripe.com/api/idempotent_requests) (Stripe): a production idempotency-key design you can copy.
- [AIP-158: Pagination](https://google.aip.dev/158) (Google): how a large API designs page sizes and page tokens.
