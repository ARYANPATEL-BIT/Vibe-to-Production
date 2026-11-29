---
title: "Data modeling"
description: "Designing tables: primary and foreign keys, one-to-many and many-to-many relationships, normalization and when to denormalize, choosing IDs, timestamps and soft deletes."
level: builder
---

## What it is

A **data model** is the plan for your tables: which ones exist, what columns each has, and how they link. A **primary key** is the column that uniquely identifies each row, like an order number. A **foreign key** is a column that points at another table's primary key, like `orders.user_id` pointing at a user, and the database refuses values that point at nothing. **Normalization** means storing each fact once; **denormalization** means copying it somewhere else on purpose, for speed.

## Why it matters

The data model outlives every screen and API route built on it. A missing foreign key lets orphaned rows pile up. A fact stored in two places drifts apart. An ID that counts up tells competitors how many orders you've had. These mistakes are invisible with 10 test rows, and fixing them once real data exists means a slow, risky migration on a live system.

## How it works

The shape of a typical team app:

```text
  auth.users --< team_members >-- teams --< projects --< tasks

  --<   one-to-many: a team has many projects; each project has one team
  >--<  many-to-many: a user is in many teams; a team has many users.
        It needs a join table (team_members) with one row per pairing.
```

**One-to-many** is a foreign key on the "many" side: `projects.team_id references teams (id)`. **Many-to-many** needs a **join table** with a row per pair, which is also where facts about the pairing, like the member's role, belong. Each foreign key says what happens when its parent is deleted: `on delete cascade` deletes the children too, `restrict` refuses, and `set null` clears the link. Choose on purpose: cascading from a user to their invoices may delete records you must legally keep.

**Normalize by default.** Store the user's name in `profiles` and join it when you need it ([SQL vs NoSQL](./05-sql-vs-nosql.md) shows what copies cost). Denormalize only when a measured query is too slow, and decide how the copy stays correct: a trigger, or a background job. One thing that looks like a copy isn't: the price on an order line is a *historical fact*. Store it on `order_items`, because the product's price will change and the order mustn't.

**Choosing IDs.**

- `bigint generated always as identity`: 8 bytes, counts up, compact and fast. It reveals how many rows you have and is trivially guessable, so keep it out of URLs strangers see.
- `uuid default gen_random_uuid()`: a random UUID (version 4), 16 bytes. Unguessable, can be created in the browser, safe to show. On very large tables, random values spread inserts across the index, a little slower.
- UUID version 7 starts with a timestamp, so new IDs sort together like a counter. Postgres has `uuidv7()` from version 18; check yours with `show server_version;`, and on older versions generate them in the app. They reveal when each row was created.

None of these is access control: a random ID is harder to guess, but doesn't stop someone who has it from a shared link or a log. Row Level Security does ([Data access](../../ship/03-data-access.md)).

**Timestamps.** Use `timestamptz`, which records a moment in time, never `timestamp`, which records a wall-clock reading with no time zone. Add `created_at default now()` to every table, and `updated_at` kept current by a trigger, so the app can't forget it.

**Soft deletes** mark a row deleted (`deleted_at = now()`) instead of removing it, so it can be restored. They cost more than they look:

- Every query, and every RLS policy, has to exclude deleted rows. Hiding them only in the list page leaves them readable through the API.
- If the SELECT policy hides deleted rows, Postgres rejects the user's own soft-delete update with "new row violates row-level security policy", because it checks the updated row against SELECT policies too. Do the soft delete in a Postgres function that checks permission itself.
- Unique rules must ignore deleted rows, or a deleted project's name can never be reused. That needs a **partial unique index**, one with a `where` clause.
- When someone asks for their data to be erased, a soft delete isn't erasure.

Default to real deletes; add soft deletes for things users expect to restore, like a trash folder.

The migration:

```sql
create table public.teams (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 100),
  created_at timestamptz not null default now()
);

create table public.team_members (
  team_id uuid not null references public.teams (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  joined_at timestamptz not null default now(),
  primary key (team_id, user_id)
);

-- The primary key already serves "members of this team". This serves "my teams".
create index team_members_user_id_idx on public.team_members (user_id);

alter table public.team_members enable row level security;
create policy "users see their own memberships" on public.team_members
  for select to authenticated using (user_id = (select auth.uid()));

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index projects_team_id_idx on public.projects (team_id);

-- Unique among live projects only, so a deleted name can be reused.
create unique index projects_team_name_live_idx
  on public.projects (team_id, name) where deleted_at is null;

alter table public.projects enable row level security;
create policy "members see live team projects" on public.projects
  for select to authenticated
  using (
    deleted_at is null
    and exists (
      select 1 from public.team_members m
      where m.team_id = projects.team_id and m.user_id = (select auth.uid())
    )
  );

-- updated_at changes on every update, without the app remembering to set it.
create function public.set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
create trigger projects_set_updated_at before update on public.projects
  for each row execute function public.set_updated_at();

-- Soft delete: checks the caller's role itself, because it runs with the owner's rights.
create function public.soft_delete_project(p_project_id uuid) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.projects p
     set deleted_at = now()
   where p.id = p_project_id
     and p.deleted_at is null
     and exists (
       select 1 from public.team_members m
       where m.team_id = p.team_id
         and m.user_id = (select auth.uid())
         and m.role in ('owner', 'admin')
     );
  if not found then
    raise exception 'project not found';
  end if;
end;
$$;

revoke execute on function public.soft_delete_project from public, anon;
grant execute on function public.soft_delete_project to authenticated;
```

## Trade-offs

| Decision | Option | Cost |
|---|---|---|
| IDs | `bigint` identity | Guessable, reveals counts; smallest and fastest |
| | UUID v4 | 16 bytes, scattered inserts; unguessable, safe in URLs |
| | UUID v7 | 16 bytes, reveals creation time; ordered inserts |
| Related data | Normalized, joined | A join per read; always consistent |
| | Denormalized copy | Faster reads; you own keeping it in sync |
| Deleting | Real delete | Gone for good; simplest and honest |
| | Soft delete | Every query, policy and unique rule must know about it |

## Numbers to remember

- `integer` tops out at about 2.1 billion; `bigint` at about 9.2 quintillion. Use `bigint` for identity columns: running out of `integer` on a busy table means an emergency migration.
- A `bigint` is 8 bytes and a `uuid` is 16. That difference repeats in every index and every foreign key that holds the ID.
- A version 4 UUID has 122 random bits: guessing one is not a realistic attack.

## Where it bites a vibe-coded app

You ask for teams. The AI stores members as an array on the team:

```sql
create table public.teams_bad (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  member_ids uuid[] not null default '{}'
);
```

It works in the demo. Then:

- A foreign key can't point from inside an array, so deleting a user leaves their ID behind in every team, forever.
- Two invitations accepted at the same moment can overwrite each other, because the app reads the array, adds an ID and writes it back ([Transactions and isolation](./08-transactions-and-isolation.md)), and the Supabase client can only write a whole new value.
- There's nowhere to put a role, so "admins can delete projects" becomes a second array to keep in sync.

The fix is the `team_members` join table in the migration above. Its primary key on `(team_id, user_id)` makes duplicate memberships impossible, deleting a user removes their memberships, joining is a single insert that can't overwrite anyone else's, and roles live on the membership. [Indexes](./07-indexes.md) explains why it needs the second index.

## Tell your AI

```text
Review this app's database schema (the migrations folder, or the live schema if there are no migrations) and give me:
1. A list of tables with their primary key type, every foreign key and its on-delete rule. Flag any relationship stored as an array, a comma-separated string, or an ID inside JSON instead of a foreign key.
2. Every fact stored in more than one place, and how each copy stays in sync.
3. Every column holding a time: flag any `timestamp` without time zone, and any table without created_at.
4. IDs that appear in URLs: are any of them counting integers?
5. If any table has soft deletes: does every RLS policy exclude deleted rows, how is the soft delete performed under RLS, and do unique constraints ignore deleted rows?
6. Any on delete cascade that could delete records we must keep (invoices, payments, audit logs).
Propose migrations, but don't apply anything yet.
```

## Check your code

- [ ] Every relationship is a foreign key with a deliberate `on delete` rule.
- [ ] Many-to-many relationships use a join table with a composite primary key.
- [ ] Every table has `created_at timestamptz`; nothing uses `timestamp` without time zone.
- [ ] Identity columns are `bigint`; IDs in public URLs are UUIDs.
- [ ] Prices and other historical values are stored on the record that used them.
- [ ] Soft-deleted rows are hidden by RLS, unique rules ignore them, and real deletion is available for privacy requests.

## Check yourself

1. Why does the price belong on `order_items` even though the product table already has one?
2. Your order IDs are 1001, 1002, 1003. What does that reveal, and does switching to UUIDs fix access control?
3. You add `deleted_at` to projects and filter it out on the projects page. What's still wrong?

**Answers**

1. It records what the customer actually paid at the time. The product's price will change, and old orders must keep the price they were charged.
2. How many orders you have, how fast they grow, and that `/orders/1002` is worth trying. UUIDs fix the guessing and the counting, not access: someone with the link still needs to be stopped by RLS.
3. The API and other queries still return deleted projects because RLS doesn't hide them, a deleted name can't be reused unless the unique rule ignores deleted rows, and nothing truly erases data when a user asks.

## Go deeper

- [Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html) (PostgreSQL): primary keys, foreign keys, unique and check constraints, with the `on delete` options.
- [Tables and data](https://supabase.com/docs/guides/database/tables) (Supabase): creating tables, keys and relationships on Supabase.
- [Don't Do This](https://wiki.postgresql.org/wiki/Don%27t_Do_This) (PostgreSQL wiki): the common schema mistakes, including `timestamp` without time zone and `serial`.
