---
title: "Consistent hashing"
description: "Why hash mod N reshuffles almost every key when you add a server, how the hash ring and virtual nodes fix it, rendezvous hashing as the simpler option, and where caches, CDNs and sharded databases already do it for you."
level: deep
---

## What it is

When data is spread over several servers, something must decide which server holds each key. A **hash** turns a key like `user:42` into a large number that looks random but is always the same for that key. **Consistent hashing** uses it to pick a server in a way that, when a server is added or removed, only a small share of keys move. Most founders never write it: it lives inside caches, CDNs, load balancers and sharded databases. It's worth knowing for the day a cache goes cold because someone "just added a server".

## Why it matters

The obvious way to pick a server is the remainder: `hash(key) % N`, where N is the number of servers. It spreads keys evenly until N changes. Go from 10 servers to 11 and almost every key now belongs to a different server.

For a cache, nearly every lookup misses at once and falls through to the database ([Caching](../01-building-blocks/09-caching.md)), just when you added a server because traffic was high. For a sharded database ([Partitioning and sharding](./05-partitioning-and-sharding.md)), it means moving nearly all the data.

## How it works

**Why mod N moves almost everything.** A key stays put only if its hash leaves the same remainder for N and N+1, which is true for about 1 key in N+1. From 10 to 11 servers, about 91% move, when only the 9% the new server should take needed to.

**The hash ring.** Treat the range of hash values as a circle. Hash each server's name to a point on it, and give each key to the first server clockwise from the key's own point. A new server lands at one point and takes only the keys between it and the server before it. This is the scheme Amazon's Dynamo paper described in 2007.

```text
                  A
           k3 .---*---. k1
             *         *
            /           \           Each key belongs to the next server clockwise:
        C  *             *  B         k1 -> B     k2 -> C     k3 -> A
            \           /
             '.       .*  D (new)   Add D between B and k2:
               '--*--'                only k2 moves, to D; k1 and k3 stay put
                  k2
```

**Virtual nodes.** With one point per server, the gaps between points are uneven, so one server can own a much bigger arc than another. The fix is **virtual nodes**: put each server on the ring many times (`A#0`, `A#1` and so on, often 100 or more), so each owns many small arcs that even out. When a server leaves, its keys spread over all the others instead of landing on one neighbour.

**Rendezvous hashing**, also called highest random weight, is the simpler alternative, from 1996. For each key, score every server with `hash(server + key)` and pick the highest score. A new server wins only the keys where its score beats every old one, about 1/(N+1) of them. There's no ring, and it's about ten lines of code. The cost is one hash per server on every lookup, which is nothing for tens of servers.

**A simulation** in Node: 100,000 keys, SHA-256, going from 10 servers to 11. The ideal is 9.1% of keys moved, with every server at 1.00× its fair share.

| Method | Keys moved | Busiest server afterwards |
|---|---|---|
| `hash % N` | 90.9% | 1.02× fair share |
| Ring, 1 point per server | 6.8% | 1.88× |
| Ring, 100 points per server | 10.0% | 1.12× |
| Ring, 200 points per server | 9.2% | 1.08× |
| Rendezvous | 9.0% | 1.02× |

The one-point ring moved fewer keys only because the new server landed on a short arc: it got too few keys, while another server carried almost twice its share.

**Where you meet it without writing it.** nginx balances by `hash ... consistent`, the "ketama" method Memcached client libraries also use, with 160 points per server. When a few keys are very hot, even virtual nodes don't help, so Google's "consistent hashing with bounded loads" caps each server a little above average and passes the overflow clockwise. Vimeo added it to HAProxy.

## Trade-offs

| | `hash % N` | Ring with virtual nodes | Rendezvous |
|---|---|---|---|
| Keys moved when a server is added | Nearly all | About 1/(N+1) | About 1/(N+1) |
| Balance | Even | Even, with enough points | Even |
| Work per lookup | One hash | One hash and a search | One hash per server |
| Code | One line | A sorted ring, kept in sync | About ten lines |
| Fits | A server count that never changes | Many servers, inside tools | Tens of servers, in your own code |

## Numbers to remember

- `% N` moves about N/(N+1) of keys when you add a server: 91% going from 10 to 11.
- Consistent and rendezvous hashing move about 1/(N+1): 9% going from 10 to 11.
- One point per server left the busiest server with 1.88× its share in the simulation; 100 to 200 points per server brought it to about 1.1×.

## Where it bites a vibe-coded app

You ask the AI to spread a cache over several Redis servers, or to send each customer's jobs to the same worker. It writes:

```ts
function hash(key: string): number {
  let h = 0;
  for (const c of key) h += c.charCodeAt(0); // "user:12" and "user:21" get the same number
  return h;
}

const server = servers[hash(key) % servers.length]; // the cache server that holds this key
```

Two bugs. Adding up character codes is a poor hash: in a simulation, the 100,000 keys `user:0` to `user:99999` produced only 136 different numbers, and over 50 servers the busiest got 3.07× its fair share while some got nothing. And `% servers.length` means an 11th server moves 65.6% of keys with this hash, 90.9% with a good one. Every moved key is a cache miss, all at once, and the database takes the stampede.

The fix: use the tool's built-in first. In nginx (checked with `nginx -t` on 1.30.8):

```nginx
upstream cache_servers {
  hash $request_uri consistent;   # ketama: adding a server moves only a few keys
  server 10.0.0.1;
  server 10.0.0.2;
  server 10.0.0.3;
}
```

For a cache client, turn on its consistent or "ketama" option. If you really must pick a server in your own code, use rendezvous hashing on Node's built-in `node:crypto`:

```ts
import { createHash } from "node:crypto";

// Rendezvous hashing: every server scores the key, and the highest score wins.
// A new server takes only the keys it now wins; no other key moves.
export function pickServer(key: string, servers: readonly string[]): string {
  let best: string | undefined;
  let bestScore = -1n;
  for (const server of servers) {
    // "\0" between the parts, so "a" + "bc" and "ab" + "c" hash differently.
    const score = createHash("sha256").update(`${server}\0${key}`).digest().readBigUInt64BE(0);
    if (score > bestScore) [best, bestScore] = [server, score];
  }
  if (best === undefined) throw new Error("pickServer needs at least one server");
  return best;
}
```

Its limits: every copy of your app must use the same server names. Order doesn't matter, but renaming a server moves keys like adding one. And anyone can compute SHA-256, so a user who chooses keys can pick ones that all land on one server; don't let user input alone decide placement where that would hurt.

## Tell your AI

```text
Find every place this app chooses a server, shard, worker or cache node from a key: anything like servers[hash % n], a modulo over a list of hosts or connections, or a hand-written hash function (character-code sums, string length, Java-style hashCode). For each, tell me:
1. What happens to existing keys when a server is added or removed, as a percentage.
2. Whether the hash spreads real keys evenly (check it on a sample of our actual keys).
3. Whether the tool we use already has consistent hashing built in (nginx "hash ... consistent", the Redis or Memcached client's ring or ketama option, the database's own sharding), and how to turn it on.
If we must keep our own code, propose rendezvous hashing with SHA-256 from node:crypto, and list every place the server list is defined so they stay identical.
Don't change any code yet.
```

## Check your code

- [ ] No `% servers.length` (or modulo over any list of hosts) decides where keys live.
- [ ] No hand-written hash: keys are hashed with SHA-256, the tool's built-in, or not by you at all.
- [ ] The tool's own consistent hashing is turned on where it exists.
- [ ] Every copy of the app reads the same list of server names.
- [ ] You've checked what share of keys moves when a server is added, before adding one.

## Check yourself

1. You have 4 cache servers using `hash % 4` and add a fifth. Roughly what share of cached keys stops being found?
2. Why does a hash ring need virtual nodes?
3. Why might you choose rendezvous hashing over a ring in your own code?

**Answers**

1. About 80%: a key stays only if its remainder is the same for 4 and 5, which happens for about 1 key in 5.
2. With one point per server, the arcs are uneven, so some servers own far more keys. Many points per server even them out, and a server that leaves spreads its keys over all the others.
3. It's about ten lines with no ring to keep in sync, balances evenly and moves the same small share of keys. Scoring every server per lookup is cheap for tens of servers.

## Go deeper

- [Dynamo: Amazon's highly available key-value store](https://www.allthingsdistributed.com/2007/10/amazons_dynamo.html) (Amazon): section 4.2 explains the ring and virtual nodes.
- [ngx_http_upstream_module: hash](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#hash) (nginx): the `consistent` option and what it changes.
- [Consistent hashing with bounded loads](https://research.google/blog/consistent-hashing-with-bounded-loads/) (Google Research): keeping hot keys from overloading one server.
