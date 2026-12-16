---
title: "Microservices"
description: "When splitting an app into separately deployed services pays off and what it costs: a network hop per call, availability that multiplies, distributed transactions, the shared-database anti-pattern, Conway's law, and migrating gradually with the strangler fig."
level: scale
---

## What it is

**Microservices** split an app into small services, each built and deployed on its own, that talk to each other over the network. A service is independent only if it can deploy without the others changing too. James Lewis and Martin Fowler's 2014 article adds that each one owns its data: "Microservices prefer letting each service manage its own database". Microservices are a street of separate shops: each runs itself, and they trade by courier.

## Why it matters

Microservices mainly solve a people problem: many teams that need to ship without waiting for each other. Fowler calls their cost the "microservice premium" and is blunt: "The majority of software systems should be built as a single monolithic application", and "don't even consider microservices unless you have a system that's too complex to manage as a monolith." With one or two developers, the premium buys nothing ([Monoliths and modular monoliths](./01-monolith-and-modular-monolith.md)).

## How it works

**When they pay off.**

- Many teams that need to deploy independently.
- Parts with very different scaling needs, like a video encoder next to a web app.
- Parts that need isolation: tighter access around payments, or a crash-prone component.

If none of these apply, a modular monolith gives you the boundaries without the bill.

**What they cost.**

- **A network hop per call.** A function call becomes a request that can be slow, fail, or end in "unknown" ([Why distributed is hard](../03-distributed-systems/01-why-distributed-is-hard.md)). Lewis and Fowler: "Remote calls are more expensive than in-process calls, and thus remote APIs need to be coarser-grained". We timed one function, called directly and over HTTP, on one machine (Node 24, keep-alive on):

  ```text
  node v24.22.3, 2000 calls each, same machine
  in-process call:     0.388 microseconds per call
  HTTP over localhost: 1284.0 microseconds per call
  ```

  A second run gave 0.103 and 1288.2. Between real machines, add the distance ([Latency and bandwidth](../00-foundations/08-latency-and-bandwidth.md)), and a chain of calls pays it at every link.
- **Availability multiplies.** A request that passes through five services needs all five up at once ([Redundancy and failover](../04-reliability-and-ops/02-redundancy-and-failover.md)). At 99.9% each, 0.999⁵ ≈ 99.50%: about 3.6 hours down in a 30-day month, against 43 minutes for one.
- **Distributed transactions.** A change that touches two services' data can't be one database transaction. It becomes a saga with compensations ([Distributed transactions and sagas](../03-distributed-systems/07-distributed-transactions-and-sagas.md)).
- **Operations.** Deploys, logs and alerts for each service, plus tracing across them ([Logs, metrics and traces](../04-reliability-and-ops/06-logs-metrics-and-traces.md)).

Segment's engineers wrote up what this cost them. One service per integration grew to "over 50 new destinations, and that meant 50 new repos"; shared code drifted until "all of them were using different versions of these shared libraries"; in the end, "3 full-time engineers spending most of their time just keeping the system alive." They merged "over 140 services into a single service."

**The shared-database anti-pattern.** This is splitting the code into services while they all keep reading and writing the same tables. microservices.io lists what it costs: "Development time coupling", where a developer "will need to coordinate schema changes with the developers of other services that access the same tables", and "Runtime coupling - because all services access the same database they can potentially interfere with one another." You pay for the network and keep the coupling: a **distributed monolith**. The alternative is to "Keep each microservice's persistent data private to that service and accessible only via its API."

```text
  distributed monolith                    services that own their data

  [app] --HTTP--> [billing]               [app] --HTTP, timeout, key--> [billing]
     |               |                       |                              |
     v               v                       v                              v
   one database, the same tables          app's tables              billing's tables
   (rename a column: both break)          (only billing's API touches these)
```

**Conway's law.** In 1968, Mel Conway wrote that organizations that design systems "are constrained to produce designs which are copies of the communication structures of these organizations". Service boundaries that don't match team boundaries turn each feature into a negotiation between teams. One team has one communication structure, which is the case for a monolith in a sentence.

**The strangler fig.** When a monolith really has outgrown one deploy, don't rewrite it: move one piece at a time behind a facade. In Microsoft's description, "A façade (proxy) intercepts requests that go to the back-end legacy system", and "The façade routes these requests either to the legacy application or to the new services."

```text
  step 1                    step 2                          step 3

  facade --> monolith       facade --> monolith             facade --> new services
                                  \--> /billing --> new     (monolith retired)
```

Start with the module that has the cleanest boundary and the clearest reason to leave.

## Trade-offs

| | Modular monolith | Microservices |
|---|---|---|
| Deploys | One, for everyone | One per service, independently |
| Scaling | The whole app scales together | Each service on its own |
| A crash | Can take the app down | Stays in one service, if callers degrade gracefully |
| Calls between parts | Function calls | Network requests: timeouts, retries, idempotency |
| Changes across parts | One transaction | Sagas |
| Running it | One app to deploy and watch | Deploys, logs, alerts and on-call per service |

## Numbers to remember

- A call over HTTP cost about 1.3 ms on one machine, against well under a microsecond in-process, before any distance.
- Five services in series at 99.9% each: about 99.5%, roughly 3.6 hours down a month.
- Services follow teams: one team usually means one deploy.

## Where it bites a vibe-coded app

You ask the AI to "split billing into its own service". It creates a second app in the same Supabase project, using the secret key on the same tables, and the main app calls it:

```ts
// The main app: upgrade a project by calling the new billing service.
export async function upgradeToPro(projectId: string) {
  const res = await fetch(`${process.env.BILLING_URL}/charge`, {
    method: "POST",
    body: JSON.stringify({ projectId, plan: "pro" }),
  }); // no timeout, no idempotency key
  if (!res.ok) throw new Error("Billing failed");
}

// The billing service: same database, same tables, secret key.
export async function markUpgraded(projectId: string) {
  await supabaseAdmin.from("projects").update({ plan: "pro" }).eq("id", projectId);
}
```

Rename `plan` and both apps break, in two deploys that must go out in order. A slow billing service hangs the main app's request, with no timeout, and a second click may charge twice. And the secret key now lives in a second place.

For most apps, the fix is to make billing a module again. If it really must stand alone, it owns its tables, publishes a versioned API ([APIs and REST](../01-building-blocks/01-apis-and-rest.md)), and the app calls it like any outside service:

```ts
// The key is created once per upgrade and saved with it, so a retry reuses it.
export async function upgradeToPro(projectId: string, idempotencyKey: string) {
  const res = await fetch(`${process.env.BILLING_URL}/v1/upgrades`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ projectId, plan: "pro" }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`Billing returned ${res.status}`);
  return (await res.json()) as { upgradeId: string; status: "pending" | "active" };
}
```

Billing then reports the result through its own API or an event, never by writing the app's tables ([Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)).

## Tell your AI

```text
Before splitting anything into a service, answer these. Don't change any code yet.
1. Which of these applies: several teams that need separate deploys, very different scaling needs, or a part that needs isolation? Name it, or say none does.
2. For each existing or proposed service: which tables does it read or write? Flag any table used by more than one service.
3. For each call between services: its timeout, its retries, whether writes carry an idempotency key, and what the caller does when the service is down.
4. Which user actions now change data in more than one service? For each, how is a failure halfway handled?
5. If no reason in step 1 applies, propose turning the services back into modules of one app, keeping their boundaries.
```

## Check your code

- [ ] Every service exists for a reason you can name: separate deploys, scaling or isolation.
- [ ] No two services read or write the same tables.
- [ ] Every call between services has a timeout, and every write carries an idempotency key.
- [ ] Every action that spans services is a saga, or is redesigned so it doesn't span them.
- [ ] One request can be traced across all the services it touches.

## Check yourself

1. Two services share one Postgres database and its tables. Why isn't that independence?
2. A page's request passes through four services, each 99.9% available. What's the best the page can do, roughly?
3. How does the strangler fig avoid a big-bang rewrite?

**Answers**

1. A schema change in one can break the other, so they deploy together, and a heavy query from one slows the other.
2. 0.999⁴ ≈ 99.6%, about 2.9 hours down in a 30-day month, before any bug of your own.
3. A facade sends each route to the old app or the new service, so you move one piece at a time and can send traffic back.

## Go deeper

- [Microservice Premium](https://martinfowler.com/bliki/MicroservicePremium.html) (Martin Fowler): why the cost only pays off for systems too complex to manage as one app.
- [Microservices](https://martinfowler.com/articles/microservices.html) (James Lewis and Martin Fowler): the original description, including decentralized data and the cost of remote calls.
- [Strangler Fig pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/strangler-fig) (Microsoft): migrating behind a facade, and when not to.
