---
title: "Choosing an API style"
description: "REST, GraphQL, gRPC and RPC-style calls like server actions and tRPC: what each is good at, what each costs, and why most early apps need only one."
level: builder
---

## What it is

An API style is the shape your requests and responses take. **REST** names resources with URLs and acts on them with HTTP methods ([APIs and REST](./01-apis-and-rest.md)). **GraphQL** has a single endpoint; the client sends a query listing exactly the fields it wants. **gRPC** defines functions in a schema file and sends compact binary messages, mostly between servers. **RPC-style** calls (remote procedure calls), like Next.js server actions and tRPC, let your frontend call a server function as if it were an ordinary function in your code.

## Why it matters

Each style is a different way to expose your data, and each has its own rules for authentication, caching, errors and limits. Every style you add is another surface to secure and monitor. AI tools reach for whichever style they saw most for your framework, and sometimes mix three in one app: server actions for forms, REST routes for the same data, and a GraphQL layer "for flexibility". That's three places to forget an access check.

The other risk is the opposite: an RPC-style call looks like a local function, so it's easy to forget it's a public endpoint anyone can call.

## How it works

The same request, "show project 7 and its tasks", in each style:

```text
  REST         GET /projects/7            -> {"id": 7, "name": "Launch", ...}
               GET /projects/7/tasks      -> [{"title": "Write copy", ...}, ...]
               Two requests; each returns a fixed shape.

  GraphQL      POST /graphql
               { project(id: 7) { name tasks { title } } }
               One request; the response has exactly these fields.

  gRPC         ProjectService.GetProject({ id: 7 })
               Binary message over HTTP/2; client code generated from a .proto file.

  Server       const project = await getProject(7)   // in your component
  action/tRPC  The framework turns the call into an HTTP request (a POST,
               for server actions) and runs the function on the server.
```

**REST** fits HTTP's design: `GET` responses can be cached by browsers and CDNs, every tool understands it, and any client in any language can call it. The cost is fixed shapes: a screen that needs data from five resources makes five requests, or you build special endpoints for it.

**GraphQL** lets each client ask for exactly what it needs in one request. That suits many different clients (web, iOS, partners) reading deeply connected data. The costs move to the server. Queries all go to one URL, so ordinary HTTP caching barely helps. A single query can ask for nested data thousands of rows deep, so you need depth and cost limits. And authorization has to be checked on every field and relationship, not just on the top-level query, because `project → members → email` is just another path through the graph.

**gRPC** uses Protocol Buffers, a schema language that generates matching client and server code in many languages. Messages are small and fast to parse. It's built for services calling each other inside your backend. Browsers can't call it directly; they need gRPC-Web and a proxy in front.

**Server actions and tRPC** give you end-to-end types in a TypeScript app: change the server function's arguments and the frontend fails to compile until you update the caller. tRPC does this with no schema and no code generation. Server actions go further and hide the request entirely. Both assume one codebase in TypeScript, and both are awkward for clients outside it, like a mobile app written in Swift.

Most early apps need one style for their own frontend, plus a few plain REST routes for things that aren't your frontend: webhooks from Stripe ([Webhooks](./03-webhooks.md)), a health check, a mobile app later.

## Trade-offs

| Style | Best fit | HTTP caching | Typed client | Who can call it easily | Main risk |
|---|---|---|---|---|---|
| REST | Public APIs, mobile apps, webhooks | Yes, for `GET` | With OpenAPI tooling | Anyone, any language | Many round trips for complex screens |
| GraphQL | Many clients reading connected data | Hard | Yes, generated from the schema | Anyone with a GraphQL client | Per-field authorization, runaway queries |
| gRPC | Service-to-service, many languages | No | Yes, generated from `.proto` | Servers; browsers need a proxy | Hard to debug by hand; tooling overhead |
| Server actions | Mutations in one Next.js app | No | Yes, automatically | Your Next.js frontend (and anyone sending a POST) | Forgetting it's a public endpoint |
| tRPC | Full-stack TypeScript apps | Possible for queries | Yes, inferred | TypeScript clients | Ties the API to one language |

## Numbers to remember

- One screen built from five REST calls made one after another, at 80 ms per round trip, spends 400 ms just travelling; one GraphQL query or server function call spends 80 ms ([Latency and bandwidth](../00-foundations/08-latency-and-bandwidth.md)).
- Next.js server actions accept request bodies up to 1 MB by default (`experimental.serverActions.bodySizeLimit`).
- Next.js runs server actions one at a time from each page, so they're for changes, not for loading data in parallel.

## Where it bites a vibe-coded app

You ask for a delete button on the project page. The page is behind login, so the AI writes an action with no checks. When Row Level Security blocks the delete, it "fixes" that by switching to the admin client:

```ts
"use server";
// Looks private: only the project page, behind login, calls it.
export async function deleteProject(projectId: string) {
  await supabaseAdmin.from("projects").delete().eq("id", projectId);
}
```

A server action is a public HTTP endpoint. Next.js gives it an ID that changes between builds, but the ID is in the JavaScript every visitor downloads, and the arguments are whatever the caller sends. Next.js checks the `Origin` header to stop other websites triggering it, but requests with no `Origin` header, like a script's, skip that check. And the login redirect on the page only decides what's rendered; it doesn't run when the action is called. Anyone who has loaded the page can delete any project by ID.

The fix: check who is calling, validate the input, and use the user's own session so Row Level Security applies (Next.js 16, `@supabase/supabase-js` 2.x, using the template's helpers):

```ts
"use server";
import { z } from "zod";
import { createClient, getUserId } from "@/lib/supabase/server";

export async function deleteProject(projectId: unknown) {
  const userId = await getUserId(); // verifies the session token
  if (!userId) throw new Error("Not signed in");

  const id = z.uuid().safeParse(projectId);
  if (!id.success) throw new Error("Invalid project");

  const supabase = await createClient(); // the user's session: RLS applies
  const { count, error } = await supabase
    .from("projects")
    .delete({ count: "exact" })
    .eq("id", id.data)
    .eq("owner_id", userId);

  if (error || count === 0) throw new Error("Not found");
}
```

The `owner_id` filter and the RLS policy check the same thing twice, so one mistake isn't a breach. If projects have several members with different roles, check the role, not just membership ([Data access](../../ship/03-data-access.md)).

## Tell your AI

```text
List every way this app's server can be called from outside: server actions, API routes, tRPC procedures, GraphQL resolvers. Make a table: name, what it does, how it checks who the caller is, how it checks they're allowed to touch this specific record, and how it validates input.

Then:
1. Flag any server action or procedure that relies on the page, layout or proxy for its login check instead of checking inside itself.
2. Flag any that use the Supabase secret/service-role key while handling a user's request.
3. If the app uses more than one API style for its own frontend, tell me whether we could drop one and what that would take.
4. If there's GraphQL: show me where depth or cost limits are set, and whether every relationship field checks authorization.
Don't change any code yet.
```

## Check your code

- [ ] Every server action, route and procedure checks the caller itself, and checks ownership of the specific record, not just "signed in".
- [ ] Inputs are validated with a schema (Zod or similar) inside each action.
- [ ] No user-triggered action uses the service-role or secret key.
- [ ] Your own frontend uses one API style; extra REST routes exist only for webhooks, health checks or other clients.
- [ ] If you use GraphQL: depth or cost limits are on, and nested fields check authorization.

## Check yourself

1. Your app is a single Next.js codebase with no mobile app. Which style should your frontend use for changes, and why?
2. Why is HTTP caching harder for GraphQL than for REST?
3. The page with the "Delete" button redirects signed-out visitors to the login page. Why doesn't that protect the delete action?

**Answers**

1. Server actions (or tRPC). One TypeScript codebase gets end-to-end types with no extra layer, and there's no outside client that needs REST yet.
2. GraphQL queries usually go to one URL as `POST` requests with the query in the body, so browsers and CDNs can't tell requests apart by URL. REST `GET /projects/7` has a URL that identifies exactly what it returns.
3. The redirect only controls what the page renders. The action is a separate public endpoint that can be called directly with any arguments, so it has to check the caller itself.

## Go deeper

- [Data security](https://nextjs.org/docs/app/guides/data-security) (Next.js): how server actions are exposed and how to check access inside them.
- [Learn GraphQL](https://graphql.org/learn/) (GraphQL Foundation): queries, schemas and how GraphQL compares to REST.
- [Introduction to gRPC](https://grpc.io/docs/what-is-grpc/introduction/) (gRPC): services, Protocol Buffers and where gRPC fits.
