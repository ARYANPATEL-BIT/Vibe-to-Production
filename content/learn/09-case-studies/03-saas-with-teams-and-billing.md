---
title: "SaaS with teams and billing"
description: "Designing a multi-tenant SaaS with teams, roles, invitations and Stripe subscriptions: a membership table and Row Level Security for tenant isolation, invite tokens, seat limits, and plan access that comes from verified webhooks, not the checkout redirect."
level: builder
---

## The problem

A project tracker sold to companies. Someone creates a team, invites colleagues and pays per seat each month through Stripe. Each team's data stays inside it, only the right people invite or pay, and what a team can do follows what it has actually paid for.

## Requirements

**Functional**

- Create a team; the creator becomes its **owner**. Roles: owner (billing), admin (invites and removes people), member.
- Invite by email with a role the inviter picks. The link works once, for that address, for 7 days.
- Free plan: 3 seats. Paid plan: as many seats as the team buys, through Stripe Checkout; card and cancellation through Stripe's Customer Portal ([Payments](../../ship/07-payments.md)).
- A failed payment gets a grace period. After it, or after cancelling, the team falls back to the free plan, **read-only** (visible, not editable) while it has more members than seats.

**Non-functional**

- No cross-team read or write, whatever the request says.
- Access follows Stripe within seconds of a webhook, and never runs ahead of it.
- Seat limits hold under concurrent joins.

**Numbers to design for (assumptions):** 2,000 teams, 8 members on average, 30 requests per member per working hour, 800 paying teams.

## Estimates

Using [Back-of-the-envelope math](../00-foundations/09-back-of-the-envelope-math.md), and assuming everyone works the same 8 hours (the worst case, one time zone):

```text
Members:        2,000 teams x 8              = 16,000 members
Requests:       16,000 x 30 per hour         = 480,000 per working hour
                480,000 / 3,600 s            = 133 requests/s while everyone works
                x 2 for the busiest minutes  = 267 requests/s at peak
                x 2 queries per request      = 534 indexed queries/s at peak
Per day:        480,000 x 8 hours            = 3.84 million requests

Webhooks a month (only the events we subscribe to):
  renewals        800 x 2 (invoice.paid, customer.subscription.updated)       = 1,600
  seat changes    assume 1 per paying team: 800 x 1 (.updated)                 =   800
  new paid teams  assume 40: 40 x 3 (checkout.session.completed, .created,
                  invoice.paid)                                                =   120
  failed cards    assume 5%: 800 x 5% = 40 x 2 (invoice.payment_failed, .updated) =  80
                                                                       total  = 2,600
                2,600 / 2.6 million s a month = 0.001 per second
                even all 1,600 renewal events in one hour: 1,600 / 3,600 s = 0.44 per second

Rows after a year:
  teams 2,000 + memberships 16,000
  + invitations (assume 2 per team a month: 2,000 x 2 x 12)  48,000
  + subscriptions (800 live + assume 200 ended)               1,000
  + processed events (2,600 x 12)                            31,200   = 98,200 rows
  x assume 200 bytes a row with indexes: 98,200 x 200 B      = 19.6 MB, about 20 MB
```

One managed Postgres handles hundreds of indexed queries per second. Webhooks are a trickle: billing's hard part is correctness, not volume.

## API

| Endpoint or action | Who may call it | What it does |
|---|---|---|
| `rpc('create_team', { p_name })` | Any signed-in user | Creates the team and its owner membership in one transaction |
| Server action `inviteMember(teamId, email, role)` | Owner or admin of that team (checked by `create_invitation`) | Makes a token, stores its hash, emails the link |
| `rpc('accept_invitation', { p_token })` | A signed-in user whose confirmed email the invitation was sent to | Joins with the invitation's role, if a seat is free |
| `delete` on `team_members` | Admins remove non-owners; anyone but an owner may leave | Row Level Security decides |
| `POST /api/billing/checkout` | The team's owner, checked in `team_members` on the server | Creates a Checkout Session: price ID and seat count decided by the server, the team's Stripe customer, `subscription_data.metadata.team_id` |
| `POST /api/billing/seats` | The team's owner | Changes the subscription's quantity in Stripe; the webhook then updates `seats` |
| `POST /api/billing/portal` | The team's owner | Opens the Customer Portal for card and cancellation |
| `GET /billing/success` | Anyone | Shows the team's billing state, read through RLS. Writes nothing |
| `POST /api/webhooks/stripe` | Stripe (signature checked) | Fetches the subscription and calls `apply_team_subscription` with the secret key |

The team ID in any request is only a selector: the database checks membership for it on every query ([Multi-tenancy](../05-security-by-design/05-multi-tenancy.md)).

## Data model

Membership is a join table with the role on it ([Data modeling](../01-building-blocks/06-data-modeling.md)); billing state gets one row per Stripe subscription.

```sql
create schema if not exists private;  -- not exposed through the Data API

create table public.teams (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null check (char_length(name) between 1 and 100),
  stripe_customer_id text unique,  -- set by your server, with the secret key, at first checkout
  created_at         timestamptz not null default now()
);

create table public.team_members (
  team_id   uuid not null references public.teams (id) on delete cascade,
  user_id   uuid not null references auth.users (id) on delete cascade,
  role      text not null check (role in ('owner', 'admin', 'member')),
  joined_at timestamptz not null default now(),
  primary key (team_id, user_id)
);
create index team_members_user_id_idx on public.team_members (user_id);

create table public.team_invitations (
  id          uuid primary key default gen_random_uuid(),
  team_id     uuid not null references public.teams (id) on delete cascade,
  email       text not null check (email = lower(email) and email like '_%@_%'),
  role        text not null check (role in ('admin', 'member')),  -- nobody is invited as owner
  token_hash  text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),  -- SHA-256 of the token, hex
  invited_by  uuid not null references auth.users (id) on delete cascade,
  expires_at  timestamptz not null default now() + interval '7 days',
  accepted_at timestamptz,
  accepted_by uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now()
);
create unique index team_invitations_open_idx on public.team_invitations (team_id, email)
  where accepted_at is null;

-- One row per Stripe subscription, written only by the webhook handler.
create table public.team_subscriptions (
  stripe_subscription_id text primary key,
  team_id                uuid not null references public.teams (id) on delete restrict,
  status                 text not null check (status in ('incomplete', 'incomplete_expired', 'trialing',
                           'active', 'past_due', 'canceled', 'unpaid', 'paused')),
  seats                  integer not null check (seats >= 0),
  current_period_end     timestamptz not null,
  cancel_at_period_end   boolean not null default false,
  past_due_since         timestamptz,
  updated_at             timestamptz not null default now()
);
create index team_subscriptions_team_id_idx on public.team_subscriptions (team_id);

create table public.processed_webhook_events (
  event_id     text primary key,
  processed_at timestamptz not null default now()
);

-- The product's own data: every row belongs to a team.
create table public.projects (
  id         uuid primary key default gen_random_uuid(),
  team_id    uuid not null references public.teams (id) on delete cascade,
  name       text not null check (char_length(name) between 1 and 200),
  created_at timestamptz not null default now()
);
create index projects_team_id_idx on public.projects (team_id);
```

Helpers and policies follow [Authorization models](../05-security-by-design/04-authorization-models.md). The plan check lives here too: a team over its seat limit can read but not write.

```sql
create function private.my_team_ids() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select team_id from public.team_members where user_id = (select auth.uid());
$$;

create function private.my_admin_team_ids() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select team_id from public.team_members
  where user_id = (select auth.uid()) and role in ('owner', 'admin');
$$;

-- Seats a team may fill: what it pays for while in good standing or past due for
-- under 14 days, otherwise the free plan's 3.
create function private.seat_limit(p_team_id uuid) returns integer
language sql stable security definer set search_path = ''
as $$
  select greatest(3, coalesce(max(s.seats), 0))
  from public.team_subscriptions s
  where s.team_id = p_team_id
    and (s.status in ('active', 'trialing')
         or (s.status = 'past_due' and s.past_due_since > now() - interval '14 days'));
$$;

-- Teams with no more members than seats may write. The rest are read-only.
create function private.my_writable_team_ids() returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select m.team_id from public.team_members m
  where m.user_id = (select auth.uid())
    and (select count(*) from public.team_members t where t.team_id = m.team_id)
        <= private.seat_limit(m.team_id);
$$;

revoke execute on all functions in schema private from public, anon;
grant usage on schema private to authenticated;
grant execute on function private.my_team_ids(), private.my_admin_team_ids(),
  private.my_writable_team_ids() to authenticated;
revoke execute on function private.seat_limit(uuid) from authenticated;

alter table public.teams                    enable row level security;
alter table public.team_members             enable row level security;
alter table public.team_invitations         enable row level security;
alter table public.team_subscriptions       enable row level security;
alter table public.processed_webhook_events enable row level security;
alter table public.projects                 enable row level security;

create policy "members read their teams" on public.teams
  for select to authenticated using (id in (select private.my_team_ids()));

create policy "members read teammates" on public.team_members
  for select to authenticated using (team_id in (select private.my_team_ids()));
create policy "admins remove members, anyone leaves; owners stay" on public.team_members
  for delete to authenticated
  using (role <> 'owner'
         and (team_id in (select private.my_admin_team_ids()) or user_id = (select auth.uid())));

create policy "admins see invitations" on public.team_invitations
  for select to authenticated using (team_id in (select private.my_admin_team_ids()));
create policy "admins revoke invitations" on public.team_invitations
  for delete to authenticated using (team_id in (select private.my_admin_team_ids()));

create policy "members read billing state" on public.team_subscriptions
  for select to authenticated using (team_id in (select private.my_team_ids()));

-- Everyone in the team reads; writing needs a team within its seats.
create policy "members read projects" on public.projects
  for select to authenticated using (team_id in (select private.my_team_ids()));
create policy "writable teams create projects" on public.projects
  for insert to authenticated with check (team_id in (select private.my_writable_team_ids()));
create policy "writable teams edit projects" on public.projects
  for update to authenticated
  using (team_id in (select private.my_writable_team_ids()))
  with check (team_id in (select private.my_writable_team_ids()));
create policy "writable teams delete projects" on public.projects
  for delete to authenticated using (team_id in (select private.my_writable_team_ids()));

revoke all on public.teams, public.team_members, public.team_invitations, public.team_subscriptions,
  public.processed_webhook_events, public.projects from anon, authenticated;
grant select on public.teams, public.team_members, public.team_subscriptions to authenticated;
grant delete on public.team_members, public.team_invitations to authenticated;
grant select (id, team_id, email, role, expires_at, accepted_at, created_at)
  on public.team_invitations to authenticated;  -- not token_hash
grant select, insert, delete on public.projects to authenticated;
grant update (name) on public.projects to authenticated;
```

Nobody inserts into `team_members` directly. People join through two functions:

```sql
create function public.create_team(p_name text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_team uuid;
begin
  if (select auth.uid()) is null then raise exception 'not signed in'; end if;
  insert into public.teams (name) values (p_name) returning id into v_team;
  insert into public.team_members (team_id, user_id, role) values (v_team, (select auth.uid()), 'owner');
  return v_team;
end;
$$;

-- Your server makes the token and passes only its hash. A new invitation replaces any open one.
create function public.create_invitation(p_team_id uuid, p_email text, p_role text, p_token_hash text)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid;
begin
  if not exists (select 1 from public.team_members
                 where team_id = p_team_id and user_id = (select auth.uid()) and role in ('owner', 'admin')) then
    raise exception 'not allowed';
  end if;
  delete from public.team_invitations
   where team_id = p_team_id and email = lower(p_email) and accepted_at is null;
  insert into public.team_invitations (team_id, email, role, token_hash, invited_by)
  values (p_team_id, lower(p_email), p_role, p_token_hash, (select auth.uid()))
  returning id into v_id;
  return v_id;
end;
$$;

-- Takes the token itself and hashes it here, so a leaked hash can't be used as a token.
create function public.accept_invitation(p_token text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_user  uuid := (select auth.uid());
  v_email text;
  v_inv   public.team_invitations;
begin
  select lower(u.email) into v_email from auth.users u
   where u.id = v_user and u.email_confirmed_at is not null;
  if v_email is null then raise exception 'sign in with a confirmed email first'; end if;

  -- 1. Use the invitation: unused, unexpired, sent to this email. One statement, so it works once.
  update public.team_invitations i
     set accepted_at = now(), accepted_by = v_user
   where i.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
     and i.accepted_at is null
     and i.expires_at > now()
     and i.email = v_email
  returning * into v_inv;
  if not found then raise exception 'invitation not found or expired'; end if;

  if exists (select 1 from public.team_members where team_id = v_inv.team_id and user_id = v_user) then
    return v_inv.team_id;  -- already a member: keep the role they have
  end if;

  -- 2. Lock the team row, so joins to one team run one at a time.
  --    "no key update" still lets other inserts that reference the team (projects) through.
  perform 1 from public.teams where id = v_inv.team_id for no key update;

  -- 3. Count after the lock: this statement sees every join that committed before it.
  if (select count(*) from public.team_members where team_id = v_inv.team_id)
     >= private.seat_limit(v_inv.team_id) then
    raise exception 'team is full';  -- rolls back step 1 too: the invitation stays usable
  end if;

  insert into public.team_members (team_id, user_id, role) values (v_inv.team_id, v_user, v_inv.role);
  return v_inv.team_id;
end;
$$;

revoke execute on function public.create_team(text), public.create_invitation(uuid, text, text, text),
  public.accept_invitation(text) from public, anon;
grant execute on function public.create_team(text), public.create_invitation(uuid, text, text, text),
  public.accept_invitation(text) to authenticated;
```

And the one writer of billing state, the [Payments](../../ship/07-payments.md#4-handle-every-webhook-twice-safely) function adapted for teams:

```sql
-- Records the event and sets the subscription's current state, in one transaction.
-- Only the webhook handler calls it, with the secret key, after fetching the subscription from Stripe.
create function public.apply_team_subscription(
  p_event_id text, p_subscription_id text, p_team_id uuid, p_status text,
  p_seats integer, p_current_period_end timestamptz, p_cancel_at_period_end boolean
) returns text
language plpgsql set search_path = ''
as $$
begin
  insert into public.processed_webhook_events (event_id) values (p_event_id)
  on conflict (event_id) do nothing;
  if not found then return 'duplicate'; end if;

  insert into public.team_subscriptions as s
    (stripe_subscription_id, team_id, status, seats, current_period_end, cancel_at_period_end, past_due_since)
  values (p_subscription_id, p_team_id, p_status, p_seats, p_current_period_end, p_cancel_at_period_end,
          case when p_status = 'past_due' then now() end)
  on conflict (stripe_subscription_id) do update
    set status = excluded.status,
        seats = excluded.seats,
        current_period_end = excluded.current_period_end,
        cancel_at_period_end = excluded.cancel_at_period_end,
        -- when it first went past due: kept while it stays past due, cleared when it doesn't
        past_due_since = case when excluded.status = 'past_due' then coalesce(s.past_due_since, now()) end,
        updated_at = now()
    where s.team_id = excluded.team_id;
  if not found then raise exception 'subscription belongs to another team'; end if;
  return 'applied';
end;
$$;

revoke execute on function public.apply_team_subscription(text, text, uuid, text, integer, timestamptz, boolean)
  from public, anon, authenticated;
grant execute on function public.apply_team_subscription(text, text, uuid, text, integer, timestamptz, boolean)
  to service_role;
grant select, insert, update on public.team_subscriptions, public.processed_webhook_events to service_role;
```

**The two-team test.** On Supabase's Postgres 17 image, with a stand-in for `auth.uid()` that reads the same JWT claims and a minimal `auth.users` table: Alice owns Acme, Bob owns Beta. Bob saw 0 of Acme's members, projects and invitations, and his updates and deletes on them touched 0 rows. Inserting a project into Acme hit the RLS policy; inviting himself got "not allowed". Moving his project into Acme, adding himself to `team_members`, writing `team_subscriptions`, reading `token_hash`, `truncate`, and calling `apply_team_subscription` or `seat_limit` were "permission denied". Alice failed the same way against Beta; signed-out callers couldn't read teams or accept invitations.

## Design

```text
 browser --session cookie--> Next.js server actions / route handlers
                               |  user's session: RLS decides (membership, role, seats)
                               v
                             Postgres  <--------------------------------------------+
                               ^                                                    |
 owner clicks "Upgrade"        |                                                    |
   --> POST /api/billing/checkout: is caller the owner? price + seats from server,  |
       metadata.team_id --> Stripe Checkout --redirect--> /billing/success          |
                                  |                       (reads state, writes      |
                                  |                        nothing, "activating...")|
                                  '--webhook--> POST /api/webhooks/stripe           |
                                                verify signature on raw body        |
                                                fetch subscription from Stripe      |
                                                apply_team_subscription (secret key)+
```

Two paths reach the database. People act through their own session, so Row Level Security sees who they are. Billing state arrives only through the webhook, from a subscription just fetched from Stripe. The browser never says what plan a team is on.

## Deep dives

### Invitations: a hash, an expiry, one use, one address

The server makes 32 random bytes, as [Encryption](../05-security-by-design/07-encryption.md) does for keys, and puts them only in the email link:

```ts
import { createHash, randomBytes } from "node:crypto";

export function newInviteToken() {
  const token = randomBytes(32).toString("base64url");               // only ever in the email link
  const tokenHash = createHash("sha256").update(token).digest("hex"); // what create_invitation stores
  return { token, tokenHash };
}
```

On Node.js 24.22 this gave a 43-character token whose hash matched Postgres's `encode(sha256(convert_to(token, 'UTF8')), 'hex')`.

**Hash it.** You only check a token, never read it back: the case for hashing in [Encryption](../05-security-by-design/07-encryption.md). Stored plain, every pending seat and its role go to whoever reads the table: a backup, a support tool, SQL injection. SHA-256 is too fast for passwords, which attackers can guess; 256 random bits can't be guessed, and [Data modeling](../01-building-blocks/06-data-modeling.md) already treats 122 as unguessable. `accept_invitation` hashes what it's given, so a stolen hash is useless: sent as a token, it was refused.

**Expiry and single use**, as OWASP asks of reset tokens: "Single use and expire after an appropriate period." One `update ... where accepted_at is null and expires_at > now()` does both. Re-inviting deletes the open invitation, killing the old link.

**Bound to the invited email.** Links get forwarded, pasted into chat and logged; unbound, whoever clicks first takes the seat and its role. So the function compares the invitation with the user's confirmed email (Supabase: if `email_confirmed_at` is null, "the user's email is not confirmed"). The cost: someone signed in with another address needs a new invitation. Want "anyone with the link can join"? Make it a separate, revocable, member-only link with a short expiry, still seat-limited.

Tested: another user with the right link, a wrong token, a reused link and an expired one all got the same "not found or expired", revealing nothing; an unconfirmed email was refused first. `Carol@Acme.test` matched `carol@acme.test`; a member couldn't invite; inviting as `owner` broke a check constraint. Still rate-limit the accept route and send `Referrer-Policy: no-referrer` on the invite page ([Security](../../ship/02-security.md#8-security-headers)).

### Seats, enforced in the database

"Count members, then insert" is the check-then-act race from [Transactions and isolation](../01-building-blocks/08-transactions-and-isolation.md). `accept_invitation` locks the team's row first, so joins to one team queue, then counts. Under Read Committed each statement sees what committed before it started, so the count includes joins that finished while it waited.

The lock is `for no key update`, which Postgres says "will not block `SELECT FOR KEY SHARE`". In our test, plain `for update` made a project insert, whose foreign key points at the team, wait until the lock was released, 1.9 seconds in our run; with `for no key update` it took 2 ms.

On Supabase's Postgres 17 image, Acme had 2 members and 3 free seats. Erin accepted and held her transaction open 3 seconds; Frank accepted a second later. In three rounds out of three, Frank waited for Erin's commit, then got "team is full"; Alice's project insert meanwhile took under 10 ms. Frank's invitation stayed unused, and worked once the team bought seats.

Seats come from the subscription's quantity: Stripe's per-seat guide says "specify a `quantity` to charge for the number of seats." Lowering it below the member count doesn't remove anyone: the team goes read-only until an admin removes people.

### Billing state comes from Stripe, through webhooks

Stripe: "You can't rely on triggering fulfilment only from your checkout landing page, because it's not guaranteed customers visit that page." For subscriptions, "Automatic fulfilment with webhooks is required." Use the handler in [Payments](../../ship/07-payments.md#4-handle-every-webhook-twice-safely), verified as in [Webhooks](../01-building-blocks/03-webhooks.md#how-it-works), also passing `team_id` from the subscription's metadata (set only by your server, at checkout), seats from `items.data[0].quantity`, and `cancel_at_period_end`.

**Events.** `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated` (renewals, plan and quantity changes), `customer.subscription.deleted` ("Sent when a customer's subscription ends"), `invoice.paid` and `invoice.payment_failed`. For invoices on API version 2025-03-31.basil or later, "Read the subscription ID from `parent.subscription_details.subscription`". Every event then does the same: fetch the subscription, write what it says now, as Stripe advises after `invoice.paid`: "retrieve the associated subscription and confirm that its status is `active`".

**Statuses.** Stripe lists "`incomplete`, `incomplete_expired`, `trialing`, `active`, `past_due`, `canceled`, `unpaid`, or `paused`", and the check constraint allows exactly those. How each maps to access:

| Status | Access |
|---|---|
| `trialing`, `active` (including `cancel_at_period_end`) | The paid seats |
| `past_due`, under 14 days | The paid seats, with a banner asking the owner to update the card |
| `past_due` from 14 days, `unpaid`, `canceled`, `paused`, `incomplete`, `incomplete_expired` | Free plan: 3 seats; read-only while over them |

Why 14 days: new Stripe accounts retry "up to 8 retries within 2 weeks", then cancel, mark unpaid, leave past due or pause, per your settings. The cap stops "left past due" becoming free use forever. Cancelling at period end keeps `active`, with `cancel_at_period_end` set, until `customer.subscription.deleted` brings `canceled`. Nothing is deleted: the team can read and export, then resubscribe or remove members. One gap to close in your account-deletion flow: deleting the owner's account removes their membership and leaves a paying team with no owner, so make them transfer or close the team first.

Tested with `service_role`: a repeated event returned "duplicate"; past due kept 10 seats, and a second past-due event left `past_due_since` alone; set 15 days back, the limit fell to 3 and the 5-member team could read but not write; back to `active`, writes worked; after `canceled`, removing two members made it writable. Acme's subscription reported with Beta's team ID raised "subscription belongs to another team". With a row per subscription, a duplicate from two checkout tabs can't overwrite the live one. Ordering works as in [Webhooks](../01-building-blocks/03-webhooks.md), gap included: re-sync nightly. Server actions read the same state for friendly messages; RLS enforces it.

## What a vibe-coded version gets wrong

**1. The plan unlocks on the success URL.** Asked to "upgrade the team after payment", the AI writes:

```text
GET /billing/success?session_id=cs_...   ->   update teams set plan = 'pro' where id = <current team>
```

Anyone can visit it without paying, and replay it. Checking that `session_id` is really paid isn't enough: one team's paid session, opened while another team is selected, upgrades that one. And nothing sets `plan` back when a card fails or the team cancels. Fix: the success page writes nothing and shows "activating" until the webhook's row appears; Checkout "waits up to 10 seconds for your server to respond to the webhook event delivery before redirecting". Stripe's guide also lets the landing page fulfil by fetching the session from its API; if you do, run the same function, with the team from the session's metadata, never the browser.

**2. The team ID comes from the request.** A secret-key query with `.eq("team_id", body.teamId)`, or a `security definer` function that trusts its argument. Fix: membership from `team_members`, checked in the database ([Multi-tenancy](../05-security-by-design/05-multi-tenancy.md#where-it-bites-a-vibe-coded-app)).

**3. Plan and role checked only in the browser.** Hidden buttons, unchecked actions ([Security](../../ship/02-security.md#4-every-server-endpoint-is-public)). Fix: roles in `create_invitation` and the policies; plan and seats in `my_writable_team_ids`.

**4. Invite links that never die.** No expiry, reusable, stored in plain text, or `/join?team=...&role=admin` so the invitee picks the role. Fix: a hashed, single-use, expiring token bound to an email, the role stored by the inviter.

**5. Seat limit checked, then inserted.** Two accepts race past it. Fix: the lock and count inside one function, as above.

**6. A webhook handler that isn't idempotent or assumes order.** `seats = seats + 1` on each `customer.subscription.updated`, or the event's own `status` written, so a late "active" overrides "canceled". Fix: event ID and fetched state in one transaction ([Webhooks](../01-building-blocks/03-webhooks.md), [Idempotency keys](../03-distributed-systems/02-idempotency-keys.md)). If paying also emails and provisions, order the steps as a saga ([Distributed transactions and sagas](../03-distributed-systems/07-distributed-transactions-and-sagas.md)).

## Tell your AI

```text
Build teams and Stripe billing for this app. Show me the SQL migration and the routes before applying anything.
1. Tables: teams, team_members (team_id, user_id, role owner/admin/member, primary key on both), team_invitations, team_subscriptions (one row per Stripe subscription), processed_webhook_events. Every product table has team_id.
2. RLS on every table. Membership comes from team_members through security definer helpers in a private schema with search_path = ''. Never trust a team ID from the request. Revoke all from anon and authenticated, then grant only what policies cover.
3. Invitations: the server makes 32 random bytes, emails the token and stores only its SHA-256. accept_invitation takes the token, hashes it inside, and in one transaction: uses the invitation once (unused, unexpired, matching the user's confirmed email), locks the team row with for no key update, counts members against the seat limit, inserts with the stored role.
4. Billing: never change access on the checkout success page. The webhook verifies the signature on the raw body, fetches the subscription from Stripe, and calls one Postgres function that records the event ID and sets status, seats, period end and cancel_at_period_end. team_id comes from subscription metadata our server set at checkout.
5. Access: active or trialing gets paid seats; past_due keeps them for 14 days; anything else gets the free plan's 3 seats, read-only while over the limit. Enforce it in RLS, not only in the UI.
6. Write a SQL test with two users in two teams covering every cross-team read and write, a race of two accepts for the last seat, and each subscription status.
```

## Check your design

- [ ] Every table has RLS; membership comes from `team_members`, never from the request.
- [ ] Only functions insert into `team_members`; members can't change their own role.
- [ ] Invite tokens are random, stored as hashes, hashed again on accept, single use, expiring and bound to a confirmed email.
- [ ] The seat check and the insert happen in one transaction, after a lock on the team.
- [ ] Nothing on the checkout success page changes access.
- [ ] Only the webhook writes billing state: fetched from Stripe, event ID recorded in the same transaction.
- [ ] Every Stripe status maps to an access level, and past due has a grace period with an end.
- [ ] Two-team, concurrent-join and per-status tests run before launch.

## Go deeper

- [Using webhooks with subscriptions](https://docs.stripe.com/billing/subscriptions/webhooks) (Stripe): the subscription events, every status, and how to handle failed payments.
- [Fulfil orders](https://docs.stripe.com/checkout/fulfillment) (Stripe): why webhooks are required and the landing page isn't enough.
- [Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) (OWASP): the rules for one-time tokens sent by email, which invitations share.
