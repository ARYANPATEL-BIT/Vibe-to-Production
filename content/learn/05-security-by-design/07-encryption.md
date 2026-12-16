---
title: "Encryption"
description: "Encryption in transit and at rest and what disk encryption doesn't protect against, hashing versus encryption and why password hashing belongs to your auth provider, encrypting sensitive fields such as users' connected OAuth tokens with AES-256-GCM, and key management and envelope encryption in plain words."
level: builder
---

## What it is

**Encryption** scrambles data so that only someone with the **key** can turn it back. **In transit** means while it travels over a network; **at rest** means while it sits on a disk, in a backup or in a database. **Hashing** is different: a one-way fingerprint that can be checked but never reversed. Encryption is a locked box you can open again with the key; hashing is a fingerprint, which proves who you are but can't be turned back into you.

## Why it matters

Data leaks through side doors: a backup, a credential pasted in a chat, a support tool that shows whole rows, an injection bug. For most columns, access control is the real protection. But some values are dangerous to anyone who sees them, above all other services' tokens: when a user connects Google, Slack or GitHub, you hold a key to their account there. Stored in plain text, every one of those doors leaks every connected account.

## How it works

**In transit.** HTTPS between browser and host, and TLS from your code to the database and APIs, with certificate checks left on ([HTTPS and TLS](../00-foundations/07-https-and-tls.md)). Supabase's project APIs "accept only HTTPS connections using TLS 1.2 or TLS 1.3".

**At rest.** Supabase says "all customer data is encrypted at rest with AES-256". Disk encryption is worth having and protects less than it sounds. OWASP's Cryptographic Storage cheat sheet: it "is effective at protecting against the physical theft of the server" and gives "no protection if an attacker is able to compromise the server remotely".

```text
  Who gets the data?                       Disk         App-level encryption
                                           encryption   (key outside the database)
  Someone walks off with the drive          protected    protected
  A database dump or backup leaks           exposed      protected
  SQL injection, or a leaked secret key     exposed      protected
  A support tool or admin panel shows rows  exposed      protected
  Your server, which holds the key          exposed      exposed
```

**Hashing versus encryption.** OWASP's password cheat sheet: "hashing is a one-way function" and "encryption is a two-way function". Passwords are hashed, never encrypted: you only ever need to check them. And they need a deliberately slow hash; "fast hashing algorithms such as SHA-256 are not suitable". Leave this to your auth provider. Supabase Auth's source hashes passwords with bcrypt at Go's default cost, 10, which meets OWASP's legacy bcrypt rule of "a work factor of 10 or more".

**App-level encryption** encrypts one column in your code, before it reaches the database, with a key the database never sees. Supabase does the same for its own secrets: "access tokens and keys are encrypted at the application level before they are stored". Use **AES-256-GCM**, an authenticated mode, which OWASP lists as a "first preference":

- **Key**: 32 random bytes, in a server-only environment variable ([Secrets management](./06-secrets-management.md)).
- **IV** (initialization vector, or nonce): 12 random bytes, new for every value. Reusing one with the same key breaks GCM; NIST's GCM standard says a repeated IV makes forgeries possible, and that "this requirement is almost as important as the secrecy of the key".
- **Auth tag**: 16 bytes that prove nothing was changed. Decryption refuses tampered data.
- **Context** (associated data): authenticated but not encrypted, such as the column name and user ID. A value copied into another user's row no longer decrypts.

```ts
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// AES-256-GCM for values you must read back later, such as a user's connected Google token.
// The key is 32 random bytes, base64, in a server-only environment variable. Make one with:
//   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
const VERSION = "v1"; // stored with every value, so a future key can be "v2"

function key(): Buffer {
  const raw = Buffer.from(process.env.TOKEN_ENCRYPTION_KEY ?? "", "base64");
  if (raw.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 random bytes, base64");
  return raw;
}

// `context` ties the value to its row and column, for example `google_access_token:${userId}`.
// Copy the stored value into another user's row and it no longer decrypts.
export function encrypt(plaintext: string, context: string): string {
  const iv = randomBytes(12); // a new random 12-byte IV for every value, never reused with this key
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag(); // 16 bytes that prove nothing was changed
  return [VERSION, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
}

export function decrypt(stored: string, context: string): string {
  const [version, iv, tag, ciphertext] = stored.split(":");
  if (version !== VERSION || !iv || !tag || !ciphertext) throw new Error("Unknown encrypted value");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  // final() throws if the ciphertext, IV, tag, context or key is wrong.
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}
```

`authTagLength: 16` matters. On Node.js 24.22, leaving it out let a tag cut to 4 bytes decrypt, with only a deprecation warning; with it, the short tag was refused.

**Key management, in plain words.** The key lives somewhere other than the data: OWASP says keys "should be stored in a separate location from encrypted data", and never in git. The `v1:` prefix lets you rotate: add a `v2` key, encrypt new values with it, re-encrypt old ones in a background job, then remove `v1`. Larger systems use **envelope encryption**. Google Cloud's KMS docs: "the key used to encrypt data itself is called a data encryption key (DEK)", and "the DEK is encrypted (also known as wrapped) by a key encryption key (KEK)". The KEK never leaves the key management service; you store the wrapped DEK next to the data, and rotating the KEK means re-wrapping small keys, not re-encrypting all the data.

**Inside Supabase.** Vault stores secrets the database itself needs, such as an API key a scheduled job uses. Its key "is never stored in the database alongside the encrypted data", but "anyone that has access to the view has access to decrypted secrets", so lock down `vault.decrypted_secrets`. Skip pgsodium: its docs page is titled "pending deprecation" and says "Use Supabase Vault instead". For per-user values your app reads, encrypting in your code keeps the key off the database server entirely.

**What it doesn't protect against.** A compromised server that holds the key: whoever runs code there can call `decrypt` like your app does. Limit the damage instead. Request only the OAuth scopes you need, decrypt tokens only in the code that uses them, and never log them.

## Trade-offs

| Approach | Protects against | Doesn't protect against | Effort |
|---|---|---|---|
| Disk encryption (provider default) | Stolen drives | Anything that can query the database | None |
| Supabase Vault | Dumps and backups (the key isn't in them) | Any role that can read `vault.decrypted_secrets` | Low; for a few project secrets |
| App-level AES-256-GCM, key in env | Dumps, backups, SQL injection, admin tools | A compromised app server | Moderate: encrypt, decrypt, rotate |
| Envelope encryption with a KMS | The above, plus central rotation and an audit log of key use | A server allowed to unwrap keys | Highest; another service |

## Numbers to remember

- AES-256-GCM: 32-byte key, 12-byte random IV per value, 16-byte tag.
- NIST: with random IVs, no more than 2^32 encryptions with one key. A key per few billion values is plenty; rotate long before that.
- Passwords: OWASP's first choice is Argon2id (19 MiB of memory, 2 iterations); bcrypt at cost 10 or more is acceptable, and only reads the first 72 bytes.

## Where it bites a vibe-coded app

"Store the user's Google tokens encrypted." The AI writes `Buffer.from(token).toString("base64")`, or AES in ECB mode, or GCM with a fixed IV of zeros. We ran all three on Node.js 24.22:

```text
--- 1. base64 is not encryption
stored: eWEyOS5kZW1vLWdvb2dsZS1hY2Nlc3MtdG9rZW4tMDAwMQ==
anyone decodes it: ya29.demo-google-access-token-0001
--- 2. AES-256-ECB: equal blocks in, equal blocks out
block 1: 926b86d4d6d8b9e6dc7c31777ac6fae6
block 2: 926b86d4d6d8b9e6dc7c31777ac6fae6
--- 3. AES-256-GCM with a fixed IV
same token twice gives the same ciphertext: true
knowing Alice's token and both ciphertexts recovers Bob's: ya29.token-of-bobby-000000000002
```

Base64 is a format, not a lock. ECB encrypts equal blocks the same way, so patterns show through; OWASP says it "should not be used outside of very specific circumstances". And a fixed IV turned GCM into a repeated keystream: one known token revealed another user's.

The same tests against `encrypt` and `decrypt` above, with a random key:

```text
--- 4. The fix: random IV, auth tag, context
stored: v1:ASmgm0CuUYOeRHpo:aWekGKNmVUSiRvbDaFprTA==:eWsOKM2F0Atv4/318fib2eWv72LENU5gp606ZVwJwitlnA==
two encryptions of the same token differ: true
decrypt with the right context: decrypted "ya29.demo-google-access-token-0001"
one bit of ciphertext flipped: refused (Unsupported state or unable to authenticate data)
one bit of the tag flipped: refused (Unsupported state or unable to authenticate data)
tag cut to 4 bytes: refused (Invalid authentication tag length: 4)
copied into user B's row: refused (Unsupported state or unable to authenticate data)
a different key: refused (Unsupported state or unable to authenticate data)
100,000 encryptions of the same token, distinct results: 100,000
```

The tokens are made-up test values.

## Tell your AI

```text
Review how this app stores sensitive data. Don't change any code yet.
1. List every column holding tokens, API keys, secrets or sensitive personal data (OAuth tokens from connected accounts, bank details, government IDs). For each: plain text, hashed or encrypted, and how.
2. Flag any "encryption" that is base64 or hex encoding, AES in ECB mode, a fixed or reused IV, createCipher instead of createCipheriv, a GCM decipher without setAuthTag or without authTagLength: 16, or a key stored in the database or in the code.
3. Confirm passwords are handled only by our auth provider, and nothing in our code hashes or stores them.
4. For OAuth tokens from connected accounts: list the scopes we request and whether each is needed.
5. Propose AES-256-GCM via node:crypto: a random 12-byte IV per value, the key from a server-only environment variable, IV, tag and ciphertext stored together with a key version, and the row's user ID and column as associated data. Include a rotation plan.
```

## Check your code

- [ ] No token or secret is stored in plain text, base64, ECB or with a fixed IV.
- [ ] Every encrypted value has its own random 12-byte IV, a 16-byte tag checked with `authTagLength: 16`, and a key version.
- [ ] The key is in a server-only environment variable, not in the database, the code or git.
- [ ] Associated data ties each value to its user and column.
- [ ] Passwords are handled by the auth provider; your code never stores them.
- [ ] Decrypted tokens are never logged or sent to the browser.

## Check yourself

1. Your provider encrypts the disk. Does that protect users' OAuth tokens from a leaked database backup?
2. Why hash passwords but encrypt OAuth tokens?
3. What does app-level encryption not protect against?

**Answers**

1. No. Disk encryption protects the drive; a backup comes out of the running database already decrypted. App-level encryption with a key kept elsewhere does protect it.
2. You only check a password, so a one-way hash is enough and safer. You have to send the OAuth token to Google, so you need the original back.
3. Anything running on the server that holds the key. It can decrypt like your app does; scopes, logging rules and access control limit that damage.

## Go deeper

- [Cryptographic Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html) (OWASP): algorithms, modes, what disk encryption covers, and key management.
- [Crypto](https://nodejs.org/api/crypto.html) (Node.js): `createCipheriv`, `getAuthTag`, `setAuthTag` and `authTagLength`.
- [Envelope encryption](https://docs.cloud.google.com/kms/docs/envelope-encryption) (Google Cloud): data encryption keys, key encryption keys and why they're separate.
