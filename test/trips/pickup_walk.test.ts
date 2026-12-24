import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { GoogleWalker, WalkUnavailable, type Walker } from "../../src/trips/pickupWalk.js";

/**
 * Row 1058 (contract 0.18.257 walkToPickup): GET /trips/{tripId}/pickup-walk?lat=&lng= gives the rider's way to walk to
 * the pickup point (Google Routes, travelMode WALK; no key in the app). Only for the trip's rider, only in the pickup
 * phase, the zone's walkToPickup { on, maxMeters }, at most once per 30 s per trip, never a straight-line guess.
 */
const asked: Array<{ from: Json; to: Json }> = [];
let failing = false;
const fakeWalker: Walker = {
  async walk(from, to) {
    asked.push({ from: from as never, to: to as never });
    if (failing) throw new WalkUnavailable("status_500");
    return { polyline: "_p~iF~ps|U_ulLnnqC", distanceMeters: 230, durationSeconds: 190 };
  },
};

let sim: Sim;
let rider: Rider;
let other: Rider;
let owner: Admin;
let driver: Driver;
let tripId: string;
const nearPickup = { lat: 59.3345, lng: 18.0649 }; // about 210 m north of Sergels torg
const walk = (r: Rider, at: { lat: number; lng: number } = nearPickup, id = tripId) => r.get(`/trips/${id}/pickup-walk?lat=${at.lat}&lng=${at.lng}`);

/** 31 s on the server's clock, without running timers (the trip must stay in its pickup phase). */
const skip30 = () => {
  sim.clock.now = new Date(sim.clock.now.getTime() + 31_000);
};

beforeAll(async () => {
  sim = await Sim.start({ walker: fakeWalker });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  tripId = (await rider.book()).tripId;
});
afterAll(async () => {
  await sim.stop();
});

describe("the way to walk to the pickup point (row 1058)", () => {
  it("while searching: 409 trip_not_live; nothing is asked", async () => {
    const res = await walk(rider);
    expect([res.status, res.body["code"], res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "invalid_transition", "trip_not_live"]);
    expect(asked).toEqual([]);
  });

  it("accepted: 200 PickupWalk { polyline, distanceMeters, durationSeconds }, from the rider's point to the trip's pickup", async () => {
    await sim.tick();
    const offer = await driver.offerFor(tripId);
    expect(offer, "the driver has the offer").toBeDefined();
    expect((await driver.accept(offer!)).status).toBe(200);
    const res = await walk(rider);
    expect([res.status, res.body], JSON.stringify(res.body)).toEqual([200, { polyline: "_p~iF~ps|U_ulLnnqC", distanceMeters: 230, durationSeconds: 190 }]);
    expect(asked).toEqual([{ from: nearPickup, to: { lat: PLACES.sergels.lat, lng: PLACES.sergels.lng } }]);
  });

  it("a second ask within 30 s: 429 walk_too_soon with Retry-After; after 30 s it answers again", async () => {
    const res = await walk(rider);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([429, "walk_too_soon"]);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(asked.length).toBe(1);
    skip30();
    expect((await walk(rider)).status).toBe(200);
  });

  it("another rider: 404 trip_not_found, nothing asked", async () => {
    skip30();
    const before = asked.length;
    const res = await walk(other);
    expect([res.status, res.body["reason"]]).toEqual([404, "trip_not_found"]);
    expect((await other.get(`/trips/${tripId}/pickup-walk`)).status, "without a point too").toBe(404);
    const noPoint = await rider.get(`/trips/${tripId}/pickup-walk?lat=x`);
    expect([noPoint.status, noPoint.body["reason"]], "her own trip without a point").toEqual([400, "invalid_body"]);
    expect(asked.length).toBe(before);
  });

  it("farther than the zone's maxMeters (2,000 by default): 409 walk_too_far, nothing asked", async () => {
    const before = asked.length;
    const res = await walk(rider, PLACES.medborgar);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "walk_too_far"]);
    expect(asked.length).toBe(before);
  });

  it("the provider fails: 503 walk_route_unavailable, never a straight-line guess", async () => {
    skip30();
    failing = true;
    try {
      const res = await walk(rider);
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([503, "walk_route_unavailable"]);
      expect(res.body["polyline"]).toBeUndefined();
    } finally {
      failing = false;
    }
  });

  it("the zone switched off (walkToPickup.on false), or a smaller maxMeters: refused with those reasons", async () => {
    skip30();
    await sim.publish(owner, "rider_app_config", "Z001", (d) => ({ ...d, walkToPickup: { on: true, maxMeters: 100 } }));
    expect((await walk(rider)).body["reason"]).toBe("walk_too_far");
    await sim.publish(owner, "rider_app_config", "Z001", (d) => ({ ...d, walkToPickup: { on: false, maxMeters: 2000 } }));
    const res = await walk(rider);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "walk_to_pickup_off"]);
  });
});

describe("GoogleWalker: Google Routes with travelMode WALK", () => {
  const from = { lat: 59.3345, lng: 18.0649 };
  const to = { lat: 59.3326, lng: 18.0649 };
  it("asks WALK with the key only in its header and reads the route", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ routes: [{ duration: "190s", distanceMeters: 230, polyline: { encodedPolyline: "abc" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const walker = new GoogleWalker("test-key", { fetch: fetchFake });
    expect(await walker.walk(from, to)).toEqual({ polyline: "abc", distanceMeters: 230, durationSeconds: 190 });
    const body = JSON.parse(String(seen[0]!.init.body)) as Json;
    expect(body["travelMode"]).toBe("WALK");
    expect(body["routingPreference"]).toBeUndefined();
    expect((seen[0]!.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
    expect(seen[0]!.url).not.toContain("test-key");
  });
  it("an error status, no route, or the daily budget used: WalkUnavailable (the route answers 503)", async () => {
    const bad = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
    await expect(new GoogleWalker("k", { fetch: bad }).walk(from, to)).rejects.toBeInstanceOf(WalkUnavailable);
    const empty = (async () => new Response(JSON.stringify({ routes: [] }), { status: 200 })) as unknown as typeof fetch;
    await expect(new GoogleWalker("k", { fetch: empty }).walk(from, to)).rejects.toBeInstanceOf(WalkUnavailable);
    let called = false;
    const never = (async () => { called = true; return new Response("{}"); }) as unknown as typeof fetch;
    await expect(new GoogleWalker("k", { fetch: never, daily: { take: async () => false } }).walk(from, to)).rejects.toBeInstanceOf(WalkUnavailable);
    expect(called).toBe(false);
  });
});
