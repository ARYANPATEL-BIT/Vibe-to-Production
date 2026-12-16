---
title: "Multi-tenancy"
description: "Serving many customer organizations from one app: shared tables with a tenant column versus a schema or database per tenant, isolating tenants through a membership table instead of a tenant ID the client sends, the tenant column in unique constraints, indexes, cache keys and background jobs, noisy neighbours, and tenant claims in JWTs that go stale."
level: builder
---

## What it is

A **tenant** is one customer organization in your app: a company, a team, a school. **Multi-tenancy** means one copy of your app and database serves all of them, and **tenant isolation** means each sees only its own data, however the request was made. Tenants are flats in one building: shared walls and plumbing, a separate key for every front door.

## Why it matters

In a business app, one user reading another user's note is a bug. One company reading another company's invoices is the end of a deal, and often a reportable breach of their customers' data. Larger customers will ask how you isolate tenants before they sign. And sharing goes beyond data: one tenant's huge import can make the app slow for everyone else.

## How it works

**Three layouts.**

```text
  Shared tables (pool)       Schema per tenant              Database per tenant (silo)

  invoices                   acme.invoices  beta.invoices   [ Acme's DB ]  [ Beta's DB ]
  org_id | number            number         number
  -------+-------            ------         ------          own backups, region and keys;
  acme   | 1001              1001           1001            a project per customer
  beta   | 1001
                             one database, a copy of
                             every table per tenant

  isolated by RLS            isolated by schema             isolated by separate
  on org_id                  and search_path                databases and connections
```

Start with shared tables. The other two multiply every migration, backup and connection pool by the number of tenants. Move a tenant to its own database later, when a contract demands it.

**Isolation comes from membership, never from the request.** The tenant column says which org a row belongs to. Which orgs the *caller* belongs to comes from a membership table, read inside the database on every query. That's the team pattern from [Authorization models](./04-authorization-models.md), with orgs in place of teams: an `org_members` table, a `security definer` helper `private.my_org_ids()`, and policies like:

```sql
create policy "members read invoices" on public.invoices
  for select to authenticated using (org_id in (select private.my_org_ids()));
```

An org ID in a URL, a header or a request body is only a **selector**: "show me this one of my orgs." OWASP's multi-tenant cheat sheet says to "treat client-supplied tenant identifiers as selectors only".

**The tenant column goes into every rule.**

```sql
create table public.projects (
  id     uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs (id) on delete cascade,
  name   text not null,
  unique (org_id, id)  -- lets other tables point at "this project, in this org"
);

create table public.invoices (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs (id) on delete cascade,
  project_id  uuid not null,
  number      text not null,
  customer    text not null,
  total_cents bigint not null check (total_cents >= 0),
  created_at  timestamptz not null default now(),
  unique (org_id, number),  -- INV-1001 once per org, not once in the whole database
  foreign key (org_id, project_id) references public.projects (org_id, id)  -- never another org's project
);
create index invoices_org_id_created_at_idx on public.invoices (org_id, created_at desc);
```

All tested on Supabase's Postgres 17 image, with Alice in Acme and Bob in Beta:

- **Unique constraints.** With `unique (number)` instead, Beta's attempt to create `INV-1001` failed with a duplicate-key error. Postgres left the key out of the error because RLS was on, but the refusal itself told Beta that number exists somewhere. With `unique (org_id, number)`, both orgs have an `INV-1001`.
- **Foreign keys.** With a plain `project_id references projects (id)`, Bob attached a Beta invoice to Acme's project, and the database accepted it: foreign key checks ignore RLS. A random project ID was refused, so the same insert also told Bob which project IDs exist. The composite key refused both the same way.
- **Indexes** start with `org_id`, because nearly every query filters on it ([Indexes](../01-building-blocks/07-indexes.md)).

**Caches and background jobs.** RLS only protects queries that run as the user. A shared cache key needs the org ID in it, and membership checked before every read ([Caching](../01-building-blocks/09-caching.md)). A background job usually runs with the secret key, so the tenant must travel with the job, and the job must check again when it runs:

```ts
import { supabaseAdmin } from "@/lib/admin";

type ExportJob = { orgId: string; requestedBy: string };

// Runs later, with the secret key: no RLS. The job filters by tenant itself.
export async function runInvoiceExport(job: ExportJob) {
  const { data: member } = await supabaseAdmin
    .from("org_members")
    .select("role")
    .eq("org_id", job.orgId)
    .eq("user_id", job.requestedBy)
    .maybeSingle();
  if (!member) return; // removed from the org since they asked

  const { data: invoices } = await supabaseAdmin
    .from("invoices")
    .select("number, customer, total_cents")
    .eq("org_id", job.orgId); // the filter RLS would have added
  return invoices ?? [];
}
```

**Noisy neighbours.** One tenant's bulk import, report or AI usage slows or bills everyone. Key rate limits and quotas on the org as well as the user ([Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md)), run heavy work in queues with a per-tenant cap, and give your biggest tenants their own database only when the numbers say so.

**Tenant claims in the JWT.** Supabase's custom access token hook can add an `org_id` claim, so policies read `auth.jwt()` instead of a table. The hook runs "each time a new JWT is created", so the claim is only as fresh as the token: up to an hour on the default settings ([Sessions and tokens](./02-sessions-and-tokens.md)). In the test, Bob was removed from Acme. A policy reading the claim still showed him Acme's invoice; the membership policy showed nothing.

## Trade-offs

| Layout | Isolation | Cost to run | Good for |
|---|---|---|---|
| Shared tables + RLS | Only as good as your policies and every definer function | One schema, one migration | Almost every SaaS app |
| Schema per tenant | Separate tables, same database and roles | A migration per tenant; exposing schemas to the API gets awkward | A few large tenants with custom tables |
| Database per tenant | Strongest: separate data, backups, keys, regions | A project per tenant, plus deploy and monitoring tooling | Contracts that require it |

## Numbers to remember

- Claims added by the access token hook can be up to an hour old on Supabase's default token lifetime.
- Supabase gives a Postgres auth hook 2 seconds to run; keep it to one indexed lookup.
- Every unique constraint, composite foreign key and hot index starts with `org_id`.

## Where it bites a vibe-coded app

Invoice search is slow, so the AI writes a database function, makes it `security definer` to get past a permission error, and takes the org from the browser:

```sql
-- "Make invoice search fast": runs as its owner, so RLS is skipped, and trusts the org ID it's given.
create function public.search_invoices(p_org_id uuid, p_query text)
returns setof public.invoices
language sql stable security definer set search_path = ''
as $$
  select * from public.invoices
  where org_id = p_org_id and customer ilike '%' || p_query || '%'
  order by created_at desc limit 50;
$$;
```

On Supabase, functions you create are owned by `postgres`, which has `BYPASSRLS`. Bob, in Beta, called `search_invoices` with Acme's org ID. A direct `select` on Acme's invoices gave him 0 rows; the function gave him both:

```text
INV-1001|Globex|1250000
INV-1002|Initech|480000
```

The fix keeps the same signature, so it replaces the function, and runs as the caller so RLS decides:

```sql
-- Same signature, so this replaces it. security invoker: runs as the caller, so RLS applies.
-- p_org_id is now only a selector ("which of my orgs"); the policy decides what's allowed.
create or replace function public.search_invoices(p_org_id uuid, p_query text)
returns setof public.invoices
language sql stable security invoker set search_path = ''
as $$
  select * from public.invoices
  where org_id = p_org_id and customer ilike '%' || p_query || '%'
  order by created_at desc limit 50;
$$;
```

After it, Bob got 0 of Acme's invoices and his own Beta invoice; Alice got Acme's two and 0 of Beta's. Bob's insert into Acme hit the RLS policy, and signed-out callers got "permission denied". One trap: "fixing" it with a new one-argument `search_invoices(p_query)` creates a second function. The old one stayed callable and still returned Acme's invoice to Bob. Drop the old signature.

The same hole in TypeScript is a route that uses the secret key with `.eq("org_id", body.orgId)`: the secret key ignores RLS, and the filter is whatever the browser sent.

## Tell your AI

```text
Review tenant isolation in this app. Don't change any code yet.
1. List every table with tenant data and its tenant column. Flag any without RLS, or whose policies don't check membership through our org_members table (or equivalent).
2. Find every place a tenant ID comes from the request (URL, body, header, cookie) and show how it's checked against membership. A tenant ID used without that check is a finding.
3. List every security definer function and every use of the secret key (supabaseAdmin, service_role). For each, show where it filters by tenant and checks membership. Flag leftover overloads in pg_proc.
4. List unique constraints, foreign keys and indexes on tenant tables that don't include the tenant column.
5. List cache keys and background jobs that handle tenant data: does each include the tenant ID and recheck membership when it runs?
6. Do any policies read a tenant or role from auth.jwt()? Say how stale that claim can be.
7. Write a SQL test: two orgs, one user in each, every cross-tenant read, write, RPC call and foreign key, inside a transaction that rolls back.
```

## Check your code

- [ ] Every tenant table has RLS, with membership read from a table, not from the request.
- [ ] Every `security definer` function filters by membership itself, or is `security invoker`.
- [ ] Secret-key code (jobs, webhooks, admin) filters by tenant on every query and rechecks membership.
- [ ] Unique constraints and foreign keys include the tenant column.
- [ ] Cache keys include the tenant ID; access is checked before the cache.
- [ ] A cross-tenant SQL test runs before every launch, including calls to your RPC functions.

## Check yourself

1. Your API takes `orgId` in the request body. Is that a security hole?
2. Why should `unique (number)` on invoices be `unique (org_id, number)`, apart from letting two orgs use the same number?
3. You remove someone from an org, and your policies read `org_id` from the JWT. What happens?

**Answers**

1. Not by itself. It's fine as a selector, as long as the database checks membership for that org on every query. It's a hole the moment the code trusts it, as in a definer function or a secret-key query.
2. A global unique constraint refuses the second org's insert, and that refusal tells them the value exists in another tenant.
3. They keep access until their token is refreshed: up to an hour by default. Read membership from a table, or check `getUser()` and the membership table before sensitive actions.

## Go deeper

- [Multi Tenant Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html) (OWASP): tenant IDs as selectors, tenant-scoped caches and jobs, noisy neighbours.
- [Row Security Policies](https://www.postgresql.org/docs/17/ddl-rowsecurity.html) (PostgreSQL 17): who bypasses RLS (superusers, `BYPASSRLS` roles, table owners) and `FORCE ROW LEVEL SECURITY`.
- [Custom Access Token Hook](https://supabase.com/docs/guides/auth/auth-hooks/custom-access-token-hook) (Supabase): adding claims to the JWT, and when the hook runs.
