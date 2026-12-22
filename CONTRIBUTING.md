# Contributing

Thanks for helping make AI-built software safer.

## What helps most

- **Corrections.** Something outdated or wrong? Open an issue or PR with a link to the source (official docs preferred).
- **Real failure modes.** A way AI-built apps break that isn't covered yet. Describe what happened, why AI tends to do it, and how to prevent it.
- **Playbooks for other stacks.** Follow the shape of [`content/ship/playbooks/nextjs-supabase-vercel.md`](content/ship/playbooks/nextjs-supabase-vercel.md): free-tier reality, keys, auth patterns, data access, deploy, and a "things AI gets wrong" table.
- **Better prompts.** Show a before/after of what the prompt catches.

## Style

- Write for a smart founder who isn't a developer. Define jargon or avoid it.
- Every guide section ends in something checkable: a test, a checklist item, or a command.
- Prefer free tools. If something requires a paid plan, say so.
- Keep template code minimal and readable. No abstraction the example doesn't need.
- Name the version of any tool or library whose API you describe.
- Content is plain .md with frontmatter; relative links start with `./` or `../`.

## Writing a lesson

Lessons live in `content/learn/<part>/<NN-slug>.md`, for example `content/learn/00-foundations/04-dns.md`. The number prefix in the filename sets the order; don't edit `meta.json` to add a lesson.

**Frontmatter**

```yaml
---
title: "DNS"
description: "How a name like example.com becomes an address a computer can reach, which records your site and email need, and why changes take time to spread."
level: foundation
---
```

- `description` is one sentence. The `system-design` skill reads only descriptions to decide which lessons to open, so say what the lesson covers in the words someone asking about it would use.
- `level` is one of `foundation`, `builder`, `scale` or `deep`.

**Rules**

- Plain `.md`: no JSX, no raw HTML. Relative links start with `./` or `../`.
- 700–1,000 words of prose, 1,200 at most. Code blocks, diagrams, tables and URLs don't count.
- Diagrams are ` ```text ` blocks drawn in ASCII, so they read the same raw, on GitHub and on the site.
- Link to earlier lessons instead of explaining their topic again.

**Sections, in this order**

1. `## What it is`: 2–4 plain sentences. Define every term the first time it appears. One analogy is fine.
2. `## Why it matters`: what breaks, costs money or gets slow without it.
3. `## How it works`: the mechanism, with diagrams.
4. `## Trade-offs`: a table.
5. `## Numbers to remember`: rough figures and rules of thumb. Only include numbers you're confident are correct today.
6. `## Where it bites a vibe-coded app`: a concrete failure AI tools write by default, with a short code or config snippet where it helps.
7. `## Tell your AI`: one ` ```text ` block with a copy-paste prompt the reader gives their coding agent.
8. `## Check your code`: a short checklist for reviewing what the agent wrote.
9. `## Check yourself`: 3 questions, then an "Answers" list below them.
10. `## Go deeper`: 1–3 free, authoritative links (official docs, RFCs, MDN, well-known engineering posts). Open every link before you add it.

**Voice:** match `content/ship/`: plain, direct and honest, with no hype and no filler. Write for a founder who has never studied computer science. A developer should still learn something.

## Writing a case study

Case studies live in `content/learn/09-case-studies/<NN-slug>.md`, for example `content/learn/09-case-studies/01-url-shortener.md`. Each one designs a common product end to end with the earlier lessons. It applies them; it doesn't prove them again.

**Frontmatter:** the same three fields as a lesson.

```yaml
---
title: "URL shortener"
description: "Designing a URL shortener: short codes that can't be enumerated, 301 versus 302 redirects and what each does to click analytics, caching the hot redirect path, and handling abuse: phishing links, reports and takedowns, and open redirects."
level: builder
---
```

**Rules**

- Plain `.md`: no JSX, no raw HTML. Relative links start with `./` or `../`.
- At most 1,800 words of prose. Code blocks, diagrams, tables and URLs don't count.
- Link the lesson that proves a point instead of demonstrating it again. A fact no earlier lesson establishes needs a primary source (official docs, an RFC, the vendor's own page), checked when you write it.
- Every estimate shows its arithmetic.
- Every SQL snippet runs as written on Postgres 17, on Supabase's image if it uses `auth`, Supabase roles or extensions. Any output you show is real and labelled.
- Diagrams are ` ```text ` blocks drawn in ASCII.

**Sections, in this order**

1. `## The problem`: what's being built and for whom, in 2–4 sentences.
2. `## Requirements`: functional (what it does), non-functional (how fast, how available, how safe), and the numbers you design for: users, requests, data.
3. `## Estimates`: requests per second, storage and cost, with the arithmetic shown ([Back-of-the-envelope math](content/learn/00-foundations/09-back-of-the-envelope-math.md)).
4. `## API`: the endpoints or server actions, and who may call each.
5. `## Data model`: SQL that runs: tables, keys, constraints, indexes and Row Level Security policies.
6. `## Design`: a ` ```text ` diagram of the parts and how a request flows through them, with a few sentences.
7. `## Deep dives`: the 2–3 hardest parts, each under a `###` heading, each linking the lessons that prove it.
8. `## What a vibe-coded version gets wrong`: what an AI tool writes by default, worst first, each with its fix.
9. `## Tell your AI`: one ` ```text ` block with a copy-paste prompt to build it safely.
10. `## Check your design`: a short checklist.
11. `## Go deeper`: 1–3 free, authoritative links. Open every link before you add it.

**Voice:** the same as a lesson.

## Template changes

Run `npm run check` in `template/` before opening a PR. CI runs the same checks.

## Releasing

The whole repo is the Claude Code plugin, and plugin users stay on the version they installed until the `version` in `.claude-plugin/plugin.json` changes. So a change to `skills/`, `prompts/`, `content/`, `agent-rules/`, `guardrails/` or `INSTALL.md` reaches them only in a release:

1. Bump `version` in `.claude-plugin/plugin.json`: patch for fixes, minor for new lessons, prompts or commands, major when a command is renamed or removed. Don't also set a version in `marketplace.json`.
2. Add an entry at the top of `CHANGELOG.md`.
3. Run `claude plugin validate . --strict` from the repo root. It must pass.
4. Tag the release `vX.Y.Z` and publish a GitHub release with the changelog entry as its notes.
