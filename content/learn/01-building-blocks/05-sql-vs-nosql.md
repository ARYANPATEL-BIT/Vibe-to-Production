---
title: "SQL vs NoSQL"
description: "Relational, document, key-value and other kinds of database, what each is good at, and why Postgres is the right default for most apps."
level: foundation
---

## What it is

A **database** keeps your data safe across restarts and finds pieces of it quickly. **Relational** databases (Postgres, MySQL, SQLite) store data in **tables**: rows with fixed columns, linked to each other by IDs. You ask questions in **SQL** (Structured Query Language). **NoSQL** means everything else. **Document** databases (MongoDB, Firestore) store JSON-like documents that can nest. **Key-value** stores (Redis, DynamoDB) save a value under a key and fetch it by that key very fast. Think of a spreadsheet with linked tabs, a filing cabinet of folders, and a coat check.

## Why it matters

Most app data is relational: users belong to teams, teams own projects, projects have tasks, orders have items. A database that understands those links can enforce them for you: no task for a deleted project, no order for a user who doesn't exist. Choosing one that doesn't moves that work into your code, where it's easy to get wrong.

The choice is also hard to undo. Moving a live app to a different kind of database means rewriting every query and every access rule, and migrating data while users keep writing it.

## How it works

The same posts and comments, stored two ways:

```text
  Relational (Postgres)                     Document (Firestore, MongoDB)

  profiles                                  posts/p1
  id | name                                 {
  1  | Asha                                   title: "Hello",
  2  | Ben                                    author: { id: 1, name: "Asha" },   <- a copy
                                              comments: [
  posts                                         { by: { id: 2, name: "Ben" },   <- a copy
  id | author_id | title                          text: "Nice" }
  p1 | 1         | Hello                      ]
                                            }
  comments
  id | post_id | author_id | text
  c1 | p1      | 2         | Nice

  Each name is stored once.                 One read returns everything.
  A query joins the tables.                 Names are copied wherever they're shown.
```

**Relational databases** enforce a **schema**: each column has a type, and **constraints** (rules the database checks on every write) say which values are allowed, which must be unique, and which must point at a real row in another table. A **join** combines tables in one query. **Transactions** change many rows in many tables as one all-or-nothing step ([Transactions and isolation](./08-transactions-and-isolation.md)). Postgres also stores JSON in `jsonb` columns, with indexes, so you can keep loosely structured data, like settings or third-party payloads, next to strict tables.

**Document databases** keep everything about one thing in one document. Reading a whole document is one fast lookup, and the shape can differ from one document to the next. They're designed around that single read, so joins are limited or absent: Firestore's Standard edition has none, while MongoDB's `$lookup` and Firestore's newer Enterprise pipeline queries can join, but data models are usually built to avoid needing them. The usual result is copying data into every document that shows it, and keeping the copies in sync yourself. Firestore's strengths are real: live listeners, offline sync on phones, and no server to run.

**Key-value stores** do one thing extremely well. Redis keeps data in memory, which makes it a good fit for caches, sessions, rate-limit counters and job queues, sitting next to your main database. DynamoDB scales to huge traffic, as long as you design the table around the exact questions you'll ask, up front.

**Others:** search engines (Elasticsearch, Typesense) for typo-tolerant search; vector databases for AI embeddings; time-series databases for metrics; graph databases for deeply connected data.

**Why Postgres is the default.** It covers relational data, JSON documents, full-text search, vectors (the `pgvector` extension) and maps (PostGIS) in one database, with strict constraints and transactions. It's open source, every hosting provider runs it, and managed versions like Supabase and Neon have free tiers. One well-indexed Postgres server handles far more traffic than most apps will ever see. Add Redis or a search engine *beside* it when you have a specific need, not instead of it.

## Trade-offs

| | Relational (Postgres) | Document (MongoDB, Firestore) | Key-value (Redis, DynamoDB) |
|---|---|---|---|
| Shape | Fixed columns, linked tables | Nested documents, flexible | One value per key |
| Relationships | Foreign keys and joins | Copies, or limited joins | None |
| Rules enforced by the database | Types, unique, foreign keys, checks | Few or optional | Almost none |
| Multi-record changes | Transactions | Supported, with limits | Very limited |
| Best at | Most app data | Self-contained records, mobile offline sync | Caches, sessions, counters, huge simple workloads |
| Typical mistake | Missing indexes | Stale copies of shared data | Using it as the main database |

## Numbers to remember

- A Firestore document can be at most 1 MiB; a MongoDB document, 16 MiB. Lists that keep growing, like comments, belong in their own collection.
- A single Postgres value can be up to 1 GB, and a table can have up to 1,600 columns. You'll hit design problems long before either.
- Redis answers from memory, so most of a request's time is the network trip to it ([Latency and bandwidth](../00-foundations/08-latency-and-bandwidth.md)).

## Where it bites a vibe-coded app

You build a community app on Firestore. Without joins, the AI copies the author's name and photo into every post:

```ts
// Firebase Web SDK 13, modular API: the author's details are copied into each post.
await addDoc(collection(db, "posts"), {
  title,
  authorId: user.uid,
  authorName: profile.name,       // a copy
  authorPhoto: profile.photoUrl,  // another copy
  createdAt: serverTimestamp(),
});
```

A user changes their name. Every old post and comment still shows the old one. The AI's fix is a loop that rewrites every document the user ever created: thousands of billed writes, and anything that fails halfway leaves some posts updated and some not. And because the browser writes `authorName`, anyone can post under any name unless your Security Rules check it against the author's profile.

The relational version stores the name once and joins it when reading (`@supabase/supabase-js` 2.x):

```sql
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  photo_url text
);

create table public.posts (
  id bigint generated always as identity primary key,
  author_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  created_at timestamptz not null default now()
);

create index posts_author_id_idx on public.posts (author_id);
```

```ts
const { data: posts } = await supabase
  .from("posts")
  .select("id, title, created_at, author:profiles(name, photo_url)")
  .order("created_at", { ascending: false })
  .limit(20);
```

A rename is one update to one row. The same trap exists in Postgres if the AI puts everything into one `jsonb` column "for flexibility": you lose types, constraints and foreign keys, and you're back to copies.

## Tell your AI

```text
Before we add any more data to this app, describe our data model:
1. Which database(s) does the app use, and for what?
2. List every kind of record (users, teams, posts, orders...) and how they relate: one-to-many, many-to-many.
3. Find every place the same fact is stored in more than one record (names, emails, prices, counts copied into other documents or JSON columns). For each, how does the copy stay in sync, and what shows if it doesn't?
4. Find any jsonb or JSON field holding data we filter, sort, join on or need to validate. Should it be real columns?
5. If we're not on Postgres, tell me honestly which of our features would be simpler with it, and which would be harder.
Don't change any code yet.
```

## Check your code

- [ ] Each fact (a name, a price, an email) is stored in one place, or you know exactly how its copies are kept in sync.
- [ ] Relationships between records are foreign keys, not IDs typed into text fields.
- [ ] JSON columns hold only data you don't filter, sort or join on.
- [ ] Data the browser writes, including copies, is checked by RLS or Security Rules.
- [ ] Redis, a search engine or another store sits beside your main database for a stated reason, not as a second source of truth.

## Check yourself

1. Your app has teams, members, projects and invoices. Relational or document database, and why?
2. What goes wrong when a user's name is copied into every comment they write?
3. When does Redis belong in an early app?

**Answers**

1. Relational. The data is a web of links between records, and a relational database enforces those links and joins them in one query.
2. A rename leaves old copies showing the old name, fixing them means rewriting every comment, and if the browser writes the copy, users can put any name they like on it.
3. Beside your main database, for something it's built for: caching slow results, rate-limit counters, sessions or job queues. Not as the place your real data lives.

## Go deeper

- [PostgreSQL tutorial](https://www.postgresql.org/docs/current/tutorial.html) (PostgreSQL): tables, queries and joins from the start.
- [JSON types](https://www.postgresql.org/docs/current/datatype-json.html) (PostgreSQL): `json` vs `jsonb`, and how to index documents inside Postgres.
- [Data modeling](https://www.mongodb.com/docs/manual/data-modeling/) (MongoDB): when to embed data in a document and when to reference it, from the document side.
