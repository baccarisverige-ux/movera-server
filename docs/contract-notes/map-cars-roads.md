# Map cars on roads — contract note (DRAFT)

Owner decisions of 2026-12-10 ("Fable do this job", "make max security", "use OpenStreetMap and if it fails use
Google, make both systems"). This note is the server's draft of the contract change; the contracts repo is **not**
edited here (it has its own queue). Until the contract carries these keys the server holds the defaults in code
(`src/riders/nearbyRoads/settings.ts`, server PR 2). Nothing below changes a table: no migration.

Server PR 1: the road graph, the build script, the fixture, this note — the feature is off (nothing reads `ROADS_DIR` yet).
Server PR 2: the nearby cars use it, with the security rules and the Google fallback.

## 1. What the rider sees

- Every free car on the rider's map (`GET /rider/nearby-vehicles`) is drawn **on a road**: on the same street as the
  real car or the one it leads to, **100–200 m straight-line** from the real position, never closer.
- The **assigned** driver (waiting for pickup, and the trip) is not blurred: the trip views already send the exact
  position. The server side is unchanged; the app projects each position onto `legRoute` (section 6).

## 2. `GET /rider/nearby-vehicles` — answer

```jsonc
{
  "items": [
    { "key": "<12 characters>", "lat": 59.33312, "lng": 18.06721, "heading": 92, "trail": "_p~iF~ps|U_ulLnnqC" }
  ],
  "refreshSeconds": 5,
  "radiusMeters": 3000,
  "road": { "hopFadeMeters": 250, "attribution": "© OpenStreetMap contributors" }
}
```

Item `{ key, lat, lng, heading?, trail? }` — exactly these keys, nothing else:

| Field | Rule |
|---|---|
| `key` | As today: opaque, 12 characters, changes at Stockholm midnight. |
| `lat`, `lng` | The shown point. On a road: 5 decimals (`riderNearby.road.roundDecimals`). Plain blur (no road file for the place): 4 decimals as today. |
| `heading` | Whole degrees 0–359: the **bearing of the road** at the shown point, turned the way the car drives. Never the phone's GPS heading. Left out when the car stands still, and when the point is not on a road. |
| `trail` | Encoded polyline (precision 5), 2–12 points, at most `trailMeters` long: the road just behind the shown point, **ending at** `lat`/`lng`. Junction and curve points are kept (road shape within about 2 m), so the app can round corners and roundabouts. It is worked out from the shown point, the heading and the road file only (never from the driver's track), so it tells nothing the map does not. Only with `heading`. |

`road` is present when the answer's point is covered by a road file (old apps ignore it).

Errors and limits (new):

| Case | Answer |
|---|---|
| More than `perSessionPerMinute` calls in a minute from one session, or `perAddressPerMinute` from one address | `429 rate_limited`, reason `too_many_requests`, `Retry-After` |
| More distinct map cells than the sweep budget (`cellsPerMinute` / `cellsPerHour`; lower for new accounts) | `200` with `items: []` (not an error, so it cannot be probed); the account is flagged for the admin |
| Point outside every open zone | `200` with `items: []`; no car is read |
| `lat`/`lng` missing, not a number, out of range | `400` as today |

Headers: `Cache-Control: private, no-store`.

## 3. Contract keys (next DRAFT version)

```jsonc
"riderNearby": {
  // unchanged: radiusMeters 3000, maxVehicles 15, freshSeconds, refreshSeconds 5, roundDecimals 4, blur
  "road": {
    "note": "Cars on roads. Per country: CountryRules.mapCars. Road data: OpenStreetMap (ODbL), built offline per zone.",
    "enabled": true,
    "snapMaxMeters": 40,
    "trailMeters": 120,
    "trailMaxPoints": 12,
    "roundDecimals": 5,
    "hopFadeMeters": 250,
    "attribution": "© OpenStreetMap contributors"
  }
}
```

`driverHome.nearbyBlur` note changes to: "the car is moved along the road; the straight-line distance from the real
position is still `minMeters`..`maxMeters`. A car that stands still keeps one shown point until it drives off."

## 4. Per-country settings — `CountryRules.mapCars`

Stored in the country's standard `country_rules` document (key `mapCars`). Every field is optional; a missing or
out-of-range value reads as the default. These are the owner's defaults of 2026-12-10; the owner may tune them.

| Field | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | bool | Kill switch. `false`: the route answers exactly as before this change (plain blur, GPS heading); the read limits stay. |
| `engines` | `["osm"]` | list of `osm`, `google`, no repeats | Order of the road engines. `["osm"]` = never Google (the default: Google is built but OFF, owner 2026-12-10 "make sure it cost nothing"). `["osm","google"]` turns the fallback on. `[]` = no road engine (plain blur with the privacy rules). |
| `googleDailyCap` | `0` | 0–10000 | Google Roads requests per day (America/Los_Angeles day), for this country. `0` = never call (the default). At the cap nothing is paid: the car is shown by `whenNoRoad`. |
| `googleMonthlyCap` | `0` | 0–100000 | The same per calendar month. `0` = never call. |
| `junctionMode` | `"straightest"` | `straightest`, `seeded` | At a junction the walk takes the straightest road (owner's choice), or a seeded branch (stronger privacy, more hops). |
| `snapMaxMeters` | `40` | 20–80 | A car further than this from every road is not "on" one. |
| `trailMeters` | `120` | 0–300 | Length of `trail`. `0` = no trail. |
| `whenNoRoad` | `"hide"` | `hide`, `blur` | A car in a covered area that no engine can put on a road: left out (always on a road), or shown with the plain blur. |
| `standRadiusMeters` | `25` | 10–50 | A car that stays within this of where it stopped is standing. |
| `standAfterSeconds` | `90` | 30–600 | …after this long. |
| `sparseMinCars` | `3` | 0–20 | Small-count rule: fewer free cars than this within `riderNearby.radiusMeters` of a car = a sparse area. `0` = rule off. |
| `sparseWalkMinMeters` / `sparseWalkMaxMeters` | `200` / `400` | 100–1000, max > min | In a sparse area the car is moved this far instead of 100–200 m. |
| `hideStandingAfterMinutes` | `30` | 0–1440 | In a sparse area a car standing longer than this is not shown. `0` = never hide. |
| `delayMaxSeconds` | `20` | 0–60 | A car appears / disappears a seeded 0..N s late, so the answer does not tell when a driver went online, offline or took a trip. |
| `midnightGapMinMinutes` / `midnightGapMaxMinutes` | `5` / `20` | 0–120, max ≥ min | After the key changes at Stockholm midnight a standing car is left out for a seeded time in this range. |
| `perSessionPerMinute` | `20` | 0–600 | Calls per session per minute (the app needs 12). `0` = no limit. |
| `perAddressPerMinute` | `120` | 0–6000 | Calls per client address per minute. `0` = no limit. |
| `cellsPerMinute` / `cellsPerHour` | `6` / `40` | 0–600 / 0–6000 | Distinct map cells one account may ask about. `0` = no limit. |
| `newAccountCellsPerMinute` / `newAccountCellsPerHour` | `3` / `15` | as above | The same for an account younger than `newAccountHours` with no completed trip. |
| `newAccountHours` | `24` | 0–720 | |

`PUT /admin/config/country_rules` and its publish refuse a `mapCars` that is not valid with `400 invalid_document`.

## 5. Admin API (server side only; the admin UI is a separate job)

- `GET /admin/maps/cars-on-roads?country=SE` (`settings.read`) →
  `{ country, settings, defaults, ranges, roads: { on, files: [{ file, zones, sourceDate, nodes, segments, bytes }], problems: [] }, google: { keySet, callsToday, dailyCap }, placedLastHour: { osm, osmNearby, google, blur, hidden }, sweepFlags: [{ riderId, at, cellsMinute, cellsHour }] }`.
  Counts only; never a position.
- `PUT /admin/maps/cars-on-roads?country=SE` (`settings.publish`, country in the admin's scope) with the fields of
  section 4 → writes `mapCars` into the country's live `country_rules` (a new version, history, audit); `400 invalid_map_cars`.

Admin › Settings › Maps (for the UI job): "Cars on roads" on/off, engine order, Google daily cap, junction mode, the
distances and limits above; read-only: road data date, zones covered, cars placed per engine in the last hour, Google
calls today, flagged accounts.

## 6. Rider app rules

Nearby cars, by `key`:
- Drawn position within 30 m of `trail`: move along the trail to its end over `refreshSeconds`, turning to each
  piece's bearing.
- Otherwise a hop up to `road.hopFadeMeters`: glide in a straight line. A longer hop: fade out and in.
- A car missing from the answer: fade out. Never extrapolate.
- No `heading`: keep the last drawn rotation (a standing car).
- Show `road.attribution` on the legal / about screen (ODbL).

Assigned car (no server change, no blur):
- Decode `TripProjection.legRoute` / `TripEta.legRoute` (already sent) and project each location event onto it.
- Within 50 m of the route (`OFF_ROUTE_METERS`): animate along the route between events, heading from the route
  piece; ignore a backward step under 15 m.
- Off the route: the raw position and GPS heading until the new `legRoute` arrives.

The app never calls Google Roads or any road service; it has no key.

## 7. Engines

- **OpenStreetMap (main).** Geofabrik extracts, cut to each zone's box plus 3 km (`data/roads/areas.json`), built by
  `npm run roads:build` into one binary file per area. The server loads the files named in `data/roads/manifest.json`
  from `ROADS_DIR` after checking their sha256; a missing or wrong file leaves that area on the plain blur.
- **Google Roads `nearestRoads` (fallback).** Only when OpenStreetMap has no road within `snapMaxMeters` of a
  standing car, only with the already-blurred point (never a real position), never awaited inside the request (the
  result serves the next read), up to 100 points per request, kept in memory for 10 minutes, checked before use, capped per country per day and per month. **Off by default** (`engines` without `google`, both caps 0): it costs nothing until the owner turns it on in the admin. Its own
  key `GOOGLE_ROADS_API_KEY` (restricted to the Roads API and the server's addresses), never logged. Allowed because
  the rider app shows a Google map.

## 8. Privacy and storage

- No snapped point, anchor or Google answer is written to the database or a log: memory only, gone at restart.
- `driver_locations` keeps only the latest fix, as today. No new table.
- Metrics are counts.

## 9. Cost

- OpenStreetMap engine: no request price, no new server or service. The road file of an area is loaded into the
  existing server process (typed arrays; see the PR for measured sizes) and a car costs microseconds of CPU.
- Google fallback: off by default with caps 0, so 0 requests. Turned on, it is bounded by the daily and monthly caps.
- No other paid API.
