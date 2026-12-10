import { describe, expect, it } from "vitest";
import { checkSnapToRoadsSetting, snapToRoadsOf, SNAP_TO_ROADS_DEFAULTS } from "../../src/config/roadSnapSetting.js";
import { GoogleRoadsClient, GoogleRoadsError, parseNearestRoads, type RoadsClient } from "../../src/maps/googleRoads.js";
import { haversineKm, type LatLng } from "../../src/maps/routing.js";
import { BLUR_MAX_METERS, BLUR_MIN_METERS, blurred, vehicleKey } from "../../src/riders/nearby.js";
import { bearing, RoadSnapper, SNAP_BACKOFF_MS, SNAP_CELL_METERS, SNAP_MAX_METERS, snapCell, type SnapDeps, type SnapInput } from "../../src/riders/roadSnap.js";

/** map-cars-snap (docs/contract-notes/map-cars-snap.md): the rider map's free cars on the nearest road. */

const SECRET = "test-secret-at-least-32-characters-long!!";
const NOW = new Date("2026-12-10T10:00:00Z");
const meters = (a: LatLng, b: LatLng) => haversineKm(a, b) * 1000;
const east = (p: LatLng, m: number): LatLng => ({ lat: p.lat, lng: p.lng + m / (111_320 * Math.cos((p.lat * Math.PI) / 180)) });
const north = (p: LatLng, m: number): LatLng => ({ lat: p.lat + m / 111_320, lng: p.lng });
const SERGELS = { lat: 59.3326, lng: 18.0649 };

/** A fake Google: the "road" of a point is `offset` m east of it; records every call. */
class FakeRoads implements RoadsClient {
  calls: LatLng[][] = [];
  constructor(
    private readonly offset = 20,
    private readonly fail = false,
  ) {}
  async nearestRoads(points: LatLng[]): Promise<Array<LatLng | null>> {
    this.calls.push(points);
    if (this.fail) throw new GoogleRoadsError("status_500");
    return points.map((p) => east(p, this.offset));
  }
}

/** In-memory deps: the setting, the per-country daily count and the shared store. */
function fakeDeps(setting = { enabled: true, dailyCallCap: 1000 }) {
  const counts = new Map<string, number>();
  const store = new Map<string, { at: LatLng | null; slot: number }>();
  const deps: SnapDeps & { counts: Map<string, number>; store: typeof store } = {
    counts,
    store,
    setting: async () => setting,
    takeCall: async (country, cap) => {
      const n = counts.get(country) ?? 0;
      if (n >= cap) return false;
      counts.set(country, n + 1);
      return true;
    },
    readCells: async (keys, slot) => new Map(keys.flatMap((k) => (store.get(k)?.slot === slot ? [[k, store.get(k)!.at] as [string, LatLng | null]] : []))),
    writeCells: async (cells, slot) => void cells.forEach((c) => store.set(c.key, { at: c.at, slot })),
    countryAt: async () => "SE",
  };
  return deps;
}

/** A car as nearby.ts hands it over: its key, blurred and real positions. */
function car(driverId: string, real: LatLng, now = NOW): SnapInput {
  return { key: vehicleKey(SECRET, driverId, now), blurred: blurred(SECRET, driverId, real, now), real, blurSlot: Math.floor(now.getTime() / 600_000) };
}

describe("road snap", () => {
  it("on: each car is moved to the road of its cell centre, in one batched call", async () => {
    const roads = new FakeRoads();
    const snapper = new RoadSnapper(roads, fakeDeps(), { minMeters: BLUR_MIN_METERS });
    const cars = [car("d1", SERGELS), car("d2", north(SERGELS, 800))];
    const out = await snapper.snap("SE", cars, NOW);
    expect(roads.calls).toHaveLength(1);
    expect(roads.calls[0]).toHaveLength(2);
    out.forEach((o, i) => {
      const cell = snapCell(cars[i]!.blurred, NOW);
      expect(o.snapped).toBe(true);
      expect(meters(o, east(cell.centre, 20))).toBeLessThan(0.01);
    });
    // Google got cell centres, never the blurred point itself and never the real one.
    roads.calls[0]!.forEach((asked, i) => {
      expect(meters(asked, cars[i]!.real)).toBeGreaterThan(BLUR_MIN_METERS - SNAP_CELL_METERS);
      expect(meters(asked, cars[i]!.blurred)).toBeLessThanOrEqual(SNAP_CELL_METERS);
      expect(asked).not.toEqual(cars[i]!.blurred);
    });
  });

  it("off: the blurred point unchanged and no call", async () => {
    const roads = new FakeRoads();
    const snapper = new RoadSnapper(roads, fakeDeps({ enabled: false, dailyCallCap: 1000 }), { minMeters: BLUR_MIN_METERS });
    const c = car("d1", SERGELS);
    const [out] = await snapper.snap("SE", [c], NOW);
    expect(out).toEqual({ lat: c.blurred.lat, lng: c.blurred.lng, snapped: false });
    expect(roads.calls).toHaveLength(0);
  });

  it("no country (outside every zone): the blurred point, no call", async () => {
    const roads = new FakeRoads();
    const [out] = await new RoadSnapper(roads, fakeDeps(), { minMeters: BLUR_MIN_METERS }).snap(null, [car("d1", SERGELS)], NOW);
    expect(out!.snapped).toBe(false);
    expect(roads.calls).toHaveLength(0);
  });

  it("failure: the blurred point, nothing cached, a pause before the next call", async () => {
    const roads = new FakeRoads(20, true);
    const warnings: Array<Record<string, unknown>> = [];
    const snapper = new RoadSnapper(roads, fakeDeps(), { minMeters: BLUR_MIN_METERS, log: { warn: (d) => void warnings.push(d) } });
    const c = car("d1", SERGELS);
    const [out] = await snapper.snap("SE", [c], NOW);
    expect(out).toEqual({ lat: c.blurred.lat, lng: c.blurred.lng, snapped: false });
    expect(snapper.keptCells).toBe(0);
    expect(warnings).toEqual([{ roadSnap: "fallback", reason: "status_500" }]);
    await snapper.snap("SE", [c], new Date(NOW.getTime() + 1000));
    expect(roads.calls).toHaveLength(1);
    await snapper.snap("SE", [c], new Date(NOW.getTime() + SNAP_BACKOFF_MS + 1));
    expect(roads.calls).toHaveLength(2);
  });

  it("a failing setting or store read never breaks the map", async () => {
    const roads = new FakeRoads();
    const deps = fakeDeps();
    const broken = new RoadSnapper(roads, { ...deps, setting: async () => Promise.reject(new Error("db down")) }, { minMeters: BLUR_MIN_METERS });
    expect((await broken.snap("SE", [car("d1", SERGELS)], NOW))[0]!.snapped).toBe(false);
    const noStore = new RoadSnapper(roads, { ...deps, readCells: async () => Promise.reject(new Error("db down")), writeCells: async () => Promise.reject(new Error("db down")) }, { minMeters: BLUR_MIN_METERS });
    expect((await noStore.snap("SE", [car("d1", SERGELS)], NOW))[0]!.snapped).toBe(true);
  });

  it("cap reached: the blurred point and no call; the cap is per country", async () => {
    const roads = new FakeRoads();
    const deps = fakeDeps({ enabled: true, dailyCallCap: 1 });
    const snapper = new RoadSnapper(roads, deps, { minMeters: BLUR_MIN_METERS });
    expect((await snapper.snap("SE", [car("d1", SERGELS)], NOW))[0]!.snapped).toBe(true);
    const far = car("d2", north(SERGELS, 2000));
    expect((await snapper.snap("SE", [far], NOW))[0]).toEqual({ lat: far.blurred.lat, lng: far.blurred.lng, snapped: false });
    expect(roads.calls).toHaveLength(1);
    expect((await snapper.snap("FR", [far], NOW))[0]!.snapped).toBe(true);
    expect(deps.counts.get("SE")).toBe(1);
    expect(deps.counts.get("FR")).toBe(1);
    // A cap of 0 means no call at all.
    const none = new RoadSnapper(roads, fakeDeps({ enabled: true, dailyCallCap: 0 }), { minMeters: BLUR_MIN_METERS });
    expect((await none.snap("SE", [car("d3", SERGELS)], NOW))[0]!.snapped).toBe(false);
    expect(roads.calls).toHaveLength(2);
  });

  it("cache hit: the same cell and slot never asks Google again (memory, then the shared store)", async () => {
    const roads = new FakeRoads();
    const deps = fakeDeps();
    const snapper = new RoadSnapper(roads, deps, { minMeters: BLUR_MIN_METERS });
    const c = car("d1", SERGELS);
    const first = await snapper.snap("SE", [c], NOW);
    const again = await snapper.snap("SE", [c], new Date(NOW.getTime() + 5000));
    expect(again[0]).toMatchObject({ lat: first[0]!.lat, lng: first[0]!.lng, snapped: true });
    expect(roads.calls).toHaveLength(1);
    // Another server copy (fresh memory) finds it in the shared store.
    const other = new RoadSnapper(roads, deps, { minMeters: BLUR_MIN_METERS });
    expect((await other.snap("SE", [c], NOW))[0]).toMatchObject({ lat: first[0]!.lat, snapped: true });
    expect(roads.calls).toHaveLength(1);
    // Two cars in one cell: one point asked. A point Google has no road for is kept too (null), and not asked again.
    const nothing: RoadsClient = { nearestRoads: async (points) => points.map(() => null) };
    const empty = new RoadSnapper(nothing, fakeDeps(), { minMeters: BLUR_MIN_METERS });
    const lake = car("d9", north(SERGELS, 5000));
    expect((await empty.snap("SE", [lake], NOW))[0]!.snapped).toBe(false);
    expect(empty.keptCells).toBe(1);
  });

  it("batches at most 100 points per call", async () => {
    const roads = new FakeRoads();
    const snapper = new RoadSnapper(roads, fakeDeps(), { minMeters: BLUR_MIN_METERS });
    const cars = Array.from({ length: 130 }, (_, i) => car(`d${i}`, north(SERGELS, i * 500)));
    await snapper.snap("SE", cars, NOW);
    expect(roads.calls.map((c) => c.length)).toEqual([100, 30]);
  });

  it("a road too far from the cell, or too near the real car, is not used", async () => {
    const tooFar = new RoadSnapper(new FakeRoads(SNAP_MAX_METERS + 30), fakeDeps(), { minMeters: BLUR_MIN_METERS });
    expect((await tooFar.snap("SE", [car("d1", SERGELS)], NOW))[0]!.snapped).toBe(false);
    // A Google answer that is the real position itself (the car is on that road) is never shown.
    const c = car("d1", SERGELS);
    const onTheCar: RoadsClient = { nearestRoads: async (points) => points.map(() => c.real) };
    const [out] = await new RoadSnapper(onTheCar, fakeDeps(), { minMeters: BLUR_MIN_METERS }).snap("SE", [c], NOW);
    expect(out).toEqual({ lat: c.blurred.lat, lng: c.blurred.lng, snapped: false });
  });

  it("heading: from the last two snapped positions of the same day key, inside one blur slot", async () => {
    const snapper = new RoadSnapper(new FakeRoads(), fakeDeps(), { minMeters: BLUR_MIN_METERS });
    const t0 = new Date("2026-12-10T10:00:30Z");
    const first = await snapper.snap("SE", [car("d1", SERGELS, t0)], t0);
    expect(first[0]!.heading).toBeUndefined();
    // Same blur slot, the car drove 100 m north: the shown car points north.
    const t1 = new Date(t0.getTime() + 20_000);
    const second = await snapper.snap("SE", [car("d1", north(SERGELS, 100), t1)], t1);
    expect(second[0]!.snapped).toBe(true);
    expect(Math.min(second[0]!.heading!, 360 - second[0]!.heading!)).toBeLessThan(15);
    // Standing still: the heading is kept.
    const t2 = new Date(t1.getTime() + 5_000);
    expect((await snapper.snap("SE", [car("d1", north(SERGELS, 100), t2)], t2))[0]!.heading).toBe(second[0]!.heading);
    // The next blur slot moves the blur offset: no heading from that jump.
    const t3 = new Date("2026-12-10T10:10:05Z");
    expect((await snapper.snap("SE", [car("d1", north(SERGELS, 110), t3)], t3))[0]!.heading).toBeUndefined();
    expect(bearing(SERGELS, east(SERGELS, 100))).toBe(90);
    expect(bearing(SERGELS, north(SERGELS, -100))).toBe(180);
  });

  it("privacy: the shown point never equals the real one and stays within blur + snap distance", async () => {
    const snapper = new RoadSnapper(new FakeRoads(45), fakeDeps({ enabled: true, dailyCallCap: 100_000 }), { minMeters: BLUR_MIN_METERS });
    // The largest distance a shown car can have from the real one: the blur, half the cell's diagonal, the snap.
    const maxShift = BLUR_MAX_METERS + (SNAP_CELL_METERS * Math.SQRT2) / 2 + SNAP_MAX_METERS;
    let snappedCount = 0;
    for (let i = 0; i < 500; i++) {
      const real = north(east(SERGELS, (i % 25) * 137), Math.floor(i / 25) * 173);
      const at = new Date(NOW.getTime() + i * 61_000);
      const c = car(`driver-${i}`, real, at);
      const [out] = await snapper.snap("SE", [c], at);
      if (out!.snapped) snappedCount++;
      const d = meters(out!, real);
      expect(out!.lat === real.lat && out!.lng === real.lng).toBe(false);
      expect(d).toBeGreaterThanOrEqual(BLUR_MIN_METERS - 0.5);
      expect(d).toBeLessThanOrEqual(maxShift + 0.5);
    }
    expect(snappedCount).toBeGreaterThan(400);
  });
});

describe("Google Roads client", () => {
  it("sends the key in the header only, cell points in the query, and keeps the nearer of two answers", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(
        JSON.stringify({ snappedPoints: [
          { location: { latitude: 59.3327, longitude: 18.065 }, originalIndex: 0, placeId: "a" },
          { location: { latitude: 59.34, longitude: 18.07 }, originalIndex: 0, placeId: "b" },
        ] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const client = new GoogleRoadsClient("AIza-secret-key-123", { fetch: fake });
    const out = await client.nearestRoads([SERGELS, north(SERGELS, 3000)]);
    expect(out).toEqual([{ lat: 59.3327, lng: 18.065 }, null]);
    expect(seen[0]!.url).toContain("https://roads.googleapis.com/v1/nearestRoads?points=");
    expect(seen[0]!.url).not.toContain("AIza");
    expect((seen[0]!.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("AIza-secret-key-123");
  });

  it("errors carry a reason word only (never the key)", async () => {
    const answer = (status: number, body = "") => (async () => new Response(body, { status })) as unknown as typeof fetch;
    const reason = async (f: typeof fetch) => new GoogleRoadsClient("AIza-secret-key-123", { fetch: f }).nearestRoads([SERGELS]).catch((e: GoogleRoadsError) => e);
    const quota = await reason(answer(429));
    expect(quota).toBeInstanceOf(GoogleRoadsError);
    expect((quota as GoogleRoadsError).reason).toBe("quota_exceeded");
    expect(((await reason(answer(403, "denied"))) as GoogleRoadsError).reason).toBe("status_403");
    expect(((await reason(answer(200, "not json"))) as GoogleRoadsError).reason).toBe("bad_body");
    const down = await reason((async () => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch);
    expect((down as GoogleRoadsError).reason).toBe("network");
    expect(String((down as Error).message)).not.toContain("AIza");
    await expect(new GoogleRoadsClient("k".repeat(12)).nearestRoads(Array.from({ length: 101 }, () => SERGELS))).rejects.toThrow("too_many_points");
    expect(await new GoogleRoadsClient("k".repeat(12)).nearestRoads([])).toEqual([]);
  });

  it("parses only well-formed points", () => {
    const body = { snappedPoints: [{ location: { latitude: "x", longitude: 1 }, originalIndex: 0 }, { location: { latitude: 1, longitude: 2 }, originalIndex: 7 }, { location: { latitude: 1, longitude: 2 } }] };
    expect(parseNearestRoads([SERGELS], body)).toEqual([null]);
    expect(parseNearestRoads([SERGELS], null)).toEqual([null]);
  });
});

describe("CountryRules.riderNearby.snapToRoads", () => {
  it("reads the default (on, 3000) when missing or wrong", () => {
    expect(snapToRoadsOf(null)).toEqual(SNAP_TO_ROADS_DEFAULTS);
    expect(SNAP_TO_ROADS_DEFAULTS.enabled).toBe(true);
    expect(snapToRoadsOf({ riderNearby: { snapToRoads: { enabled: "yes", dailyCallCap: -1 } } })).toEqual(SNAP_TO_ROADS_DEFAULTS);
    expect(snapToRoadsOf({ riderNearby: { snapToRoads: { enabled: false, dailyCallCap: 500 } } })).toEqual({ enabled: false, dailyCallCap: 500 });
  });

  it("is checked on save: country standard only, its two fields, in range", () => {
    const doc = (snapToRoads: unknown) => ({ riderNearby: { snapToRoads } });
    expect(() => checkSnapToRoadsSetting("standard", { tips: [] })).not.toThrow();
    expect(() => checkSnapToRoadsSetting("standard", doc({ enabled: true, dailyCallCap: 0 }))).not.toThrow();
    expect(() => checkSnapToRoadsSetting("operating", doc({ enabled: true }))).toThrow(/per country/);
    expect(() => checkSnapToRoadsSetting("standard", doc({ enabled: 1 }))).toThrow(/true or false/);
    expect(() => checkSnapToRoadsSetting("standard", doc({ dailyCallCap: 200_001 }))).toThrow(/whole number/);
    expect(() => checkSnapToRoadsSetting("standard", doc({ other: 1 }))).toThrow(/has no other/);
    expect(() => checkSnapToRoadsSetting("standard", doc("on"))).toThrow(/must be an object/);
    expect(() => checkSnapToRoadsSetting("standard", { riderNearby: { radius: 1 } })).toThrow(/has no radius/);
    expect(() => checkSnapToRoadsSetting("standard", { riderNearby: [] })).toThrow(/must be an object/);
  });
});
