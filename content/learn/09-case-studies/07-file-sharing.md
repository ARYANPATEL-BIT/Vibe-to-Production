---
title: "File sharing"
description: "Designing file sharing: direct uploads to object storage with signed URLs, private buckets, share links that expire and can be revoked, per-user storage quotas, scanning uploads, and what egress costs."
level: builder
---

## The problem

You're building a place to keep files and send them to people: upload a contract, get a link, email the link. The person who opens it may not have an account. The owner must be able to take the link back, and a stranger must not be able to find the file.

## Requirements

**Functional**

- Upload any type of file up to 200 MB, list your files, delete them.
- Share a file by link, with an expiry date, an optional password and a limit on downloads. Revoke a link at any time.
- Each user gets 2 GB.

**Non-functional**

- Files are private until shared. Nobody can find one by guessing.
- A revoked or expired link stops working within a minute.
- Nobody can store more than their quota, whatever their browser claims.
- A file is never shared before it has been scanned.

**Numbers to design for** (assume): 10,000 users storing 500 MB each, 10,000 uploads a day of 5 MB, 20,000 downloads a day of 10 MB.

## Estimates

The arithmetic, as in [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md), with Supabase's Pro prices from December 2026:

```text
Requests    20,000 downloads / 86,400 s               = 0.23 a second
Storage     10,000 users x 500 MB                     = 5,000 GB
            (5,000 - 100 included) x $0.0213          = $104 a month
Downloads   20,000 x 10 MB x 30 days                  = 6,000 GB a month
Scanning    10,000 x 5 MB x 30 days                   = 1,500 GB a month (the scanner downloads
                                                        every file once, from outside Supabase)
Egress      (6,000 + 1,500 - 250 included) x $0.09    = $652.50 a month

One link posted somewhere popular, with no limit
            50,000 downloads x 200 MB                 = 10,000 GB x $0.09 = $900
The same link, limited to 1,000 downloads
            1,000 x 200 MB                            = 200 GB x $0.09    = $18
```

Traffic is tiny. The bill is bytes leaving storage, six times the cost of keeping them, and one popular link can double it. Cloudflare R2 charges nothing for egress ([Object storage and uploads](../01-building-blocks/11-object-storage-and-uploads.md)), which is worth comparing once downloads are your biggest line.

## API

| Call | Who may call it | What it does |
|---|---|---|
| Start an upload | Signed-in users, rate limited | Reserves space, returns a signed upload URL |
| Finish an upload | The file's owner | Records the real size, queues the scan |
| Delete a file | The file's owner | Hides it and kills its links at once |
| Create or revoke a link | The file's owner | The link is shown once; only its hash is stored |
| `GET /s/<token>` | Anyone with the link | A page with the file's name and a Download button |
| `POST /s/<token>/download` | Anyone with the link, limited per IP | Checks the link, then redirects to a 60-second signed URL |
| `record_scan`, `files_to_remove`, `file_removed` | Your workers, with the secret key | Never the browser |

## Data model

Create one private bucket called `files` through the Storage API, with a 200 MB limit and no storage policies, so browsers can reach nothing without a signed URL.

```sql
create extension if not exists pgmq;
select pgmq.create('scan_files');

-- One row per user: the only place that decides whether there's room.
create table public.storage_accounts (
  user_id     uuid primary key references auth.users (id) on delete cascade,
  quota_bytes bigint not null default 2000000000 check (quota_bytes >= 0),
  used_bytes  bigint not null default 0 check (used_bytes >= 0)  -- includes uploads still in progress
);

create table public.files (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references auth.users (id) on delete cascade,
  name       text not null check (char_length(name) between 1 and 255 and name !~ '[[:cntrl:]/\\]'),  -- for display only
  path       text not null unique generated always as (owner_id::text || '/' || id::text) stored,
  size_bytes bigint not null check (size_bytes between 1 and 200000000),  -- claimed at first, then measured
  status     text not null default 'uploading'
             check (status in ('uploading', 'scanning', 'ready', 'blocked', 'deleting')),
  created_at timestamptz not null default now()
);
create index files_owner_idx on public.files (owner_id, created_at desc);
create index files_unsettled_idx on public.files (status, created_at) where status in ('uploading', 'blocked', 'deleting');

create table public.share_links (
  id            uuid primary key default gen_random_uuid(),
  file_id       uuid not null references public.files (id) on delete cascade,
  token_hash    text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),  -- SHA-256 of the token, hex
  password_hash text,
  expires_at    timestamptz not null default now() + interval '7 days',
  revoked_at    timestamptz,
  downloads     integer not null default 0,
  max_downloads integer not null default 1000 check (max_downloads between 1 and 100000),
  created_at    timestamptz not null default now(),
  check (expires_at <= created_at + interval '90 days')  -- nothing is shared for ever
);
create index share_links_file_idx on public.share_links (file_id);

alter table public.storage_accounts enable row level security;
alter table public.files            enable row level security;
alter table public.share_links      enable row level security;
revoke all on public.storage_accounts, public.files, public.share_links from anon, authenticated;

-- People read their own rows. Every change goes through your server.
create policy "see your own usage" on public.storage_accounts
  for select to authenticated using (user_id = (select auth.uid()));
create policy "see your own files" on public.files
  for select to authenticated using (owner_id = (select auth.uid()));
create policy "see links to your own files" on public.share_links
  for select to authenticated
  using (exists (select 1 from public.files f where f.id = file_id and f.owner_id = (select auth.uid())));
grant select on public.storage_accounts, public.files to authenticated;
grant select (id, file_id, expires_at, revoked_at, downloads, max_downloads, created_at)
  on public.share_links to authenticated;  -- not the hashes
```

## Design

```text
  browser            your server                  Postgres                    Storage (private)
  -------            -----------                  --------                    -----------------
  start upload ----> who is this? ----> start_upload: room left? reserve it
       <------------ signed upload URL for <owner>/<random id>
  upload ------------------------------------------------------------------> object
  finish ----------> ------------------> finish_upload: real size, "scanning"
                                             |
                     scanner <-- queue ------'
                        '---- "clean" ---> ready          anything else ---> blocked

  visitor: POST /s/<token>/download
                     open_share_link --> hash, expiry, revoked, password, download limit
       <------------ redirect to a signed URL that lasts 60 seconds --------> object
```

The upload path is the one from [Object storage and uploads](../01-building-blocks/11-object-storage-and-uploads.md): bytes never pass through your server, and your server picks the path. The database decides everything else.

## Deep dives

### Links you can take back

The tempting shortcut is to create a signed URL that lasts a year and send that. You can't take it back. Supabase's docs: "You can't revoke individual signed URLs." The only ways out are to delete, move or rename the file, or to rotate the signing key, which kills every signed URL in the project.

So keep two things apart. The **share link** is yours: a random token in a row you control. The **signed URL** is a detail, made when someone clicks Download, and it lasts 60 seconds.

```sql
create function public.create_share_link(p_user uuid, p_file uuid, p_token_hash text,
                                         p_days integer default 7, p_password text default null) returns uuid
language sql security definer set search_path = ''
as $$
  insert into public.share_links (file_id, token_hash, expires_at, password_hash)
  select f.id, p_token_hash, now() + make_interval(days => p_days),
         extensions.crypt(p_password, extensions.gen_salt('bf', 10))  -- null stays null
  from public.files f where f.id = p_file and f.owner_id = p_user and f.status = 'ready'
  returning id;
$$;

create function public.revoke_share_link(p_user uuid, p_link uuid) returns void
language sql security definer set search_path = ''
as $$
  update public.share_links l set revoked_at = now()
    from public.files f where l.id = p_link and f.id = l.file_id and f.owner_id = p_user and l.revoked_at is null;
$$;

-- Every check, on every download. Takes the token itself, so a leaked hash is useless.
create function public.open_share_link(p_token text, p_password text default null)
returns table (result text, path text, name text)
language plpgsql security definer set search_path = ''
as $$
declare
  v_link public.share_links;
  v_file public.files;
begin
  select l.* into v_link from public.share_links l
   where l.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
     and l.revoked_at is null and l.expires_at > now();
  select f.* into v_file from public.files f where f.id = v_link.file_id and f.status = 'ready';
  if not found then
    return query select 'gone', null::text, null::text;  -- unknown, expired, revoked and deleted look the same
    return;
  end if;

  if v_link.password_hash is not null then
    if p_password is null then
      return query select 'password needed', null::text, null::text;
      return;
    end if;
    if not public.rate_limit_hit('share:' || v_link.id, 10, interval '15 minutes') then
      return query select 'too many tries', null::text, null::text;
      return;
    end if;
    if extensions.crypt(p_password, v_link.password_hash) <> v_link.password_hash then
      return query select 'password needed', null::text, null::text;
      return;
    end if;
  end if;

  update public.share_links set downloads = downloads + 1
   where id = v_link.id and downloads < max_downloads and revoked_at is null;
  if not found then
    return query select 'gone', null::text, null::text;
    return;
  end if;
  return query select 'ok', v_file.path, v_file.name;
end;
$$;

-- Only your server, with the secret key, calls these. It passes the user ID from the session, never from the request.
revoke execute on function public.create_share_link, public.revoke_share_link, public.open_share_link
  from public, anon, authenticated;
grant execute on function public.create_share_link, public.revoke_share_link, public.open_share_link to service_role;
```

It uses `rate_limit_hit` from [Rate limiting algorithms](../02-scaling/08-rate-limiting-algorithms.md), so run that migration first. The token is 32 random bytes, stored as a hash, for the reasons in [SaaS with teams and billing](./03-saas-with-teams-and-billing.md).

```ts
// app/s/[token]/download/route.ts. The share page shows the file's name and a form that posts here.
import { supabaseAdmin } from "@/lib/admin";
import { clientIp } from "@/lib/client-ip";
import { log } from "@/lib/log";
import { rateLimit } from "@/lib/ratelimit";

type Opened = { result: string; path: string | null; name: string | null };

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  if (!(await rateLimit(`share:${clientIp(request.headers)}`)).ok) return new Response("Too many requests", { status: 429 });
  const { token } = await params;
  const form = await request.formData().catch(() => null);
  const password = form?.get("password");

  const { data, error } = await supabaseAdmin
    .rpc("open_share_link", { p_token: token, p_password: typeof password === "string" ? password : null })
    .single<Opened>();
  if (error) {
    log.error("open_share_link failed", { code: error.code }); // never log the token
    return new Response("Try again in a minute", { status: 500 });
  }
  if (data.result !== "ok" || !data.path) {
    return new Response(data.result, { status: data.result === "gone" ? 404 : data.result === "too many tries" ? 429 : 401 });
  }

  // 60 seconds to start the download, always saved to disk, never opened in the page.
  const signed = await supabaseAdmin.storage.from("files").createSignedUrl(data.path, 60, { download: data.name ?? true });
  if (signed.error) return new Response("Try again in a minute", { status: 500 });
  return new Response(null, {
    status: 303,
    headers: { Location: signed.data.signedUrl, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}
```

On Supabase's Postgres 17 image, with stand-ins for `auth` and `storage.objects`: revoked, expired, used-up and unknown links all answered "gone", and so did sending the stored hash instead of the token. Another user's attempts to share or revoke the file changed nothing.

**What's left.** Someone who clicked a second before you revoked has a working URL for up to 60 seconds, and a download that has started will finish. During that minute they can also fetch it many times, so the download limit counts URLs handed out, not bytes. And nothing takes back a file someone has saved.

**Passwords** need a limit on guesses, here 10 per link every 15 minutes, right guesses included. The price is that a stranger who has the link can use up the tries and lock others out for a while. Send the password by a different route than the link, or it adds nothing.

**The page before the download** matters because mail scanners and chat previews open links. A `GET` shows the page and changes nothing, so previews don't use up the limit.

### A quota the browser can't argue with

The browser says how big the file is before it uploads. It can lie. And two uploads can start at the same moment, each seeing the same free space, the check-then-act race from [Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md).

```sql
-- Takes the space before the upload starts. One conditional update, so two uploads can't both take the last of it.
create function public.start_upload(p_user uuid, p_name text, p_size bigint) returns table (file_id uuid, path text)
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.storage_accounts (user_id) values (p_user) on conflict do nothing;
  update public.storage_accounts set used_bytes = used_bytes + p_size
   where user_id = p_user and used_bytes + p_size <= quota_bytes;
  if not found then raise exception 'not enough space'; end if;
  -- Someone could declare 1 byte, upload 200 MB and never finish. Ten unfinished uploads is the most they can hide.
  if (select count(*) from public.files f where f.owner_id = p_user and f.status = 'uploading') >= 10 then
    raise exception 'finish or cancel your other uploads first';
  end if;
  return query insert into public.files as f (owner_id, name, size_bytes) values (p_user, p_name, p_size)
    returning f.id, f.path;
end;
$$;

-- After the upload: replace the claimed size with the real one, which Storage recorded.
create function public.finish_upload(p_user uuid, p_file uuid) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_file public.files;
  v_real bigint;
begin
  select * into v_file from public.files where id = p_file and owner_id = p_user for update;
  if not found then return 'not found'; end if;
  if v_file.status <> 'uploading' then return v_file.status; end if;  -- called twice: nothing more to do

  select (o.metadata ->> 'size')::bigint into v_real from storage.objects o
   where o.bucket_id = 'files' and o.name = v_file.path;
  if v_real is null then return 'not uploaded'; end if;

  update public.storage_accounts set used_bytes = used_bytes + v_real - v_file.size_bytes
   where user_id = p_user and used_bytes + v_real - v_file.size_bytes <= quota_bytes;
  if not found or v_real not between 1 and 200000000 then
    raise exception 'file is larger than declared and does not fit' using errcode = 'check_violation';
  end if;
  update public.files set size_bytes = v_real, status = 'scanning' where id = p_file;
  perform pgmq.send('scan_files', jsonb_build_object('file_id', p_file));
  return 'scanning';
end;
$$;

-- The scanner's verdict. Anything but an explicit "clean" blocks the file.
create function public.record_scan(p_file uuid, p_verdict text) returns void
language sql security definer set search_path = ''
as $$
  update public.files set status = case when p_verdict = 'clean' then 'ready' else 'blocked' end
   where id = p_file and status = 'scanning';
$$;

-- Deleting hides the file and kills its links at once. The object goes next.
create function public.delete_file(p_user uuid, p_file uuid) returns void
language sql security definer set search_path = ''
as $$
  update public.files set status = 'deleting' where id = p_file and owner_id = p_user;
$$;

-- What the cleanup worker should remove from Storage now.
create function public.files_to_remove() returns table (file_id uuid, path text)
language sql stable security definer set search_path = ''
as $$
  select f.id, f.path from public.files f
  where f.status = 'deleting'
     or (f.status = 'blocked' and f.created_at < now() - interval '30 days')
     or (f.status = 'uploading' and f.created_at < now() - interval '27 hours')  -- no upload can still be running
  order by f.created_at limit 1000;
$$;

-- Called after Storage confirms. The row and the space go together, once.
create function public.file_removed(p_file uuid) returns void
language sql security definer set search_path = ''
as $$
  with gone as (
    delete from public.files f where f.id = p_file
      and (f.status in ('deleting', 'blocked') or f.created_at < now() - interval '27 hours' and f.status = 'uploading')
    returning f.owner_id, f.size_bytes
  )
  update public.storage_accounts a set used_bytes = a.used_bytes - gone.size_bytes
    from gone where a.user_id = gone.owner_id;
$$;

revoke execute on function public.start_upload, public.finish_upload, public.record_scan, public.delete_file,
  public.files_to_remove, public.file_removed from public, anon, authenticated;
grant execute on function public.start_upload, public.finish_upload, public.record_scan, public.delete_file,
  public.files_to_remove, public.file_removed to service_role;
```

**Reserve, then measure.** `start_upload` takes the claimed size from the quota in one conditional update. With room for one of two uploads started together, exactly one got it, three times out of three. `finish_upload` then replaces the claim with the size Storage recorded in `storage.objects`. In our test a file declared as 1,000 bytes and really 5,000 was counted as 5,000. If the real size doesn't fit, `finish_upload` fails, and your server calls `delete_file`.

**Never finishing** would be the way around that: declare 1 byte, upload 200 MB, and don't tell anyone. So a user can have ten unfinished uploads, which caps the hidden space at 10 x 200 MB = 2 GB, and after 27 hours the cleanup removes them. Why 27? The signed upload URL is valid for 2 hours, and a resumable upload can run for up to 24 more. That leaves an hour to spare.

**Deleting** has three steps: the row becomes `deleting`, so the file and its links vanish at once; a worker removes the object; only then do the row and its space go. Remove objects through the Storage API. Deleting rows from `storage.objects` with SQL leaves the file there, and you still pay for it. Copies in Supabase's CDN can take up to 60 seconds to clear.

An upload URL also outlives its file. Delete a file an hour after starting it, and the same URL can put an object back at that path, with no row to show for it. Nobody can link to it, but it costs money. A daily sweep finds these, and whatever a deleted account left behind:

```sql
-- Run daily: objects with no row. Remove them through the Storage API, never with SQL.
select o.name from storage.objects o
where o.bucket_id = 'files' and o.created_at < now() - interval '1 hour'
  and not exists (select 1 from public.files f where f.path = o.name)
limit 1000;
```

### Scanning, and serving what strangers upload

A file waits in `scanning` until a worker has checked it, and `create_share_link` accepts only `ready` files. ClamAV is free, and runs in a small container that takes jobs from the `scan_files` queue ([Queues and background jobs](../01-building-blocks/12-queues-and-background-jobs.md)). Three rules:

- **Only "clean" is clean.** An error, a timeout or a crash must not release the file. `record_scan` blocks on any other word.
- **Watch the size limit.** ClamAV skips what's over its limits, and the setting that reports this, `AlertExceedsMax`, is off by default ("Default: no"). A large file would pass unscanned. Turn it on, and raise the limits above 200 MB.
- **Test it** with the EICAR file, a harmless file that scanners agree to treat as a virus.

A scanner knows yesterday's malware. It can't promise a file is safe, can't look inside an encrypted zip, and doesn't recognise a phishing page. So serve files as if they were hostile:

- Always as a download (`download: name`), never shown in the page. An HTML or SVG file opened in a browser can run scripts.
- From Storage's domain, never yours, so a script that does run can't reach your cookies ([Security](../../ship/02-security.md#7-file-uploads)).
- With a "Report this file" link on the share page, and someone who reads the reports. Free file hosting attracts people spreading malware ([Abuse and fraud prevention](../05-security-by-design/08-abuse-and-fraud-prevention.md)). The report, review and takedown flow is in [URL shortener](./01-url-shortener.md).

## What a vibe-coded version gets wrong

**1. A public bucket and a permanent URL.** Asked to "let users share files", the AI writes:

```text
bucket "files": public
path:  uploads/<user id>/<file name>
share: getPublicUrl(path)   ->   .../object/public/files/uploads/42/contract.pdf
```

Anyone who knows a user's ID can guess `invoice.pdf` and `passport.jpg`. The Share button changes nothing, because the file was already public. "Unshare" hides a button, and the URL keeps working. Fix: a private bucket, random paths, and links that your database checks on every download.

**2. A signed URL that lasts a year, used as the share link.** Better hidden, still impossible to revoke. Fix: your own token, and 60-second URLs behind it.

**3. The quota checked in the browser, or by adding up sizes before the insert.** The first is skipped, the second is raced, and both believe the claimed size. Fix: reserve in one update, then measure.

**4. Deleting the row and forgetting the object.** The file disappears from the list, and stays in storage, on the bill and behind its old URLs. Fix: object first, then the row, then the sweep.

**5. No limit on downloads.** One popular link costs more than all your other users. Fix: a limit per link, an alert on egress, and Supabase's Spend Cap if you'd rather stop than pay.

**6. Files opened in the page, from your own domain.** One uploaded HTML file can act as whoever opens it. Fix: downloads only, from another domain.

## Tell your AI

```text
Build file sharing on Supabase Storage. Show me the SQL migration and the routes before applying anything.
1. One private bucket with a size limit and no storage policies for browsers. The server picks the path: <owner id>/<random uuid>. The user's file name is a column, for display only.
2. Uploads go straight to Storage with a signed upload URL. Before creating it, reserve the claimed size with one conditional UPDATE on a per-user row; refuse if it doesn't fit. Cap unfinished uploads per user.
3. After the upload, read the real size from storage.objects and correct the quota. If it doesn't fit, delete the file.
4. A file can't be shared until a scanner says "clean". Errors and timeouts block it. Make sure the scanner reports files over its size limit instead of passing them.
5. Share links are our own random tokens, stored as SHA-256 hashes, with an expiry, a revoked_at, a download limit and an optional hashed password with limited tries. Never give out a public URL or a long-lived signed URL.
6. Each download checks the link in the database, then redirects to a signed URL that lasts 60 seconds, with a download file name. GET on the link only shows a page.
7. Deleting hides the file at once, removes the object through the Storage API, then deletes the row and gives back the space. Add a daily sweep for objects with no row.
8. Write SQL tests: two uploads racing for the last space, a file bigger than declared, a revoked link, an expired link, and user B trying to share, revoke or read user A's file.
```

## Check your design

- [ ] The bucket is private. Opening an object's public URL gives an error.
- [ ] Revoke a link, wait a minute, and the old link and any URL it produced are dead.
- [ ] Unknown, expired and revoked links give the same answer.
- [ ] Uploading a file bigger than you declared is counted at its real size, or refused.
- [ ] Two uploads at once can't both take the last of the quota.
- [ ] The EICAR test file ends up blocked, and with the scanner switched off, no new file can be shared.
- [ ] Every file downloads instead of opening, from a domain that isn't your app's.
- [ ] Deleting a file removes the object too, and a sweep finds leftovers.
- [ ] You get an alert when egress jumps.

## Go deeper

- [Serving assets from Storage](https://supabase.com/docs/guides/storage/serving/downloads) (Supabase): public, private and signed URLs, and what can't be revoked.
- [Resumable uploads](https://supabase.com/docs/guides/storage/uploads/resumable-uploads) (Supabase): for files too big for one request on a bad connection.
- [File Upload Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html) (OWASP): the checks, and why no single one is enough.
