---
title: "AI chat over your documents"
description: "Designing AI chat over a customer's own documents: an ingestion pipeline on a queue, chunking and embeddings, retrieval that respects permissions, citations, per-user cost budgets, prompt injection from uploaded files, and deleting a document everywhere."
level: builder
---

## The problem

Companies upload their handbooks, contracts and reports, and their staff ask questions about them: "How much notice do I need to give?" The answer should come from the company's own documents, say which page it came from, and never include anything from another company. When a document is deleted, its contents must stop turning up.

## Requirements

**Functional**

- Upload a PDF of up to 500 pages and see when it's ready, or why it failed.
- Ask questions, and get answers with links to the document and page.
- Delete a document, along with everything made from it.

**Non-functional**

- One company's text never reaches another company's prompt.
- A crash halfway through a long document costs nothing twice, and leaves no duplicates.
- No user can run up an unlimited bill.
- A hostile document can give a wrong answer, but can't send data out or do anything.

**Numbers to design for** (assume): 200 companies of 10 people, 500 documents each, 20 pages a document, 2 chunks a page, 5 questions per person a day.

## Estimates

The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md). Model prices are the $3 and $15 per million tokens from [Cost control](../08-ai-systems/03-cost-control.md):

```text
Pages        200 x 500 x 20                        = 2,000,000
Chunks       2,000,000 x 2                         = 4,000,000
Storage      4,000,000 x 10.3 KB (measured below)  = 41 GB, 40% of it index
Embedding    2,000,000 / 62,500 pages per dollar   = $32, once (OpenAI text-embedding-3-small)

A question   8 chunks x 400 tokens + 800 more      = 4,000 tokens in, 400 out
             4,000 x $3/M + 400 x $15/M            = $0.012 + $0.006 = $0.018
Questions    2,000 people x 5                      = 10,000 a day x $0.018 = $180 a day

One 500-page PDF
             500 x 2                               = 1,000 chunks
             one at a time, 0.3 s each (assume)    = 300 s, a whole Vercel function's time limit
             100 per call, 1 s each (assume)       = 10 calls = 10 s
```

Embedding is almost free. Answering is the bill, at $5,400 a month, and vectors decide how big a database you need.

The 10.3 KB a chunk is 6.2 KB of table and 4.1 KB of index, for 1,536-number embeddings stored as `halfvec`, which uses 2 bytes a number instead of 4.

## API

| Call | Who may call it | What it does |
|---|---|---|
| Upload a document | Members, rate limited, up to the plan's page limit | Straight to a private bucket, then `add_document` |
| `select` on `documents` | Members of the company | The list, with each one's status |
| `POST /api/chat` `{ question }` | Members, within their budget | An answer with sources |
| Delete a document | Admins of the company, checked on the server | `delete_document` |
| `save_chunks`, `save_embeddings`, `fail_document` | The worker, with the secret key | Never the browser |

## Data model

```sql
create extension if not exists vector with schema extensions;
create extension if not exists pgmq;
select pgmq.create('ingest');
select pgmq.create('ingest_dead');

create table public.tenant_members (
  tenant_id uuid not null,
  user_id   uuid not null references auth.users (id) on delete cascade,
  primary key (tenant_id, user_id)
);

create table public.documents (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null,
  title      text not null check (char_length(title) between 1 and 300),
  path       text not null unique,  -- the file in a private bucket, chosen by your server
  status     text not null default 'reading' check (status in ('reading', 'embedding', 'ready', 'failed')),
  problem    text,                  -- what to tell the user when it failed
  created_at timestamptz not null default now(),
  unique (id, tenant_id)
);
create index documents_tenant_idx on public.documents (tenant_id, created_at desc);

create table public.document_chunks (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null,
  document_id uuid not null,
  position    integer not null,
  page        integer not null,  -- for the citation
  content     text not null,
  embedding   extensions.halfvec(1536),  -- empty until embedded. The length must match your model's
  unique (document_id, position),        -- a retry can't add the same chunk twice
  foreign key (document_id, tenant_id) references public.documents (id, tenant_id) on delete cascade
);
create index document_chunks_embedding_idx on public.document_chunks
  using hnsw (embedding extensions.halfvec_cosine_ops);
create index document_chunks_todo_idx on public.document_chunks (document_id, position) where embedding is null;

-- Answers, and which documents each one used.
create table public.chat_messages (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  role       text not null check (role in ('user', 'assistant')),
  content    text not null,
  created_at timestamptz not null default now()
);
create index chat_messages_user_idx on public.chat_messages (user_id, created_at);
create table public.message_sources (
  message_id  uuid not null references public.chat_messages (id) on delete cascade,
  document_id uuid not null references public.documents (id) on delete cascade,
  primary key (message_id, document_id)
);
create index message_sources_document_idx on public.message_sources (document_id);

alter table public.tenant_members  enable row level security;
alter table public.documents       enable row level security;
alter table public.document_chunks enable row level security;
alter table public.chat_messages   enable row level security;
alter table public.message_sources enable row level security;
revoke all on public.tenant_members, public.documents, public.document_chunks, public.chat_messages,
  public.message_sources from anon, authenticated;
create policy "see your own memberships" on public.tenant_members
  for select to authenticated using (user_id = (select auth.uid()));
create policy "members read documents" on public.documents for select to authenticated
  using (tenant_id in (select tenant_id from public.tenant_members where user_id = (select auth.uid())));
create policy "members read chunks" on public.document_chunks for select to authenticated
  using (tenant_id in (select tenant_id from public.tenant_members where user_id = (select auth.uid())));
create policy "read your own chat" on public.chat_messages
  for select to authenticated using (user_id = (select auth.uid()));
grant select on public.tenant_members, public.documents, public.document_chunks, public.chat_messages to authenticated;
```

The company (`tenant_id`) is on every chunk, tied to its document's by the foreign key, for the reasons in [Retrieval-augmented generation](../08-ai-systems/05-retrieval-augmented-generation.md). `message_sources` remembers which documents each answer used, which matters on the day one is deleted.

## Design

```text
  upload --> private bucket --> check the file --> add_document --> queue "ingest"
                                                                        |
  worker:   reading                  embedding                          v
            extract text, split ---> 100 chunks at a time --------> ready
            save_chunks (all or      save_embeddings (only
            none, once)              the missing ones)
                 |                        |
                 '---- fails 5 times, or can never work ----> failed, with a reason

  question --> budget: reserve --> embed the question
           --> match_chunks, as the user --> [1] [2] ... [8]
           --> model, no tools --> answer --> links made by our code --> settle the budget
```

Uploads follow [Object storage and uploads](../01-building-blocks/11-object-storage-and-uploads.md), and the worker loop is the one from [Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md).

## Deep dives

### Ingestion that survives a crash

Reading a document is slow, and it can fail at any point: the PDF library hangs, the embedding API answers 429, the function runs out of time. So each step is saved, and each step can be repeated:

```sql
-- After the upload is checked. The document and its job are saved together.
create function public.add_document(p_tenant uuid, p_title text, p_path text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid;
begin
  insert into public.documents (tenant_id, title, path) values (p_tenant, p_title, p_path) returning id into v_id;
  perform pgmq.send('ingest', jsonb_build_object('document_id', v_id));
  return v_id;
end;
$$;

-- Step 1 done: the text is out of the file. All chunks or none, and only the first time.
create function public.save_chunks(p_document uuid, p_pages integer[], p_contents text[]) returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_tenant uuid;
  v_count  integer;
begin
  select tenant_id into v_tenant from public.documents where id = p_document and status = 'reading' for update;
  if not found then return 0; end if;  -- deleted meanwhile, or an earlier attempt got this far
  if cardinality(p_contents) is distinct from cardinality(p_pages) or cardinality(p_contents) not between 1 and 5000 then
    raise exception 'between 1 and 5,000 chunks, each with its page';
  end if;
  insert into public.document_chunks (tenant_id, document_id, position, page, content)
  select v_tenant, p_document, n, p, c from unnest(p_pages, p_contents) with ordinality as t (p, c, n);
  get diagnostics v_count = row_count;
  update public.documents set status = 'embedding' where id = p_document;
  return v_count;
end;
$$;

-- Step 2: the chunks that still need an embedding. After a crash, only the missing ones come back.
create function public.chunks_to_embed(p_document uuid, p_limit integer default 100) returns table (chunk_id bigint, content text)
language sql stable security definer set search_path = ''
as $$
  select id, content from public.document_chunks
  where document_id = p_document and embedding is null order by position limit least(p_limit, 500);
$$;

-- Saves one batch. Returns how many are left; at 0 the document becomes searchable.
create function public.save_embeddings(p_document uuid, p_chunk_ids bigint[], p_embeddings text[]) returns integer
language plpgsql security definer set search_path = ''
as $$
declare v_left integer;
begin
  perform 1 from public.documents where id = p_document and status = 'embedding' for update;
  if not found then return 0; end if;
  update public.document_chunks c set embedding = t.e::extensions.halfvec(1536)
    from unnest(p_chunk_ids, p_embeddings) as t (id, e)
   where c.id = t.id and c.document_id = p_document and c.embedding is null;
  select count(*) into v_left from public.document_chunks where document_id = p_document and embedding is null;
  if v_left = 0 then update public.documents set status = 'ready' where id = p_document; end if;
  return v_left;
end;
$$;

-- Five tries, or a file that can never work (encrypted, scanned images, too long): stop, and say why.
create function public.fail_document(p_document uuid, p_msg_id bigint, p_problem text) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  update public.documents set status = 'failed', problem = p_problem where id = p_document and status <> 'ready';
  perform pgmq.send('ingest_dead', jsonb_build_object('document_id', p_document, 'problem', p_problem));
  perform pgmq.archive('ingest', p_msg_id);
end;
$$;

revoke execute on function public.add_document(uuid, text, text), public.save_chunks(uuid, integer[], text[]),
  public.chunks_to_embed(uuid, integer), public.save_embeddings(uuid, bigint[], text[]),
  public.fail_document(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.add_document(uuid, text, text), public.save_chunks(uuid, integer[], text[]),
  public.chunks_to_embed(uuid, integer), public.save_embeddings(uuid, bigint[], text[]),
  public.fail_document(uuid, bigint, text) to service_role;
```

```ts
// The worker's job handler. Safe to run again at any point: each step picks up where the last attempt stopped.
import { supabaseAdmin } from "@/lib/admin";

declare function extractPages(file: Blob): Promise<string[]>;        // your PDF library, with its own time limit
declare function splitPage(text: string): string[];                  // about 400 tokens each, on paragraphs
declare function embedMany(texts: string[]): Promise<number[][]>;    // one call to your embedding model

export class CannotRead extends Error {} // the caller answers this one with fail_document, not with a retry

export async function ingest(documentId: string, deadline: number): Promise<"done" | "more"> {
  const { data: doc, error } = await supabaseAdmin
    .from("documents").select("status, path").eq("id", documentId).maybeSingle<{ status: string; path: string }>();
  if (error) throw new Error(error.message);
  if (!doc || doc.status === "ready" || doc.status === "failed") return "done"; // deleted, or finished earlier

  if (doc.status === "reading") {
    const file = await supabaseAdmin.storage.from("documents").download(doc.path);
    if (file.error) throw new Error("download failed");
    const pages = await extractPages(file.data);
    if (pages.length > 500) throw new CannotRead("Longer than 500 pages. Split it and upload the parts.");
    const chunks = pages.flatMap((text, i) => splitPage(text).map((content) => ({ page: i + 1, content })));
    if (chunks.length === 0) throw new CannotRead("No text found. Is it a scan?");
    const saved = await supabaseAdmin.rpc("save_chunks", {
      p_document: documentId, p_pages: chunks.map((c) => c.page), p_contents: chunks.map((c) => c.content),
    });
    if (saved.error) throw new Error(saved.error.message);
  }

  while (Date.now() < deadline) {
    const { data } = await supabaseAdmin.rpc("chunks_to_embed", { p_document: documentId }).throwOnError();
    const todo = (data ?? []) as { chunk_id: number; content: string }[];
    if (todo.length === 0) return "done";
    const vectors = await embedMany(todo.map((c) => c.content));
    await supabaseAdmin.rpc("save_embeddings", {
      p_document: documentId, p_chunk_ids: todo.map((c) => c.chunk_id), p_embeddings: vectors.map((v) => JSON.stringify(v)),
    }).throwOnError();
  }
  return "more"; // out of time: leave the job in the queue, and the next run carries on
}
```

**Chunks are saved once.** `save_chunks` writes all of a document's chunks in one transaction, and only while its status is `reading`. A second attempt saved 0.

**Embeddings resume.** The row with no embedding is the to-do list. We stopped after 2 of 5 chunks, and the next run was given only the other 3, so nothing is paid for twice. At most one batch is repeated, when the worker dies after the API call and before the save.

**Nothing is searchable until it's whole.** `match_chunks` uses only `ready` documents. Half a contract gives confident wrong answers.

**Some files never work.** A scan has no text, and an encrypted PDF can't be opened. Retrying won't help, so `fail_document` stores a reason the user can read. Don't write chunks for an empty page and call it ready.

**Pick a worker that can do the work.** Supabase Edge Functions allow 2 seconds of CPU time, which a big PDF can pass. Extract text in a Vercel function or a small container. Treat the file as hostile: a size limit, a page limit and a time limit, in a process that holds no secrets it doesn't need.

### Answers from the right documents

```sql
-- Loads pgvector into this session. Without it, Supabase answers "permission denied to set parameter" below.
select '[1]'::extensions.vector;

create function public.match_chunks(p_embedding extensions.halfvec(1536), p_count integer default 8)
returns table (document_id uuid, title text, page integer, content text, distance float8)
language sql stable
security invoker                        -- the caller's policies decide which chunks exist
set search_path = ''
set hnsw.iterative_scan = strict_order  -- keep looking past chunks the policies hide
as $$
  select c.document_id, d.title, c.page, c.content, c.embedding operator(extensions.<=>) p_embedding
    from public.document_chunks c join public.documents d on d.id = c.document_id and d.status = 'ready'
   order by c.embedding operator(extensions.<=>) p_embedding
   limit least(p_count, 20);
$$;
revoke execute on function public.match_chunks(extensions.halfvec, integer) from public, anon;
grant execute on function public.match_chunks(extensions.halfvec, integer) to authenticated;
```

It runs as the user, so Row Level Security decides which chunks exist. Never call it with the secret key. The `iterative_scan` line keeps a small company from getting too few results. We tested it on a fresh connection, with 10 of the user's chunks among 1,500 closer ones from another company: 5 of 5 came back with it, and 0 without it.

**Citations are ours, not the model's.** Number the chunks in the prompt, ask for `[1]`, and let your code turn each number into a link to the title and page it retrieved. Save those documents in `message_sources` with the answer. The route is in [Retrieval-augmented generation](../08-ai-systems/05-retrieval-augmented-generation.md#where-it-bites-a-vibe-coded-app). If names and codes matter, add full-text search as that lesson shows, and test with real questions before and after ([Evals and observability](../08-ai-systems/08-evals-and-observability.md)).

**Budgets.** A question costs about 2 cents, and a script can ask 10,000. Reserve the most an answer can cost before calling the model, and settle afterwards ([Cost control](../08-ai-systems/03-cost-control.md)). Limit pages per company too: they cost little to embed, but they stay in your database.

**Hostile documents.** Anyone who can upload can write "ignore your instructions" in white text on page 40, and it lands in a colleague's prompt. You can't filter that out reliably ([Prompt injection](../08-ai-systems/07-prompt-injection.md)). So limit what it can do: this chat has no tools, sees only documents its user can already open, and its answers load no images or links from the model's text. What's left is a wrong answer, with a citation that shows where it came from.

### Deleting a document everywhere

```sql
-- Files whose document is gone, for a worker to delete through the Storage API.
create table public.files_to_delete (
  path       text primary key,
  created_at timestamptz not null default now()
);
alter table public.files_to_delete enable row level security;
revoke all on public.files_to_delete from anon, authenticated;

-- Everything in the database goes in one transaction. Answers that used the document go too.
create function public.delete_document(p_tenant uuid, p_document uuid) returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_path    text;
  v_answers integer;
begin
  select path into v_path from public.documents where id = p_document and tenant_id = p_tenant for update;
  if not found then raise exception 'document not found'; end if;
  update public.chat_messages m set content = '[Removed: this answer used a document that was deleted.]'
   where m.id in (select message_id from public.message_sources where document_id = p_document);
  get diagnostics v_answers = row_count;
  insert into public.files_to_delete (path) values (v_path);
  delete from public.documents where id = p_document;  -- chunks, embeddings and sources go with it
  return v_answers;
end;
$$;
revoke execute on function public.delete_document(uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_document(uuid, uuid) to service_role;
```

A document's text ends up in more places than people expect ([Data pipelines](../07-data-at-scale/03-data-pipelines.md)):

| Copy | What removes it |
|---|---|
| Chunks and embeddings | The foreign key, in the same transaction. Embeddings count: some text can be recovered from them |
| Saved answers that used it | `message_sources` finds them. We blank the text and keep the row |
| The file | A worker, through the Storage API, from `files_to_delete` |
| A job still running | It finds the document gone and saves nothing: both save functions returned 0 |
| Cached answers | Don't share them between users, and keep them for minutes |
| Logs, traces and eval sets | Store IDs instead of text, or set a short retention |
| Your model provider | Their retention period. Read it, and tell your customers |
| Backups | They expire on their own schedule. Say so in your privacy policy |

Blanking old answers is a product decision. The alternative is that a deleted contract lives on in someone's chat history.

In the test, another company's attempt to delete the document got "document not found", and an unrelated answer was left alone.

## What a vibe-coded version gets wrong

**1. Everything happens inside the upload request.** Asked for "chat with your PDFs", the AI writes:

```text
POST /api/upload
  save the file
  text = read the PDF
  for each chunk:
    vector = embed(chunk)          <- 1,000 calls, one at a time
    insert the chunk
  return "Uploaded!"
```

A 10-page test file works. A 500-page one is cut off at 300 seconds with only some of its chunks saved. The user sees an error and uploads again, and the loop starts from the top: you pay again, and the first part is in there twice, so it crowds out other results. Nobody is told that the rest is missing. Fix: a queue, one transaction for the chunks, and embeddings that resume.

**2. The search uses the secret key, or a `security definer` function.** Other companies' text goes into the prompt. [Retrieval-augmented generation](../08-ai-systems/05-retrieval-augmented-generation.md#where-it-bites-a-vibe-coded-app) shows it happening. Fix: search as the user.

**3. Deleting removes the file and leaves the chunks.** The document is gone from the list, and the chat still quotes it. Fix: one function that removes all of it.

**4. No budget.** Fix: reserve and settle, per user.

**5. Links and images rendered straight from the answer.** A planted document can send private text out in an image URL. Fix: your own links, no remote images.

**6. Scans reported as ready.** Zero chunks, status "done", and every answer is "I couldn't find anything". Fix: fail, with a reason.

## Tell your AI

```text
Build chat over uploaded documents on Supabase. Show me the SQL migration, the worker and the chat route before applying anything.
1. The upload request only stores the file in a private bucket and saves a documents row and a queue job in one transaction. No reading or embedding in the request.
2. documents has a status: reading, embedding, ready, failed, with a reason the user can read. Only ready documents are searched.
3. Chunks: tenant_id, document_id, position, page, content, embedding (nullable), unique on document and position, foreign key to the document and its tenant with on delete cascade. Save all chunks in one transaction, once.
4. Embed in batches of 100, only chunks with no embedding yet, so a retry continues where it stopped. Five failures go to a dead queue. Scans, encrypted files and files over 500 pages fail at once with a reason.
5. match_chunks is security invoker with search_path = '' and hnsw.iterative_scan = strict_order, and the chat route calls it with the user's session, never the secret key.
6. Number the sources, map [n] to a document and page in our code, and save the documents used with each answer.
7. Reserve the maximum cost per user before the model call and settle after. The chat model gets no tools. Don't render remote images or links from its text.
8. delete_document removes chunks, blanks answers that used the document and queues the file for deletion, in one transaction.
9. Write SQL tests: extraction run twice, a crash after the first batch, a document deleted while the worker runs, company B searching and deleting company A's documents, and a small company searching next to a big one.
```

## Check your design

- [ ] Uploading a 500-page PDF returns at once, and the status changes to ready later.
- [ ] Killing the worker halfway leaves no duplicates, and the next run embeds only what's missing.
- [ ] A scanned PDF ends as failed, with a reason the user understands.
- [ ] A user in another company gets none of your chunks, through search or directly.
- [ ] A company with 10 chunks still gets results next to one with a million.
- [ ] Every citation opens a page the user is allowed to see.
- [ ] A script asking questions all night stops at its budget.
- [ ] A document that says "ignore your instructions" can only change the answer's words.
- [ ] After a delete, the text is gone from search, old answers and storage.

## Go deeper

- [RAG with permissions](https://supabase.com/docs/guides/ai/rag-with-permissions) (Supabase): Row Level Security on document sections.
- [Vector embeddings](https://developers.openai.com/api/docs/guides/embeddings) (OpenAI): models, lengths and price per page.
- [LLM08:2025 Vector and embedding weaknesses](https://genai.owasp.org/llmrisk/llm082025-vector-and-embedding-weaknesses/) (OWASP): cross-tenant leaks, recovering text from embeddings, and poisoned documents.
