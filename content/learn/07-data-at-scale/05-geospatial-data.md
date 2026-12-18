---
title: "Geospatial data"
description: "Latitude and longitude pitfalls (order and precision), distance on a sphere, PostGIS geography versus geometry, GiST indexes and ST_DWithin for nearby queries, and protecting users' locations by rounding before anything reaches the browser."
level: builder
---

## What it is

**Geospatial data** is anything with a place on Earth: a shop, a delivery address, a user's position. A point is two numbers. **Latitude** says how far north or south, from -90 to 90 degrees; **longitude** how far east or west, from -180 to 180. **PostGIS**, a Postgres extension available on Supabase, adds two column types: **geometry**, which does maths on a flat plane, and **geography**, which does it on the round Earth and answers in metres. A **GiST** index lets Postgres find the points inside an area without checking every row.

## Why it matters

"Shops near me", delivery zones and "people nearby" all depend on it, and each part has a trap. Swap the two numbers and a shop lands thousands of kilometres away, without an error. Measure distance in degrees and every result is wrong. Fetch every row to filter in code and each request ships the whole table. And a person's exact location is some of the most dangerous data you hold: sent to other people's browsers, it tells anyone where they live.

## How it works

**Order.** People and map apps say "latitude, longitude". GeoJSON says the opposite: RFC 7946 specifies "longitude and latitude ... precisely in that order", and PostGIS's `st_point(x, y)` agrees. Supabase's PostGIS guide: "Longitude comes first". On Supabase's Postgres 17 image (PostGIS 3.3.7), a café in Mumbai saved latitude first:

```text
  stored_as:                    POINT(19.076 72.8777)   -- longitude 19.08, latitude 72.88
  km from where it should be:   6844
  found by a 2 km nearby search: 0
```

Range checks catch only some swaps. India's coordinates are valid either way round. San Francisco swapped gives latitude -122.4, which can't exist, yet PostGIS stored it as `POINT(37.7749 -57.5806)` with only a notice: "Coordinate values were coerced into range". Check points against the area your app actually serves.

**Distance on a sphere.** A degree of longitude shrinks towards the poles. Measured with PostGIS:

```text
  Decimal places   Latitude step   Longitude step at Mumbai (19 N)   at the equator   at 60 N
  0                110.7 km        105.2 km                          111.3 km         55.8 km
  1                 11.1 km         10.5 km                           11.1 km          5.6 km
  2                  1.1 km          1.1 km                            1.1 km          558 m
  3                  111 m           105 m                             111 m            56 m
  4                   11 m          10.5 m                              11 m           5.6 m
  5                  1.1 m           1.1 m                             1.1 m           0.6 m
```

So a distance in degrees means nothing. Mumbai to Pune as `geometry` gave 1.126 (degrees); as `geography`, 120.1 km.

**Geography or geometry.** The PostGIS workshop's rule: for data spread across the world, or when you need real distances, use geography; "if your data is geographically compact", geometry with a local projection is faster and has more functions. For a typical app's "near me", geography in SRID 4326 (the GPS standard) is the simple, correct default.

**`ST_DWithin` with a GiST index.** `ST_DWithin(a, b, metres)` keeps points within a distance; for geography, "units are in meters", and it "makes use of any indexes that are available". 200,300 places, shops within 2 km of central Mumbai:

```text
  Approach                              Plan                         Time
  fetch every row for app code          Seq Scan, 200,300 rows       72 ms, then 18.4 MB of JSON to send
  ST_DWithin, no index                  Parallel Seq Scan            102 ms
  ST_DWithin, GiST index (14 MB)        Index Scan, 70 checked       5 ms -> 41 shops
```

**Location privacy.** Store each user's location so other users can never read it directly, and show only a rounded version. Two decimal places is about 1 km; three is about 100 m, close enough to pick out a building. Rounding the coordinates isn't enough on its own:

- **Distances leak.** "Ana is 2.31 km away", measured from her exact point, lets anyone with three positions work out where she is. Compute distances from the rounded point, and round them to whole kilometres.
- **Radius filters leak.** If the cutoff uses the exact point, moving the search edge in small steps finds it. Filter on the rounded point too.
- **Sparse areas.** A 1 km square in the countryside may hold one house. Use coarser rounding there, or let people hide.

## Trade-offs

| Choice | Gains | Costs |
|---|---|---|
| `lat`, `lng` number columns | Easy to read | No spatial index; distance maths in your code |
| `geography` | Metres, correct anywhere | Fewer functions; slower maths than geometry |
| `geometry` in a local projection | Fast, every function | Only accurate within its region |
| Exact locations shown to others | Precise "near you" | Stalking and doxxing risk |
| Rounded or snapped locations | Much safer | Distances approximate; still leaks in sparse areas |

## Numbers to remember

- One degree of latitude is about 111 km; of longitude, 111 km times the cosine of the latitude.
- Decimal places: 2 is about 1 km, 3 about 100 m, 4 about 10 m, 5 about 1 m.
- In our test: 18.4 MB per "nearby" request fetching everything, against 5 ms with `ST_DWithin` and a GiST index.

## Where it bites a vibe-coded app

"Show shops within 2 km." The AI stores `lat` and `lng` as numbers and filters in code:

```ts
import { createClient } from "@/lib/supabase/server";

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

// places has lat and lng as two number columns. Every row comes back, on every request.
export async function nearby(lat: number, lng: number) {
  const supabase = await createClient();
  const { data: places } = await supabase.from("places").select("id, name, lat, lng");
  return (places ?? []).filter((p) => haversineKm(lat, lng, p.lat, p.lng) <= 2);
}
```

Moving to PostGIS, it writes `st_point(p_lat, p_lng, 4326)`, the swap above. The fix: a geography column, a GiST index, and a function that takes longitude first by name:

```sql
create extension if not exists postgis with schema extensions;
create table public.places (
  id bigint generated always as identity primary key,
  name text not null,
  location extensions.geography(point, 4326) not null
);
create index places_location_idx on public.places using gist (location);

create function public.nearby_places(p_lng double precision, p_lat double precision, p_radius_m integer)
returns table (id bigint, name text, metres integer)
language sql stable security invoker set search_path = ''
as $$
  select p.id, p.name,
         round(extensions.st_distance(p.location, me.p))::integer
  from public.places p,
       (select extensions.st_point(p_lng, p_lat, 4326)::extensions.geography as p) me
  where extensions.st_dwithin(p.location, me.p, least(greatest(p_radius_m, 1), 20000))
  order by 3, 1
  limit 50;
$$;
```

```ts
import { z } from "zod";
import { createClient, getUserId } from "@/lib/supabase/server";

// Named fields, never [a, b] arrays: nobody has to remember the order.
// The bounds are the area the app serves (here, India), which also catches most swapped pairs.
const Position = z.object({
  lat: z.number().min(6).max(37),
  lng: z.number().min(68).max(98),
});

export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return new Response("Not signed in", { status: 401 });

  const pos = Position.safeParse(await req.json().catch(() => null));
  if (!pos.success) return new Response("Bad position", { status: 400 });

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("nearby_places", {
    p_lng: pos.data.lng, // longitude first, as PostGIS expects
    p_lat: pos.data.lat,
    p_radius_m: 2000,
  });
  if (error) return new Response("Search failed", { status: 500 });
  return Response.json(data, { headers: { "Cache-Control": "private, no-store" } });
}
```

It returned the same 41 shops. At a quieter test point, a request for a billion metres returned the same 37 shops as 20 km, though 786 lie within 100 km. Shops are public; add Row Level Security on `places` if yours aren't.

**People are different.** "Show users nearby" usually returns everyone's exact coordinates. Instead, keep exact positions readable only by their owner, and hand others a rounded position from a function:

```sql
create table public.user_locations (
  user_id uuid primary key references auth.users (id) on delete cascade,
  location extensions.geography(point, 4326) not null,
  -- Snapped to a 0.01-degree grid: about 1.1 km north-south, less east-west away from the equator.
  location_snapped extensions.geography(point, 4326)
    generated always as (extensions.st_snaptogrid(location::extensions.geometry, 0.01)::extensions.geography) stored,
  updated_at timestamptz not null default now()
);
create index user_locations_snapped_idx on public.user_locations using gist (location_snapped);
alter table public.user_locations enable row level security;
create policy "users see their own location" on public.user_locations
  for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.user_locations from anon, authenticated;
grant select on public.user_locations to authenticated;

-- Searched and returned by snapped location only, distance in whole km, radius capped at 50 km.
create function public.nearby_people(p_lng double precision, p_lat double precision, p_radius_km integer)
returns table (user_id uuid, lng numeric, lat numeric, approx_km integer)
language sql stable security definer set search_path = ''
as $$
  select u.user_id,
         round(extensions.st_x(u.location_snapped::extensions.geometry)::numeric, 2),
         round(extensions.st_y(u.location_snapped::extensions.geometry)::numeric, 2),
         greatest(1, round(extensions.st_distance(u.location_snapped, me.p) / 1000))::integer
  from public.user_locations u,
       (select extensions.st_snaptogrid(extensions.st_point(p_lng, p_lat, 4326), 0.01)::extensions.geography as p) me
  where (select auth.uid()) is not null
    and p_lng between -180 and 180 and p_lat between -90 and 90
    and u.user_id <> (select auth.uid())
    and extensions.st_dwithin(u.location_snapped, me.p, least(greatest(p_radius_km, 1), 50) * 1000)
  order by 4, 1
  limit 50;
$$;
revoke execute on function public.nearby_people(double precision, double precision, integer) from public, anon;
grant execute on function public.nearby_people(double precision, double precision, integer) to authenticated;
```

With Alice in Mumbai at (72.87773, 19.07604), Bob read only his own row from the table, and `nearby_people` gave him:

```text
 user_id                              |  lng  |  lat  | approx_km
 00000000-0000-4000-8000-00000000000a | 72.88 | 19.08 |         1
```

Asking for 20,000 km returned the same single person, not Carol in Pune, and signed-out callers got "permission denied". This function is `security definer` on purpose: it's the only way past the policy, so it filters everything itself ([Authorization models](../05-security-by-design/04-authorization-models.md)). Rate-limit it too, and remember that rounded positions polled over time still trace someone's movements.

## Tell your AI

```text
Review how this app stores and uses locations. Don't change any code yet.
1. Find every place coordinates are stored, sent or received. For each, which order is used? Flag positional pairs like [lat, lng], st_point/ST_MakePoint calls, and GeoJSON built by hand.
2. Find every "nearby", radius or distance feature. Flag any that fetches rows and filters in code, or measures distance in degrees. Propose a geography column, a GiST index and ST_DWithin, with EXPLAIN ANALYZE before and after.
3. Add a check that rejects points outside the area our app serves.
4. For other users' locations: list every route, query and realtime channel that can return them. Do any return exact coordinates, or exact distances? Propose rounding or snapping, distances from the snapped point, a radius cap and rate limiting.
```

## Check your code

- [ ] Coordinates travel as named fields (`lat`, `lng`), and every PostGIS call takes longitude first.
- [ ] Points are checked against your service area, not just -90 to 90.
- [ ] Locations are `geography` (or a projected `geometry`) with a GiST index, queried with `ST_DWithin`.
- [ ] No request fetches all places to filter in code.
- [ ] Other users' exact coordinates and exact distances never reach the browser.
- [ ] Nearby-people searches are capped, rate-limited and opt-out.

## Check yourself

1. A shop in Mumbai is stored as `POINT(19.076 72.8777)`. What happened?
2. Why not compute "within 2 km" as `st_distance(geometry, geometry) < 0.018`?
3. You round other users' coordinates to 2 decimals but show "2.31 km away" from their real position. What's the problem?

**Answers**

1. Latitude and longitude were swapped. PostGIS reads the first number as longitude, so the shop was saved about 6,800 km away.
2. On 4326 geometry the distance is in degrees, and a degree of longitude covers less ground away from the equator. Use geography, which works in metres.
3. Exact distances from three places locate the real position. Compute distances from the rounded point and round them.

## Go deeper

- [ST_DWithin](https://postgis.net/docs/ST_DWithin.html) (PostGIS): geometry and geography versions, units and index use.
- [Geography](https://postgis.net/workshops/postgis-intro/geography.html) (PostGIS workshop): why degrees aren't distances, and when to use geography.
- [PostGIS: geo queries](https://supabase.com/docs/guides/database/extensions/postgis) (Supabase): enabling PostGIS and longitude-first points on Supabase.
