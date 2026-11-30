---
title: "Object storage and uploads"
description: "Buckets and objects, uploading straight to storage with signed URLs, private buckets and expiring download links, checking files safely, image resizing, and what egress costs."
level: builder
---

## What it is

**Object storage** (Supabase Storage, Amazon S3, Cloudflare R2) keeps files: photos, PDFs, videos. Each file is an **object**, stored under a **key**, its name, like `6f1c.../a1b2.png`, inside a **bucket**, a named container with its own access rules. A **signed URL** is a link with a temporary permission built in, which lets someone upload or download one specific file without your server carrying the bytes. Think of a storage unit: the company keeps the boxes, and you hand out a key that works for one unit, for one hour.

## Why it matters

Files don't belong on your server's disk: serverless copies don't keep disks between requests ([Clients and servers](../00-foundations/02-clients-and-servers.md)), and databases are the wrong place for big binary data. Uploads are also where several attacks meet:

- A public bucket lets anyone read every file, including ID scans and invoices.
- A file named by the user can overwrite someone else's.
- An uploaded HTML or SVG file can carry a script that runs for whoever opens it: **stored XSS** (cross-site scripting).
- Bandwidth out of storage, **egress**, is metered, so a popular file can run up a bill.

[Security](../../ship/02-security.md#7-file-uploads) has the short rule list; this lesson is the mechanism.

## How it works

Files go straight from the browser to storage. Your server only decides who may upload what:

```text
  Browser                      Your server                         Storage
    | -- "I want to upload --->  1. who is this? rate limit?
    |     a PNG, 2 MB"           2. key = <user id>/<random UUID>.png
    |                            3. ask storage for a signed upload URL --> |
    | <--- URL + token --------  4. return it                                |
    | ---------------------- upload the file, using the token --------------> |  bucket checks size and declared type
    | -- "done" ------------->  5. read the first bytes back; not a real PNG?
    |                              delete it and refuse
    |                            6. record the file on the user's profile
```

Bytes never pass through your function, so its body limit doesn't apply: 1 MB by default for Next.js server actions, 4.5 MB for a Vercel Function.

**Never trust what the browser says about the file.** The extension, the `Content-Type` and the file name all come from the client. Three rules follow:

- **The server picks the key**, from the user's ID and a random UUID, with the extension chosen from the type you allowed. The user's own file name goes in a database column for display, if you need it at all.
- **Limits live in storage, not just the browser.** A check in the browser is a hint for honest users. On Supabase, set the bucket's size limit and allowed types, because a signed upload URL can't carry its own limits and stays valid for 2 hours. List exact types: `image/*`, the example in Supabase's docs, also allows SVG, which can contain scripts.
- **Confirm the type by reading the bytes.** The bucket's type check compares the type the client *declared*; Supabase takes it from the extension or from whatever `contentType` the uploader sends. So after the upload, the server reads the file's first bytes: PNG, JPEG and WebP each start with a fixed signature. If it doesn't match, the server deletes the object and rejects the upload.

That check confirms what kind of file it is. It doesn't make the file safe: **polyglot** files are valid images that are also valid HTML or scripts. What protects users is how files are served. On Supabase, files come from your project's `supabase.co` address, not your app's domain, so a script inside one can't read your app's cookies or storage. Keep it that way: don't proxy uploads through your own domain. And serve anything you don't display inline as a download.

**Downloads.** Buckets on Supabase are private by default; keep them that way unless the files really are public, like product photos. To show a private file, the server checks access and creates a signed URL that expires quickly, in a minute or less for most uses. Anyone holding the link can use it until then. `download: true` makes the browser save the file instead of opening it.

**Image resizing.** A phone doesn't need a 12-megapixel photo. Supabase's image transformations resize on the fly, on the Pro plan and up. `next/image` does it through your host ([CDNs](./10-cdns.md)), or a background job can save a few sizes once at upload ([Queues and background jobs](./12-queues-and-background-jobs.md)).

**Egress.** You pay for bytes *leaving* storage. Supabase's Free plan includes 5 GB uncached and 5 GB cached egress a month; Pro includes 250 GB of each, then $0.09 per uncached GB. Cloudflare R2 charges nothing for egress. Resized images and a CDN in front cut the bill most.

## Trade-offs

| Decision | Option | Cost |
|---|---|---|
| Upload path | Through your server | Simple; hits body limits, ties up a function per upload |
| | Signed URL, straight to storage | One extra request; no size limit from your host |
| Bucket | Private, signed URLs | A server call per view; access stays checkable |
| | Public | Fast and cacheable; anyone with the URL reads it forever |
| Checking files | Declared type only | Easy; trivially faked |
| | First-bytes check after upload | One more read; confirms the type, still not "safe" |

## Numbers to remember

- Supabase signed upload URLs last 2 hours; on the Free plan no file can exceed 50 MB.
- Default request body limits: 1 MB for Next.js server actions, 4.5 MB for Vercel Functions.
- Supabase egress: Free includes 5 GB uncached plus 5 GB cached a month; Pro charges $0.09 per GB uncached and $0.03 cached beyond its quota. R2: no egress charge.

## Where it bites a vibe-coded app

You ask for profile pictures. The AI sends the file through a server action into a public bucket, named however the user named it:

```ts
"use server";
export async function uploadAvatar(formData: FormData) {
  const file = formData.get("file") as File;
  const supabase = await createClient();
  await supabase.storage.from("uploads").upload(file.name, file, { contentType: file.type, upsert: true });
}
```

Photos over 1 MB fail. Two users who upload `avatar.png` overwrite each other. Every file is readable by anyone. And `page.html`, uploaded with its declared type, is stored and served as HTML.

The fix, on Supabase (`@supabase/supabase-js` 2.x). A private bucket with real limits, created once from an admin script:

```ts
await admin.storage.createBucket("avatars", {
  public: false,
  fileSizeLimit: "5MB",
  allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"],
});
```

Policies that keep each user inside their own folder:

```sql
create policy "users upload to their own folder" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.jwt() ->> 'sub'));

create policy "users read their own files" on storage.objects
  for select to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.jwt() ->> 'sub'));

create policy "users delete their own files" on storage.objects
  for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.jwt() ->> 'sub'));
```

The server hands out the upload URL, then checks the bytes:

```ts
"use server";
import { randomUUID } from "node:crypto";

const TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;

export async function startAvatarUpload(declaredType: string) {
  const userId = await getUserId();
  if (!userId) throw new Error("Not signed in");
  if (!(await rateLimit(`upload:${userId}`)).ok) throw new Error("Too many uploads");
  const ext = TYPES[declaredType as keyof typeof TYPES];
  if (!ext) throw new Error("PNG, JPEG or WebP only");

  const path = `${userId}/${randomUUID()}.${ext}`; // never the user's file name
  const supabase = await createClient(); // the user's session, so the policies apply
  const { data, error } = await supabase.storage.from("avatars").createSignedUploadUrl(path);
  if (error) throw new Error("Couldn't start the upload");
  return { path: data.path, token: data.token }; // the browser calls uploadToSignedUrl(path, token, file)
}

export async function finishAvatarUpload(path: string) {
  const userId = await getUserId();
  // Exactly the shape startAvatarUpload creates, inside this user's folder.
  if (!userId || !new RegExp(`^${userId}/[0-9a-f-]{36}[.](png|jpg|webp)$`).test(path)) throw new Error("Not found");
  const supabase = await createClient();
  const { data: file } = await supabase.storage.from("avatars").download(path);
  const head = file ? new Uint8Array(await file.slice(0, 12).arrayBuffer()) : new Uint8Array();

  if (imageType(head) !== path.split(".").pop()) {
    await supabase.storage.from("avatars").remove([path]); // not what it claimed: delete and refuse
    throw new Error("That file isn't a PNG, JPEG or WebP image");
  }
  // Users can't write avatar_path themselves, or they could skip this check: the server does it.
  await admin.from("profiles").update({ avatar_path: path }).eq("id", userId);
}

// PNG, JPEG and WebP files each start with a fixed signature.
function imageType(b: Uint8Array): "png" | "jpg" | "webp" | null {
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  return null;
}
```

To show it: `createSignedUrl(path, 60)` for the checked image, and `{ download: true }` for anything you don't display.

## Tell your AI

```text
Find every file upload and download in this app. For each, show me:
1. Whether the bytes pass through our server, or go straight to storage with a signed upload URL.
2. How the object key is built. Flag any use of the user's file name or any user input in the key.
3. The bucket's public/private setting, size limit and allowed types, and the storage policies. Flag image/* (it allows SVG), and any upsert that lets one user overwrite another's file.
4. Whether the server reads the file's first bytes after upload, and deletes and rejects the file if they don't match the allowed type.
5. How files are shown: public URL or signed URL, how long signed URLs last, and whether files we don't display inline are served with download: true. Is anything uploaded served from our own domain?
6. Rate limits on starting uploads, and our expected monthly egress.
Don't change any code yet.
```

## Check your code

- [ ] Uploads go straight to storage with a signed upload URL issued after an auth check and a rate limit.
- [ ] Keys are generated on the server from the user ID and a UUID; user file names never become paths.
- [ ] Buckets are private, with a size limit and an explicit list of types (no `image/*`, no SVG unless sanitized).
- [ ] The server checks each file's first bytes after upload, and deletes and rejects mismatches; only the server records a file as accepted.
- [ ] Signed download URLs expire within minutes; non-image files use `download: true`.
- [ ] Uploaded files are never served from your app's own domain.

## Check yourself

1. Why isn't a check on `file.type` in the browser enough?
2. A user uploads a file that passes your first-bytes check as a PNG. Is it safe to serve inline from your own domain?
3. Why generate the object key on the server instead of using the file's name?

**Answers**

1. The browser's code and requests are the user's to change. They can skip the check, or send any type they like straight to the upload URL. Limits must be enforced by storage, and the type confirmed from the bytes.
2. No. Polyglot files can be valid images and valid HTML at once. Serve uploads from storage's own domain, or as downloads, so a hidden script can't run in your app's origin.
3. File names collide, can contain paths like `../`, and are chosen by the user. A key of user ID plus UUID can't collide, can't escape the user's folder, and reveals nothing.

## Go deeper

- [Storage access control](https://supabase.com/docs/guides/storage/security/access-control) (Supabase): storage policies for each operation.
- [Standard uploads](https://supabase.com/docs/guides/storage/uploads/standard-uploads) (Supabase): uploading, content types and overwriting.
- [File Upload Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html) (OWASP): every check, and why each one alone isn't enough.
