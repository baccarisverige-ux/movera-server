import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import type { LatLng, Router } from "../../src/maps/routing.js";
import { Sim, type Json, type Rider } from "./harness.js";

/**
 * v0.18.222 amended 2026-12-14 (contract.json#pickupLock.circle, PICKUP-CIRCLE-300): every quote carries its circle
 * (Quote.pickupLockMeters, default 300); POST /trips books the SAME quote at a pin moved within it at the quote's money
 * (never more, no routing call) with the final pin as the trip's pickup; beyond it, or with the radius 0, the booking is
 * quote_mismatch with a pickupLock detail, so the app re-prices.
 */

const AT = new Date("2026-12-14T10:00:00Z");
const PICKUP = { lat: 59.33, lng: 18.06 };
const DROPOFF = { lat: 59.35, lng: 18.08 };
/** 100 m and 400 m north of the quoted pickup (1 m = 1 / 111195 degrees of latitude). */
const NORTH_100 = { lat: 59.3308993, lng: 18.06, address: "Pin 100 m" };
const NORTH_400 = { lat: 59.3335973, lng: 18.06, address: "Pin 400 m" };

let routeCalls = 0;
const router: Router = {
  async route(points: LatLng[]) {
    routeCalls += 1;
    const distanceMeters = 8000 + Math.round((points[0]!.lat - PICKUP.lat) * 1e6);
    return { distanceMeters, durationSeconds: Math.round(distanceMeters / 7.4), source: "osrm" as const };
  },
};

let sim: Sim;
let rider: Rider;
const quoteAt = async (who: Rider): Promise<Json> => {
  const res = await who.quote({ pickup: PICKUP, dropoff: DROPOFF, stops: [], categoryIds: ["economy"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body["quotes"] as Json[])[0]!;
};
const book = (who: Rider, quote: Json, pickup: LatLng & { address?: string }) => who.post("/trips", { quoteId: quote["quoteId"], categoryId: quote["categoryId"], pickup, dropoff: DROPOFF, stops: [], kind: "live", paymentMethod: "cash" });

beforeAll(async () => {
  sim = await Sim.start({ router, now: AT });
}, 60_000);
afterAll(async () => {
  await sim.stop();
});

describe("Set pickup circle at booking", () => {
  it("every quote carries its circle: 300 m by default", async () => {
    sim.clock.now = AT;
    rider = await sim.rider(0);
    const quote = await quoteAt(rider);
    expect(quote["pickupLockMeters"]).toBe(300);
    const row = await sim.db.selectFrom("quotes").select("pickup_lock_meters").where("quote_id", "=", quote["quoteId"]).executeTakeFirstOrThrow();
    expect(row.pickup_lock_meters).toBe(300);
  });

  it("a pin moved 100 m books the SAME quote at its price, with the final pin as the trip's pickup, no routing call", async () => {
    sim.clock.now = AT;
    const quote = await quoteAt(rider);
    const before = routeCalls;
    const booked = await book(rider, quote, NORTH_100);
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(routeCalls).toBe(before);
    const trip = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", booked.body["tripId"]).executeTakeFirstOrThrow();
    expect(Number(trip.fare_minor)).toBe(quote["total"]["amountMinor"]);
    expect(trip.quote_id).toBe(quote["quoteId"]);
    expect(trip.pickup).toMatchObject({ lat: NORTH_100.lat, lng: NORTH_100.lng, address: "Pin 100 m" });
  });

  it("a pin moved 400 m is quote_mismatch with pickupLock:distance; nothing booked", async () => {
    sim.clock.now = AT;
    const other = await sim.rider(1);
    const quote = await quoteAt(other);
    const res = await book(other, quote, NORTH_400);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ reason: "quote_mismatch", details: ["pickupLock:distance"] });
    const row = await sim.db.selectFrom("quotes").select("used_at").where("quote_id", "=", quote["quoteId"]).executeTakeFirstOrThrow();
    expect(row.used_at).toBeNull();
  });

  it("radius 0 = off: no circle on the quote and a moved pin is quote_mismatch with pickupLock:off", async () => {
    sim.clock.now = AT;
    const other = await sim.rider(2);
    const probe = await quoteAt(other);
    const scope = (await sim.db.selectFrom("quotes").select("pricing_scope").where("quote_id", "=", probe["quoteId"]).executeTakeFirstOrThrow()).pricing_scope ?? "Z001";
    const owner = await sim.owner();
    await sim.publish(owner, "pricing", scope.startsWith("standard-") ? scope.slice(9) : scope, (d) => ({ ...d, pickupLock: { meters: 0 } }));
    forgetLiveDocuments();
    const quote = await quoteAt(other);
    expect(quote["pickupLockMeters"]).toBeUndefined();
    const res = await book(other, quote, NORTH_100);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ reason: "quote_mismatch", details: ["pickupLock:off"] });
  });
});
