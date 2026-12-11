import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/http/errors.js";
import { vehicleKey } from "../../src/riders/nearby.js";
import { GOOGLE_ROADS_BATCH, GoogleRoadsFallback } from "../../src/riders/nearbyRoads/googleRoads.js";
import { checkRemoveKeys, KEPT_KEYS, withKeptKeys } from "../../src/config/keptKeys.js";
import { NearbyLimits, SWEEP_CELL_METERS, sweepCell } from "../../src/riders/nearbyRoads/limits.js";
import { MAP_CARS_DEFAULTS, MAP_CARS_RANGES, mapCarsOf, mapCarsProblem, mapCarsValueProblem } from "../../src/riders/nearbyRoads/settings.js";
import { scrubLogError, scrubText } from "../../src/telemetry/scrub.js";
import { town } from "../support/roadFixture.js";
import { BAND, car, DENSE, engine, FAKE_ROADS_KEY, fakeGoogle, later, meters, NOON, read, SECRET, settingsWith } from "../support/nearbyRoads.js";

/**
 * Map cars on roads, security list part 2 (owner 2026-12-10): the day key and the midnight gap, small counts, timing,
 * the Google fallback's rules, the read limits and the settings. Pure tests; no database, no network.
 */
const SPOT = town(-150, 3);
/** Stockholm midnight of 11 December 2026 (winter time: 23:00 UTC). */
const MIDNIGHT = new Date("2026-12-10T23:00:00Z");

describe("the day key and the gap after midnight", () => {
  it("the key changes at Stockholm midnight; a standing car is left out for its seeded 5–20 minutes, then is back with the new key", () => {
    const roads = engine();
    const before = read(roads, [car("drv_night", SPOT)], later(MIDNIGHT, -60))[0]!;
    expect(before.key).toBe(vehicleKey(SECRET, "drv_night", later(MIDNIGHT, -60)));
    let back: number | null = null;
    for (let s = 0; s <= 21 * 60; s += 15) {
      const [shown] = read(roads, [car("drv_night", SPOT)], later(MIDNIGHT, s));
      if (shown !== undefined) {
        back = s;
        expect(shown.key).not.toBe(before.key);
        // The same shown point as before: a new point on the same street would let an observer intersect the two
        // days and find the real place. (So the two keys of a car that never moved can be linked at that point.)
        expect([shown.lat, shown.lng]).toEqual([before.lat, before.lng]);
        break;
      }
    }
    expect(back).not.toBeNull();
    expect(back!).toBeGreaterThanOrEqual(5 * 60);
    expect(back!).toBeLessThanOrEqual(20 * 60 + 15);
  });

  it("the gap differs per driver and per day, inside the set range; 0–0 turns it off", () => {
    const gapOf = (id: string, midnight: Date, settings = DENSE): number => {
      for (let s = 0; s <= 30 * 60; s += 10) if (read(engine(), [car(id, SPOT)], later(midnight, s), settings).length > 0) return s;
      return -1;
    };
    const gaps = Array.from({ length: 12 }, (_v, i) => gapOf(`drv_g${i}`, MIDNIGHT));
    for (const g of gaps) {
      expect(g).toBeGreaterThanOrEqual(5 * 60);
      expect(g).toBeLessThanOrEqual(20 * 60 + 10);
    }
    expect(new Set(gaps).size).toBeGreaterThan(6);
    expect(gapOf("drv_g0", later(MIDNIGHT, 86_400))).not.toBe(gaps[0]);
    expect(gapOf("drv_g0", MIDNIGHT, settingsWith({ midnightGapMinMinutes: 0, midnightGapMaxMinutes: 0 }))).toBe(0);
    expect(gapOf("drv_g0", MIDNIGHT, settingsWith({ midnightGapMinMinutes: 2, midnightGapMaxMinutes: 2 }))).toBe(120);
  });

  it("a moving car is not left out at midnight", () => {
    expect(read(engine(), [car("drv_night", SPOT, { moving: true, heading: 90 })], later(MIDNIGHT, 30))).toHaveLength(1);
  });
});

describe("small counts", () => {
  const SPARSE = settingsWith({ sparseMinCars: 3 });

  it("fewer than 3 free cars within the radius: the car is moved 200–400 m", () => {
    for (let i = 0; i < 60; i++) {
      const [alone] = read(engine(), [car(`drv_sp${i}`, SPOT, { moving: i % 2 === 0, heading: 90 })], NOON, SPARSE);
      expect(meters(SPOT, alone!)).toBeGreaterThanOrEqual(200);
      expect(meters(SPOT, alone!)).toBeLessThanOrEqual(400);
    }
    // Three cars within the radius: the ordinary 100–200 m.
    const three = [car("drv_x", SPOT), car("drv_y", town(300, 204)), car("drv_z", town(-400, -196))];
    for (const [i, shown] of read(engine(), three, NOON, SPARSE).entries()) {
      expect(meters(three[i]!, shown)).toBeGreaterThanOrEqual(BAND.min);
      expect(meters(three[i]!, shown)).toBeLessThanOrEqual(BAND.max);
    }
  });

  it("a neighbour only counts inside the radius", () => {
    const rows = [car("drv_x", SPOT), car("drv_y", town(200, 4)), car("drv_far", { lat: SPOT.lat + 3200 / 111_320, lng: SPOT.lng })];
    const [x] = read(engine(), rows, NOON, SPARSE);
    expect(meters(SPOT, x!)).toBeGreaterThanOrEqual(200);
  });

  it("one car in the radius standing longer than 30 minutes is not shown; it is back when it drives", () => {
    const roads = engine();
    expect(read(roads, [car("drv_home", SPOT)], NOON, SPARSE)).toHaveLength(1);
    expect(read(roads, [car("drv_home", SPOT)], later(NOON, 29 * 60), SPARSE)).toHaveLength(1);
    expect(read(roads, [car("drv_home", SPOT)], later(NOON, 30 * 60), SPARSE)).toEqual([]);
    expect(read(roads, [car("drv_home", SPOT)], later(NOON, 8 * 3600), SPARSE)).toEqual([]);
    expect(roads.placedLastHour(later(NOON, 8 * 3600)).hidden).toBeGreaterThan(0);
    expect(read(roads, [car("drv_home", town(-90, 3), { moving: true, heading: 90 })], later(NOON, 8 * 3600 + 5), SPARSE)).toHaveLength(1);
  });

  it("in a dense area a standing car stays; with the rule off (0) nothing is hidden or widened", () => {
    const roads = engine();
    const three = [car("drv_x", SPOT), car("drv_y", town(300, 204)), car("drv_z", town(-400, -196))];
    read(roads, three, NOON, SPARSE);
    expect(read(roads, three, later(NOON, 5 * 3600), SPARSE)).toHaveLength(3);
    const off = engine();
    read(off, [car("drv_home", SPOT)], NOON, DENSE);
    const [still] = read(off, [car("drv_home", SPOT)], later(NOON, 5 * 3600), DENSE);
    expect(meters(SPOT, still!)).toBeLessThanOrEqual(BAND.max);
    const never = settingsWith({ sparseMinCars: 3, hideStandingAfterMinutes: 0 });
    const keep = engine();
    read(keep, [car("drv_home", SPOT)], NOON, never);
    expect(read(keep, [car("drv_home", SPOT)], later(NOON, 5 * 3600), never)).toHaveLength(1);
  });

  it("a read filled to its row limit is a dense area, whatever one car's own count says", () => {
    const rows = [car("drv_x", SPOT)];
    const [shown] = engine().cellCars({ cell: "c", rows, rowLimit: 1, centre: SPOT, placeRadius: 6000, sparseRadius: 3000, secret: SECRET, now: NOON, settings: SPARSE, country: "SE", band: BAND, stableMinutes: 10, keyOf: () => "k" });
    expect(meters(SPOT, shown!)).toBeLessThanOrEqual(BAND.max);
  });
});

describe("timing: the answer does not tell when a driver went online, offline or took a trip", () => {
  it("a car that goes offline stays at its last shown point for its seeded 0–20 s", () => {
    const lingers: number[] = [];
    for (let i = 0; i < 30; i++) {
      const roads = engine();
      const [shown] = read(roads, [car(`drv_off${i}`, SPOT)], NOON);
      let gone = -1;
      for (let s = 1; s <= 25; s++) {
        const left = read(roads, [], later(NOON, s));
        if (left.length === 0) {
          gone = s;
          break;
        }
        expect(left).toEqual([shown]);
      }
      expect(gone).toBeGreaterThanOrEqual(1);
      expect(gone).toBeLessThanOrEqual(21);
      lingers.push(gone);
    }
    expect(new Set(lingers).size).toBeGreaterThan(8);
    expect(Math.max(...lingers)).toBeGreaterThan(10);
  });

  it("a car new to a watched cell appears its seeded 0–20 s late; in a cell nobody watched it is there at once", () => {
    const delays: number[] = [];
    for (let i = 0; i < 30; i++) {
      const roads = engine();
      read(roads, [], NOON);
      let seen = -1;
      for (let s = 1; s <= 25; s++) {
        if (read(roads, [car(`drv_on${i}`, SPOT)], later(NOON, s)).length > 0) {
          seen = s - 1;
          break;
        }
      }
      expect(seen).toBeGreaterThanOrEqual(0);
      expect(seen).toBeLessThanOrEqual(20);
      delays.push(seen);
    }
    expect(new Set(delays).size).toBeGreaterThan(8);
    expect(read(engine(), [car("drv_on0", SPOT)], NOON)).toHaveLength(1);
    // delayMaxSeconds 0: no delay either way.
    const none = engine();
    read(none, [], NOON, settingsWith({ delayMaxSeconds: 0 }));
    expect(read(none, [car("drv_on0", SPOT)], later(NOON, 1), settingsWith({ delayMaxSeconds: 0 }))).toHaveLength(1);
    expect(read(none, [], later(NOON, 2), settingsWith({ delayMaxSeconds: 0 }))).toEqual([]);
  });

  it("an item carries no time: no updatedAt, no fix age", () => {
    const text = JSON.stringify(read(engine(), [car("drv_t", SPOT, { moving: true, heading: 90 })], NOON));
    expect(text).not.toMatch(/2026|updatedAt|fixAge|seconds|measured|received/i);
  });

  it("a car that left yesterday is not brought back under the old key", () => {
    const roads = engine();
    read(roads, [car("drv_off", SPOT, { moving: true, heading: 90 })], later(MIDNIGHT, -2));
    for (const item of read(roads, [], later(MIDNIGHT, 1))) expect(item.key).toBe(vehicleKey(SECRET, "drv_off", later(MIDNIGHT, 1)));
  });
});

describe("the Google Roads fallback: built, off, and cheap", () => {
  const ON = settingsWith({ engines: ["osm", "google"], googleDailyCap: 500, googleMonthlyCap: 5000 });
  /** No road file here, so OpenStreetMap cannot place the car and Google is the next engine. */
  const withGoogle = (fake: ReturnType<typeof fakeGoogle>, extra: ConstructorParameters<typeof GoogleRoadsFallback>[0] = {}) => {
    const google = new GoogleRoadsFallback({ apiKey: FAKE_ROADS_KEY, fetcher: fake.fetcher, now: () => NOON, ...extra });
    return { google, roads: engine({ roads: false, google }) };
  };

  it("is off by default: with a key set and the owner's defaults, Google is never called", async () => {
    const fake = fakeGoogle();
    const { google, roads } = withGoogle(fake);
    expect(MAP_CARS_DEFAULTS.engines).toEqual(["osm"]);
    expect(MAP_CARS_DEFAULTS.googleDailyCap).toBe(0);
    expect(MAP_CARS_DEFAULTS.googleMonthlyCap).toBe(0);
    for (let i = 0; i < 50; i++) read(roads, [car(`drv_${i}`, SPOT)], later(NOON, i));
    await google.idle();
    expect(fake.requests).toEqual([]);
    // Listed but a cap of 0, or caps set but not listed: still nothing.
    for (const settings of [settingsWith({ engines: ["osm", "google"] }), settingsWith({ googleDailyCap: 500, googleMonthlyCap: 500 }), settingsWith({ engines: ["osm", "google"], googleDailyCap: 500 }), settingsWith({ engines: ["osm", "google"], googleMonthlyCap: 500 })]) {
      read(roads, [car("drv_cap0", SPOT)], NOON, settings);
      await google.idle();
    }
    expect(fake.requests).toEqual([]);
  });

  it("without a key it is never called, whatever the settings", async () => {
    const fake = fakeGoogle();
    const google = new GoogleRoadsFallback({ fetcher: fake.fetcher });
    read(engine({ roads: false, google }), [car("drv_1", SPOT)], NOON, ON);
    await google.idle();
    expect(google.keySet).toBe(false);
    expect(fake.requests).toEqual([]);
  });

  it("gets only blurred points, never a real position; the key is in a header, never in the address", async () => {
    const fake = fakeGoogle();
    const { google, roads } = withGoogle(fake);
    const real = Array.from({ length: 40 }, (_v, i) => town(-390 + i * 19, (i % 5) * 200 - 400 + 3));
    read(roads, real.map((p, i) => car(`drv_${i}`, p)), NOON, ON);
    await google.idle();
    expect(fake.requests).toHaveLength(1);
    const asked = fake.requests[0]!;
    expect(asked.points).toHaveLength(40);
    // Each asked point is the blur of its own car: 100–200 m from it.
    for (const [i, point] of asked.points.entries()) {
      expect(meters(point, real[i]!)).toBeGreaterThanOrEqual(BAND.min);
      expect(meters(point, real[i]!)).toBeLessThanOrEqual(BAND.max);
    }
    expect(asked.url).not.toMatch(/key|AIza/i);
    expect(asked.headers["x-goog-api-key"]).toMatch(/^AIza/);
    expect(asked.url.startsWith("https://roads.googleapis.com/v1/nearestRoads?points=")).toBe(true);
  });

  it("is never asked for a moving car, and never when OpenStreetMap placed the car", async () => {
    const fake = fakeGoogle();
    const { google, roads } = withGoogle(fake);
    read(roads, [car("drv_mv", SPOT, { moving: true, heading: 90 })], NOON, ON);
    await google.idle();
    expect(fake.requests).toEqual([]);
    const withRoads = engine({ google });
    read(withRoads, [car("drv_ok", SPOT)], NOON, ON);
    await google.idle();
    expect(fake.requests).toEqual([]);
    // With a road file, a standing car OpenStreetMap cannot place (a field 900 m from the nearest road) is the one case that asks.
    read(withRoads, [car("drv_field", town(1500, 0))], NOON, ON, "field");
    await google.idle();
    expect(fake.requests).toHaveLength(1);
  });

  it("the read never waits for Google: a hanging Google changes nothing, the answer serves the next read", async () => {
    const hanging = fakeGoogle({ hang: true });
    const slow = withGoogle(hanging, { timeoutMs: 150 });
    const started = Date.now();
    expect(read(slow.roads, [car("drv_1", SPOT)], NOON, ON)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(50);
    await slow.google.idle();
    expect(slow.google.usage("SE", NOON)).toMatchObject({ requestsToday: 1, errorsToday: 1 });
    // A working Google: nothing in the first read, the snapped point in the next.
    const fake = fakeGoogle({ shiftMeters: 10 });
    const { google, roads } = withGoogle(fake);
    expect(read(roads, [car("drv_1", SPOT)], NOON, ON)).toEqual([]);
    await google.idle();
    const [shown] = read(roads, [car("drv_1", SPOT)], later(NOON, 5), ON);
    expect(shown).toBeDefined();
    expect(meters(SPOT, shown!)).toBeGreaterThanOrEqual(BAND.min);
    expect(meters(SPOT, shown!)).toBeLessThanOrEqual(BAND.max);
    expect(Object.keys(shown!).sort()).toEqual(["key", "lat", "lng"]);
    expect(roads.placedLastHour(later(NOON, 5)).google).toBe(1);
  });

  it("never pays twice: a kept answer (also 'no road') is reused for 10 minutes, one ask per driver per 10 minutes", async () => {
    const fake = fakeGoogle();
    const { google, roads } = withGoogle(fake);
    for (let s = 0; s < 590; s += 5) {
      read(roads, [car("drv_1", SPOT), car("drv_2", town(210, 3))], later(NOON, s), ON);
      await google.idle();
    }
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.points).toHaveLength(2);
    // "No road" is kept too.
    const none = fakeGoogle({ answer: () => ({}) });
    const empty = withGoogle(none);
    for (let s = 0; s < 300; s += 5) {
      expect(read(empty.roads, [car("drv_1", SPOT)], later(NOON, s), ON)).toEqual([]);
      await empty.google.idle();
    }
    expect(none.requests).toHaveLength(1);
  });

  it("sends at most 100 points per request", async () => {
    const fake = fakeGoogle();
    const { google, roads } = withGoogle(fake);
    read(roads, Array.from({ length: 119 }, (_v, i) => car(`drv_${i}`, town(-500 + (i % 30) * 31, Math.floor(i / 30) * 200 - 400 + 3))), NOON, ON);
    await google.idle();
    expect(fake.requests.map((r) => r.points.length)).toEqual([GOOGLE_ROADS_BATCH, 19]);
  });

  it("hard caps per day and per month: at the cap nothing is sent, and the car is shown by whenNoRoad", async () => {
    const fake = fakeGoogle();
    const { google, roads } = withGoogle(fake);
    const capped = settingsWith({ engines: ["osm", "google"], googleDailyCap: 2, googleMonthlyCap: 5000 });
    for (let i = 0; i < 6; i++) {
      expect(read(roads, [car(`drv_cap${i}`, town(-300 + i * 100, 3))], later(NOON, i), capped, `cap${i}`)).toEqual([]);
      await google.idle();
    }
    expect(fake.requests).toHaveLength(2);
    expect(google.usage("SE", NOON)).toMatchObject({ requestsToday: 2, requestsThisMonth: 2, estimatedUsdThisMonth: 0.02 });
    // The country chose the plain blur for cars no engine can place: shown, and still no call.
    const [blurred] = read(roads, [car("drv_cap9", town(100, 203))], later(NOON, 9), { ...capped, whenNoRoad: "blur" }, "cap9");
    expect(meters(town(100, 203), blurred!)).toBeGreaterThanOrEqual(BAND.min);
    await google.idle();
    expect(fake.requests).toHaveLength(2);
    // The monthly cap.
    const monthly = fakeGoogle();
    const m = withGoogle(monthly);
    const perMonth = settingsWith({ engines: ["osm", "google"], googleDailyCap: 500, googleMonthlyCap: 1 });
    for (let i = 0; i < 4; i++) {
      read(m.roads, [car(`drv_m${i}`, town(-300 + i * 100, 3))], later(NOON, i), perMonth, `m${i}`);
      await m.google.idle();
    }
    expect(monthly.requests).toHaveLength(1);
    // Several server copies share a cap: each gets its part.
    const shared = fakeGoogle();
    const copy = withGoogle(shared, { copies: 4 });
    const eight = settingsWith({ engines: ["osm", "google"], googleDailyCap: 8, googleMonthlyCap: 5000 });
    for (let i = 0; i < 6; i++) {
      read(copy.roads, [car(`drv_s${i}`, town(-300 + i * 100, 3))], later(NOON, i), eight, `s${i}`);
      await copy.google.idle();
    }
    expect(shared.requests).toHaveLength(2);
  });

  it("keeps no answer it cannot trust: far from the asked point, not a number, outside the zone, a failed call", async () => {
    const cases = [
      fakeGoogle({ shiftMeters: 400 }),
      fakeGoogle({ answer: (points) => ({ snappedPoints: points.map((_p, i) => ({ location: { latitude: "59.3", longitude: null }, originalIndex: i })) }) }),
      fakeGoogle({ answer: (points) => ({ snappedPoints: points.map((_p, i) => ({ location: { latitude: Number.NaN, longitude: 18 }, originalIndex: i })) }) }),
      fakeGoogle({ answer: (points) => ({ snappedPoints: points.map((p) => ({ location: { latitude: p.lat, longitude: p.lng }, originalIndex: 7 })) }) }),
      fakeGoogle({ answer: () => "not json at all" }),
      fakeGoogle({ status: 403 }),
    ];
    for (const fake of cases) {
      const { google, roads } = withGoogle(fake);
      read(roads, [car("drv_1", SPOT)], NOON, ON);
      await google.idle();
      expect(read(roads, [car("drv_1", SPOT)], later(NOON, 5), ON)).toEqual([]);
    }
    const outside = fakeGoogle();
    const zoned = withGoogle(outside, { inZone: async () => false });
    read(zoned.roads, [car("drv_1", SPOT)], NOON, ON);
    await zoned.google.idle();
    expect(read(zoned.roads, [car("drv_1", SPOT)], later(NOON, 5), ON)).toEqual([]);
    // An answer that would put the car closer than 100 m to the real one is not shown.
    const tooClose = fakeGoogle({ answer: (points) => ({ snappedPoints: points.map((p, i) => ({ location: { latitude: p.lat + (SPOT.lat - p.lat) * 0.6, longitude: p.lng + (SPOT.lng - p.lng) * 0.6 }, originalIndex: i })) }) });
    const close = withGoogle(tooClose);
    read(close.roads, [car("drv_1", SPOT)], NOON, ON);
    await close.google.idle();
    expect(read(close.roads, [car("drv_1", SPOT)], later(NOON, 5), ON)).toEqual([]);
  });

  it("the key never reaches a log line or a stored error", () => {
    const key = FAKE_ROADS_KEY;
    expect(scrubText(`fetch failed https://roads.googleapis.com/v1/nearestRoads?points=1,2&key=${key}`)).not.toContain(key);
    expect(scrubText(`x-goog-api-key: ${key}`)).not.toContain(key);
    expect(JSON.stringify(scrubLogError(new Error(`bad ${key}`)))).not.toContain(key);
    expect(scrubText("GET /x?key=abc123&other=1")).toBe("GET /x?key=[key]&other=1");
  });
});

describe("read limits", () => {
  const S = MAP_CARS_DEFAULTS;
  const never = async () => false;

  it("30 calls a minute per session, then 429 with the wait; another session is not touched", () => {
    const limits = new NearbyLimits();
    for (let i = 0; i < 30; i++) limits.takeCall("ses_a", `10.0.0.${i}`, S, later(NOON, i / 2));
    let refused: ApiError | null = null;
    try {
      limits.takeCall("ses_a", "10.0.0.99", S, later(NOON, 30));
    } catch (error) {
      refused = error as ApiError;
    }
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused!.code).toBe("rate_limited");
    expect(refused!.options).toMatchObject({ reason: "too_many_requests", retryAfterSeconds: 30 });
    expect(() => limits.takeCall("ses_b", "10.0.1.1", S, later(NOON, 30))).not.toThrow();
    expect(() => limits.takeCall("ses_a", "10.0.0.99", S, later(NOON, 60))).not.toThrow();
  });

  it("600 calls a minute per address, then 429; another address is not touched; 0 turns a limit off", () => {
    const limits = new NearbyLimits();
    for (let i = 0; i < 600; i++) limits.takeCall(`ses_${i}`, "192.0.2.7", S, NOON);
    expect(() => limits.takeCall("ses_new", "192.0.2.7", S, later(NOON, 10))).toThrow(ApiError);
    expect(() => limits.takeCall("ses_other", "192.0.2.8", S, later(NOON, 10))).not.toThrow();
    const off = new NearbyLimits();
    for (let i = 0; i < 2000; i++) off.takeCall("ses_a", "192.0.2.7", { ...S, perSessionPerMinute: 0, perAddressPerMinute: 0 }, NOON);
  });

  it("the sweep budget: 6 distinct cells a minute and 40 an hour; a known cell stays free; only the hourly limit flags the account", async () => {
    const limits = new NearbyLimits();
    for (let i = 0; i < 6; i++) expect(await limits.allowCell("rid_a", `c${i}`, S, later(NOON, i), never)).toBe(true);
    expect(await limits.allowCell("rid_a", "c6", S, later(NOON, 10), never)).toBe(false);
    expect(await limits.allowCell("rid_a", "c0", S, later(NOON, 11), never)).toBe(true);
    expect(await limits.allowCell("rid_b", "c6", S, later(NOON, 11), never)).toBe(true);
    // A minute's burst (a rider on a bus, in a car) gets an empty list but no flag.
    expect(limits.flags()).toEqual([]);
    // A minute later there is room again, up to 40 in the hour.
    let allowed = 6;
    for (let minute = 1; minute < 20; minute++) for (let i = 0; i < 6; i++) if (await limits.allowCell("rid_a", `m${minute}c${i}`, S, later(NOON, minute * 61 + i), never)) allowed += 1;
    expect(allowed).toBe(40);
    // Going over the hourly budget is what flags the account.
    expect(await limits.allowCell("rid_a", "late", S, later(NOON, 3500), never)).toBe(false);
    expect(limits.flags()).toEqual([{ riderId: "rid_a", at: later(NOON, 3500).toISOString(), cellsMinute: 0, cellsHour: 40, newAccount: false }]);
    expect(await limits.allowCell("rid_a", "late", S, later(NOON, 3600 + 20 * 61), never)).toBe(true);
    expect(JSON.stringify(limits.flags())).not.toMatch(/lat|lng|c6|late/);
  });

  it("a new account gets the lower budget (3 a minute, 15 an hour); the account's age is asked only when it matters", async () => {
    const limits = new NearbyLimits();
    let asked = 0;
    const isNew = async () => {
      asked += 1;
      return true;
    };
    for (let i = 0; i < 3; i++) expect(await limits.allowCell("rid_new", `c${i}`, S, later(NOON, i), isNew)).toBe(true);
    expect(asked).toBe(0);
    expect(await limits.allowCell("rid_new", "c3", S, later(NOON, 5), isNew)).toBe(false);
    expect(asked).toBe(1);
    expect(limits.flags()).toEqual([]);
    // 15 distinct cells in the hour, then the hourly limit of a new account: refused and flagged.
    let got = 3;
    for (let minute = 1; got < 15; minute++) for (let i = 0; i < 3; i++) if (await limits.allowCell("rid_new", `m${minute}c${i}`, S, later(NOON, minute * 61 + i), isNew)) got += 1;
    expect(await limits.allowCell("rid_new", "one-more", S, later(NOON, 1800), isNew)).toBe(false);
    expect(limits.flags()[0]).toMatchObject({ riderId: "rid_new", newAccount: true, cellsHour: 15 });
    // An old account passes the same point.
    for (let i = 0; i < 6; i++) expect(await limits.allowCell("rid_old", `c${i}`, S, later(NOON, i), never)).toBe(true);
    // Limits set to 0 are off.
    const off = { ...S, cellsPerMinute: 0, cellsPerHour: 0, newAccountCellsPerMinute: 0, newAccountCellsPerHour: 0 };
    for (let i = 0; i < 200; i++) expect(await limits.allowCell("rid_free", `c${i}`, off, NOON, isNew)).toBe(true);
  });
});

describe("the sweep budget's map cells", () => {
  it("are about 500 m square at every latitude (Stockholm, Paris, Tunis), not a fixed part of a degree", () => {
    for (const lat of [59.33, 48.86, 36.8]) {
      const here = { lat, lng: 10.2 };
      const step = (dLat: number, dLng: number) => ({ lat: lat + dLat / 111_320, lng: 10.2 + dLng / (111_320 * Math.cos((lat * Math.PI) / 180)) });
      // 1 km in any direction is another cell; within one cell's row, about 2 cells per km east-west.
      for (const [n, e] of [[1000, 0], [-1000, 0], [0, 1000], [0, -1000]] as const) expect(sweepCell(step(n, e))).not.toBe(sweepCell(here));
      const columns = new Set(Array.from({ length: 101 }, (_v, i) => sweepCell(step(0, i * 100)).split(":")[1]));
      expect(columns.size).toBeGreaterThanOrEqual(20);
      expect(columns.size).toBeLessThanOrEqual(22);
      const rows = new Set(Array.from({ length: 101 }, (_v, i) => sweepCell(step(i * 100, 0)).split(":")[0]));
      expect(rows.size).toBeGreaterThanOrEqual(20);
      expect(rows.size).toBeLessThanOrEqual(22);
    }
    expect(SWEEP_CELL_METERS).toBe(500);
  });
});

describe("mapCars is a kept key of country_rules", () => {
  it("a whole-document save that leaves mapCars out keeps the stored one (the kill switch is not reset)", () => {
    expect(KEPT_KEYS.country_rules).toContain("mapCars");
    const stored = { tips: [1], mapCars: { enabled: false, perAddressPerMinute: 900 } };
    const saved = withKeptKeys("country_rules", stored, { tips: [2] }, []);
    expect(saved.document).toEqual({ tips: [2], mapCars: { enabled: false, perAddressPerMinute: 900 } });
    expect(saved.kept).toContain("mapCars");
    // A save that sends mapCars changes it; removeKeys really removes it.
    expect(withKeptKeys("country_rules", stored, { tips: [2], mapCars: { enabled: true } }, []).document).toEqual({ tips: [2], mapCars: { enabled: true } });
    expect(withKeptKeys("country_rules", stored, { tips: [2] }, ["mapCars"]).document).toEqual({ tips: [2] });
    expect(() => checkRemoveKeys("country_rules", ["mapCars"])).not.toThrow();
  });
});

describe("the per-country settings (CountryRules.mapCars)", () => {
  it("defaults are the owner's: on, OpenStreetMap only, straightest junctions, Google caps 0", () => {
    expect(mapCarsOf(null)).toEqual(MAP_CARS_DEFAULTS);
    expect(mapCarsOf({ mapCars: {} })).toEqual(MAP_CARS_DEFAULTS);
    expect(MAP_CARS_DEFAULTS).toMatchObject({ enabled: true, engines: ["osm"], googleDailyCap: 0, googleMonthlyCap: 0, junctionMode: "straightest", snapMaxMeters: 40, whenNoRoad: "hide", sparseMinCars: 3, sparseWalkMinMeters: 200, sparseWalkMaxMeters: 400, hideStandingAfterMinutes: 30, delayMaxSeconds: 20, perSessionPerMinute: 30, perAddressPerMinute: 600, cellsPerMinute: 6, cellsPerHour: 40 });
    for (const [key, [lo, hi]] of Object.entries(MAP_CARS_RANGES)) {
      const value = (MAP_CARS_DEFAULTS as unknown as Record<string, number>)[key]!;
      expect(value).toBeGreaterThanOrEqual(lo);
      expect(value).toBeLessThanOrEqual(hi);
    }
  });

  it("reads what is valid and falls back to the default for anything else", () => {
    const read = mapCarsOf({ mapCars: { enabled: false, engines: ["osm", "google"], googleDailyCap: 50, junctionMode: "seeded", snapMaxMeters: 999, whenNoRoad: "nonsense", cellsPerMinute: "6", sparseWalkMinMeters: 500, sparseWalkMaxMeters: 300, midnightGapMinMinutes: 30, midnightGapMaxMinutes: 10 } });
    expect(read).toMatchObject({ enabled: false, engines: ["osm", "google"], googleDailyCap: 50, junctionMode: "seeded", snapMaxMeters: 40, whenNoRoad: "hide", cellsPerMinute: 6, sparseWalkMinMeters: 200, sparseWalkMaxMeters: 400, midnightGapMinMinutes: 5, midnightGapMaxMinutes: 20 });
    expect(mapCarsOf({ mapCars: { engines: ["google", "osm"] } }).engines).toEqual(["osm"]);
    expect(mapCarsOf({ mapCars: "x" })).toEqual(MAP_CARS_DEFAULTS);
  });

  it("refuses a document whose mapCars is not valid, with the reason", () => {
    expect(mapCarsProblem({ tips: [] })).toBeNull();
    expect(mapCarsProblem({ mapCars: {} })).toBeNull();
    expect(mapCarsProblem({ mapCars: { enabled: false, engines: [], googleDailyCap: 0, junctionMode: "seeded" } })).toBeNull();
    expect(mapCarsValueProblem([])).toMatch(/must be an object/);
    expect(mapCarsValueProblem({ speed: 1 })).toMatch(/speed is not a field/);
    expect(mapCarsValueProblem({ enabled: "yes" })).toMatch(/enabled/);
    expect(mapCarsValueProblem({ engines: ["bing"] })).toMatch(/engines/);
    expect(mapCarsValueProblem({ engines: ["osm", "osm"] })).toMatch(/engines/);
    expect(mapCarsValueProblem({ engines: ["google", "osm"] })).toMatch(/engines/);
    expect(mapCarsValueProblem({ junctionMode: "random" })).toMatch(/junctionMode/);
    expect(mapCarsValueProblem({ whenNoRoad: "show" })).toMatch(/whenNoRoad/);
    expect(mapCarsValueProblem({ snapMaxMeters: 10 })).toMatch(/snapMaxMeters must be a whole number from 20 to 80/);
    expect(mapCarsValueProblem({ googleDailyCap: -1 })).toMatch(/googleDailyCap/);
    expect(mapCarsValueProblem({ googleDailyCap: 1.5 })).toMatch(/googleDailyCap/);
    expect(mapCarsValueProblem({ standRadiusMeters: 31 })).toMatch(/standRadiusMeters/);
    expect(mapCarsValueProblem({ sparseWalkMinMeters: 400 })).toMatch(/sparseWalkMaxMeters must be greater/);
    expect(mapCarsValueProblem({ midnightGapMinMinutes: 30 })).toMatch(/midnightGapMaxMinutes/);
  });
});
