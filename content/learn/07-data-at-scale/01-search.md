---
title: "Search"
description: "Why LIKE '%word%' reads every row, Postgres full-text search with tsvector, GIN indexes, ranking and websearch_to_tsquery, pg_trgm for typos and partial words, when a separate search engine is worth it and how to keep it in sync, and search that respects permissions."
level: builder
---

## What it is

**Search** finds the rows that match what someone typed, best matches first. **Full-text search** splits text into words, reduces each to its root, so "refunds" matches "refund", and looks the roots up in an index, like the index at the back of a book. **Trigram search** splits text into three-letter pieces ("vol", "olc", "lca"), so it can match part of a word or a word with a typo. Postgres does both. A **search engine**, such as Typesense, Meilisearch or Elasticsearch, is a separate server built only for search.

## Why it matters

The first version of search is usually `ilike '%word%'`. It works on test data and slows down with every row you add, because an ordinary index can't help: a B-tree is sorted by the start of each value ([Indexes](../01-building-blocks/07-indexes.md)), and `%word%` can match anywhere. Every search reads the whole table, and searches that find nothing, like typos, are the slowest of all.

Search is also a way to read data. A search function that skips your access rules hands other people's rows to anyone who types a common word.

## How it works

**Full-text search.** Store a `tsvector`, the list of word roots in each row, as a generated column, and index it with GIN, which Postgres's docs call "the preferred text search index type". Weighting the title `A` and the body `B` makes `ts_rank` put title matches first:

```sql
alter table public.documents add column search tsvector
  generated always as (
    setweight(to_tsvector('english', title), 'A') ||
    setweight(to_tsvector('english', body), 'B')
  ) stored;
create index documents_search_idx on public.documents using gin (search);

select id, title, ts_rank(search, q) as rank
from public.documents, websearch_to_tsquery('english', 'volcano tour') q
where search @@ q
order by rank desc
limit 20;
```

**Turn what people type into a query safely.** `to_tsquery` expects query syntax with operators, so ordinary input breaks it. On Postgres 17:

```text
select to_tsquery('english', 'volcano tour');
ERROR:  syntax error in tsquery: "volcano tour"
select to_tsquery('english', 'refund (');
ERROR:  syntax error in tsquery: "refund ("
```

Use `websearch_to_tsquery` instead. Postgres's docs say it "will never raise syntax errors, which makes it possible to use raw user-supplied input for search". It understands quotes, `or` and `-`: `"volcano tour" -booking or refund` became `'volcano' <-> 'tour' & !'book' | 'refund'`. `plainto_tsquery` is simpler: it ignores operators and requires every word. Input made only of common words, like "the", becomes an empty query that matches nothing, so show "no results", not an error.

**Trigrams for partial words and typos.** Full-text search matches whole words: "volc" and the typo "volcno" both found nothing. The `pg_trgm` extension adds a GIN index that serves `ilike '%volc%'` directly, with the wildcard at either end:

```sql
create extension if not exists pg_trgm with schema extensions;
create index documents_body_trgm_idx on public.documents using gin (body extensions.gin_trgm_ops);
```

Two limits showed up in testing. A search of one or two letters has no three-letter piece to look up: `ilike '%vo%'` read the whole table again, in 477 ms. And a one-letter typo scored 0.57 against "volcano", under the 0.6 threshold of pg_trgm's word-match operator `<%`, so it found nothing. What Postgres's docs suggest instead is "did you mean": keep a table of the distinct words in your documents (`ts_stat` lists them), index it with trigrams, ask `where word % 'volcno'`, and search again with the suggestion. That returned "volcano" in 0.2 ms.

One local test, Postgres 17 on a laptop, 1 million documents, warm cache:

```text
  Search (top 20)                         Plan                     Time       Index size
  ilike '%volcano%', title or body        read 94,984 rows         148 ms     -
  ilike '%glacier%' (no matches)          read all 1,000,000     2,496 ms     -
  full-text "volcano" (220 matches)       GIN index                0.3 ms     55 MB
  full-text "invoice" (148,683 matches)   read and ranked all        103 ms     55 MB
  ilike '%volcano%' with pg_trgm          trigram GIN index        1.3 ms     72 + 261 MB
  ilike '%glacier%' with pg_trgm          trigram GIN index        0.6 ms     72 + 261 MB
```

Ranking scores every match, so a very common word is still the slow case. For the common one, Postgres chose to read the whole table rather than the index.

**When a separate search engine is worth it.** When you need typo tolerance and results as people type across millions of documents, counts per category beside the results, or relevance tuning beyond `ts_rank`. The price is another service and a copy of your data that drifts unless you sync it. Write a change event in the same transaction as the change ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)), have the indexer skip duplicates and older versions ([Event-driven architecture](../06-architecture-patterns/05-event-driven-architecture.md)), send deletes too, and keep a full reindex job you can rerun.

**Permissions.** A search function marked `security definer` runs as its owner, and on Supabase that's `postgres`, which skips Row Level Security. It's the same hole as the invoice search in [Multi-tenancy](../05-security-by-design/05-multi-tenancy.md#where-it-bites-a-vibe-coded-app). A search table or materialized view copied from your data has no policies of its own ([CQRS and event sourcing](../06-architecture-patterns/06-cqrs-and-event-sourcing.md)). A search engine knows nothing about your policies at all: every query needs a filter for what this user may see, built on your server from their session and memberships ([Authorization models](../05-security-by-design/04-authorization-models.md)), never sent by the browser. Typesense's scoped search keys and Meilisearch's tenant tokens embed such a filter. Typesense says users "will not be able to override them". Keep those keys short-lived: a key made before someone left a team still carries that team.

## Trade-offs

| Option | Matches | Fast on big tables | Typos | Cost |
|---|---|---|---|---|
| `ilike '%word%'` | Any substring | No | No | Nothing, until it's slow |
| Full-text, GIN | Words and their forms, ranked | Yes; common words slower | No | A generated column and a modest index |
| `pg_trgm`, GIN | Substrings of 3+ letters, similar words | Yes | With a word list | The largest index |
| Search engine | All of it, plus facets | Yes | Yes | Another service, syncing, a per-user filter |

## Numbers to remember

- In that test, `ilike` on a search with no matches read every row: 2.5 s for 1 million documents, and it grows with the table.
- Trigram indexes are large: 261 MB for the body column, against 55 MB for the full-text index.
- `pg_trgm` thresholds: 0.3 for `%` (similarity), 0.6 for `<%` (word similarity). Patterns need at least three letters to use the index.

## Where it bites a vibe-coded app

"Add search." The AI writes `ilike` on the biggest text column, or fetches every row and filters in JavaScript:

```ts
import { createClient } from "@/lib/supabase/server";

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const supabase = await createClient();

  // Reads every row on every search, and a typo or a missing word reads them all.
  const { data } = await supabase.from("documents").select("id, title").ilike("body", `%${q}%`).limit(20);

  // Or worse: fetch everything and filter in the browser or the route.
  const { data: all } = await supabase.from("documents").select("id, title, body");
  const hits = (all ?? []).filter((d) => d.body.toLowerCase().includes(q.toLowerCase()));

  return Response.json(data ?? hits);
}
```

Asked to make it fast, it moves search into a database function and adds `security definer` to get past a permission error:

```sql
create function public.search_documents(p_query text)
returns table (id bigint, title text, rank real)
language sql stable security definer set search_path = ''
as $$
  select d.id, d.title, ts_rank(d.search, q)
  from public.documents d, websearch_to_tsquery('english', p_query) q
  where d.search @@ q
  order by 3 desc
  limit 20;
$$;
```

On Supabase's Postgres 17 image, with team-based policies on `documents`, Bob's own `select` found one "confidential" document, his team's. The function gave him three:

```text
 id |      title       |   rank
----+------------------+----------
  1 | Acquisition plan | 0.243171
  2 | Layoffs draft    | 0.243171
  3 | Team offsite     | 0.243171
```

The fix runs as the caller, so the policies decide, and caps the input:

```sql
create or replace function public.search_documents(p_query text)
returns table (id bigint, title text, rank real)
language sql stable security invoker set search_path = ''
as $$
  select d.id, d.title, ts_rank(d.search, q)
  from public.documents d, websearch_to_tsquery('english', left(p_query, 200)) q
  where d.search @@ q
  order by 3 desc
  limit 20;
$$;
revoke execute on function public.search_documents(text) from public, anon;
grant execute on function public.search_documents(text) to authenticated;
```

After it, Bob got only "Team offsite", Alice got her team's two, and `anon` got "permission denied". The route calls it with the user's session:

```ts
import { z } from "zod";
import { createClient, getUserId } from "@/lib/supabase/server";

const SearchQuery = z.string().trim().min(1).max(200);

export async function GET(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });

  const q = SearchQuery.safeParse(new URL(req.url).searchParams.get("q") ?? "");
  if (!q.success) return Response.json([]);

  const supabase = await createClient(); // the user's session: RLS applies inside the function
  const { data, error } = await supabase.rpc("search_documents", { p_query: q.data });
  if (error) return new Response("Search failed", { status: 500 });
  return Response.json(data, { headers: { "Cache-Control": "private, no-store" } });
}
```

## Tell your AI

```text
Review search in this app. Don't change any code yet.
1. Find every search: ilike/like with a leading %, .ilike() or .textSearch() calls, and any code that fetches rows and filters them in JavaScript. For each, show EXPLAIN ANALYZE for a search that matches nothing.
2. Propose a generated tsvector column with a GIN index, ranked with ts_rank, and websearch_to_tsquery for user input. Flag any to_tsquery that receives what users type.
3. Where we need partial words or typo tolerance, propose pg_trgm GIN indexes, a minimum of 3 characters, and a "did you mean" word list.
4. For every search function: is it security definer? Who can execute it? Show that a user in another team gets nothing from it.
5. If we use a search engine: how is the index kept in sync (including deletes), and where is the per-user filter built? It must come from the session and current memberships, never from the browser.
```

## Check your code

- [ ] No search runs `ilike '%...%'` or filters in JavaScript over a table that grows.
- [ ] User input goes through `websearch_to_tsquery` or `plainto_tsquery`, never `to_tsquery`.
- [ ] Search inputs have a length cap, and trigram searches a three-character minimum.
- [ ] Search functions are `security invoker`, and `execute` is revoked from `anon`.
- [ ] Search tables, materialized views and engine indexes are filtered per user on the server.
- [ ] Deletes and permission changes reach the search index.

## Check yourself

1. Why can't a normal B-tree index make `ilike '%volcano%'` fast?
2. A user types `refund (` into your search box and gets a 500 error. What's the likely cause and fix?
3. Your search engine returns documents from a team the user left yesterday. What's wrong?

**Answers**

1. A B-tree is sorted by the start of each value. A pattern that can match anywhere gives it no place to start, so Postgres reads every row.
2. The input went to `to_tsquery`, which raised a syntax error. Use `websearch_to_tsquery`, which never raises one.
3. The user's filter came from stale data, such as a long-lived key or a cached team list. Build it per request from current memberships, and keep scoped keys short-lived.

## Go deeper

- [Controlling text search](https://www.postgresql.org/docs/17/textsearch-controls.html) (PostgreSQL 17): `to_tsvector`, the four query parsers and ranking.
- [pg_trgm](https://www.postgresql.org/docs/17/pgtrgm.html) (PostgreSQL 17): similarity, the index operator classes and spelling suggestions.
- [Full text search](https://supabase.com/docs/guides/database/full-text-search) (Supabase): the same features through the Supabase clients.
