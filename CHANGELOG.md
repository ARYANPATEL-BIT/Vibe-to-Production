# Changelog

What changed in each release. Version numbers follow [Semantic Versioning](https://semver.org/). The Claude Code plugin's version is the one in `.claude-plugin/plugin.json`.

## [1.0.0] - 2026-12-22

The first release. Everything below is new.

### Rules: `agent-rules/`

- `AGENTS.md`: rules your AI coding agent reads every session, covering security, dependencies, the database, reliability and scale, tests, actions that need your OK first, and what "done" means.
- `CLAUDE.md` for Claude Code, which loads `AGENTS.md`.
- `.cursor/rules/production.mdc` for Cursor.
- `.claude/settings.json`, which stops Claude Code from reading or editing your `.env` files and asks you before it runs `git push`, `supabase db push` or `vercel`.

### Prompts: `prompts/`

Seven copy-paste prompts, one for each phase: plan (writes a `SPEC.md`), build, review, security audit, launch readiness (a GO, GO WITH RISKS or NO GO verdict), incident, and design (writes a `DESIGN.md` from your numbers, plus a decision record for each choice that's hard to reverse).

### Guardrails: `guardrails/`

- A CI workflow that runs lint, type checks, tests, the build and a dependency audit on every push to `main` and every pull request.
- A security workflow that scans for leaked secrets with TruffleHog and for risky code with Semgrep, on every push to `main`, every pull request and again every Monday.
- An optional nightly database backup for Supabase, encrypted and kept for 14 days. Use it only in a private repo.
- Git hooks (lefthook) that block secrets, `.env` files and lint errors before a commit, and run type checks and tests before a push.
- Weekly Dependabot updates for npm packages and GitHub Actions, and a pull request template.

### Starter template: `template/`

A small notes app on Next.js 16 and Supabase with the production basics already wired: email sign-in, row-level security with a two-account check script, input validation, rate limiting, security headers, error tracking with Sentry, structured logs, a health check endpoint, bounded queries and tests. `npm run check` runs lint, type checks, tests and the build.

### Claude Code plugin

Install it with `/plugin marketplace add ARYANPATEL-BIT/Vibe-to-Production`, then `/plugin install vibe@vibe-to-prod`. It adds nine skills:

- `/vibe:setup` installs the rules and guardrails into your project and adapts them to your stack.
- `/vibe:plan`, `/vibe:design`, `/vibe:build`, `/vibe:review`, `/vibe:audit`, `/vibe:launch` and `/vibe:incident` run the matching prompt against your project.
- `/vibe:system-design` answers an architecture decision for your project from the lessons. Claude also uses it on its own when such a decision comes up.

For agents other than Claude Code, `INSTALL.md` does the same setup from a single pasted prompt.

### Learn: the system design curriculum in `content/learn/`

11 parts: 80 lessons and 12 case studies.

| Part | Lessons |
|---|---|
| Foundations | 9 |
| Building blocks | 13 |
| Scaling | 9 |
| Distributed systems | 8 |
| Reliability and ops | 9 |
| Security by design | 8 |
| Architecture patterns | 7 |
| Data at scale | 5 |
| AI systems | 8 |
| Case studies | 12 case studies |
| The method | 4 |

Every lesson has a prompt to give your AI, a checklist for reviewing what it wrote, and three questions to check yourself. Every case study designs a common product end to end, with estimates, a data model, a copy-paste prompt and a checklist for your design.

### Ship it: the guides in `content/ship/`

11 plain-language guides, from where to start and planning before you prompt through security, data access, scalability, reliability, observability, payments, legal and privacy, testing and being ready for customers. Also a pre-launch checklist marked blocker or should-fix, and a playbook for Next.js + Supabase + Vercel.

### Website: `site/`

- Everything in `content/` as a website at https://aryanpatel-bit.github.io/Vibe-to-Production/, built and deployed by GitHub Actions.
- Search, a learning paths page that sorts every lesson into two paths, and "Get it" pages that show the plugin, prompts, rules and guardrails straight from the repo.
- `llms.txt` and `llms-full.txt`, plain-text versions for AI tools.
- A sitemap, a robots.txt, and a title, description, canonical link and social preview card on every page.
