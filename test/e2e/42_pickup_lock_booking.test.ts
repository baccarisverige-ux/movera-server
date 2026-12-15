import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LatLng, Router } from "../../src/maps/routing.js";
import { Sim, until, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * v0.18.222 (contract.json#pickupLock, PICKUP-LOCK-S proof): what happens after a lock. The booked trip of a KEPT quote
 * (the root's fare and earnings, the NEW pickup, the driver's offer), the root's expiry at POST /trips, the routing cost
 * of a lock request (one call, as a plain quote), concurrency (two locks on one root; a lock racing the root's booking),
 * and the property "a kept or lowered price is never above the root's nor above the fresh one" through the API.
 */

const ROOT_AT = new Date("2026-12-13T10:00:00Z");
const ROOT_PICKUP = { lat: 59.33, lng: 18.06 };
const DROPOFF = { lat: 59.35, lng: 18.08 };
/** 150 m north of the root's pickup: a longer road route here, so the fresh price is higher and the root's is kept. */
const NORTH_150 = { lat: 59.331349, lng: 18.06 };

const routeCalls: LatLng[][] = [];
const metersFor = (pickup: LatLng) => 8000 + Math.round((pickup.lat - ROOT_PICKUP.lat) * 1e6);
const router: Router = {
  async route(points: LatLng[]) {
    routeCalls.push(points);
    const distanceMeters = metersFor(points[0]!);
    return { distanceMeters, durationSeconds: Math.round(distanceMeters / 7.4), source: "osrm" as const };
  },
};

let sim: Sim;
let rider: Rider;
let other: Rider;
let driver: Driver;
let owner: Admin;

const quoteOf = (body: Json, categoryId = "economy"): Json => (body["quotes"] as Json[]).find((q) => q["categoryId"] === categoryId)!;
async function rootAnswer(categoryIds = ["economy", "comfort"]): Promise<Json> {
  sim.clock.now = ROOT_AT;
  const res = await rider.quote({ pickup: ROOT_PICKUP, dropoff: DROPOFF, stops: [], categoryIds });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const lock = (who: Rider, pickup: LatLng, lockFromQuoteId: string, categoryIds = ["economy", "comfort"]) => who.quote({ pickup, dropoff: DROPOFF, stops: [], categoryIds, lockFromQuoteId });
const row = (quoteId: string) => sim.db.selectFrom("quotes").selectAll().where("quote_id", "=", quoteId).executeTakeFirstOrThrow();
const book = (who: Rider, quote: Json, pickup: LatLng) => who.post("/trips", { quoteId: quote["quoteId"], categoryId: quote["categoryId"], pickup, dropoff: DROPOFF, stops: [], kind: "live", paymentMethod: "cash" });

beforeAll(async () => {
  sim = await Sim.start({ router, now: ROOT_AT });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  owner = await sim.owner();
}, 60_000);
afterAll(async () => {
  await sim.stop();
});

describe("routing cost", () => {
  it("a lock request makes exactly one routing call, as a plain quote of the same pin", async () => {
    const root = await rootAnswer();
    sim.clock.now = new Date(ROOT_AT.getTime() + 120_000);
    const before = routeCalls.length;
    const plain = await rider.quote({ pickup: NORTH_150, dropoff: DROPOFF, stops: [], categoryIds: ["economy", "comfort"] });
    expect(plain.status).toBe(201);
    expect(routeCalls.length - before).toBe(1);
    const locked = await lock(rider, NORTH_150, quoteOf(root)["quoteId"]);
    expect(quoteOf(locked.body)["priceLock"]).toMatchObject({ result: "kept" });
    expect(routeCalls.length - before).toBe(2);
    // The one call is the new pin's route (pickup → drop-off), never the root's.
    expect(routeCalls.at(-1)).toEqual([NORTH_150, DROPOFF]);
  });
});

describe("booking a kept quote", () => {
  it("stores the root's fare and earnings and the NEW pickup; the driver's offer carries the root's money", async () => {
    const root = await rootAnswer();
    const rootRow = await row(quoteOf(root)["quoteId"]);
    sim.clock.now = new Date(ROOT_AT.getTime() + 120_000);
    const locked = await lock(rider, NORTH_150, quoteOf(root)["quoteId"]);
    const kept = quoteOf(locked.body);
    expect(kept["priceLock"]).toMatchObject({ result: "kept", meters: 150, maxMeters: 300 });
    expect(kept["total"]["amountMinor"]).toBe(Number(rootRow.total_minor));
    // 2026-12-14 (pickupLock.circle.booking): a kept quote books at a pin within its circle measured from the ROOT's
    // pickup; a pin beyond it (450 m from the root, 300 m from the kept quote's own pickup) is quote_mismatch.
    const wrongPin = await book(rider, kept, { lat: 59.334047, lng: 18.06 });
    expect(wrongPin.status).toBe(400);
    expect(wrongPin.body).toMatchObject({ reason: "quote_mismatch", details: ["pickupLock:distance"] });
    // A driver online now, near the new pin (a driver silent for 35 s is left out of offers, v0.18.220).
    driver = await sim.driver(1, { lat: 59.3315, lng: 18.061 });
    const booked = await book(rider, kept, NORTH_150);
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const trip = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", booked.body["tripId"]).executeTakeFirstOrThrow();
    expect(trip.fare_minor).toBe(rootRow.total_minor);
    expect(trip.booked_fare_minor).toBe(rootRow.total_minor);
    expect(trip.driver_earnings_minor).toBe(rootRow.driver_earnings_minor);
    expect(trip.pickup).toEqual(NORTH_150);
    expect(trip.fare_lines).toEqual(rootRow.fare_lines);
    // The root itself is not used by the lock; the kept quote is the one booked.
    expect((await row(quoteOf(root)["quoteId"])).used_at).toBeNull();
    expect((await row(kept["quoteId"])).used_at).not.toBeNull();
    await sim.tick();
    expect(await until(async () => (await driver.offerFor(booked.body["tripId"])) !== undefined)).toBe(true);
    const offer = (await driver.offerFor(booked.body["tripId"]))!;
    expect(offer["fare"]).toEqual({ amountMinor: Number(rootRow.total_minor), currency: rootRow.currency });
    expect(offer["driverEarnings"]).toEqual({ amountMinor: Number(rootRow.driver_earnings_minor), currency: rootRow.currency });
    const cancel = await rider.command(booked.body["tripId"], "cancel", { reasonCode: "plans_changed" });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    await driver.post("/driver/availability", { expectedVersion: (await driver.get("/driver/profile")).body["version"], onlineStatus: "offline" });
  });

  it("a kept quote lives only until the ROOT's expiry: booked at that second it is 409 quote_expired", async () => {
    const root = await rootAnswer();
    sim.clock.now = new Date(ROOT_AT.getTime() + 240_000);
    const kept = quoteOf((await lock(rider, NORTH_150, quoteOf(root)["quoteId"])).body);
    expect(kept["priceLock"]).toMatchObject({ result: "kept" });
    expect(kept["expiresAt"]).toBe(quoteOf(root)["expiresAt"]);
    sim.clock.now = new Date(Date.parse(quoteOf(root)["expiresAt"]));
    const late = await book(rider, kept, NORTH_150);
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ reason: "quote_expired" });
    // A fresh quote of the same moment would still have had 60 s (its own 300 s): the lock never extends the root.
    expect(Date.parse(kept["expiresAt"])).toBeLessThan(ROOT_AT.getTime() + 240_000 + 300_000);
  });
});

describe("concurrency", () => {
  it("two lock requests on one root at the same moment: both kept, two quotes, the root unused", async () => {
    const root = await rootAnswer();
    sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
    const [a, b] = await Promise.all([lock(rider, NORTH_150, quoteOf(root)["quoteId"]), lock(rider, { lat: 59.3309, lng: 18.06 }, quoteOf(root)["quoteId"])]);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    for (const res of [a, b]) expect(quoteOf(res.body)["priceLock"]).toMatchObject({ rootQuoteId: quoteOf(root)["quoteId"] });
    expect(quoteOf(a.body)["quoteId"]).not.toBe(quoteOf(b.body)["quoteId"]);
    expect((await row(quoteOf(root)["quoteId"])).used_at).toBeNull();
  });

  it("a lock request waits for a booking of the root in progress, then sees it used: priced as today", async () => {
    const root = await rootAnswer();
    sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked = false;
    // The booking's own lock (POST /trips reads the quote FOR UPDATE and marks it used in its transaction).
    const booking = sim.db.transaction().execute(async (trx) => {
      await trx.selectFrom("quotes").select("quote_id").where("quote_id", "=", quoteOf(root)["quoteId"]).forUpdate().execute();
      locked = true;
      await released;
      await trx.updateTable("quotes").set({ used_at: sim.clock.now }).where("quote_id", "=", quoteOf(root)["quoteId"]).execute();
    });
    await until(() => locked);
    let answered = false;
    const pending = lock(rider, NORTH_150, quoteOf(root)["quoteId"]).then((res) => ((answered = true), res));
    await new Promise((r) => setTimeout(r, 400));
    expect(answered).toBe(false);
    release();
    await booking;
    const res = await pending;
    expect(res.status).toBe(201);
    expect(quoteOf(res.body)).not.toHaveProperty("priceLock");
    expect(quoteOf(res.body)["expiresAt"]).toBe(new Date(sim.clock.now.getTime() + 300_000).toISOString());
  });

  it("a real booking of the root racing a lock request: both answer, and the lock is all-kept or all-fresh", async () => {
    for (let i = 0; i < 5; i++) {
      const root = await rootAnswer();
      sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
      const [booked, locked] = await Promise.all([book(rider, quoteOf(root), ROOT_PICKUP), lock(rider, NORTH_150, quoteOf(root)["quoteId"])]);
      expect(booked.status, JSON.stringify(booked.body)).toBe(201);
      expect(locked.status).toBe(201);
      const q = quoteOf(locked.body);
      if (q["priceLock"] !== undefined) {
        expect(q["total"]).toEqual(quoteOf(root)["total"]);
        expect(q["expiresAt"]).toBe(quoteOf(root)["expiresAt"]);
      } else {
        expect(q["expiresAt"]).toBe(new Date(sim.clock.now.getTime() + 300_000).toISOString());
      }
      const cancel = await rider.command(booked.body["tripId"], "cancel", { reasonCode: "plans_changed" });
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    }
  });
});

describe("property through the API", () => {
  it("kept or lowered: what the rider pays is never above the root's nor above the fresh one", async () => {
    let seed = 222;
    const next = () => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed / 2147483648);
    for (let i = 0; i < 12; i++) {
      const root = await rootAnswer(["economy"]);
      const pin = { lat: 59.33 + (next() - 0.5) * 0.004, lng: 18.06 + (next() - 0.5) * 0.004 };
      sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
      const fresh = quoteOf((await rider.quote({ pickup: pin, dropoff: DROPOFF, stops: [], categoryIds: ["economy"] })).body);
      const rootTotal = fresh["total"]["amountMinor"] + Math.round((next() - 0.5) * 4000);
      await sim.db.updateTable("quotes").set({ total_minor: rootTotal }).where("quote_id", "=", quoteOf(root)["quoteId"]).execute();
      const got = quoteOf((await lock(rider, pin, quoteOf(root)["quoteId"], ["economy"])).body);
      const pays = got["total"]["amountMinor"] - (got["appliedDiscount"]?.["amount"]?.["amountMinor"] ?? 0);
      if (got["priceLock"] !== undefined) {
        expect(pays).toBeLessThanOrEqual(rootTotal);
        expect(pays).toBeLessThanOrEqual(fresh["total"]["amountMinor"]);
        expect(pays).toBe(Math.min(rootTotal, fresh["total"]["amountMinor"]));
      } else {
        expect(got["priceLock"]).toBeUndefined();
        expect(pays).toBe(fresh["total"]["amountMinor"]);
      }
    }
  });

  it("a quote made before migration 0171 (no batch) named as the root: it locks alone, its siblings are not found", async () => {
    const root = await rootAnswer();
    await sim.db.updateTable("quotes").set({ batch_id: null }).where("quote_id", "in", [quoteOf(root)["quoteId"], quoteOf(root, "comfort")["quoteId"]]).execute();
    sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
    const res = await lock(rider, NORTH_150, quoteOf(root)["quoteId"]);
    expect(res.status).toBe(201);
    expect(quoteOf(res.body)["priceLock"]).toMatchObject({ rootQuoteId: quoteOf(root)["quoteId"], result: "kept" });
    expect(quoteOf(res.body, "comfort")).not.toHaveProperty("priceLock");
  });

  it("another rider naming my quote is priced as today (never an error)", async () => {
    const root = await rootAnswer();
    sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
    const res = await lock(other, NORTH_150, quoteOf(root)["quoteId"]);
    expect(res.status).toBe(201);
    expect(quoteOf(res.body)).not.toHaveProperty("priceLock");
    const unknown = await lock(other, NORTH_150, "qte_unknown");
    expect(unknown.status).toBe(201);
    expect(quoteOf(unknown.body)).not.toHaveProperty("priceLock");
  });
});

describe("review 2026-12-13", () => {
  it("a kept quote shows the ROOT's surge exactly (multiplier and until), also after the surge changed", async () => {
    const window = { id: "s-lock", name: "Concert", multiplier: 1.5, startsAt: new Date(ROOT_AT.getTime() - 3_600_000).toISOString(), endsAt: new Date(ROOT_AT.getTime() + 3_600_000).toISOString() };
    sim.clock.now = ROOT_AT;
    await sim.publish(owner, "pricing", "Z001", (d) => ({ ...d, surge: { ...d["surge"], scheduled: [window] } }));
    try {
      const root = await rootAnswer(["economy"]);
      expect(quoteOf(root)["surge"]).toEqual({ multiplier: 1.5, until: window.endsAt });
      // The surge window changes after the root (a later end, a higher multiplier): a kept price does not move.
      sim.clock.now = new Date(ROOT_AT.getTime() + 30_000);
      await sim.publish(owner, "pricing", "Z001", (d) => ({ ...d, surge: { ...d["surge"], scheduled: [{ ...window, multiplier: 1.8, endsAt: new Date(ROOT_AT.getTime() + 7_200_000).toISOString() }] } }));
      sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
      const kept = quoteOf((await lock(rider, NORTH_150, quoteOf(root)["quoteId"], ["economy"])).body);
      expect(kept["priceLock"]).toMatchObject({ result: "kept" });
      expect(kept["surge"]).toEqual(quoteOf(root)["surge"]);
      expect(kept["surgeMultiplier"]).toBe(quoteOf(root)["surgeMultiplier"]);
      expect(kept["fareLines"]).toEqual(quoteOf(root)["fareLines"]);
    } finally {
      await sim.publish(owner, "pricing", "Z001", (d) => ({ ...d, surge: { ...d["surge"], scheduled: [] } }));
    }
  });

  it("extras: server-added keys (airport at pickup and drop-off) never make equal requests differ; a rider extra the root lacked breaks the lock", async () => {
    // An airport zone around the drop-off AND around both pickups: the root's stored price_extras carry
    // pickupInAirportZone and dropoffInAirportZone (server keys), the raw lock request carries neither.
    const box = (s: number, w: number, n: number, e: number) => ({ south: s, west: w, north: n, east: e, polygon: JSON.stringify([[s, w], [n, w], [n, e], [s, e]]) });
    const zone = (id: string, b: ReturnType<typeof box>) => ({ zone_id: id, name: id, country: "SE", currency: "SEK", time_zone: "Europe/Stockholm", kind: "airport", center_lat: (b.south + b.north) / 2, center_lng: (b.west + b.east) / 2, open: true, names: JSON.stringify({ sv: id, fr: id, en: id }), ...b });
    await sim.db.insertInto("zones").values([zone("ZAPD", box(59.349, 18.079, 59.351, 18.081)), zone("ZAPP", box(59.3295, 18.059, 59.3316, 18.061))] as never).execute();
    try {
      const root = await rootAnswer(["economy"]);
      const rootRow = await row(quoteOf(root)["quoteId"]);
      expect(rootRow.price_extras).toMatchObject({ pickupInAirportZone: true, dropoffInAirportZone: true });
      sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
      const same = quoteOf((await lock(rider, NORTH_150, quoteOf(root)["quoteId"], ["economy"])).body);
      expect(same["priceLock"]).toMatchObject({ result: "kept" });
      // A rider extra the root did not have (a fixed route): not the same ride, priced as today.
      await sim.publish(owner, "pricing", "Z001", (d) => ({ ...d, fixedRoutes: [{ id: "R-lock", from: "A", to: "B", categoryId: "economy", price: { amountMinor: 39900, currency: "SEK" } }] }));
      const withRoute = await rider.quote({ pickup: NORTH_150, dropoff: DROPOFF, stops: [], categoryIds: ["economy"], fixedRouteId: "R-lock", lockFromQuoteId: quoteOf(root)["quoteId"] });
      expect(withRoute.status, JSON.stringify(withRoute.body)).toBe(201);
      expect(quoteOf(withRoute.body)).not.toHaveProperty("priceLock");
      // And the other way: a root WITH the fixed route, a lock request without it.
      const routed = await rider.quote({ pickup: ROOT_PICKUP, dropoff: DROPOFF, stops: [], categoryIds: ["economy"], fixedRouteId: "R-lock" });
      expect(routed.status).toBe(201);
      const without = await lock(rider, NORTH_150, quoteOf(routed.body)["quoteId"], ["economy"]);
      expect(quoteOf(without.body)).not.toHaveProperty("priceLock");
      const withSame = await rider.quote({ pickup: NORTH_150, dropoff: DROPOFF, stops: [], categoryIds: ["economy"], fixedRouteId: "R-lock", lockFromQuoteId: quoteOf(routed.body)["quoteId"] });
      expect(quoteOf(withSame.body)["priceLock"]).toMatchObject({ rootQuoteId: quoteOf(routed.body)["quoteId"] });
    } finally {
      await sim.publish(owner, "pricing", "Z001", (d) => ({ ...d, fixedRoutes: [] }));
      await sim.db.updateTable("zones").set({ south: 0, north: 0.0001, west: 0, east: 0.0001, polygon: JSON.stringify([[0, 0], [0.0001, 0], [0.0001, 0.0001], [0, 0.0001]]) } as never).where("zone_id", "in", ["ZAPD", "ZAPP"]).execute();
    }
  });

  it("another rider's quote id reveals nothing: the same answer as an unknown id, and no lock is taken on their rows", async () => {
    const root = await rootAnswer(["economy"]);
    sim.clock.now = new Date(ROOT_AT.getTime() + 60_000);
    const strip = (body: Json) => JSON.stringify(body, (key, value) => (key === "quoteId" || key === "requestId" ? undefined : value));
    const foreign = await lock(other, NORTH_150, quoteOf(root)["quoteId"], ["economy"]);
    const unknown = await lock(other, NORTH_150, "qte_00000000000000000000000000", ["economy"]);
    expect(foreign.status).toBe(201);
    expect(strip(foreign.body)).toBe(strip(unknown.body));
    // Not even a share lock on the owner's rows: the owner's booking is never made to wait by another rider.
    await sim.db.transaction().execute(async (trx) => {
      await trx.selectFrom("quotes").select("quote_id").where("quote_id", "=", quoteOf(root)["quoteId"]).forUpdate().execute();
      const started = Date.now();
      const res = await lock(other, NORTH_150, quoteOf(root)["quoteId"], ["economy"]);
      expect(res.status).toBe(201);
      expect(Date.now() - started).toBeLessThan(2000);
    });
  });
});
