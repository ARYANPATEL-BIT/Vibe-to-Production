---
title: "Transactions and isolation"
description: "ACID transactions, the race conditions that oversell the last ticket or spend credits twice, what isolation levels do and don't prevent, and the fixes: atomic updates, constraints and row locks."
level: builder
---

## What it is

A **transaction** groups several database changes into one all-or-nothing step: every change is saved, or none is. A **race condition** is a bug that appears only when two requests run at the same moment in an unlucky order. **Isolation** is how much one running transaction sees of another's unfinished work. Picture two cashiers selling from one shelf: if each checks "is there one left?" and then walks over to take it, both sell the last one.

## Why it matters

Races hide in testing, where you click one button at a time, and appear when two tabs, a double click or a script send duplicate requests:

- Two people buy the last ticket; you've sold 101 seats in a 100-seat room.
- A user opens five tabs and spends 10 credits five times over.
- A single-use coupon is redeemed twenty times by a script.

## How it works

**ACID** names a transaction's four promises. **Atomic**: all or nothing. **Consistent**: every constraint holds afterwards. **Isolated**: concurrent transactions don't corrupt each other. **Durable**: once saved, it survives a crash.

**The check-then-update race.** Here, two requests each read the balance, check it in code, and write back a new number:

```text
  Request A                         Request B                    credits
  read credits         -> 10                                       10
                                    read credits       -> 10       10
  10 >= 8? yes, write 10 - 8 = 2                                    2
                                    10 >= 8? yes, write 2           2
  Two reports generated, 8 credits spent. Should have been one.
```

Each request was correct alone; together, both acted on a stale number. We reproduced it on Postgres 17: both passed the check, leaving 2.

**The fixes, in order of preference:**

1. **One atomic update, with the check in its `where` clause.** The database checks and changes the row in one step. If another transaction is changing the same row, Postgres waits for it, then re-checks the `where` against the new value. The second request matches no rows, and your code treats "0 rows updated" as "not enough credits".

```sql
update public.credit_balances
   set credits = credits - 8
 where user_id = '6f1c8e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
   and credits >= 8
returning credits;
```

The last ticket works the same way: `update public.events set sold = sold + 1 where id = 1 and sold < capacity returning sold;`. Run concurrently, one buyer got it and the other got 0 rows.

2. **Constraints as the last line of defence.** A `check (credits >= 0)` or `check (sold between 0 and capacity)` makes the database refuse an impossible state from any code path, and `unique (event_id, user_id)` stops a second ticket for the same person. A race that slips past your code becomes an error instead of bad data.

3. **`select ... for update` inside a transaction, when you must read first.** When the decision needs logic that won't fit in a `where` clause, `for update` locks the rows you read until your transaction ends; anyone else trying to change or lock them waits. In our test the second session waited, then read the updated balance:

```sql
begin;
select credits from public.credit_balances
 where user_id = '6f1c8e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
   for update;
-- decide here, using the value you just read; nobody else can change it meanwhile
update public.credit_balances
   set credits = credits - 8
 where user_id = '6f1c8e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
commit;
```

Keep locking transactions short, and lock several rows in the same order everywhere (say, by ID), or two transactions can wait for each other until Postgres aborts one with a deadlock error.

**Isolation levels in plain words.** Postgres's default, **Read Committed**, means each statement sees only data committed before it started. It prevents dirty reads: you never see another transaction's unsaved changes. It does *not* stop a value changing between two reads in one transaction, new rows appearing between two reads, or the read-then-write race above, even inside one transaction: we ran it, and both sessions committed. **Repeatable Read** gives the whole transaction one snapshot, and Postgres then detects that race: the second writer fails with `could not serialize access due to concurrent update`. **Serializable** guarantees the result matches running the transactions one at a time. Both stronger levels need your code to retry the whole transaction on that error (`40001`). Atomic updates and constraints are usually simpler.

## Trade-offs

| Fix | Prevents | Cost | Use when |
|---|---|---|---|
| Atomic `update ... where` | The check-then-update race on one row | None; it's one statement | The rule fits in a `where` clause: almost always |
| Check or unique constraint | Impossible states, from any code path | An error you must handle | Always, underneath the other fixes |
| `select ... for update` | Changes to rows you've read, until you commit | Others wait; deadlocks if lock order differs | The decision needs logic before the write |
| Repeatable Read / Serializable | Most anomalies, automatically | Retries on error `40001` | Complex multi-row rules, with retry logic ready |

## Numbers to remember

- Postgres's default isolation level is Read Committed; its Read Uncommitted behaves the same.
- Error codes worth handling: `23505` unique violation, `23514` check violation, `40001` serialization failure (retry), `40P01` deadlock (retry).
- A lock held during a call to another service makes everyone wait that long: keep slow calls outside the transaction.

## Where it bites a vibe-coded app

The AI writes credit spending with the Supabase JavaScript client:

```ts
// Two separate requests to the database: nothing connects the read to the write.
const { data: wallet } = await supabase
  .from("credit_balances").select("credits").eq("user_id", userId).single();
if (!wallet || wallet.credits < 5) throw new Error("Not enough credits");
await supabase
  .from("credit_balances").update({ credits: wallet.credits - 5 }).eq("user_id", userId);
await generateReport();
```

This is the race above, and no isolation level fixes it. The Supabase client sends each call as its own HTTP request, which runs as its own transaction, so the read and the write can't share one. Its `update` can't write `credits - 5` either, only a new number. And for this code to work, users must be allowed to update their own balance, so anyone can set it to a million from the browser console.

The fix: put the whole change in a Postgres function and call it with `rpc()`; a function call runs in one transaction.

```sql
create table public.credit_balances (
  user_id uuid primary key references auth.users (id) on delete cascade,
  credits integer not null default 0 check (credits >= 0)
);
alter table public.credit_balances enable row level security;
create policy "users read own balance" on public.credit_balances
  for select to authenticated using ((select auth.uid()) = user_id);
-- Users can read their balance, never write it.
revoke all on public.credit_balances from anon, authenticated;
grant select on public.credit_balances to authenticated;

-- Prices live in the database, not in the request.
create table public.action_costs (
  action text primary key,
  cost integer not null check (cost > 0)
);
insert into public.action_costs (action, cost) values ('generate_report', 5);
revoke all on public.action_costs from anon, authenticated;

create function public.spend_credits(p_action text) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cost integer;
  v_remaining integer;
begin
  select cost into v_cost from public.action_costs where action = p_action;
  if v_cost is null then
    raise exception 'unknown action';
  end if;

  -- The check and the change are one statement, so two calls can't both pass.
  update public.credit_balances
     set credits = credits - v_cost
   where user_id = (select auth.uid())
     and credits >= v_cost
  returning credits into v_remaining;

  if not found then
    raise exception 'not enough credits';
  end if;
  return v_remaining;
end;
$$;

revoke execute on function public.spend_credits from public, anon;
grant execute on function public.spend_credits to authenticated;
```

```ts
const { error } = await supabase.rpc("spend_credits", { p_action: "generate_report" });
if (error) return { error: "Not enough credits" };
await generateReport();
```

Each part closes a way around it:

- `security definer` lets the function change a balance users can't write directly; since it runs with its owner's rights, `set search_path = ''` stops anyone substituting their own tables or functions.
- The user comes from `auth.uid()`, never an argument, so nobody can spend someone else's credits.
- The cost comes from `action_costs`, never the request, so nobody can send a cost of 0, or -1000 to *add* credits.
- `execute` is revoked from `public` and `anon`: Postgres lets everyone run new functions by default, and Supabase also grants them to `anon`.

In our tests, three simultaneous calls on 10 credits returned 5, 0 and "not enough credits", and an unknown action, a signed-out caller and a direct update were all refused. If the report then fails, refund with a second function.

## Tell your AI

```text
Find every place this app changes a number or a limited resource: credits, balances, stock, seats, coupon uses, usage quotas, invitation counts, "first N users" offers.

For each one:
1. Show me whether it reads a value, checks it in application code, then writes, as separate steps. That's a race condition.
2. Rewrite it as a single UPDATE with the condition in the WHERE clause (e.g. `credits >= cost`), and treat "0 rows updated" as refused. If several tables must change together, put it all in one Postgres function called with supabase.rpc().
3. In those functions: take the user from auth.uid(), never a parameter; look up prices and costs inside the function; use security definer only if users mustn't write the table directly, and then set search_path = ''; revoke execute from public and anon.
4. Add check constraints (balance >= 0, sold <= capacity) and unique constraints (one redemption per user) as a backstop.
5. Confirm users can't update these columns directly through the API.
Then write a test that fires 10 identical requests at once and checks the final state.
```

## Check your code

- [ ] No balance, stock or quota is read, checked in code, then written back in a separate step.
- [ ] Changes use `update ... set x = x - n where ... and x >= n`, and "0 rows" is handled as a refusal.
- [ ] Multi-step changes on Supabase run in one Postgres function called with `rpc()`.
- [ ] Those functions use `auth.uid()`, look up prices themselves, set `search_path`, and aren't executable by `anon`.
- [ ] Check and unique constraints make impossible states impossible, and users can't write balances or credits through the API.
- [ ] Something has fired concurrent requests at each of these paths and checked the result.

## Check yourself

1. Why doesn't setting the isolation level to Serializable fix the Supabase client code above?
2. `update events set sold = sold + 1 where id = 1 and sold < capacity` runs twice at the same moment for the last seat. What happens?
3. Your `spend_credits` function takes `p_cost` as an argument. What can a user do?

**Answers**

1. Each Supabase client call is its own transaction, so the read and the write are in different ones and no isolation level connects them.
2. One update sells the seat. The other waits, re-checks `sold < capacity` against the new value, and updates 0 rows, so your code reports "sold out".
3. Call it with a cost of 0 to get the work free, or a negative cost to add credits. The function must look the price up itself.

## Go deeper

- [Transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html) (PostgreSQL): exactly what each level allows, including how Read Committed re-checks updated rows.
- [Explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html) (PostgreSQL): row locks, `for update` and deadlocks.
- [Database functions](https://supabase.com/docs/guides/database/functions) (Supabase): writing functions, calling them with `rpc()`, and security definer vs invoker.
