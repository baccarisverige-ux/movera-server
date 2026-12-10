# Contract note: map cars on real roads (`map-cars-snap`)

Status: **DRAFT, server side built on branch `claude/map-cars-snap-s`.** The contract change below is queued for
movera-contracts (its own queue). This repo's `contracts/` copy is not edited.

Owner goal: on the rider maps, free nearby cars sit on **real roads**, never in the sea, parks or on buildings.
Today `GET /rider/nearby-vehicles` blurs each car 100–200 m (`driverHome.nearbyBlur`), which can put a car off-road.

## Contract change to queue (additive; `X-Api-Version` unchanged)

### 1. `GET /rider/nearby-vehicles`: each car's shown position is on a road

- After the blur (unchanged: `driverHome.nearbyBlur`, 100–200 m, stable per 10 min), the server puts the **blurred**
  position on the nearest road (Google Roads API `nearestRoads`). The real position is never sent to Google: the
  server sends the centre of the blurred point's 25 m cell.
- Off (country setting), over the country's daily cap, no road within 60 m of the cell centre, a road nearer than the
  blur's `minMeters` (100 m) to the real car, no Google key, or any failure: the blurred point unchanged (today's
  behaviour).
- Privacy guarantee (unchanged in spirit, now explicit): the shown point is never nearer than `nearbyBlur.minMeters`
  to the real car, and never farther than `maxMeters` + half the 25 m cell diagonal (≈ 18 m) + 60 m (≈ 278 m, plus
  the 4-decimal rounding, ≈ 11 m).

### 2. `NearbyVehicle.heading` (optional, integer 0–359, degrees clockwise from north)

- The field already exists as optional. New rule: for a car shown on a road, `heading` is derived from its last two
  snapped positions of the same day key (`NearbyVehicle.key`) inside one blur slot (a step of at least 5 m; standing
  still keeps the last one). Across a blur slot the offset changes, so no heading is derived from that jump.
- When none can be derived, `heading` is the driver app's own heading as before, or absent.
- The apps use it to point the car's nose. They must still accept a car without `heading`.

### 3. Per-country setting: `CountryRules.riderNearby.snapToRoads`

On the **country standard** only (`country_rules`, `standard-<CC>`), through the existing
`GET / PUT /admin/config/country_rules?country=<CC>` and `POST /admin/config/country_rules/publish`.

| Field | Type | Default | Range | Meaning |
|---|---|---|---|---|
| `riderNearby.snapToRoads.enabled` | boolean | `true` | – | Put the rider map's free cars on the nearest road. |
| `riderNearby.snapToRoads.dailyCallCap` | integer | `3000` | 0–200 000 | Google Roads calls of the country per Google day (America/Los_Angeles, as `googleRoadLines.dayBoundary`). Over it: blurred only. `0` = no call. |

- Save check (400 `invalid_document`): `riderNearby` is an object with only `snapToRoads`; `snapToRoads` has only
  `enabled` (boolean) and `dailyCallCap` (whole number in range). On a zone's own rules: 400
  `snap_to_roads_country_only`.
- A missing or wrong stored value reads as the default (the setting never breaks the map).
- Suggested `configDefaults.riderNearby.snapToRoads = { enabled: true, dailyCallCap: 3000 }` and a Settings ›
  Country rules row "Cars on roads" (switch + daily Google calls) in the admin panel.

## Server (this branch)

- `src/maps/googleRoads.ts`: Roads client. Key in the `X-Goog-Api-Key` header only (never in the URL, never logged);
  errors carry a reason word only. Up to 100 points per call. The same `GOOGLE_MAPS_API_KEY` (the Roads API must be
  enabled on its Google project).
- `src/riders/roadSnap.ts`: the snapper. Cache by 25 m cell and a 90-day slot: memory per copy (≤ 200 000 cells) and
  table `road_snap_cells` (shared by every copy, survives restarts; geography only: cell, slot, road point). The
  misses of one map read go in one batched call. Daily count per country in `google_road_snap_calls_daily`, counted
  atomically under the cap (one statement, no race between copies). After a Google failure this copy waits 30 s.
- `src/riders/nearby.ts`: snaps after the blur; with the grid cache on (`NEARBY_CACHE_MS`) the snapped cars are what
  the cell keeps, so one snap serves every rider of the cell.
- `src/config/roadSnapSetting.ts`: the setting, its defaults and save check (wired in `config/service.ts`).
- Migration `0161_road_snap_calls.sql`: the two new tables (additive, with undo).

## Cost estimate

### Inputs

- `riderNearby.refreshSeconds` = 5 → **720 map requests per rider-hour** while the map is open.
- Presence: a rider counts as online for `driverHome.ridersOnline.windowSeconds` = 120 s after a map or price
  request. "Riders online" below = riders with the map open **at the same time**, assumed over **16 hours a day**.
- Google Roads `nearestRoads` (Pro SKU, billed per request, up to 100 points each): 5 000 free requests a month, then
  per 1 000: **$10** to 100k, **$8** to 500k, **$6** to 1M, **$3** to 5M, **$0.76** above (Google Maps Platform price
  list; tier bounds to be re-checked on Google's page before deciding). Tiers are per billing account and month, all
  countries together.
- With the cache, calls do not follow riders but **new 25 m cells** that blurred free cars land in: at most once per
  cell per 90 days. Assumed service area (built-up, where blurred cars land): 100 km² at 100 riders, 200 km² at 1 000,
  800 km² at 10 000 (more than one city) → 160k / 320k / 1.28M cells. Free cars shown: 30 / 150 / 800, half moving at
  25 km/h (a new cell every ~3.6 s). On average 2 new cells per call (one map read batches every car within ~3.8 km;
  2 is conservative).

### Calls and cost

| Riders online | No cache: calls/day | No cache: $/month | Cache, 1st month: calls/day | Cache, 1st month: $/month | Cache, later: calls/day | Cache, later: $/month |
|---:|---:|---:|---:|---:|---:|---:|
| 100 | 1 152 000 | ≈ $41 600 | ≈ 2 700 | ≈ $750 | ≈ 900 | ≈ $220 |
| 1 000 | 11 520 000 | ≈ $278 000 | ≈ 5 300 | ≈ $1 430 | ≈ 1 800 | ≈ $480 |
| 10 000 | 115 200 000 | ≈ $2 640 000 | ≈ 21 300 | ≈ $4 990 | ≈ 7 100 | ≈ $1 860 |

- "No cache" = one call per map answer (each answer ≤ 15 cars, one call), `NEARBY_CACHE_MS` off. The grid cache
  (2.5 s per 0.005° cell per copy) only helps where many riders sit in one cell.
- "Cache, 1st month": the cells fill up; most calls fall in the first days. "Later": each cell asked again once per
  90 days. Rider numbers barely matter with the cache; the size of the area and fleet do.
- **The daily cap bounds it whatever happens:** the default 3 000 calls/day per country is at most ~90 000 a month
  (≈ $850 for one country alone). At the default cap the first weeks at 1 000+ riders are capped (some cars shown
  blurred only until the cells are filled), then it runs well under the cap.

### Levers

- `dailyCallCap` per country (admin), `enabled` per country (admin).
- `SNAP_SLOT_DAYS` (90), `SNAP_CELL_METERS` (25; 50 m would need 4× fewer cells at a coarser fit).
- Batching is already per map read; a longer `NEARBY_CACHE_MS` gives bigger batches.

## Open points for the owner

1. Default cap 3 000/day per country (≈ $850/month at most per country): keep, or lower for the test weeks?
2. The Roads API must be enabled on the Google project of `GOOGLE_MAPS_API_KEY` before deploy; until then every call
   fails, the copy pauses 30 s between attempts, and the map shows blurred cars as today.
