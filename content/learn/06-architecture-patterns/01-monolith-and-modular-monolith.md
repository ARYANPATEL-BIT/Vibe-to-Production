---
title: "Monoliths and modular monoliths"
description: "One deployable app with modules that have real boundaries inside it, why most products should start as a monolith, what goes wrong when an AI designs microservices for ten users, and how to enforce module boundaries with ESLint's no-restricted-imports."
level: builder
---

## What it is

A **monolith** is one app you build and deploy as a single unit: one codebase, one deploy, usually one database. A **modular monolith** is a monolith divided inside into **modules**, such as accounts, projects and billing, each with a small public interface and private code that the other modules don't touch. **Microservices** move those modules into separate apps that talk over the network ([Microservices](./02-microservices.md)). A modular monolith is one office building with walls between departments; microservices are separate buildings with a courier running between them.

## Why it matters

The template is a monolith, and so are most products that succeed in their first years. Martin Fowler's "Monolith First" puts it plainly: "Almost all the successful microservice stories have started with a monolith that got too big and was broken up", and "Almost all the cases where I've heard of a system that was built as a microservice system from scratch, it has ended up in serious trouble."

A monolith's real risk isn't size. It's that any file can import any other. After a few months of AI-written features, the checkout page queries billing's tables, billing reaches into accounts, and a change in one place breaks something far away. That tangle is why teams want to split up. Boundaries inside the app fix it, without putting a network in between.

## How it works

```text
  one Next.js app, one deploy, one database
  +-------------------------------------------------------------+
  |  src/app (pages, server actions)                            |
  |        |                    |                    |          |
  |        v                    v                    v          |
  |  @/modules/accounts   @/modules/projects   @/modules/billing |
  |  +--------------+     +--------------+     +--------------+ |
  |  | index.ts     |     | index.ts ----+---->| index.ts     | |  public
  |  |--------------|     |--------------|     |--------------| |
  |  | private      |     | private      |     | stripe-      | |  private
  |  | files        |     | files        |     | client.ts    | |
  |  +--------------+     +--------------+     +--------------+ |
  +-------------------------------------------------------------+
               calls between modules are function calls
```

**A module is a folder.** Its `index.ts` is the public interface: the functions other code may call. Everything else in the folder is private. A call between modules is an ordinary function call: it can't time out or half-succeed, and when two modules change data together, it's one database transaction ([Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md)).

**Draw boundaries around the business, not the technology.** Draw "billing" and "projects", not "controllers" and "models". Each module owns its tables, and other modules ask it through its interface instead of querying those tables. If you're unsure where a line goes, wait: moving code between folders is a refactor, but moving it between services is a migration. As Fowler notes, "even experienced architects working in familiar domains have great difficulty getting boundaries right at the beginning."

**Enforce the boundaries, or they fade.** A folder convention is only a suggestion, and an AI agent will import whichever private file has the function it wants. ESLint's built-in `no-restricted-imports` rule turns the convention into a lint error, with no new library. Two patterns cover it: no importing past a module's `index.ts`, and no `../` imports that climb out of a folder:

```js
// eslint.config.mjs
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const config = [
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            regex: "^@/modules/[^/]+/.+",
            message: "Import another module only through its index: @/modules/<name>.",
          },
          {
            regex: "^\\.\\./",
            message: "Don't reach out of your folder. Import other modules as @/modules/<name>.",
          },
        ],
      }],
    },
  },
  { ignores: [".next/**", "node_modules/**", "next-env.d.ts"] },
];

export default config;
```

Inside a module, files import each other with `./`. Between modules, the only allowed path is `@/modules/<name>`. Keep each module's files in its own folder: a subfolder that needs a file from its parent would need an exception. The rule also has one documented gap: "It applies to static imports only, not dynamic ones." An `await import(...)` gets past it, so look for those in review.

**Why start here.** One deploy, one set of logs, one transaction, one thing to roll back ([Deploys, rollbacks and feature flags](../04-reliability-and-ops/08-deploys-rollbacks-and-feature-flags.md)). A monolith still scales: you run more copies of it ([Vertical and horizontal scaling](../02-scaling/02-vertical-and-horizontal-scaling.md)), and on Vercel that happens for you. If one module later needs its own deploy or its own scaling, a module with a clean interface is the easy one to pull out.

## Trade-offs

| | Monolith, no boundaries | Modular monolith | Microservices |
|---|---|---|---|
| Deploys | One | One | One per service |
| Call between parts | Function call | Function call through an index | Network request that can fail or time out |
| Changes across parts | One transaction | One transaction | Sagas and compensations |
| Teams shipping independently | No | No | Yes |
| What enforces boundaries | Nothing | A lint rule and review | The network |
| Main risk | Everything depends on everything | A boundary in the wrong place, still cheap to move | Every cost of a distributed system |

## Numbers to remember

- A call between modules takes well under a microsecond; the same call over HTTP took about 1.3 ms on one machine in our test ([Microservices](./02-microservices.md)).
- One deploy for the whole app, until several teams need to ship on their own schedules.
- Split a module out for a reason you can name: its own deploys, scaling or isolation. "The code is big" isn't one.

## Where it bites a vibe-coded app

You ask the AI to "make it scalable". The app has ten users. It proposes:

```yaml
# docker-compose.yml
services:
  gateway:  { build: ./gateway, ports: ["3000:3000"] }
  users:    { build: ./users }
  projects: { build: ./projects }
  billing:  { build: ./billing }
  notify:   { build: ./notify }
```

That's five apps to build, deploy, monitor and keep in step. Upgrading a project to Pro now goes from the gateway to projects, to billing over HTTP, to Stripe, then to notify. Each arrow can fail on its own ([Why distributed is hard](../03-distributed-systems/01-why-distributed-is-hard.md)). "Charge, then upgrade" now spans two services' databases, so it needs a saga ([Distributed transactions and sagas](../03-distributed-systems/07-distributed-transactions-and-sagas.md)). None of this is faster for ten users, or for ten thousand.

The fix: one app, a few modules, and the lint rule. Billing's public interface:

```ts
// src/modules/billing/index.ts: the only file other modules may import.
import { createCharge } from "./stripe-client";

export async function chargeForPlan(customerId: string, plan: "pro" | "team"): Promise<string> {
  const charge = await createCharge(customerId, plan === "pro" ? 2_000 : 5_000);
  return charge.id;
}
```

Projects calls it like any other function:

```ts
// src/modules/projects/upgrade.ts
import { chargeForPlan } from "@/modules/billing";

export async function upgradeProject(customerId: string): Promise<string> {
  return chargeForPlan(customerId, "pro");
}
```

And here are the two imports an agent reaches for when it wants one private function. We ran the config above against them (ESLint 10.14.0, eslint-config-next 16.4.4; the file path is shortened):

```ts
// src/modules/projects/shortcut.ts
import { createCharge } from "@/modules/billing/stripe-client";
import { createCharge as again } from "../billing/stripe-client";
```

```text
src\modules\projects\shortcut.ts
  2:1  error  '@/modules/billing/stripe-client' import is restricted from being used by a pattern. Import another module only through its index: @/modules/<name>     no-restricted-imports
  3:1  error  '../billing/stripe-client' import is restricted from being used by a pattern. Don't reach out of your folder. Import other modules as @/modules/<name>  no-restricted-imports

✖ 2 problems (2 errors, 0 warnings)
```

ESLint exited with code 1; with that file removed, it exited with 0. A re-export (`export { createCharge } from "@/modules/billing/stripe-client"`) was caught too. TypeScript passed every version: to `tsc`, a private import is a valid import. Only the lint rule knows the file is private, so run `npm run lint` in CI.

## Tell your AI

```text
Don't split this app into services. Organise it as a modular monolith, and don't change behaviour.
1. Propose modules by business area (for example accounts, projects, billing). Each is a folder under src/modules/<name> with an index.ts that exports its public functions. List which tables each module owns.
2. List every import today that would cross a boundary: code importing another module's private file, or querying another module's tables directly.
3. Add ESLint's built-in no-restricted-imports rule, with no new packages: forbid "@/modules/<name>/..." past the index, and "../" imports, with messages that explain the rule. Show me the lint output before fixing anything.
4. List every dynamic import() between modules: the rule doesn't check them.
5. If you think a module should become a separate service, name it and say what it needs that a module can't give it.
```

## Check your code

- [ ] Each module has one `index.ts`, and other code imports only that.
- [ ] `npm run lint` fails on an import of another module's private file, and CI runs it.
- [ ] No module queries another module's tables directly.
- [ ] No dynamic `import()` reaches into another module.
- [ ] There's one deploy, unless you can name what a second one buys you.

## Check yourself

1. Your monolith is getting tangled. Why isn't moving to microservices the first fix?
2. What does the lint rule catch that TypeScript doesn't?
3. Why add module boundaries early, when everything could live in one folder?

**Answers**

1. The tangle comes from missing boundaries. Microservices add boundaries plus a network, separate deploys and distributed transactions. A modular monolith adds only the boundaries.
2. Imports of a module's private files. They're valid TypeScript, so `tsc` passes; only the rule knows that billing's `stripe-client.ts` is private.
3. Boundaries are cheap to move inside one app, and they're what make it possible to pull a module out later. Without them, everything depends on everything and nothing can be split.

## Go deeper

- [Monolith First](https://martinfowler.com/bliki/MonolithFirst.html) (Martin Fowler): why successful microservice systems usually started as monoliths.
- [no-restricted-imports](https://eslint.org/docs/latest/rules/no-restricted-imports) (ESLint): every option for the rule, including `patterns`, `regex` and custom messages.
