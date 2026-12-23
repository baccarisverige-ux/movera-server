import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dbDailyGuard, googleBudgetOpen, googleUse } from "../../src/maps/googleBudget.js";
import { GoogleWalkRouter, WALKS_PER_DAY_DEFAULT, walkDailyGuard } from "../../src/maps/googleWalk.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * L condition on the walk (leading session 13:44): the pickup walk has its OWN small daily count at Google, never the
 * road-line share of googleBudget.ts (the driver's first route to the pickup). 20 walk asks per waiting ride on the
 * shared share could empty it, and drivers would get no road line that day. Here: a full walk count leaves the driver's
 * pickup road line served, and walks are never counted as road lines.
 * Red on a93e4e0b..c8df8074: the walk took the road-line share (dbDailyGuard, kind road_line, stage pickup).
 */
const KEY = ["AIza", "FAKE", "walkbudget", "0123456789abcdef"].join("_");
const FROM = { lat: 59.3327, lng: 18.06 };
const TO = { lat: 59.33, lng: 18.06 };
const NOON = new Date("2026-12-23T20:00:00Z");
let database: TestDatabase;
let fetched = 0;
const fetchOk = (async () => {
  fetched += 1;
  return new Response(JSON.stringify({ routes: [{ duration: "60s", distanceMeters: 80, polyline: { encodedPolyline: "a" } }] }), { status: 200 });
}) as typeof fetch;

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});
beforeEach(async () => {
  fetched = 0;
  await database.db.deleteFrom("google_route_calls_daily").execute();
  await database.db.deleteFrom("google_walk_calls_daily").execute();
});

describe("the walk's own daily count at Google", () => {
  it("has a small default of its own", () => {
    expect(WALKS_PER_DAY_DEFAULT).toBeGreaterThan(0);
    expect(WALKS_PER_DAY_DEFAULT).toBeLessThanOrEqual(1000);
  });

  it("walks stop at their own count; Google is not asked after it; the driver's pickup road line is still served", async () => {
    const router = new GoogleWalkRouter(KEY, { fetch: fetchOk, daily: walkDailyGuard(database.db, 3, () => NOON) });
    for (let i = 0; i < 3; i += 1) expect(await router.walk(FROM, TO)).not.toBeNull();
    expect(await router.walk(FROM, TO)).toBeNull();
    expect(fetched).toBe(3);
    // Walks are not road lines and not prices.
    const use = await googleUse(database.db, NOON);
    expect(use.roadLines).toBe(0);
    expect(use.quotes).toBe(0);
    // The driver's first drive to the pickup still gets its road line.
    expect(await googleBudgetOpen(database.db, { kind: "road_line", stage: "pickup" }, NOON)).toBe(true);
    expect(await dbDailyGuard(database.db, () => NOON).take({ kind: "road_line", stage: "pickup" })).toBe(true);
  });

  it("a full road-line share does not stop the walk (each has its own count)", async () => {
    await database.db.insertInto("google_route_calls_daily").values({ day: "2026-12-23", country: "SE", kind: "road_line", calls: 1000 }).execute();
    expect(await googleBudgetOpen(database.db, { kind: "road_line", stage: "pickup" }, NOON)).toBe(false);
    const router = new GoogleWalkRouter(KEY, { fetch: fetchOk, daily: walkDailyGuard(database.db, 3, () => NOON) });
    expect(await router.walk(FROM, TO)).not.toBeNull();
  });

  it("the count is per Google day (America/Los_Angeles) and holds across server copies (one row in the database)", async () => {
    const copyA = walkDailyGuard(database.db, 2, () => NOON);
    const copyB = walkDailyGuard(database.db, 2, () => NOON);
    expect(await copyA.take()).toBe(true);
    expect(await copyB.take()).toBe(true);
    expect(await copyA.take()).toBe(false);
    expect(await copyB.take()).toBe(false);
    const nextDay = walkDailyGuard(database.db, 2, () => new Date(NOON.getTime() + 24 * 3600_000));
    expect(await nextDay.take()).toBe(true);
  });

  it("asks racing on the last place: never more than the count", async () => {
    const guard = walkDailyGuard(database.db, 5, () => NOON);
    const answers = await Promise.all(Array.from({ length: 12 }, () => guard.take()));
    expect(answers.filter(Boolean)).toHaveLength(5);
  });
});
