---
title: "Backend for frontend"
description: "An API shaped for one frontend, why Next.js server components and server actions already act as one, when you need a separate API for mobile apps or third parties, and keeping authorization checks in one data access layer."
level: builder
---

## What it is

A **backend for frontend** (BFF) is a server layer built for one frontend: it gives that app's screens exactly the data they need, in the shape they need it. Sam Newman, who named the pattern: "rather than have a general-purpose API backend, instead you have one backend per user experience". A **data access layer** (DAL) is the one part of your code that reads and writes data and checks who's allowed to. A general-purpose API is a department store; a BFF is a personal shopper who already knows your size.

## Why it matters

With a general-purpose API, every screen builds its data from several calls, and the API changes slowly because every client depends on it. A BFF lets one frontend change quickly. In Next.js you already have one: server components read data on the server, and server actions make changes. AI tools often build a second backend anyway, a separate Express API, and the app then calls itself over HTTP. That means an extra hop, a second deploy, and a second place where the login check can be missing.

## How it works

```text
   your web app (Next.js)                    mobile app, partners
   server components, server actions         HTTP: /api/v1/...
              |                                     |
              | function calls                      | route handlers: authenticate,
              |                                     | validate, then call the same layer
              v                                     v
   +------------------------------------------------------------+
   |  data access layer   (import "server-only")                |
   |  who's asking? are they allowed? return only safe fields   |
   +------------------------------------------------------------+
                                 |
                                 v
                 database (Row Level Security: the second check)
```

**In Next.js, the server already is the BFF.** Server components read data where it lives, and server actions handle changes ([Choosing an API style](../01-building-blocks/02-choosing-an-api-style.md)). Next.js's own guide says: "Fetch data in Server Components directly from its source, not via Route Handlers". Going through your own endpoint is "slower due to the extra HTTP round trip between the handler and the render process". The same guide warns: "Server Actions are queued. Using them for data fetching introduces sequential execution." So reads belong in server components, and changes in server actions.

**The data access layer.** For new projects, Next.js's data security guide recommends "a dedicated **Data Access Layer (DAL)**". It should "Only run on the server", "Perform authorization checks", and "Return safe, minimal Data Transfer Objects (DTOs)". A **DTO** is a plain object holding only the fields the caller may see. Start the file with `import "server-only"`, so a client component can't import it ([Secrets management](../05-security-by-design/06-secrets-management.md)). Every page, action and route calls the DAL, and none of them query the database themselves. That gives you one place to check authorization and one place to review it. The guide adds that only the DAL should read `process.env`, which keeps secrets in one place too.

**When you do need a separate API.** A mobile app, a public API or a partner can't call your server actions. Next.js route handlers serve them, and as the docs say, "Route Handlers are public HTTP endpoints. Any client can access them." Keep them thin: authenticate the caller, validate the input, and call into the same data access layer. Version them, because you can't redeploy a phone's copy of your app ([APIs and REST](../01-building-blocks/01-apis-and-rest.md)). Newman's rule of thumb is "one experience, one BFF": a mobile app with different screens gets endpoints shaped for it, instead of reusing the web app's. A separate API service earns its place when other teams or other languages need it ([Microservices](./02-microservices.md)).

## Trade-offs

| | Server components, actions and a DAL | Route handlers in the same app | A separate API service |
|---|---|---|---|
| Who can call it | Your Next.js app | Anyone over HTTP | Anyone over HTTP |
| Extra hop for your own pages | None | One, if your pages call it | One per call |
| Deploys | One | One | Two, kept in step |
| Where authorization lives | The DAL | The DAL, called by each handler | The API, again in the app, or nowhere |
| Best for | Your own web app | Mobile apps, webhooks, partners | Several teams or languages |

## Numbers to remember

- One frontend needs no separate API. Add HTTP endpoints when a second kind of client arrives.
- Every call your server makes to its own API is a full HTTP round trip: about 1.3 ms even on one machine in our test ([Microservices](./02-microservices.md)), plus the distance between servers.
- Write one DAL function per question the app asks, like "my notes", not one per table.

## Where it bites a vibe-coded app

You ask for "a proper API layer" for the dashboard. The AI writes an Express app, and the Next.js page calls it:

```tsx
// app/dashboard/page.tsx: the Next.js page calls our own API over HTTP.
import { cookies } from "next/headers";

type Note = { id: string; content: string; created_at: string };

export default async function Dashboard() {
  const res = await fetch(`${process.env.API_URL}/notes`, {
    headers: { cookie: (await cookies()).toString() }, // pass the session along and hope
    cache: "no-store",
  });
  const notes = (await res.json()) as Note[];
  return <ul>{notes.map((n) => <li key={n.id}>{n.content}</li>)}</ul>;
}
```

```ts
// api/server.ts: the Express app.
app.get("/notes", async (_req, res) => {
  const { data } = await supabaseAdmin.from("notes").select("*"); // secret key: no session, no RLS
  res.json(data);
});
```

Every page load now makes an extra round trip. `/notes` is public and returns every user's notes to anyone who calls it: the dashboard checked who was signed in, and the API didn't. There are two apps to deploy, and `API_URL` must be right in every environment. When someone finally adds an auth check, it often ends up in both places, written slightly differently.

The fix: delete the Express app, and put the read in a data access layer. With the template's helpers:

```ts
// src/data/notes.ts
import "server-only";
import { cache } from "react";
import { createClient, getUserId } from "@/lib/supabase/server";

export type NoteDTO = { id: string; content: string; createdAt: string };

// Who's asking, are they allowed, and only the fields the page shows. Every caller comes through here.
export const listMyNotes = cache(async (): Promise<NoteDTO[]> => {
  const userId = await getUserId(); // verifies the session token
  if (!userId) throw new Error("Not signed in");

  const supabase = await createClient(); // the user's own session, so Row Level Security applies too
  const { data, error } = await supabase
    .from("notes")
    .select("id, content, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw new Error("Couldn't load notes");
  return data.map((n) => ({ id: n.id, content: n.content, createdAt: n.created_at }));
});
```

```tsx
// app/dashboard/page.tsx
import { listMyNotes } from "@/data/notes";

export default async function Dashboard() {
  const notes = await listMyNotes(); // a function call: no extra hop, no second deploy
  return <ul>{notes.map((n) => <li key={n.id}>{n.content}</li>)}</ul>;
}
```

React's `cache` means that if the layout and the page both ask for the notes during one request, the query runs once. If a mobile app arrives later, its versioned route handler checks the app's token and calls into this same layer. It doesn't get a second copy of the rules.

## Tell your AI

```text
Review how this app's pages get their data. Don't change any code yet.
1. List every place server components, server actions or route handlers fetch from our own app or our own API over HTTP (fetch to localhost, API_URL, our domain). For each, propose calling a server-only function directly instead.
2. List every database query outside a single data access layer (for example src/data/). For each: who's allowed to run it, and where that's checked.
3. List every HTTP endpoint (route handlers, a separate API). For each: who calls it (our pages, a mobile app, partners, nobody), how it authenticates the caller, and whether it calls the same data access layer.
4. Flag any endpoint that uses the Supabase secret key on behalf of a user.
5. If there's a separate backend only our own web app uses, propose merging it into the Next.js app.
```

## Check your code

- [ ] Server components and server actions never fetch from your own app or API over HTTP.
- [ ] Every query lives in a `server-only` data access layer that checks who's asking.
- [ ] DAL functions return only the fields the caller needs.
- [ ] Route handlers exist only for outside clients, are versioned, and call the same layer.
- [ ] No endpoint answers a user's request with the secret key.

## Check yourself

1. Why is a server component calling your own `/api/notes` route slower, even on the same server?
2. The dashboard redirects signed-out visitors. Why doesn't that protect the Express API it calls?
3. When should you add HTTP endpoints next to your server components and actions?

**Answers**

1. It's an HTTP request out and back in, through the network stack and a second handler, instead of a function call. Next.js's guide calls it an extra HTTP round trip.
2. The API is a separate public endpoint. Anyone can call it directly, without the page and without its redirect, so it must check who's asking itself, which is why the checks belong in one shared layer.
3. When a client other than your Next.js app needs the data: a mobile app, a partner, a webhook sender. Keep those endpoints thin and versioned, and call the same data access layer.

## Go deeper

- [Backend for Frontend](https://nextjs.org/docs/app/guides/backend-for-frontend) (Next.js): route handlers as public endpoints, and why server components shouldn't call them.
- [Data Security](https://nextjs.org/docs/app/guides/data-security) (Next.js): the data access layer, DTOs, and auditing server actions.
- [Backends For Frontends](https://samnewman.io/patterns/architectural/bff/) (Sam Newman): the original pattern, and one backend per user experience.
