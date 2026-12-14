---
title: "Authorization models"
description: "Ownership checks, roles (RBAC), attributes (ABAC) and relationships (ReBAC), deny by default, IDOR, admin features and audit logs, and team-based Row Level Security with security definer helper functions, tested with two accounts."
level: builder
---

## What it is

**Authorization** decides whether this user may do this action to this record. Signing in only answers who they are ([Data access](../../ship/03-data-access.md) covers the difference and the basics of Row Level Security). There are four common ways to write the rule:

- **Ownership**: you may touch rows whose `user_id` is yours.
- **Roles (RBAC)**: admins may delete, members may edit.
- **Attributes (ABAC)**: rules about the record, the user or the moment, such as "invoices in `draft` status, on the Pro plan".
- **Relationships (ReBAC)**: you may see a project because you're in the team that owns it, or because it was shared with you.

Underneath all four sits **deny by default**: no rule saying yes means no.

## Why it matters

Broken authorization is the most common serious flaw in AI-built apps, and teams make it harder. Once data belongs to a team rather than a person, "is this mine?" becomes "am I in the team that owns this, and is my role allowed to do this?" Every route, action, policy and AI tool has to answer that the same way. One that answers "are you signed in?" instead is an **IDOR** (insecure direct object reference): change the ID in the URL and read someone else's data.

## How it works

A team-based schema with Row Level Security, tested on Supabase's Postgres 17 image. Tables first:

```sql
-- Team-based access: lesson 04 schema.
create schema if not exists private;  -- not exposed through the Data API

create table public.teams (
  id   uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 100)
);

create table public.team_members (
  team_id uuid not null references public.teams (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role    text not null check (role in ('member', 'admin')),
  primary key (team_id, user_id)
);
create index team_members_user_id_idx on public.team_members (user_id);

create table public.projects (
  id         uuid primary key default gen_random_uuid(),
  team_id    uuid not null references public.teams (id) on delete cascade,
  name       text not null check (char_length(name) between 1 and 200),
  created_by uuid not null default auth.uid() references auth.users (id),
  created_at timestamptz not null default now()
);
create index projects_team_id_idx on public.projects (team_id);
```

**Helper functions.** Policies need to ask "which teams am I in?", which means reading `team_members`, whose own policy asks the same question. Written as ordinary functions, that loops: in the test it failed with "stack depth limit exceeded". `security definer` runs the function as its owner, so it reads the table without re-entering the policy. It's also powerful, so pin `search_path` to empty (no look-alike tables), put it in a schema the Data API doesn't expose, and revoke `execute` from everyone who doesn't need it:

```sql
-- Helpers: which teams am I in, and which do I administer?
-- security definer so they can read team_members without its own policies looping back;
-- empty search_path so nobody can slip in a look-alike table.
create function private.my_team_ids() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select team_id from public.team_members where user_id = (select auth.uid());
$$;

create function private.my_admin_team_ids() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select team_id from public.team_members where user_id = (select auth.uid()) and role = 'admin';
$$;

revoke execute on function private.my_team_ids(), private.my_admin_team_ids() from public, anon;
grant usage on schema private to authenticated;
grant execute on function private.my_team_ids(), private.my_admin_team_ids() to authenticated;
```

**Policies.** Each calls a helper inside `(select ...)`, so Postgres runs it once per query, not once per row:

```sql
alter table public.teams        enable row level security;
alter table public.team_members enable row level security;
alter table public.projects     enable row level security;

-- Teams: members see their teams; admins rename them. Creating a team goes through a function (below).
create policy "members read their teams" on public.teams
  for select to authenticated using (id in (select private.my_team_ids()));
create policy "admins rename their teams" on public.teams
  for update to authenticated
  using (id in (select private.my_admin_team_ids()))
  with check (id in (select private.my_admin_team_ids()));

-- Members: everyone in a team sees who else is in it; only admins add, change or remove people.
create policy "members read teammates" on public.team_members
  for select to authenticated using (team_id in (select private.my_team_ids()));
create policy "admins add members" on public.team_members
  for insert to authenticated with check (team_id in (select private.my_admin_team_ids()));
create policy "admins change members" on public.team_members
  for update to authenticated
  using (team_id in (select private.my_admin_team_ids()))
  with check (team_id in (select private.my_admin_team_ids()));
create policy "admins remove members" on public.team_members
  for delete to authenticated using (team_id in (select private.my_admin_team_ids()));

-- Projects: members read, create and edit; only admins delete.
create policy "members read projects" on public.projects
  for select to authenticated using (team_id in (select private.my_team_ids()));
create policy "members create projects" on public.projects
  for insert to authenticated
  with check (team_id in (select private.my_team_ids()) and created_by = (select auth.uid()));
create policy "members edit projects" on public.projects
  for update to authenticated
  using (team_id in (select private.my_team_ids()))
  with check (team_id in (select private.my_team_ids()));  -- can't move a project to someone else's team
create policy "admins delete projects" on public.projects
  for delete to authenticated using (team_id in (select private.my_admin_team_ids()));
```

**`using` and `with check` on updates.** `using` picks which rows you may change; `with check` what they may look like afterwards. Leave `with check` out and Postgres reuses `using` for the new row, so an owner-only `using` already stops a row moving to another owner: that's what happened in the test. The hole is a `with check` looser than `using`: `with check (true)`, or a second permissive policy with a loose check, since permissive policies are combined with OR. In the test, `with check (true)` on a table everyone could read let a user hand their row to someone else.

**Grants.** On many Supabase projects, a new table in `public` starts with every privilege granted to `anon` and `authenticated`, including `TRUNCATE`. Supabase's docs say the defaults depend on when the project was created and on its Data API settings, and that the platform default is changing so that new tables grant nothing until you say so. Either way, `TRUNCATE` ignores Row Level Security: "operations that apply to the whole table, such as TRUNCATE" aren't subject to it (Postgres docs). In the test, with the old defaults, a team admin's `truncate public.projects` wiped every team's projects. So take everything away and grant per action and per column, whichever defaults your project has:

```sql
-- Grants: nothing for anon; only the actions each table needs for authenticated (no TRUNCATE).
revoke all on public.teams, public.team_members, public.projects from anon, authenticated;
grant select, update on public.teams to authenticated;
grant select, insert, update, delete on public.team_members to authenticated;
grant select, insert, delete on public.projects to authenticated;
grant update (name) on public.projects to authenticated;  -- team_id stays put, created_by can't be rewritten

-- Creating a team and becoming its first admin, in one step.
create function public.create_team(p_name text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare new_id uuid;
begin
  if (select auth.uid()) is null then raise exception 'not signed in'; end if;
  insert into public.teams (name) values (p_name) returning id into new_id;
  insert into public.team_members (team_id, user_id, role) values (new_id, (select auth.uid()), 'admin');
  return new_id;
end;
$$;
revoke execute on function public.create_team(text) from public, anon;
grant execute on function public.create_team(text) to authenticated;
```

**Admin features and audit logs.** A team role lives in `team_members`, which only that team's admins can change. A staff "super admin" belongs in its own table with no write policies at all, never a column users can update. Admin actions also need a record of who did what, which users can't edit:

```sql
-- Audit log: who did what to a project. In the private schema, so the Data API can't reach it;
-- the trigger writes it, nobody edits it.
create table private.audit_log (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  actor      uuid,
  action     text not null,
  table_name text not null,
  row_id     uuid,
  old_row    jsonb,
  new_row    jsonb
);

create function private.log_project_change() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  insert into private.audit_log (actor, action, table_name, row_id, old_row, new_row)
  values ((select auth.uid()), tg_op, tg_table_name, coalesce(new.id, old.id),
          case when tg_op <> 'INSERT' then to_jsonb(old) end,
          case when tg_op <> 'DELETE' then to_jsonb(new) end);
  return coalesce(new, old);
end;
$$;
revoke execute on function private.log_project_change() from public, anon, authenticated;

create trigger projects_audit after insert or update or delete on public.projects
  for each row execute function private.log_project_change();
```

**The two-account test, in SQL.** Alice is an admin of Acme, Bob a member of Beta, and Carol a member of Acme. All 32 checks passed. In both directions, every cross-team read, edit, delete, insert, rename, join, project move, forged `created_by`, self-promotion, audit-log read and `TRUNCATE` was refused or touched zero rows. Carol could edit Acme's project but not delete it, promote herself or add people. Signed-out callers got "permission denied" for everything. Three broken versions each failed it: an extra "users can join teams" policy (Bob joined Acme as admin), helpers without `security definer` (the loop), and Supabase's default grants left in place (`TRUNCATE`).

## Trade-offs

| Model | Good for | Costs |
|---|---|---|
| Ownership | Personal data: notes, settings | Breaks the moment anything is shared |
| Roles (RBAC) | A handful of fixed jobs: admin, member, viewer | Roles multiply; "editor except for billing" turns into a new role |
| Attributes (ABAC) | Plans, statuses, regions, time windows | Rules spread out and get harder to test |
| Relationships (ReBAC) | Teams, folders, sharing with individuals | Needs membership tables and careful indexes |

OWASP's authorization cheat sheet says ABAC and ReBAC "should typically be preferred" over RBAC for applications. In practice, most SaaS apps end up with team membership (relationships) plus a role column (RBAC).

## Numbers to remember

Measured on Supabase's Postgres 17 image:

- 100,000 projects across 1,000 teams: `team_id in (select private.my_team_ids())` took 5.8 ms; a per-row `private.is_member(team_id)` took 479 ms.
- 1 million rows, owner policy, no index: `auth.uid() = user_id` took 361 ms; `(select auth.uid()) = user_id` took 35 ms. With an index on `user_id`, both took under 0.1 ms.
- Supabase's advice matches: wrap functions in `select`, index every column your policies filter on, and always name the role with `to`.

## Where it bites a vibe-coded app

```ts
import { supabaseAdmin } from "@/lib/admin";
import { getUserId } from "@/lib/supabase/server";

// GET /api/invoices/1041 -- signed in? Then here's invoice 1041, whoever owns it.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });

  const { id } = await params;
  const { data } = await supabaseAdmin.from("invoices").select("*").eq("id", id).single();
  return Response.json(data);
}
```

The IDs count up, so `1040`, `1039` and the rest are a loop away, and the admin client means no policy stands in the way. Switching to random UUIDs doesn't fix it: OWASP is clear that access control "is crucial even with these identifiers", because IDs leak through links, logs and shared screenshots. The fix: the user's own session, team-based policies on `invoices` like the ones on `projects`, and the same answer for "not yours" and "doesn't exist".

```ts
import { z } from "zod";
import { createClient, getUserId } from "@/lib/supabase/server";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });

  const id = z.uuid().safeParse((await params).id);
  if (!id.success) return new Response("Not found", { status: 404 });

  const supabase = await createClient(); // the user's session: RLS checks team membership
  const { data, error } = await supabase
    .from("invoices")
    .select("id, number, total, status, created_at")
    .eq("id", id.data)
    .maybeSingle();

  if (error) return new Response("Something went wrong", { status: 500 });
  // Someone else's invoice and a missing one look the same: 404, no hint that it exists.
  if (!data) return new Response("Not found", { status: 404 });
  return Response.json(data, { headers: { "Cache-Control": "private, no-store" } });
}
```

## Tell your AI

```text
Review authorization in this app. Don't change any code yet.
1. For every table: is RLS on, which policies exist for select, insert, update and delete, and what does each check? Flag using (true), with check (true), update policies whose with check is looser than using, and permissive policies that widen each other.
2. For every table, list the privileges anon and authenticated hold (information_schema.role_table_grants). Flag TRUNCATE, and UPDATE on columns users mustn't change (owner, team, role, plan).
3. For every security definer function: its schema, its search_path, and who can execute it.
4. For every route, action and AI tool that takes an ID: show the ownership or membership check, and whether it uses the secret key.
5. Write a SQL script for the two-account test: two users in different teams, one admin and one member, trying every cross-team read and write, inside a transaction that rolls back.
```

## Check your code

- [ ] Every table has RLS on and one policy per action; anything without a policy is denied.
- [ ] Every update policy's `with check` is at least as strict as its `using`.
- [ ] `anon` and `authenticated` hold only the privileges your policies cover: no `TRUNCATE`.
- [ ] Helper functions are `security definer` with `search_path = ''`, sit outside exposed schemas, and have `execute` revoked from `anon`.
- [ ] Routes that take an ID use the user's session and return 404 for other people's records.
- [ ] Roles are changed only by admins, and admin actions land in an audit log users can't edit.

## Check yourself

1. Your invoice IDs are random UUIDs. Do you still need an ownership check?
2. Why does a policy on `team_members` that reads `team_members` need a `security definer` helper?
3. An update policy has `using (owner = me)` and no `with check`. Can a user hand their row to someone else?

**Answers**

1. Yes. Random IDs make guessing harder, but they leak through links, logs and screenshots. The check is what stops access.
2. Without it, the policy's own query on `team_members` triggers the same policy again, and Postgres loops until it runs out of stack. A definer function reads the table as its owner, outside the policy.
3. No. Postgres reuses `using` as the check for the new row, so changing the owner fails. It becomes possible when `with check` is looser, like `with check (true)`, or another permissive update policy allows it.

## Go deeper

- [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security) (Supabase): policies, security definer helpers, and performance advice.
- [Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) (OWASP): deny by default, least privilege, and RBAC versus ABAC and ReBAC.
- [CREATE POLICY](https://www.postgresql.org/docs/17/sql-createpolicy.html) (PostgreSQL 17): how `using`, `with check` and permissive policies combine.
