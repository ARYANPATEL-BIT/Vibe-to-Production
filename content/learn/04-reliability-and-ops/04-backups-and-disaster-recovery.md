---
title: "Backups and disaster recovery"
description: "RPO and RTO, what Supabase backs up on each plan and what it doesn't, logical versus physical backups and point-in-time recovery, keeping an encrypted copy off your provider, and the timed restore drill that proves a backup works."
level: builder
---

## What it is

A **backup** is a copy of your data from *before* something went wrong, that you can restore. **Disaster recovery** is the plan for getting back to work after losing data or a whole system. Two numbers describe it. The **RPO** (recovery point objective) is how much recent data you can afford to lose: with nightly backups, up to a day's worth. The **RTO** (recovery time objective) is how long you can afford to be down while you restore. Think of a document you save every hour: the RPO is the hour of work you might lose, and the RTO is how long it takes to find the last save and open it.

## Why it matters

Data is lost in ordinary ways: an AI agent "fixes" a migration by dropping a table, a `delete` runs without a `where`, a leaked key lets someone wipe rows, a project gets deleted. A read replica doesn't help, because it copies the mistake within moments ([Replication and read replicas](../02-scaling/04-replication-and-read-replicas.md)). Without a backup, the data is gone. With a backup nobody has restored, you only find out it's broken when you need it ([Reliability](../../ship/05-reliability.md#1-backups-youve-actually-restored)).

## How it works

**What Supabase keeps, by plan** (from its docs today):

```text
  Free         no automatic backups. Supabase recommends regular `supabase db dump` exports
               kept off-site.
  Pro          daily backups, last 7 days
  Team         daily backups, last 14 days
  Enterprise   daily backups, up to 30 days
  PITR add-on  Pro, Team and Enterprise: 7, 14 or 28 days of point-in-time recovery,
               about $100, $200 or $400 a month, not covered by the spend cap.
               Worst-case data loss (RPO): 2 minutes. Enabling it replaces daily backups.
```

**What those backups don't contain.** Supabase's docs are explicit: database backups "do not include objects you store via the Storage API", only their records, and they don't store passwords for custom roles. Restoring to an earlier point replaces the current database, and the project is unreachable while it runs. Deleting a project deletes its backups too.

**Logical and physical backups.** A **logical** backup is the data written out as SQL or an archive by `pg_dump`. It's portable: you can restore it into another project, another provider or a newer Postgres. A **physical** backup copies the database's own files. Combined with the stream of changes Postgres records (the write-ahead log), it allows **point-in-time recovery**: in the Postgres docs' words, restoring "the database to its state at any time since your base backup was taken". Supabase projects on recent Postgres versions get physical backups, which "are not available for direct download". So on Supabase you need your own logical dump if you want a copy you hold.

**An off-provider copy.** Your provider's backups live in your provider's account. If the project is deleted, the account is locked or compromised, or billing lapses, they go with it. Keep one copy somewhere else, made by `pg_dump` on a schedule. The optional [nightly backup workflow](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/guardrails/README.md#optional-nightly-database-backup) in this repo's guardrails does that for free with GitHub Actions.

**Encrypt it.** A dump contains everything: customers' emails, orders, and the `auth` schema's password hashes. Encrypt it before it leaves the machine that made it, keep it somewhere private, and store the key separately, in a password manager. Without the key, the backup is useless, so test that you can decrypt it.

**The restore drill.** Restore the latest backup into a scratch database, check it, and time it. The time is your real RTO. Check counts and a few rows, not just "no errors":

```text
pg_dump --format=custom --file=drill.dump "postgresql://...source..."
pg_restore --no-owner --jobs=4 --dbname="postgresql://...scratch-database..." drill.dump
```

`--format=custom` is compressed and lets `pg_restore` restore selectively or in parallel (`--jobs`). `pg_dump` must be at least the server's major version: it "cannot dump from PostgreSQL servers newer than its own major version". On Supabase, use the CLI's `supabase db dump` instead, as the guardrails workflow does: it leaves out the schemas Supabase manages, which a new project already has.

## Trade-offs

| Approach | RPO | Costs |
|---|---|---|
| Nothing (Free plan, no dump) | Everything | Free until the day you need it |
| Nightly logical dump, off-provider | Up to a day | Free on GitHub Actions; you maintain it and restore by hand |
| Supabase daily backups (Pro and up) | Up to a day | Included; stays in Supabase's account; physical backups can't be downloaded |
| PITR add-on | About 2 minutes | From about $100 a month, outside the spend cap |
| Replica alone | Not a backup | Copies every mistake |

## Numbers to remember

- Supabase daily backups: 7 days on Pro, 14 on Team, up to 30 on Enterprise, none on Free.
- PITR: 2-minute worst-case data loss, 7 to 28 days, from about $100 a month.
- One local test, Postgres 17 on a laptop: a 144 MB database (100,000 customers, 1 million orders) took 0.99 s to dump with `pg_dump -Fc`, giving a 10.1 MB file, and 1.26 s to restore with `pg_restore -j 4`. Row counts and a checksum of every order matched. Real projects, over a network, take longer: time yours.

## Where it bites a vibe-coded app

"Set up backups." On a Free project, the AI writes:

```bash
# package.json script, run by hand "every now and then"
pg_dump "$DATABASE_URL" > backups/backup.sql && git add backups && git commit -m "backup"
```

Or it simply replies that Supabase handles backups, which on Free it doesn't. The script makes a plaintext copy of every customer's data and password hash, commits it to the repo, where anyone with read access, or everyone if the repo is public, can read it forever in git history. It runs when someone remembers. Nobody has ever restored it, and `pg_dump` may be older than the server, in which case it refuses to run at all.

The fix: an automatic, encrypted, off-provider copy, and a restore you've actually done. The guardrails workflow dumps nightly with the Supabase CLI, encrypts with a passphrase, proves the file decrypts, and keeps 14 days as private artifacts.

We ran it end to end, in one local test on a Supabase Postgres 17 image with CLI 3.5.0: dump, encrypt, decrypt and restore into a fresh database. Every `public` and `auth` table came back with the same row counts, and a wrong passphrase was refused. Three things didn't come back, and they're now listed in the [guardrails README](https://github.com/ARYANPATEL-BIT/Vibe-to-Production/blob/main/guardrails/README.md#optional-nightly-database-backup): Vault secrets, Supabase Queues (`pgmq`) with their messages, and scheduled jobs (`pg_cron`). Keep `pgmq.create(...)` and `cron.schedule(...)` calls in migrations, and Vault secrets' originals somewhere safe, so you can recreate them. Back up Storage files separately if they matter.

## Tell your AI

```text
Review how this app's data is backed up. Don't change anything yet.
1. Which Supabase plan are we on? Using Supabase's backup docs, what backups do we get automatically, for how long, and is PITR enabled? Can we download them?
2. Is there a copy outside Supabase's account? Where is it, is it encrypted, who can read it, and where is the key?
3. What isn't covered: Storage files, custom role passwords, Vault secrets, pgmq queues, pg_cron jobs? For each one we use, how would we recreate it?
4. Is any backup file, dump or seed with real data committed to git? Check history too.
5. Write me a restore drill: restore the latest backup into a scratch project, never production, compare row counts for every table with the source, and time it.
```

## Check your code

- [ ] You know what your plan backs up, for how long, and whether you can download it.
- [ ] One encrypted copy lives outside your provider's account, with the key stored separately.
- [ ] No dump or real data is committed to git.
- [ ] `pg_dump` is the same major version as the server, or newer.
- [ ] Storage files, Vault secrets, queues and scheduled jobs each have a recovery plan, if you use them.
- [ ] You've restored a backup into a scratch database, compared row counts, and written down how long it took.

## Check yourself

1. You back up nightly at 02:00. A bad migration deletes data at 23:00. What's your RPO for this incident?
2. Why isn't the Pro plan's 7 days of daily backups enough on its own?
3. Your restore drill finished with no errors. Why compare row counts as well?

**Answers**

1. Up to 21 hours: everything written since the 02:00 backup is lost, unless you have PITR.
2. The backups live in Supabase's account and can't be downloaded if they're physical. If the project is deleted, the account is locked or a mistake goes unnoticed for more than 7 days, they don't help. Keep an encrypted copy elsewhere too.
3. "No errors" doesn't mean "everything came back". In our test, the restore ran cleanly while Vault secrets, queues and scheduled jobs were silently missing.

## Go deeper

- [Database backups](https://supabase.com/docs/guides/platform/backups) (Supabase): daily backups and PITR per plan, and what isn't included.
- [pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html) (PostgreSQL 17): formats, consistency and version rules.
- [Continuous archiving and point-in-time recovery](https://www.postgresql.org/docs/17/continuous-archiving.html) (PostgreSQL 17): how physical backups and the write-ahead log restore to any moment.
