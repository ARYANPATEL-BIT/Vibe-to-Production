---
title: "Retrieval-augmented generation"
description: "Answering questions from your own documents: embeddings in plain words, chunking, pgvector with an HNSW index on Supabase, hybrid search that combines vectors with full-text search, citations, and retrieval that respects permissions so one customer's chunks never reach another customer's prompt, including deleting a document's chunks."
level: builder
---

## What it is

**Retrieval-augmented generation** (RAG) means finding the few pieces of your documents that answer a question, and putting them in the prompt so the model answers from them. The pieces are **chunks**: a paragraph or a section each. To find chunks by meaning rather than exact words, each one is stored with an **embedding**: a list of numbers, made by an embedding model, where texts that mean similar things get similar numbers. Think of a librarian who pulls three pages from the right files and hands only those to the expert.

## Why it matters

The model doesn't know your documents, and you can't send all of them every time: they won't fit in the context window, and you'd pay for every token on every question ([How LLM apps work](./01-how-llm-apps-work.md)). Retrieval picks what goes in: a database query decides what the model sees, and the model can repeat anything it sees. If retrieval ignores permissions, your AI reads one customer's documents to another.

## How it works

```text
  ingest (once per document, in a background job)
    document --> split into chunks --> embedding model --> chunks table
                                                            (tenant, document, text, embedding)
  answer (every question)
    question --> embedding model --> nearest chunks the user may see  --+
            \--> full-text search over the same chunks -----------------+--> merge, keep top N
                                                                              |
    model <-- [ system | sources [1] [2] [3] | question ] <-------------------+
    answer with [n] citations --> your code maps each [n] to a document the user can open
```

**Embeddings.** You send text to an embedding model and get back a fixed-length list of numbers, usually hundreds to a few thousand of them. Questions and chunks must go through the same model: numbers from two different models mean nothing to each other, so changing models means re-embedding everything. Closeness is measured as a distance; pgvector's `<=>` operator is cosine distance, where 0 means "pointing the same way".

**Chunking.** Split on the document's own structure (headings, paragraphs) so each chunk is about one thing, and keep the document ID and position with it for citations. Measure chunk size on real questions ([Evals and observability](./08-evals-and-observability.md)). Ingestion is slow: run it in a background job ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)).

**pgvector on Supabase.** Supabase's docs enable it with `create extension vector with schema extensions;`. Without an index, every search measures the distance to every chunk. An **HNSW** index is a graph that jumps to the right neighbourhood. Supabase: "HNSW should be your default choice when creating a vector index". pgvector's README says it has "better query performance than IVFFlat (in terms of speed-recall tradeoff)" but "slower build times and uses more memory". It's **approximate**: it can miss a close match, and it returns only the nearest `hnsw.ef_search` rows, 40 by default. That matters for permissions, below.

**Hybrid search.** Embeddings find "cancel my plan" when the document says "end your subscription", but they're weak on exact terms: an invoice number, an error code, a product name. Full-text search is the opposite ([Search](../07-data-at-scale/01-search.md)). Run both and merge. Supabase's hybrid-search guide uses Reciprocal Rank Fusion, which scores each chunk by its position in each list:

```text
score = 1 / (k + rank in vector results) + 1 / (k + rank in keyword results)     k = 50 in Supabase's example
a chunk 1st in one list and 3rd in the other:  1/51 + 1/53 = 0.0385
a chunk 1st in one list and absent from the other:  1/51 = 0.0196
```

**Citations.** Number the chunks in the prompt and ask the model to cite them as `[1]`, `[2]`. Your code, not the model, turns each number into a link, and only for chunks it retrieved. A cited chunk that doesn't support the sentence is something your evals should catch.

**Permissions belong in retrieval.** Filter before the prompt, with the user's own permissions: a chunk the user can't open must never reach the model, because no instruction stops the model repeating it ([Prompt injection](./07-prompt-injection.md)). Give every chunk its tenant, enforce it with Row Level Security, and run the search as the user.

## Trade-offs

| Choice | Gains | Costs |
|---|---|---|
| Small chunks | Precise matches, fewer tokens per prompt | Lose surrounding context; more rows to embed |
| Large chunks | Context kept | Blurry matches; more tokens in every prompt |
| Vector search only | Finds meaning, simple | Misses exact terms like codes and names |
| Hybrid (vector + full-text) | Both | Two queries and a merge |
| HNSW index | Fast at millions of rows | Approximate; filters can starve results; memory |
| Exact scan (no index) | Exact, simple | Reads every row of the tenant; fine while small |

## Numbers to remember

- `hnsw.ef_search`: 40 by default. A filter applied after the index scan works on those 40 rows unless you turn on iterative scans (pgvector 0.8+).
- pgvector indexes `vector` up to 2,000 dimensions, `halfvec` up to 4,000.
- In our test below, a tenant with 0.25% of the chunks got an average of 0.10 of the 5 chunks it asked for without iterative scans, and 5 with them.

## Where it bites a vibe-coded app

You ask for "chat with our documents" in a multi-tenant app. The AI makes one chunks table and a search function. The tables have Row Level Security, but the first test call failed with a permission error, so the function became `security definer`:

```sql
-- documents (id, tenant_id, title) and document_chunks (document_id, content, embedding),
-- with RLS policies that limit both to the caller's tenants
create function public.match_chunks(query_embedding extensions.vector(3), match_count int)
returns table (content text, distance float8)
language sql
security definer          -- runs as its owner, postgres, which skips RLS
set search_path = ''
as $$
  select c.content, c.embedding operator(extensions.<=>) query_embedding
    from public.document_chunks c
   order by c.embedding operator(extensions.<=>) query_embedding
   limit match_count;
$$;
```

On Supabase's Postgres 17 image (pgvector 0.8.2), with hand-written three-number embeddings and a stand-in for `auth.uid()` that reads the same JWT claims, Alice from Acme read the chunks table directly and got her two chunks. Then she asked about pricing through the function:

```text
-- real output, as Alice (role authenticated)
                                content                                 | distance
------------------------------------------------------------------------+----------
 Acme: the Pro plan goes from $39 to $49 in January.                    |    0.009
 Globex: the board approved raising prices 20% before the Initech deal. |    0.010
 Globex: 12% layoffs planned for February.                              |    0.664
```

Both of Globex's chunks go into Alice's prompt, and a model asked "what's changing in pricing?" has every reason to mention the second one. It's the same hole as `security definer` search in [Search](../07-data-at-scale/01-search.md#where-it-bites-a-vibe-coded-app). Calling the search with the secret key does the same thing: its role, `service_role`, has `BYPASSRLS`.

The fix: a tenant on every chunk, tied to its document's, policies on the chunks themselves, and a function that runs as the caller:

```sql
create table public.documents (
  id        uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  title     text not null,
  unique (id, tenant_id)
);
create table public.document_chunks (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null,
  document_id uuid not null,
  content     text not null,
  embedding   extensions.vector(3) not null,   -- your embedding model's length, e.g. 1536
  -- a chunk's tenant must be its document's, and it goes when the document goes
  foreign key (document_id, tenant_id) references public.documents (id, tenant_id) on delete cascade
);
create index on public.document_chunks using hnsw (embedding extensions.vector_cosine_ops);
create index on public.document_chunks (document_id, tenant_id);

alter table public.document_chunks enable row level security;
create policy "members read their tenant's chunks" on public.document_chunks for select to authenticated
  using (tenant_id in (select tenant_id from public.tenant_members where user_id = (select auth.uid())));

create function public.match_chunks(query_embedding extensions.vector(3), match_count int)
returns table (chunk_id bigint, document_id uuid, content text, distance float8)
language sql
stable
security invoker                        -- runs as the caller: the policy above applies
set search_path = ''
set hnsw.iterative_scan = strict_order  -- keep scanning past rows the policy hides
as $$
  select c.id, c.document_id, c.content, c.embedding operator(extensions.<=>) query_embedding
    from public.document_chunks c
   order by c.embedding operator(extensions.<=>) query_embedding
   limit least(match_count, 20);
$$;
revoke execute on function public.match_chunks from public, anon;
grant execute on function public.match_chunks to authenticated;
```

`tenant_members` and `documents` get the same membership policies (shown in [Multi-tenancy](../05-security-by-design/05-multi-tenancy.md)). After the fix, Alice got only her two chunks, and `anon` got "permission denied for function match_chunks". A chunk labelled Acme but pointing at a Globex document was rejected by the foreign key, and deleting the Acme memo deleted its two chunks. Deletion has to reach every other copy too: a cache of answers, an external vector store, an export ([Data pipelines](../07-data-at-scale/03-data-pipelines.md)).

**How the fix can still fail.** Row Level Security filters after the HNSW scan. We loaded 20,000 random 64-number embeddings, 50 of them Acme's, and ran 20 searches as Alice for 5 chunks each. Without the `set hnsw.iterative_scan` line, the scan returned its 40 nearest rows, the policy removed nearly all, and Alice got 0 to 2 chunks, 0.10 on average: "I couldn't find anything" about documents she has. With it, she got 5 every time, 95 of the 100 true nearest. Supabase's docs warn about exactly this: "you may get fewer rows returned than requested".

The route calls it with the user's session, never the secret key:

```ts
import { z } from "zod";
import { callChat, embed } from "@/lib/model";
import { createClient } from "@/lib/supabase/server";

const SYSTEM = "Answer only from the numbered sources. Cite them like [1]. If they don't answer the question, say so.";
const Body = z.object({ question: z.string().min(1).max(2_000) });
type Chunk = { chunk_id: number; document_id: string; content: string; distance: number };

export async function POST(req: Request) {
  const supabase = await createClient(); // the user's session: RLS applies inside match_chunks
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return new Response("Not signed in", { status: 401 });
  const body = Body.safeParse(await req.json().catch(() => null));
  if (!body.success) return new Response("Bad request", { status: 400 });

  const queryEmbedding = await embed(body.data.question);
  const { data, error } = await supabase.rpc("match_chunks", {
    query_embedding: JSON.stringify(queryEmbedding), // pgvector's text format: [0.1,0.2,...]
    match_count: 8,
  });
  if (error) return new Response("Search failed", { status: 500 });
  const chunks = (data ?? []) as Chunk[];

  const sources = chunks.map((c, i) => `[${i + 1}] ${c.content}`).join("\n\n");
  const reply = await callChat({
    system: SYSTEM,
    messages: [{ role: "user", content: `Sources:\n${sources}\n\nQuestion: ${body.data.question}` }],
    maxTokens: 800,
  });

  // Only numbers that point at a chunk this user retrieved become links.
  const cited = new Set([...reply.text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  const documentIds = [...new Set([...cited].filter((n) => n >= 1 && n <= chunks.length).map((n) => chunks[n - 1].document_id))];
  return Response.json({ text: reply.text, documentIds });
}
```

## Tell your AI

```text
Review how this app retrieves documents for AI answers. Don't change any code yet.
1. Show the chunks table: does every chunk carry its tenant or owner, tied to its document's by a foreign key, with ON DELETE CASCADE?
2. Show every function or query that searches chunks. Is it security invoker, or does it filter by membership itself? Which client calls it: the user's session, or the secret key (supabaseAdmin, service_role)?
3. Is Row Level Security on the chunks table, with a policy based on a membership table, never a tenant ID sent by the browser?
4. With an HNSW index plus RLS or a WHERE filter: is hnsw.iterative_scan set? Show a test where a tenant with few chunks still gets the number it asked for.
5. When a document is deleted or a user loses access, what removes its chunks, cached answers and any copy in another vector store?
6. Are citations mapped by our code to chunks we retrieved, or are URLs taken from the model's text?
```

## Check your code

- [ ] Every chunk has a tenant column, tied to its document's with a composite foreign key and `on delete cascade`.
- [ ] The chunks table has RLS, and search functions are `security invoker` and not executable by `anon`.
- [ ] Retrieval runs with the user's session, never the secret key.
- [ ] `hnsw.iterative_scan` is on wherever a filter or policy applies to a vector search.
- [ ] Questions and chunks use the same embedding model; changing it means re-embedding.
- [ ] Citations link only to chunks your code retrieved for this user.

## Check yourself

1. Your RLS policies are correct, yet one customer's answer quotes another's document. Where do you look first?
2. A small customer says the AI never finds their documents, though a big customer's searches work. What's likely happening?
3. Why must deleting a document delete its chunks, when the chunks are "just search data"?

**Answers**

1. At the search path: a `security definer` function, or a call made with the secret key. Both skip RLS.
2. The HNSW scan returns its nearest 40 rows, mostly the big customer's, and the policy filters them all out. Turn on iterative scans.
3. The chunks hold the document's text, and anything retrieved can be repeated by the model. A deleted document must stop appearing in answers.

## Go deeper

- [pgvector](https://supabase.com/docs/guides/database/extensions/pgvector) (Supabase): enabling the extension, distance operators, and filtering with iterative search.
- [HNSW indexes](https://supabase.com/docs/guides/ai/vector-indexes/hnsw-indexes) (Supabase): when to use one, `ef_search`, and iterative index scans.
- [RAG with permissions](https://supabase.com/docs/guides/ai/rag-with-permissions) (Supabase): Row Level Security on document sections.
