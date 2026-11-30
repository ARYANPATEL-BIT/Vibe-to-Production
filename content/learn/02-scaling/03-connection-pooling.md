---
title: "Connection pooling"
description: "Why Postgres connections are expensive, what a pooler does, session versus transaction mode, what breaks in transaction mode, and which connection string serverless code should use."
level: builder
---

## What it is

A **database connection** is a logged-in, open line between your app and Postgres. Postgres runs a separate process for each one, so it allows only a limited number at once. A **connection pooler** (Supavisor or PgBouncer) sits in between: it keeps a few real connections to Postgres and shares them among many app connections. It's a restaurant host with fifteen tables and a queue of guests: each party gets a table while it eats, then the table goes to the next party.

## Why it matters

Postgres's default limit is typically 100 connections. A Supabase project on the Free plan allows 60. A long-running server opens a handful and reuses them. Serverless code is different: every copy of your function opens its own, and a traffic spike starts hundreds of copies ([Vertical and horizontal scaling](./02-vertical-and-horizontal-scaling.md)). Past the limit, Postgres refuses new connections with `remaining connection slots are reserved for roles with the SUPERUSER attribute` or `sorry, too many clients already`, and every page that needs data fails.

## How it works

```text
  Without a pooler                         With a pooler in transaction mode

  200 function copies                      200 function copies
   |  |  |  |  ... 200 connections          |  |  |  |  ... 200 connections
   v  v  v  v                               v  v  v  v
  Postgres (limit 60): refuses 140         pooler --- 15 shared connections ---> Postgres
```

A pooler has two main modes:

- **Session mode**: an app connection gets its own Postgres connection until it disconnects. Everything works as if the pooler weren't there, but it saves little for serverless, where copies hold connections while idle.
- **Transaction mode**: an app connection borrows a Postgres connection for one transaction, or one statement outside a transaction, and hands it back at the end. Two hundred function copies can share fifteen connections, because most of the time they aren't running a query. **This is the mode serverless code needs.**

**What breaks in transaction mode.** Anything that expects the *same* Postgres connection across transactions. Your next statement may land on a different connection, and someone else's may land on yours. Run through PgBouncer 1.26.1 with two shared connections, here's what each feature did:

| Feature | What happened in transaction mode | Use instead |
|---|---|---|
| Session `SET` | Lost for the client that set it, and **leaked** to another client on that connection | `set_config(name, value, true)` or `SET LOCAL` inside a transaction |
| Session advisory lock, `pg_advisory_lock` | Three different clients all "got" the same lock | `pg_advisory_xact_lock` inside a transaction |
| `LISTEN` | The notification arrived at a different client | A direct or session-mode connection, or Supabase Realtime |
| Temporary table | `relation "t" does not exist` on the next statement | Create, use and drop it inside one transaction |
| SQL `PREPARE` / `EXECUTE` | `prepared statement "s" does not exist` | Ordinary parameterized queries |

PgBouncer's docs add `WITH HOLD` cursors and `LOAD` to the list, and Supabase's add query **pipelining**: sending several queries before the first answer comes back.

The leak is the dangerous part. If your app does `SET app.tenant_id = '...'` to drive row-level security, the next user's queries on that connection run with the previous user's tenant. With the third argument `true`, `set_config` lasts only until the transaction ends, so nothing carries over.

**Prepared statements.** Most drivers also prepare statements at the protocol level, below SQL. Whether that works depends on the pooler:

- **PgBouncer** has supported them in transaction mode since 1.21, and turns this on by default since 1.24 (`max_prepared_statements = 200`). Set to 0, the test above failed with `prepared statement "get_one" does not exist`.
- **Supabase's shared pooler** (Supavisor) doesn't support them in transaction mode. Turn them off in the driver: `prepare: false` for postgres.js and Drizzle, `pgbouncer=true` on the connection string for Prisma.
- **Supabase's dedicated pooler** (PgBouncer, on paid plans) supports them.

## Trade-offs

| Supabase connection | Address | Use for |
|---|---|---|
| Direct | `db.<ref>.supabase.co:5432`, IPv6 unless you buy the IPv4 add-on | Long-running servers, migrations, `pg_dump` |
| Shared pooler, session mode | `aws-<n>-<region>.pooler.supabase.com:5432`, user `postgres.<ref>` | Long-running servers on IPv4-only networks |
| Shared pooler, transaction mode | Same host, port **6543**, user `postgres.<ref>` | Serverless and edge functions |
| Dedicated pooler (paid plans) | `db.<ref>.supabase.co:6543` | Transaction mode with prepared statements |
| Supabase client (`supabase-js`) | Your project URL, over HTTP | Most app code; it doesn't hold Postgres connections at all |

## Numbers to remember

- Postgres's default `max_connections` is typically 100. Supabase allows 60 direct connections on Nano and Micro, 90 on Small.
- Supabase's pooler accepts 200 app connections on Nano and Micro, 400 on Small, sharing a default pool of 15 per database user.
- Port 5432 is direct or session mode; 6543 is transaction mode.

## Where it bites a vibe-coded app

You add Drizzle for type-safe queries. The AI copies the direct connection string from the dashboard and uses the driver's defaults:

```ts
// db.ts: direct connection, default pool of 10, prepared statements on.
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const client = postgres(process.env.DATABASE_URL!); // postgresql://postgres:...@db.<ref>.supabase.co:5432/postgres
export const db = drizzle({ client });
```

On Vercel, each function copy can open up to 10 connections. A launch-day spike passes 60, and the app fails while the database itself is barely busy. Postgres refuses new connections with `remaining connection slots are reserved for roles with the SUPERUSER attribute`, or, once every slot including the reserved ones is taken, `sorry, too many clients already`.

The fix, following Supabase's guidance for serverless (drizzle-orm 0.45, postgres.js 3.x and later). Use the transaction-mode pooler string, one connection per copy, prepared statements off, and encryption required:

```ts
// db.ts. DATABASE_URL = postgresql://postgres.<ref>:<password>@aws-<n>-<region>.pooler.supabase.com:6543/postgres
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const client = postgres(process.env.DATABASE_URL!, {
  max: 1,           // one connection per function copy; the pooler does the sharing
  prepare: false,   // the shared pooler doesn't support prepared statements in transaction mode
  ssl: "require",   // refuse to connect without encryption
});
export const db = drizzle({ client });
```

Two gaps remain. In a test through PgBouncer with prepared statements off, postgres.js 4.2 left at its default failed inside a transaction with `prepared statement "..." does not exist`; with `prepare: false` it worked. Supabase also warns that postgres.js pipelines queries by default, which transaction mode doesn't support, and that it has no working switch to turn this off. node-postgres (`pg` 8.x) sends one query at a time unless you enable its `pipeline` option. Whichever driver you use, test it against the pooler with several requests at once before launch.

## Tell your AI

```text
Find every place this app connects to Postgres directly (Prisma, Drizzle, postgres.js, pg, Kysely, raw connection strings in env files or config). For each, tell me:
1. Which connection string it uses: direct (port 5432 on db.<ref>.supabase.co), session pooler (5432 on pooler.supabase.com) or transaction pooler (6543). Is the code serverless?
2. The driver's pool size per instance, and whether prepared statements and pipelining are on.
3. Any use of session state that breaks in transaction mode: SET without LOCAL, set_config with false, pg_advisory_lock, LISTEN, temporary tables, PREPARE, WITH HOLD cursors.
4. Whether anything sets a per-user or per-tenant value on the connection that could leak to another user.
Propose fixes: the transaction pooler for serverless, max 1, prepared statements off, ssl required, and transaction-scoped settings and locks. Keep migrations on the direct connection.
Don't change any code yet.
```

## Check your code

- [ ] Serverless code uses the transaction-mode pooler (port 6543), not the direct string.
- [ ] The driver's pool is 1 per function copy, with prepared statements off on Supabase's shared pooler.
- [ ] No session `SET`, session advisory lock, `LISTEN` or temporary table outlives a transaction.
- [ ] Per-user settings use `set_config(..., true)` inside a transaction.
- [ ] Migrations and `pg_dump` use the direct connection.
- [ ] You've tested the app against the pooler with concurrent requests.

## Check yourself

1. Why does serverless code need transaction mode rather than session mode?
2. Your app runs `SET app.user_id = '42'` before each query, through the transaction pooler. What can go wrong?
3. Does the `supabase-js` client need a pooler connection string?

**Answers**

1. In session mode each function copy keeps a Postgres connection the whole time it's alive, even when idle, so you hit the limit just as fast. Transaction mode hands connections back after each transaction.
2. The setting stays on the Postgres connection, not your client. Your next query may run on another connection without it, and another user's query may run on yours with `42`. Set it with `set_config('app.user_id', '42', true)` inside the same transaction as the query.
3. No. It talks to Supabase's API over HTTP, and Supabase manages the database connections behind it.

## Go deeper

- [Features](https://www.pgbouncer.org/features.html) (PgBouncer): the table of which SQL features work in each pooling mode.
- [Connect to your database](https://supabase.com/docs/guides/database/connecting-to-postgres) (Supabase): every connection string, which to use where, and transaction-mode limits.
- [Configuration](https://www.pgbouncer.org/config.html) (PgBouncer): `pool_mode`, `default_pool_size` and `max_prepared_statements`.
