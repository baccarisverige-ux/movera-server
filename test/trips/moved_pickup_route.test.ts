import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodePolyline } from "../../src/maps/polyline.js";
import { MAX_CALLS_PER_TRIP_DEFAULT } from "../../src/maps/liveTraffic.js";
import { haversineKm, type LatLng } from "../../src/maps/routing.js";
import { eastDeg, FAR, roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call, NORRMALM, SODERMALM } from "../support/world.js";

/**
 * contract.json#pickupWaiting.pickupMove: the rider moves the pickup while the driver is on the way, and the driver app
 * asks for its road again. The road, the leg and the arrival time then go to the pickup the trip has now.
 */
const MOVED = { address: "250 m east", lat: NORRMALM.lat, lng: NORRMALM.lng + eastDeg(250) };
const MOVED_BACK = { address: "200 m west", lat: NORRMALM.lat, lng: NORRMALM.lng - eastDeg(200) };
/** 100 m before the booked pickup, on the driver's first road. */
const CLOSE = { lat: NORRMALM.lat + 100 / 111_320, lng: NORRMALM.lng };
const meters = (a: LatLng, b: LatLng) => Math.round(haversineKm(a, b) * 1000);

let w: RoadWorld;
beforeAll(async () => {
  w = await roadWorld();
});
afterAll(async () => {
  await w.close();
});
beforeEach(async () => {
  await w.reset();
  await w.setRoadLines({});
});

type View = { version: number; eta?: { distanceMeters: number; legVersion?: number }; leg?: { polyline: string; version: number; meters: number }; legRoute?: { polyline: string } };
const read = async (tripId: string, side: "rider" | "driver" = "rider") => (await call(w.app, "GET", `/trips/${tripId}`, side === "rider" ? w.rider() : w.driver.headers)).json() as View;
const move = async (tripId: string, pickup: { address: string; lat: number; lng: number }) => {
  const res = await call(w.app, "PATCH", `/trips/${tripId}`, w.rider(), { expectedVersion: (await read(tripId)).version, pickup });
  expect(res.statusCode, res.body).toBe(200);
};
const end = (polyline: string): LatLng => decodePolyline(polyline).at(-1)!;
const roadEnd = (road: Awaited<ReturnType<RoadWorld["nav"]>>): LatLng | null => {
  const last = road.routes[0]!.geometry.coordinates.at(-1);
  return last === undefined ? null : { lat: last[1]!, lng: last[0]! };
};
const counts = (tripId: string) => w.database.db.selectFrom("trips").select(["google_route_calls", "route_reroutes"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();

describe("the pickup is moved while the driver is on the way", () => {
  it("the driver's road goes to the new pickup", async () => {
    const { tripId } = await w.accepted();
    expect(meters(roadEnd(await w.nav(FAR))!, NORRMALM)).toBeLessThan(5);
    await move(tripId, MOVED);
    const road = await w.nav(FAR, MOVED);
    expect(meters(roadEnd(road)!, MOVED)).toBeLessThan(5);
    expect(Math.abs(road.routes[0]!.distance - meters(FAR, MOVED))).toBeLessThan(10);
  });

  it("close to the booked pickup, the next arrival time counts the way to the new one", async () => {
    const { tripId } = await w.accepted();
    await w.moveTo(CLOSE);
    await w.advance(30);
    expect((await read(tripId)).eta!.distanceMeters).toBeLessThan(110);
    await move(tripId, MOVED);
    await w.moveTo(CLOSE);
    await w.advance(30);
    const real = meters(CLOSE, MOVED);
    for (const side of ["rider", "driver"] as const) {
      const view = await read(tripId, side);
      expect(Math.abs(view.eta!.distanceMeters - real), side).toBeLessThan(10);
      expect(meters(end(view.leg!.polyline), MOVED), side).toBeLessThan(5);
      expect(view.eta!.legVersion, side).toBe(view.leg!.version);
    }
  });

  it("a road the driver's app has just asked for is not given again after the move", async () => {
    const { tripId } = await w.accepted();
    await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
    expect((await w.nav(FAR)).source).toBe("google");
    await move(tripId, MOVED);
    expect(meters(roadEnd(await w.nav(FAR, MOVED))!, MOVED)).toBeLessThan(5);
  });

  it("a read right after the move shows no road and no arrival time of the old pickup", async () => {
    const { tripId } = await w.accepted();
    await w.moveTo(CLOSE);
    await w.advance(30);
    await move(tripId, MOVED);
    for (const side of ["rider", "driver"] as const) {
      const view = await read(tripId, side);
      if (view.leg) expect(meters(end(view.leg.polyline), MOVED), side).toBeLessThan(5);
      if (view.legRoute) expect(meters(end(view.legRoute.polyline), MOVED), side).toBeLessThan(5);
      expect(view.eta!.distanceMeters, side).toBeGreaterThan(meters(CLOSE, MOVED) - 10);
    }
  });

  it("one move asks Google for the driver's road and for the line of the ride, once each; neither is counted as a re-route", async () => {
    const { tripId } = await w.accepted();
    const before = await counts(tripId);
    w.google.calls = 0;
    await move(tripId, MOVED);
    await w.nav(FAR, MOVED);
    await w.nav(FAR, MOVED);
    await w.advance(30);
    await w.moveTo(FAR);
    await w.advance(30);
    expect(w.google.calls).toBe(2);
    expect(await counts(tripId)).toEqual({ google_route_calls: before.google_route_calls + 2, route_reroutes: before.route_reroutes });
  });

  it("a second move within 60 seconds: the road goes to the second pickup, and every call is counted", async () => {
    const { tripId } = await w.accepted();
    const before = await counts(tripId);
    for (const to of [MOVED, MOVED_BACK]) {
      await move(tripId, to);
      expect(meters(roadEnd(await w.nav(FAR, to))!, to)).toBeLessThan(5);
      w.wait(5);
    }
    expect((await counts(tripId)).google_route_calls).toBe(before.google_route_calls + 4);
  });

  it("no driver yet: the pickup moves and Google is asked for the line of the ride only; the first road goes to the new pickup", async () => {
    const quote = (await call(w.app, "POST", "/quotes", w.rider(), { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
    const tripId = (await call(w.app, "POST", "/trips", w.rider(), { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" })).json().tripId as string;
    w.google.calls = 0;
    await move(tripId, MOVED);
    expect(w.google.calls).toBe(1);
    await w.worker.runDue();
    const [offer] = (await call(w.app, "GET", "/driver/offers", w.driver.headers)).json().items;
    expect((await call(w.app, "POST", `/offers/${offer.offerId}/accept`, w.driver.headers, { expectedVersion: offer.version })).statusCode).toBe(200);
    await w.worker.runDue();
    expect(meters(end((await read(tripId)).leg!.polyline), MOVED)).toBeLessThan(5);
    expect(w.google.calls).toBe(2);
  });

  it("many moves stay under the trip's limit of Google calls, and never show the road to an old pickup", async () => {
    const { tripId } = await w.accepted();
    // One call is left for the way to the pickup; the rest is kept for the way to the drop-off.
    const limit = MAX_CALLS_PER_TRIP_DEFAULT - Math.floor(MAX_CALLS_PER_TRIP_DEFAULT / 4);
    await w.database.db.updateTable("trips").set({ google_route_calls: limit - 1 } as never).where("trip_id", "=", tripId).execute();
    w.google.calls = 0;
    let first: typeof MOVED | undefined = MOVED;
    for (const to of [MOVED, MOVED_BACK, MOVED, MOVED_BACK]) {
      await move(tripId, to);
      const road = await w.nav(FAR, to);
      const at = roadEnd(road);
      if (at !== null) expect(meters(at, to)).toBeLessThan(5);
      // At the limit: the plain estimate, to the pickup of now.
      expect(Math.abs(road.routes[0]!.distance - meters(FAR, to))).toBeLessThan(meters(FAR, to) * 0.5);
      if (to !== first) expect(road.source).toBe("estimate");
      first = undefined;
      await w.advance(61);
      await w.moveTo(FAR);
    }
    expect(w.google.calls).toBe(1);
    expect((await counts(tripId)).google_route_calls).toBe(limit);
  });

  it("a Google answer for the old pickup that arrives after the move is not kept (arrival time)", async () => {
    const { tripId } = await w.accepted();
    // No road stored yet: the tick asks Google, and the pickup moves while Google answers.
    await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
    w.google.during = async () => {
      w.google.during = undefined;
      await move(tripId, MOVED);
    };
    await w.moveTo(FAR);
    await w.advance(30);
    expect(w.google.during).toBeUndefined();
    const view = await read(tripId);
    if (view.leg) expect(meters(end(view.leg.polyline), MOVED)).toBeLessThan(5);
    await w.moveTo(FAR);
    await w.advance(30);
    expect(meters(end((await read(tripId)).leg!.polyline), MOVED)).toBeLessThan(5);
  });

  it("a Google answer for the old pickup that arrives after the move is not kept (the driver's road)", async () => {
    const { tripId } = await w.accepted();
    await w.database.db.updateTable("trips").set({ eta_route: null }).where("trip_id", "=", tripId).execute();
    w.google.during = async () => {
      w.google.during = undefined;
      await move(tripId, MOVED);
    };
    await w.nav(FAR);
    expect(w.google.during).toBeUndefined();
    const view = await read(tripId);
    if (view.leg) expect(meters(end(view.leg.polyline), MOVED)).toBeLessThan(5);
    expect(meters(roadEnd(await w.nav(FAR, MOVED))!, MOVED)).toBeLessThan(5);
  });
});
