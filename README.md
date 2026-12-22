# vibe-to-prod

**Vibe code it. Ship it like a professional.**

Read it as a website: **https://aryanpatel-bit.github.io/Vibe-to-Production/**

AI can build your app in a weekend. It won't, by default, make it safe to put in front of paying customers. This repo is the missing half: what production-ready actually means, written for founders who don't have a senior engineer to ask, plus the rules, prompts and automated checks that make your AI build it that way.

Built for non-developer founders and indie hackers using Claude Code, Cursor, Codex, Lovable, Bolt, Replit or any other AI coding tool.

---

## Why this exists

AI-built apps keep shipping with the same handful of holes:

- Databases anyone can read, because access rules were never written
- Secret API keys sitting in the browser for anyone to copy
- Paywalls bypassed from the browser console
- One unprotected endpoint running up a five-figure AI bill
- No backups, no error alerts, no idea anything broke until customers complain

None of these are hard to prevent. They're just invisible until they go wrong, and AI won't bring them up unless you ask.

## How it works: three layers

| Layer | Folder | What it does |
|---|---|---|
| **1. Rules** | [`agent-rules/`](agent-rules/) | Drop-in `AGENTS.md` / `CLAUDE.md` / Cursor rules. Your AI reads them every session and writes safer code by default |
| **2. Prompts** | [`prompts/`](prompts/) | Copy-paste prompts for each phase: plan, design, build, review, security audit, launch, incident |
| **3. Guardrails** | [`guardrails/`](guardrails/) | Git hooks and GitHub Actions that block secrets, broken builds, failing tests and vulnerable dependencies, no matter who wrote the code |

Plus the knowledge behind them:

| Folder | What's inside |
|---|---|
| [`content/ship/`](content/ship/) | Plain-language guides: security, data access, scalability, reliability, observability, payments, legal, testing, customer-readiness |
| [`content/ship/pre-launch.md`](content/ship/pre-launch.md) | The full go/no-go list, marked blocker vs. should-fix |
| [`content/ship/playbooks/`](content/ship/playbooks/) | Stack-specific guides. Currently: [Next.js + Supabase + Vercel](content/ship/playbooks/nextjs-supabase-vercel.md) |
| [`content/learn/`](content/learn/) | A system design curriculum in 11 parts, all written: 80 lessons and 12 case studies. Foundations, Building blocks, Scaling, Distributed systems, Reliability and ops, Security by design, Architecture patterns, Data at scale, AI systems, Case studies, and The method |
| [`site/`](site/) | The documentation website built from `content/`, live at [aryanpatel-bit.github.io/Vibe-to-Production](https://aryanpatel-bit.github.io/Vibe-to-Production/) |
| [`template/`](template/) | A small working Next.js + Supabase app with auth, row-level security, rate limiting, validation, logging, error tracking, security headers and tests already wired. Copy from it or start from it |

## Quick start

### Claude Code users

Install the plugin once. In Claude Code, run:

```text
/plugin marketplace add ARYANPATEL-BIT/Vibe-to-Production
/plugin install vibe@vibe-to-prod
```

Then open your project in Claude Code and run `/vibe:setup`. It adds the rules and guardrails, adapts them to your project, runs your checks and tells you what it changed.

| Command | What it does |
|---|---|
| `/vibe:setup` | Installs the rules and guardrails into your project |
| `/vibe:plan [what you want to build]` | Interviews you and writes a `SPEC.md` before any code is written |
| `/vibe:design [what you're building]` | Estimates your scale and writes a `DESIGN.md` with the simplest architecture that meets the numbers |
| `/vibe:system-design [the decision you're making]` | Answers an architecture decision for your project from the lessons, with the trade-off; Claude also uses it on its own when such a decision comes up |
| `/vibe:build [the feature or fix]` | Plans one feature, waits for your OK, builds it and runs the checks |
| `/vibe:review` | Reviews your latest changes like a skeptical senior engineer |
| `/vibe:audit` | Runs a full security audit of the whole app |
| `/vibe:launch` | Checks you're ready for real customers and gives a go / no-go verdict |
| `/vibe:incident [what's broken]` | Walks you through a production problem: stop the damage, find the cause, fix it |

### Updating the plugin

Claude Code doesn't update this plugin on its own unless you turn auto-update on. To get the latest version, run these in your terminal:

```text
claude plugin marketplace update vibe-to-prod
claude plugin update vibe@vibe-to-prod
```

Then run `/reload-plugins` in any Claude Code session that's already open, or start a new one. To update automatically from now on, run `/plugin` in Claude Code, open the **Marketplaces** tab, select `vibe-to-prod` and turn auto-update on. What changed in each version is in [CHANGELOG.md](CHANGELOG.md).

### Install in one prompt

Using Cursor, Codex or another agent? Open your project in it and paste this:

```text
Clone https://github.com/ARYANPATEL-BIT/Vibe-to-Production into a temporary folder outside this project, then follow its INSTALL.md to set it up here. Don't commit anything.
```

It works in Claude Code, Cursor, Codex and other agents that can run terminal commands. The agent adds the rules and guardrails, adapts them to your project, runs your checks and tells you what it changed. The full steps it follows are in [`INSTALL.md`](INSTALL.md).

Can't run terminal commands in your tool? Copy [`agent-rules/`](agent-rules/) and [`guardrails/`](guardrails/) into your project by hand, following the README in each folder.

**Starting a new project**
1. Read [`content/ship/00-start-here.md`](content/ship/00-start-here.md) (10 minutes).
2. Learn as you go: follow the "Ship it" path on the [learning paths page](https://aryanpatel-bit.github.io/Vibe-to-Production/paths), and read a lesson when you reach its topic.
3. Run the [plan prompt](prompts/01-plan.md) to produce your `SPEC.md`.
4. Run the [design prompt](prompts/07-design.md) to estimate your scale and produce a `DESIGN.md`.
5. On Next.js + Supabase? Copy [`template/`](template/) as your starting point.
6. Install the rules and guardrails with the [one-prompt install](#install-in-one-prompt), or copy [`agent-rules/`](agent-rules/) and [`guardrails/`](guardrails/) into your project by hand.
7. Build one feature at a time with the [build](prompts/02-build.md) and [review](prompts/03-review.md) prompts.
8. Before launch: [security audit](prompts/04-security-audit.md), [launch review](prompts/05-launch.md), [pre-launch checklist](content/ship/pre-launch.md).

**Already built something?**
1. Paste the [one-prompt install](#install-in-one-prompt) into your AI tool inside the project. (Manual fallback: copy [`agent-rules/`](agent-rules/) and [`guardrails/`](guardrails/) into it.)
2. Run the [security audit prompt](prompts/04-security-audit.md) in a fresh AI session.
3. Do the [two-account test](content/ship/03-data-access.md#the-two-account-test-do-this-before-every-launch) yourself.
4. Fix critical and high findings first, then work through the [pre-launch checklist](content/ship/pre-launch.md).

## The ten rules, if you read nothing else

1. **The browser belongs to the attacker.** Security only exists on the server and in the database.
2. **Secrets never reach the browser or git.** Anything with a `NEXT_PUBLIC_`/`VITE_` prefix is public.
3. **Every endpoint:** who's calling → are they allowed to touch *this* record → rate limit → validate input → then do the work.
4. **Every table with user data has row-level security**, with a policy for each action.
5. **Never use the admin database key for user requests.**
6. **Grant paid access only from verified payment webhooks**, never from the success page.
7. **Limit every list query, index every common filter**, and never query inside a loop.
8. **Back up, and test a restore**, before you have data you can't lose.
9. **Get alerted** on errors and downtime before customers notice.
10. **Review AI code in a fresh session**, and never let the AI edit a test to make it pass.

## Honest limits

This repo makes AI-built apps dramatically safer. It doesn't make them guaranteed safe. Nothing does, including code written by experienced engineers. Once you handle sensitive data (health, finance, children) or real revenue, pay for a professional security review. Use this repo to make that review short and cheap.

## Contributing

Found a mistake, an outdated pattern, or a failure mode we're missing? See [CONTRIBUTING.md](CONTRIBUTING.md). Playbooks for other stacks are especially welcome.

## License

[MIT](LICENSE)
