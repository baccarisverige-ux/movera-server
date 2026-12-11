import { describe, expect, it } from "vitest";
import { decodePolyline } from "../../src/maps/polyline.js";
import { bearingDeg, flatMeters, turnDeg } from "../../src/maps/roads/graph.js";
import { msIntoStockholmDay } from "../../src/riders/nearbyRoads/engine.js";
import { driverAxis, placeOf, PLACE_REACH_METERS, slotDraw, standDraw, trailOf } from "../../src/riders/nearbyRoads/place.js";
import { town, townXY } from "../support/roadFixture.js";
import { BAND, car, DENSE, engine, GRAPH, later, meters, NOON, read, SECRET, settingsWith } from "../support/nearbyRoads.js";

/**
 * Map cars on roads, security list part 1 (owner 2026-12-10 "make max security"): what the shown cars may and may not
 * tell about the real ones. Pure engine tests on the made-up fixture town; no database, no network.
 */
const onRoad = (p: { lat: number; lng: number }): number => GRAPH.nearest(p, 30)?.meters ?? 999;
/** Places a real car can stand on in the town: every 37 m along 6 streets and avenues, 4 m off the centreline. */
const SPOTS = [-400, -200, 0, 200].flatMap((line) => Array.from({ length: 22 }, (_v, i) => -390 + i * 37).flatMap((along) => [town(along, line + 4), town(line - 4, along)]));
/** A time of day well away from Stockholm midnight (the gap after the key change is tested on its own): noon to 21:50 UTC. */
const daytime = (i: number): Date => later(NOON, (i % 60) * 600);
let seed = 7;
const random = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

describe("the shown point: on a road, 100–200 m from the real car, never closer", () => {
  it("holds for 1,000 drivers on every kind of spot, moving and standing", () => {
    let placed = 0;
    for (let i = 0; i < 1000; i++) {
      const real = SPOTS[i % SPOTS.length]!;
      const moving = i % 2 === 0;
      const [shown] = read(engine(), [car(`drv_${i}`, real, { moving, heading: moving ? Math.floor(random() * 360) : null })], daytime(i));
      // A car is left out rather than shown wrong (a blind end on both sides); here every spot has road enough.
      expect(shown).toBeDefined();
      const away = meters(real, shown!);
      expect(away).toBeGreaterThanOrEqual(BAND.min);
      expect(away).toBeLessThanOrEqual(BAND.max);
      expect(onRoad(shown!)).toBeLessThan(1.5);
      placed += 1;
    }
    expect(placed).toBe(1000);
  });

  it("holds in a sparse area with the wider band (200–400 m), and on the curve", () => {
    const sparse = settingsWith({ sparseMinCars: 3 });
    for (let i = 0; i < 300; i++) {
      const real = i % 5 === 0 ? town(600 + 300 * Math.sin(0.5), 900 - 300 * Math.cos(0.5)) : SPOTS[(i * 7) % SPOTS.length]!;
      const [shown] = read(engine(), [car(`drv_s${i}`, real, { moving: i % 2 === 0, heading: 90 })], daytime(i), sparse);
      if (shown === undefined) continue;
      expect(meters(real, shown)).toBeGreaterThanOrEqual(200);
      expect(meters(real, shown)).toBeLessThanOrEqual(400);
      expect(onRoad(shown)).toBeLessThan(1.5);
    }
  });

  it("holds without a road file (plain blur) too, and never shows a car when the rule cannot be kept", () => {
    for (let i = 0; i < 300; i++) {
      const real = SPOTS[(i * 3) % SPOTS.length]!;
      const [shown] = read(engine({ roads: false }), [car(`drv_b${i}`, real, { moving: i % 2 === 0, heading: 45 })], daytime(i));
      expect(meters(real, shown!)).toBeGreaterThanOrEqual(BAND.min);
      expect(meters(real, shown!)).toBeLessThanOrEqual(BAND.max);
    }
    // A blind 150 m road with nothing near: the walk fails both ways. "Always on a road": the car is left out…
    const lone = car("drv_lone", town(2575, 0));
    expect(read(engine(), [lone], NOON)).toEqual([]);
    // …or, when the country chooses the plain blur for that case, shown off the road but still 100–200 m away.
    const [blurred] = read(engine(), [lone], NOON, settingsWith({ whenNoRoad: "blur" }));
    expect(meters(lone, blurred!)).toBeGreaterThanOrEqual(BAND.min);
    expect(meters(lone, blurred!)).toBeLessThanOrEqual(BAND.max);
  });

  it("a car 60 m from every road is put on the road nearest to its blur point, or left out", () => {
    // 100 m from two streets: further than snapMaxMeters (40).
    const real = town(100, 100);
    const [shown] = read(engine(), [car("drv_field", real)], NOON);
    if (shown !== undefined) {
      expect(onRoad(shown)).toBeLessThan(1.5);
      expect(meters(real, shown)).toBeGreaterThanOrEqual(BAND.min);
      expect(meters(real, shown)).toBeLessThanOrEqual(BAND.max);
    }
  });
});

describe("a parked car cannot be found by watching it", () => {
  const real = town(-150, 3);

  it("averaging: 144 slots (24 h) give ONE shown point, at least 100 m from the car", () => {
    const roads = engine();
    const points = new Set<string>();
    let latSum = 0;
    let lngSum = 0;
    for (let slot = 0; slot < 144; slot++) {
      // Daytime only matters for the midnight gap, tested below: 144 reads ten minutes apart from noon, minus the gap.
      const [shown] = read(roads, [car("drv_parked", real)], later(NOON, slot * 600));
      if (shown === undefined) continue;
      points.add(`${shown.lat},${shown.lng}`);
      latSum += shown.lat;
      lngSum += shown.lng;
    }
    expect(points.size).toBe(1);
    const [lat, lng] = [...points][0]!.split(",").map(Number) as [number, number];
    expect(meters(real, { lat, lng })).toBeGreaterThanOrEqual(BAND.min);
    void latSum;
    void lngSum;
  });

  it("the same point on every server copy, after a restart, with GPS jitter, and on later days", () => {
    const seen = new Set<string>();
    for (let copy = 0; copy < 40; copy++) {
      // Each copy first sees the car at a slightly different fix (up to 4 m of jitter) on a different day.
      const jitter = town(-150 + (random() - 0.5) * 6, 3 + (random() - 0.5) * 6);
      if (placeOf(jitter).key !== placeOf(real).key) continue;
      const [shown] = read(engine(), [car("drv_parked", jitter)], later(NOON, copy * 86_400));
      seen.add(`${shown!.lat},${shown!.lng}`);
    }
    expect(seen.size).toBe(1);
  });

  it("the plain blur (no road file) is frozen for a parked car too", () => {
    const roads = engine({ roads: false });
    const points = new Set<string>();
    for (let slot = 0; slot < 60; slot++) {
      const [shown] = read(roads, [car("drv_parked", real)], later(NOON, slot * 600));
      points.add(`${shown!.lat},${shown!.lng}`);
    }
    expect(points.size).toBe(1);
  });

  it("no two shown points of one real place lie on opposite sides (no midpoint to take)", () => {
    // A car that stops for a short while is still "moving": its distance changes with the slot, its side never does.
    for (const id of ["drv_a", "drv_b", "drv_c", "drv_d", "drv_e", "drv_f"]) {
      const sides = new Set<number>();
      const distances = new Set<number>();
      for (let slot = 0; slot < 50; slot++) {
        const [shown] = read(engine(), [car(id, real, { moving: true, heading: 90 })], later(NOON, slot * 600));
        sides.add(Math.sign(townXY(shown!).x - townXY(real).x));
        distances.add(Math.round(meters(real, shown!)));
      }
      expect(sides.size).toBe(1);
      expect(distances.size).toBeGreaterThan(10);
      // …and the parked point of the same place is on that same side.
      const [parked] = read(engine(), [car(id, real)], NOON);
      expect(Math.sign(townXY(parked!).x - townXY(real).x)).toBe([...sides][0]);
    }
  });

  it("the direction is a fixed compass axis per driver; drivers differ", () => {
    expect(driverAxis(SECRET, "drv_a")).toBe(driverAxis(SECRET, "drv_a"));
    const axes = new Set(Array.from({ length: 50 }, (_v, i) => Math.floor(driverAxis(SECRET, `drv_${i}`) / 90)));
    expect(axes.size).toBe(4);
    expect(driverAxis("another-secret".padEnd(48, "x"), "drv_a")).not.toBe(driverAxis(SECRET, "drv_a"));
  });

  it("inversion: one shown point fits real cars on several roads, spread over 150 m and more", () => {
    // What an observer sees: one car at this point. Which real positions (any driver) would be shown there?
    const target = town(100, 0);
    const blocks = new Set<string>();
    let west = Infinity;
    let east = -Infinity;
    const spots = [...Array.from({ length: 141 }, (_v, i) => town(-300 + i * 5, 0)), ...[0, 200].flatMap((x) => Array.from({ length: 61 }, (_v, i) => town(x, -300 + i * 10)))];
    for (let d = 0; d < 150; d++) {
      for (const spot of spots) {
        const [shown] = read(engine(), [car(`drv_inv${d}`, spot, { moving: true, heading: 90 })], NOON);
        if (shown === undefined || meters(shown, target) > 4) continue;
        const { x, y } = townXY(spot);
        blocks.add(`${Math.floor(x / 200)}:${Math.floor(y / 200)}:${Math.abs(y) < 1 ? "street" : "avenue"}`);
        west = Math.min(west, x);
        east = Math.max(east, x);
      }
    }
    expect(blocks.size).toBeGreaterThanOrEqual(2);
    // Real cars on both sides of the shown point fit it.
    expect(west).toBeLessThan(0);
    expect(east).toBeGreaterThan(200);
    expect(east - west).toBeGreaterThanOrEqual(150);
  });
});

describe("nothing true in the answer", () => {
  it("an item has exactly key, lat, lng, heading and, when it drives, trail", () => {
    const real = town(-150, 3);
    const [moving] = read(engine(), [car("drv_keys", real, { moving: true, heading: 37.4 })], NOON);
    expect(Object.keys(moving!).sort()).toEqual(["heading", "key", "lat", "lng", "trail"]);
    const [parked] = read(engine(), [car("drv_keys", real, { heading: 37.4 })], NOON);
    expect(Object.keys(parked!).sort()).toEqual(["heading", "key", "lat", "lng"]);
    const text = JSON.stringify([moving, parked]);
    expect(text).not.toContain("drv_keys");
    expect(text).not.toContain(String(real.lat).slice(0, 8));
    expect(text).not.toContain("37");
    expect(moving!.key).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(moving!.lat).toBe(Math.round(moving!.lat * 1e5) / 1e5);
  });

  it("the heading is the road's bearing, never the phone's: any GPS heading gives 0, 90, 180 or 270 on the grid", () => {
    for (let gps = 0; gps < 360; gps += 7) {
      const [shown] = read(engine(), [car("drv_h", town(-150, 3), { moving: true, heading: gps + 0.3 })], NOON);
      if (shown?.heading === undefined) continue;
      // The car is on an east-west street: it drives east (GPS 0..180 leans east) or west.
      expect(turnDeg(shown.heading, 90) < 2 || turnDeg(shown.heading, 270) < 2).toBe(true);
      expect(turnDeg(shown.heading, gps) <= 91).toBe(true);
    }
    // No GPS heading on a two-way street: the car still lies along the road, one of its two directions.
    const [unknown] = read(engine(), [car("drv_h", town(-150, 3), { moving: true, heading: null })], NOON);
    expect([90, 270]).toContain(unknown!.heading);
    // On a oneway street the road itself gives the direction (northbound avenue).
    const [oneway] = read(engine(), [car("drv_h", town(-600, -300), { moving: true, heading: null })], NOON);
    expect(turnDeg(oneway!.heading!, 0)).toBeLessThan(2);
  });

  it("a standing car lies along its road, by a coin that does not point at the real car; it has no trail", () => {
    let towards = 0;
    let away = 0;
    for (let i = 0; i < 200; i++) {
      const real = town(-150, 3);
      const [shown] = read(engine(), [car(`drv_st${i}`, real, { heading: 123 })], NOON);
      // The road's bearing (an east-west street), whatever the phone says.
      expect([90, 270]).toContain(shown!.heading);
      expect(shown!.trail).toBeUndefined();
      const realIsEast = townXY(real).x > townXY(shown!).x;
      if ((shown!.heading === 90) === realIsEast) towards += 1;
      else away += 1;
      // The same car at the same place: the same heading every time.
      expect(read(engine(), [car(`drv_st${i}`, real, { heading: 301 })], later(NOON, 7200))[0]!.heading).toBe(shown!.heading);
    }
    // Both happen about as often: the heading tells nothing about the side the real car is on.
    expect(towards).toBeGreaterThan(60);
    expect(away).toBeGreaterThan(60);
    for (let i = 0; i < 50; i++) expect([0, 90, 180, 270]).toContain(read(engine(), [car(`drv_st${i}`, SPOTS[i]!)], NOON)[0]!.heading);
  });

  it("the trail can be worked out from the shown item and the road file alone, so it tells nothing more", () => {
    let trails = 0;
    for (let i = 0; i < 200; i++) {
      const real = i % 4 === 0 ? town(600 + 300 * Math.sin(0.2 + (i % 7) * 0.1), 900 - 300 * Math.cos(0.2 + (i % 7) * 0.1)) : SPOTS[i % SPOTS.length]!;
      const [shown] = read(engine(), [car(`drv_t${i}`, real, { moving: true, heading: (i * 53) % 360 })], daytime(i));
      if (shown?.trail === undefined) continue;
      trails += 1;
      // The same line from the item only — the real position is not an input.
      expect(trailOf(GRAPH, { lat: shown.lat, lng: shown.lng, heading: shown.heading! }, DENSE.trailMeters, 12)).toBe(shown.trail);
      const line = decodePolyline(shown.trail);
      expect(line.length).toBeGreaterThanOrEqual(2);
      expect(line.length).toBeLessThanOrEqual(12);
      expect(meters(line.at(-1)!, shown)).toBeLessThan(1.5);
      let length = 0;
      for (let k = 1; k < line.length; k++) length += flatMeters(line[k - 1]!, line[k]!);
      expect(length).toBeLessThanOrEqual(DENSE.trailMeters + 3);
      // It lies on the road, and it comes from behind: its last piece points the way the car drives.
      for (const p of line) expect(onRoad(p)).toBeLessThan(2);
      expect(turnDeg(bearingDeg(line.at(-2)!, line.at(-1)!), shown.heading!)).toBeLessThan(25);
    }
    expect(trails).toBeGreaterThan(100);
  });

  it("the trail keeps the road's corners on a curve (the app can round them)", () => {
    const real = town(600 + 300 * Math.sin(0.3), 900 - 300 * Math.cos(0.3));
    for (let i = 0; i < 40; i++) {
      const [shown] = read(engine(), [car(`drv_c${i}`, real, { moving: true, heading: 60 })], NOON);
      if (shown?.trail === undefined) continue;
      const line = decodePolyline(shown.trail);
      if (line.length < 4) continue;
      // More than two points and not one straight line.
      expect(turnDeg(bearingDeg(line[0]!, line[1]!), bearingDeg(line.at(-2)!, line.at(-1)!))).toBeGreaterThan(5);
      return;
    }
    throw new Error("no car was shown on the curve with a trail");
  });

  it("with trailMeters 0 there is no trail", () => {
    const [shown] = read(engine(), [car("drv_keys", town(-150, 3), { moving: true, heading: 90 })], NOON, settingsWith({ trailMeters: 0 }));
    expect(shown!.heading).toBeDefined();
    expect(shown!.trail).toBeUndefined();
  });
});

describe("a moving car moves along its street", () => {
  it("20 m of driving moves the shown car about 20 m, on the same street", () => {
    const roads = engine();
    const [a] = read(roads, [car("drv_m", town(-150, 2), { moving: true, heading: 90 })], NOON);
    const [b] = read(roads, [car("drv_m", town(-130, 2), { moving: true, heading: 90 })], later(NOON, 5));
    expect(meters(a!, b!)).toBeGreaterThan(18);
    expect(meters(a!, b!)).toBeLessThan(22);
    expect(Math.abs(townXY(b!).y)).toBeLessThan(1.5);
    expect(a!.key).toBe(b!.key);
  });

  it("after standAfterSeconds on one spot it is a standing car: one frozen point and heading, no trail", () => {
    const roads = engine();
    const real = town(-150, 2);
    const [driving] = read(roads, [car("drv_m", real, { moving: true, heading: 90 })], NOON);
    expect(driving!.heading).toBe(90);
    const [still] = read(roads, [car("drv_m", real, { moving: true, heading: 90 })], later(NOON, 60));
    expect(still!.heading).toBe(90);
    const [parked] = read(roads, [car("drv_m", real, { moving: true, heading: 90 })], later(NOON, 91));
    expect([90, 270]).toContain(parked!.heading);
    expect(parked!.trail).toBeUndefined();
    const [parkedLater] = read(roads, [car("drv_m", real, { moving: true, heading: 90 })], later(NOON, 3000));
    expect(parkedLater).toEqual(parked);
    // It drives off (more than standRadiusMeters): moving again.
    const [off] = read(roads, [car("drv_m", town(-110, 2), { moving: true, heading: 90 })], later(NOON, 3005));
    expect(off!.heading).toBe(90);
  });

  it("the standing distance leaves room for the place's grid and the standing radius", () => {
    const slack = DENSE.standRadiusMeters + PLACE_REACH_METERS;
    for (let i = 0; i < 500; i++) {
      const d = standDraw(SECRET, `drv_${i}`, "1:2", BAND, slack).meters;
      expect(d).toBeGreaterThan(BAND.min + slack);
      expect(d).toBeLessThan(BAND.max - slack);
      const m = slotDraw(SECRET, `drv_${i}`, i, BAND).meters;
      expect(m).toBeGreaterThan(BAND.min);
      expect(m).toBeLessThan(BAND.max);
    }
    expect(standDraw(SECRET, "drv_1", "1:2", BAND, slack)).toEqual(standDraw(SECRET, "drv_1", "1:2", BAND, slack));
    expect(standDraw(SECRET, "drv_1", "1:3", BAND, slack)).not.toEqual(standDraw(SECRET, "drv_1", "1:2", BAND, slack));
  });

  it("seeded junction mode takes other branches and keeps every rule", () => {
    const real = town(-50, 2);
    const straight = new Set<string>();
    const branched = new Set<string>();
    for (let i = 0; i < 120; i++) {
      const row = car(`drv_j${i}`, real, { moving: true, heading: 90 });
      const [a] = read(engine(), [row], NOON);
      const [b] = read(engine(), [row], NOON, settingsWith({ junctionMode: "seeded" }));
      for (const [shown, set] of [[a, straight], [b, branched]] as const) {
        expect(meters(real, shown!)).toBeGreaterThanOrEqual(BAND.min);
        expect(meters(real, shown!)).toBeLessThanOrEqual(BAND.max);
        expect(onRoad(shown!)).toBeLessThan(1.5);
        set.add(Math.abs(townXY(shown!).y) < 2 ? "street" : "avenue");
      }
    }
    expect([...straight]).toEqual(["street"]);
    expect(branched.has("avenue")).toBe(true);
  });

  it("two server copies give the same cars for the same input", () => {
    const rows = Array.from({ length: 40 }, (_v, i) => car(`drv_2c${i}`, SPOTS[(i * 5) % SPOTS.length]!, { moving: i % 2 === 0, heading: (i * 37) % 360 }));
    expect(read(engine(), rows, NOON)).toEqual(read(engine(), rows, NOON));
    expect(read(engine(), rows, NOON, settingsWith({ junctionMode: "seeded" }))).toEqual(read(engine(), rows, NOON, settingsWith({ junctionMode: "seeded" })));
  });
});

describe("the clock helper", () => {
  it("counts from Stockholm midnight, summer and winter", () => {
    expect(msIntoStockholmDay(new Date("2026-12-10T23:00:00Z"))).toBe(0);
    expect(msIntoStockholmDay(new Date("2026-12-10T23:00:05Z"))).toBe(5000);
    expect(msIntoStockholmDay(new Date("2026-07-01T22:00:00Z"))).toBe(0);
    expect(msIntoStockholmDay(new Date("2026-07-01T12:00:00Z"))).toBe(14 * 3_600_000);
  });
});
