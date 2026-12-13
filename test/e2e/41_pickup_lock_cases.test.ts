import { readFileSync } from "node:fs";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import type { LatLng, Router } from "../../src/maps/routing.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { Sim, type Admin, type Json, type Rider } from "./harness.js";

/**
 * v0.18.222 (contract.json#pickupLock, PICKUP-LOCK-S): every case of fixtures/pickup_lock.json replayed through the
 * real HTTP API (POST /quotes with lockFromQuoteId). The fixture's numbers are the server's own here: the fresh price of
 * each new pin is what the server gives it (asked once without a lock, the same clock and route), and the root's money is
 * set to fresh + (fixture root − fixture fresh), so every comparison (higher, lower, tie, lower only by a promotion) is
 * the fixture's. Each case whose answer is priced as today also runs its CONTROL: the same request with only the failing
 * condition put right, which must lock; so the case proves the condition, not just "no lock" (on main nothing locks).
 */

type Pin = { lat: number; lng: number };
type FixtureCase = {
  name: string;
  request: { pickup: Pin; dropoff: Pin; stops: Pin[]; kind: string; lockFromQuoteId: string; riderId: string; at: string; zoneId: string; zoneOpen: boolean; pickupInAirportZone: boolean; fresh: Record<string, { totalMinor: number; discountMinor: number }> };
  expect: Record<string, { result: "kept" | "lowered" | null; why?: string; rootQuoteId?: string; meters?: number; totalMinor?: number; discountMinor?: number; expiresAt?: string; route?: string }>;
  rootUsed?: boolean;
  pricingPickupLockMeters?: number;
  chain?: { quoteId: string; rootQuoteId: string; pickup: Pin };
};
const FIXTURE = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/pickup_lock.json`, "utf8")) as {
  root: { batch: string[]; quoteId: string; categories: Record<string, { totalMinor: number; discountMinor: number }>; pickup: Pin; dropoff: Pin; expiresAt: string; pricingPickupLockMeters: number };
  freshExpiresAt: string;
  cases: FixtureCase[];
};
const ROOT = FIXTURE.root;
const ROOT_CATEGORIES = Object.keys(ROOT.categories);
const ROOT_AT = new Date(Date.parse(ROOT.expiresAt) - 300_000);
const byName = new Map(FIXTURE.cases.map((c) => [c.name, c]));
const fixtureCase = (name: string): FixtureCase => structuredClone(byName.get(name)!);

/** A road route that depends on the pickup (so a kept price visibly carries the FRESH route): counts every call. */
const routeCalls: LatLng[][] = [];
const metersFor = (pickup: LatLng) => 8000 + Math.round((pickup.lat - ROOT.pickup.lat) * 1e5);
const router: Router = {
  async route(points: LatLng[]) {
    routeCalls.push(points);
    const distanceMeters = metersFor(points[0]!);
    return { distanceMeters, durationSeconds: Math.round(distanceMeters / 7.4), source: "osrm" as const };
  },
};

let sim: Sim;
let riders: Record<string, Rider>;
let owner: Admin;
let pricingScope: string;

const zoneRow = (zoneId: string, kind: "operating" | "airport", box: { south: number; west: number; north: number; east: number }) => ({
  zone_id: zoneId,
  name: zoneId,
  country: "SE",
  currency: "SEK",
  time_zone: "Europe/Stockholm",
  kind,
  center_lat: (box.south + box.north) / 2,
  center_lng: (box.west + box.east) / 2,
  open: true,
  ...box,
  names: JSON.stringify({ sv: zoneId, fr: zoneId, en: zoneId }),
  polygon: JSON.stringify([[box.south, box.west], [box.north, box.west], [box.north, box.east], [box.south, box.east]]),
});
/** z_solna of the fixture: a small open city zone around the other_zone pin only (the smallest open zone wins). */
async function withSolna(on: boolean) {
  await sim.db.insertInto("zones").values(zoneRow("ZSOLNA", "operating", { south: 59.331, west: 18.059, north: 59.33115, east: 18.061 }) as never).onConflict((c) => c.column("zone_id").doNothing()).execute();
  await sim.db.updateTable("zones").set({ open: on }).where("zone_id", "=", "ZSOLNA").execute();
}
/** An airport zone around the into_airport pin only (pickupInAirportZone true there). */
async function withAirport(on: boolean) {
  if (on) await sim.db.insertInto("zones").values(zoneRow("ZARN", "airport", { south: 59.3317, west: 18.059, north: 59.3319, east: 18.061 }) as never).onConflict((c) => c.column("zone_id").doNothing()).execute();
  // An airport zone is found closed or open (inAirportZone); it is moved away rather than deleted (quotes keep their zone).
  else await sim.db.updateTable("zones").set({ south: 0, north: 0.0001, west: 0, east: 0.0001, polygon: JSON.stringify([[0, 0], [0.0001, 0], [0.0001, 0.0001], [0, 0.0001]]) } as never).where("zone_id", "=", "ZARN").execute();
}
async function stockholmOpen(open: boolean) {
  await sim.db.updateTable("zones").set({ open }).where("zone_id", "=", "Z001").execute();
}
async function pickupLockMeters(meters: number) {
  await sim.publish(owner, "pricing", pricingScope.startsWith("standard-") ? pricingScope.slice("standard-".length) : pricingScope, (d) => ({ ...d, pickupLock: { meters } }));
  forgetLiveDocuments();
}

type Run = { status: number; body: Json; baseline: { status: number; body: Json }; rootIds: Record<string, string>; rootTotals: Record<string, number>; rootExpiresAt: string; namedId: string };
type Hooks = { beforeRoot?: () => Promise<void>; afterRoot?: (rootIds: Record<string, string>) => Promise<void>; after?: () => Promise<void> };

/** One case: the root answer at 10:00, an optional chain step, the fresh price of the new pin, then the lock request. */
async function run(c: FixtureCase, hooks: Hooks = {}): Promise<Run> {
  const rider = riders[c.request.riderId]!;
  const owner1 = riders["rdr_1"]!;
  try {
    await hooks.beforeRoot?.();
    sim.clock.now = ROOT_AT;
    const root = await owner1.quote({ pickup: ROOT.pickup, dropoff: ROOT.dropoff, stops: [], categoryIds: ROOT_CATEGORIES });
    expect(root.status, JSON.stringify(root.body)).toBe(201);
    const rootIds: Record<string, string> = Object.fromEntries((root.body["quotes"] as Json[]).map((q) => [q["categoryId"], q["quoteId"]]));
    const rootExpiresAt = (root.body["quotes"] as Json[])[0]!["expiresAt"] as string;
    expect(rootExpiresAt).toBe(new Date(ROOT.expiresAt).toISOString());
    let namedId = rootIds["economy"]!;
    if (c.chain) {
      sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
      const chained = await owner1.quote({ pickup: c.chain.pickup, dropoff: ROOT.dropoff, stops: [], categoryIds: ROOT_CATEGORIES, lockFromQuoteId: rootIds["economy"] });
      expect(chained.status).toBe(201);
      const link = (chained.body["quotes"] as Json[]).find((q) => q["categoryId"] === "economy")!;
      expect(link["priceLock"]).toMatchObject({ rootQuoteId: rootIds["economy"] });
      namedId = link["quoteId"];
    }
    await hooks.afterRoot?.(rootIds);
    sim.clock.now = new Date(c.request.at);
    const categoryIds = Object.keys(c.request.fresh);
    const ask = { pickup: c.request.pickup, dropoff: c.request.dropoff, stops: c.request.stops, categoryIds, ...(c.request.kind === "now" ? {} : { kind: c.request.kind }) };
    // The fresh price of the new pin, exactly as the server gives it today (no lock asked).
    const baseline = await rider.quote(ask);
    // The root's money: fresh + (fixture root − fixture fresh) per category, so the comparison is the fixture's.
    const rootTotals: Record<string, number> = {};
    for (const [categoryId, quoteId] of Object.entries(rootIds)) {
      const freshFixture = c.request.fresh[categoryId];
      const freshQuote = baseline.status === 201 ? (baseline.body["quotes"] as Json[]).find((q) => q["categoryId"] === categoryId) : undefined;
      if (freshFixture === undefined || freshQuote === undefined) {
        rootTotals[categoryId] = Number((await sim.db.selectFrom("quotes").select("total_minor").where("quote_id", "=", quoteId).executeTakeFirstOrThrow()).total_minor);
        continue;
      }
      rootTotals[categoryId] = freshQuote["total"]["amountMinor"] + (ROOT.categories[categoryId]!.totalMinor - freshFixture.totalMinor);
      await sim.db.updateTable("quotes").set({ total_minor: rootTotals[categoryId] }).where("quote_id", "=", quoteId).execute();
    }
    const fixtureNamed = c.request.lockFromQuoteId;
    const lockFromQuoteId = c.chain && fixtureNamed === c.chain.quoteId ? namedId : rootIds["economy"]!;
    const res = await rider.quote({ ...ask, lockFromQuoteId });
    return { status: res.status, body: res.body, baseline, rootIds, rootTotals, rootExpiresAt, namedId: lockFromQuoteId };
  } finally {
    await hooks.after?.();
  }
}

const stored: Array<() => Promise<void>> = [];
afterEach(async () => {
  const checks = stored.splice(0);
  for (const check of checks) await check();
});

const quoteOf = (body: Json, categoryId: string): Json | undefined => (body["quotes"] as Json[] | undefined)?.find((q) => q["categoryId"] === categoryId);

/** The fixture's expectation, category by category, against the server's answer. */
async function expectFixture(c: FixtureCase, r: Run) {
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  for (const [categoryId, want] of Object.entries(c.expect)) {
    const got = quoteOf(r.body, categoryId)!;
    const fresh = quoteOf(r.baseline.body, categoryId)!;
    expect(got, categoryId).toBeDefined();
    // The route is always the fresh one (the new pin's road route).
    expect(got["tripMeters"]).toBe(metersFor(c.request.pickup));
    expect(got["pickup"]).toEqual(c.request.pickup);
    const row = await sim.db.selectFrom("quotes").selectAll().where("quote_id", "=", got["quoteId"]).executeTakeFirstOrThrow();
    // The two new columns are checked after the test's behaviour (and its control), so main fails on behaviour first.
    stored.push(async () => {
      const now = await sim.db.selectFrom("quotes").selectAll().where("quote_id", "=", got["quoteId"]).executeTakeFirstOrThrow();
      expect(now.batch_id).toMatch(/^qbt_/);
      expect(now.lock_root_id).toBe(want.result === null ? (categoryId === "xl" && c.name === "new_category_priced_fresh" ? r.rootIds["economy"] : null) : r.rootIds["economy"]);
    });
    if (want.result === null) {
      expect(got, `${categoryId} ${want.why}`).not.toHaveProperty("priceLock");
      expect(got["total"]).toEqual(fresh["total"]);
      expect(got["fareLines"]).toEqual(fresh["fareLines"]);
      expect(got["expiresAt"]).toBe(new Date(Date.parse(c.request.at) + 300_000).toISOString());
      expect(got["appliedDiscount"]).toEqual(fresh["appliedDiscount"]);
      continue;
    }
    expect(got["priceLock"]).toEqual({ rootQuoteId: r.rootIds["economy"], meters: want.meters, maxMeters: c.pricingPickupLockMeters ?? ROOT.pricingPickupLockMeters, result: want.result });
    if (want.result === "kept") {
      expect(got["total"]["amountMinor"]).toBe(r.rootTotals[categoryId]);
      expect(got["expiresAt"]).toBe(new Date(want.expiresAt!).toISOString());
      expect(got).not.toHaveProperty("appliedDiscount");
      expect(Number(row.total_minor)).toBe(r.rootTotals[categoryId]);
      expect(row.expires_at.toISOString()).toBe(new Date(want.expiresAt!).toISOString());
      const rootRow = await sim.db.selectFrom("quotes").selectAll().where("quote_id", "=", r.rootIds[categoryId]!).executeTakeFirstOrThrow();
      expect(row.driver_earnings_minor).toBe(rootRow.driver_earnings_minor);
      expect(row.fare_lines).toEqual(rootRow.fare_lines);
      expect(row.distance_meters).toBe(metersFor(c.request.pickup));
      // The root is not used by a lock.
      expect(rootRow.used_at).toBeNull();
    } else {
      // lowered: the fresh quote exactly, its own expiry.
      const { quoteId: _a, priceLock: _b, ...gotRest } = got;
      const { quoteId: _c, ...freshRest } = fresh;
      void [_a, _b, _c];
      expect(gotRest).toEqual(freshRest);
      expect(got["expiresAt"]).toBe(new Date(want.expiresAt!).toISOString());
      expect(got["appliedDiscount"]?.["amount"]?.["amountMinor"] ?? 0).toBe(fresh["appliedDiscount"]?.["amount"]?.["amountMinor"] ?? 0);
    }
  }
}

/** A control run must lock the economy price (kept or lowered): the one condition put right is what decided. */
function expectLocked(r: Run) {
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(quoteOf(r.body, "economy")!["priceLock"]).toMatchObject({ rootQuoteId: r.rootIds["economy"], maxMeters: 300 });
}

beforeAll(async () => {
  sim = await Sim.start({ router, now: ROOT_AT });
  riders = { rdr_1: await sim.rider(0), rdr_2: await sim.rider(1) };
  owner = await sim.owner();
  sim.clock.now = ROOT_AT;
  const probe = await riders["rdr_1"]!.quote({ pickup: ROOT.pickup, dropoff: ROOT.dropoff, stops: [], categoryIds: ["economy"] });
  expect(probe.status, JSON.stringify(probe.body)).toBe(201);
  const row = await sim.db.selectFrom("quotes").select(["zone_id", "pricing_scope"]).where("quote_id", "=", probe.body["quotes"][0]["quoteId"]).executeTakeFirstOrThrow();
  expect(row.zone_id).toBe("Z001");
  pricingScope = row.pricing_scope ?? row.zone_id;
}, 60_000);
afterAll(async () => {
  await sim.stop();
});

describe("fixtures/pickup_lock.json through POST /quotes", () => {
  it("has the 18 cases this file replays", () => {
    expect(FIXTURE.cases.map((c) => c.name).sort()).toEqual([...CASES].sort());
  });

  it("fresh_higher_kept", async () => {
    const c = fixtureCase("fresh_higher_kept");
    await expectFixture(c, await run(c));
  });

  it("fresh_lower_lowered", async () => {
    const c = fixtureCase("fresh_lower_lowered");
    await expectFixture(c, await run(c));
  });

  it("tie_kept", async () => {
    const c = fixtureCase("tie_kept");
    await expectFixture(c, await run(c));
  });

  it("exactly_same_pin_kept", async () => {
    const c = fixtureCase("exactly_same_pin_kept");
    await expectFixture(c, await run(c));
  });

  it("beyond_radius_fresh (control: 289 m locks)", async () => {
    const c = fixtureCase("beyond_radius_fresh");
    await expectFixture(c, await run(c));
    const control = fixtureCase("beyond_radius_fresh");
    control.request.pickup = { lat: 59.3326, lng: 18.06 };
    expectLocked(await run(control));
  });

  it("other_zone_fresh (control: the same pin without the other zone locks)", async () => {
    const c = fixtureCase("other_zone_fresh");
    const r = await run(c, { afterRoot: () => withSolna(true), after: () => withSolna(false) });
    expect(r.baseline.body["zoneId"]).toBe("ZSOLNA");
    await expectFixture(c, r);
    expectLocked(await run(fixtureCase("other_zone_fresh")));
  });

  it("zone_closed_today (403 service_not_available as any quote; control: open locks)", async () => {
    const c = fixtureCase("zone_closed_today");
    const r = await run(c, { afterRoot: () => stockholmOpen(false), after: () => stockholmOpen(true) });
    expect(r.baseline.status).toBe(403);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: "forbidden", reason: "service_not_available" });
    expectLocked(await run(fixtureCase("zone_closed_today")));
  });

  it("into_airport_zone_fresh (control: no airport there locks)", async () => {
    const c = fixtureCase("into_airport_zone_fresh");
    const r = await run(c, { afterRoot: () => withAirport(true), after: () => withAirport(false) });
    const row = await sim.db.selectFrom("quotes").select("price_extras").where("quote_id", "=", quoteOf(r.body, "economy")!["quoteId"]).executeTakeFirstOrThrow();
    expect(row.price_extras).toMatchObject({ pickupInAirportZone: true });
    await expectFixture(c, r);
    expectLocked(await run(fixtureCase("into_airport_zone_fresh")));
  });

  it("root_expired_fresh (control: one second before the expiry locks)", async () => {
    const c = fixtureCase("root_expired_fresh");
    await expectFixture(c, await run(c));
    const control = fixtureCase("root_expired_fresh");
    control.request.at = new Date(Date.parse(ROOT.expiresAt) - 1000).toISOString();
    expectLocked(await run(control));
  });

  it("root_used_fresh (any quote of the root answer booked; control: unused locks)", async () => {
    const c = fixtureCase("root_used_fresh");
    await expectFixture(c, await run(c, { afterRoot: async (ids) => void (await sim.db.updateTable("quotes").set({ used_at: ROOT_AT }).where("quote_id", "=", ids["comfort"]!).execute()) }));
    const control = fixtureCase("root_used_fresh");
    delete control.rootUsed;
    expectLocked(await run(control));
  });

  it("foreign_root_fresh (another rider's root; control: its own rider locks)", async () => {
    const c = fixtureCase("foreign_root_fresh");
    await expectFixture(c, await run(c));
    const control = fixtureCase("foreign_root_fresh");
    control.request.riderId = "rdr_1";
    expectLocked(await run(control));
  });

  it("dropoff_changed_fresh (control: the root's dropoff locks)", async () => {
    const c = fixtureCase("dropoff_changed_fresh");
    await expectFixture(c, await run(c));
    const control = fixtureCase("dropoff_changed_fresh");
    control.request.dropoff = ROOT.dropoff;
    expectLocked(await run(control));
  });

  it("meters_0_identical_to_today (the root's pricing document says 0; control: 300 locks)", async () => {
    const c = fixtureCase("meters_0_identical_to_today");
    // The radius is read from the document version that priced the ROOT: switched back to 300 before the lock request.
    await expectFixture(c, await run(c, { beforeRoot: () => pickupLockMeters(0), afterRoot: () => pickupLockMeters(300) }));
    expectLocked(await run(fixtureCase("meters_0_identical_to_today")));
  });

  it("chain_far_from_root_fresh (measured from the ROOT; control: a pin near the root through the same chain locks)", async () => {
    const c = fixtureCase("chain_far_from_root_fresh");
    await expectFixture(c, await run(c));
    const control = fixtureCase("chain_far_from_root_fresh");
    control.request.pickup = { lat: 59.3326, lng: 18.06 };
    expectLocked(await run(control));
  });

  it("chain_near_root_kept_from_root", async () => {
    const c = fixtureCase("chain_near_root_kept_from_root");
    await expectFixture(c, await run(c));
  });

  it("new_category_priced_fresh", async () => {
    const c = fixtureCase("new_category_priced_fresh");
    const r = await run(c);
    await expectFixture(c, r);
    // xl belongs to the locked answer (no walking away through it later) but has no priceLock.
    const xl = await sim.db.selectFrom("quotes").select("lock_root_id").where("quote_id", "=", quoteOf(r.body, "xl")!["quoteId"]).executeTakeFirstOrThrow();
    expect(xl.lock_root_id).toBe(r.rootIds["economy"]);
  });

  it("sibling_category_of_root_batch_lowered", async () => {
    const c = fixtureCase("sibling_category_of_root_batch_lowered");
    await expectFixture(c, await run(c));
  });

  it("lower_only_by_new_promotion_lowered (a promotion started after the root; control: without it, kept)", async () => {
    const c = fixtureCase("lower_only_by_new_promotion_lowered");
    let promotionId = "";
    const r = await run(c, {
      afterRoot: async () => {
        promotionId = await startPromotion();
      },
      after: async () => {
        if (promotionId) await endPromotion(promotionId);
      },
    });
    const fresh = quoteOf(r.baseline.body, "economy")!;
    // The fixture: fresh 25100 − 1500 = 23600 < root 24500. Here the root is fresh − 600 and the discount is above 600.
    expect(fresh["appliedDiscount"]["amount"]["amountMinor"]).toBeGreaterThan(600);
    await expectFixture(c, r);
    expect(quoteOf(r.body, "economy")!["appliedDiscount"]).toEqual(fresh["appliedDiscount"]);
    const control = await run(fixtureCase("lower_only_by_new_promotion_lowered"));
    expect(quoteOf(control.body, "economy")!["priceLock"]).toMatchObject({ result: "kept" });
  });
});

const CASES = [
  "fresh_higher_kept",
  "fresh_lower_lowered",
  "tie_kept",
  "lower_only_by_new_promotion_lowered",
  "exactly_same_pin_kept",
  "beyond_radius_fresh",
  "other_zone_fresh",
  "zone_closed_today",
  "into_airport_zone_fresh",
  "root_expired_fresh",
  "root_used_fresh",
  "foreign_root_fresh",
  "dropoff_changed_fresh",
  "meters_0_identical_to_today",
  "chain_far_from_root_fresh",
  "chain_near_root_kept_from_root",
  "new_category_priced_fresh",
  "sibling_category_of_root_batch_lowered",
];

/** The two SE switches on and one running promotion for everyone (20 %, as the wiring tests). */
async function startPromotion(): Promise<string> {
  const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
  await sql`
    INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
    ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
  forgetLiveDocuments();
  await owner.get("/admin/promotions/cards");
  const made = await owner.post("/admin/promotions", {
    country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Lås", en: "Lock", fr: "Verrou" }, texts: { sv: "20 % rabatt", en: "20 % off", fr: "20 % de remise" },
    audience: "everyone", percentOff: 20, capMinor: 5000, ridesPerRider: 5, budgetMinor: 1000000, startsLocal: "2026-12-01T00:00", endsLocal: "2026-12-31T00:00", cardId: PLACEHOLDER_CARD_ID,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const start = await owner.post(`/admin/promotions/${made.body["promotionId"]}/start`, { expectedVersion: made.body["version"] });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  return made.body["promotionId"];
}
async function endPromotion(promotionId: string): Promise<void> {
  const current = await owner.get(`/admin/promotions/${promotionId}`);
  await owner.post(`/admin/promotions/${promotionId}/end`, { expectedVersion: current.body["version"] });
  const document = JSON.stringify({ promotions: { enabled: false }, moveraCredit: { enabled: false } });
  await sql`UPDATE config_live SET document = document || ${document}::jsonb WHERE doc = 'country_rules' AND zone_id = 'standard-SE'`.execute(sim.db);
  forgetLiveDocuments();
}
