import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countGoogleCall, readGoogleBudget } from "../../src/maps/googleBudget.js";
import { MAX_CALLS_PER_TRIP_DEFAULT } from "../../src/maps/liveTraffic.js";
import { decodePolyline } from "../../src/maps/polyline.js";
import { haversineKm, type LatLng } from "../../src/maps/routing.js";
import { eastDeg, FAR, roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call, newKey, NORRMALM, SODERMALM } from "../support/world.js";

/**
 * contract.json#pickupWaiting.pickupMove, #riderTripRouteLine: the line of the whole ride (pickup through every stop to
 * the drop-off) starts at the pickup the ride has now. One road reading per move, under the ride's limit and the day's.
 */
type Place = { address: string; lat: number; lng: number };
const MOVED: Place = { address: "250 m east", lat: NORRMALM.lat, lng: NORRMALM.lng + eastDeg(250) };
const STOP: Place = { address: "Stop", lat: (NORRMALM.lat + SODERMALM.lat) / 2, lng: NORRMALM.lng + eastDeg(300) };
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
  await w.database.db.deleteFrom("google_route_calls_daily").execute();
});

const row = (tripId: string) => w.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const line = async (tripId: string): Promise<LatLng[]> => decodePolyline((await row(tripId)).route_polyline ?? "");
const patch = async (tripId: string, body: Record<string, unknown>, key?: string) => call(w.app, "PATCH", `/trips/${tripId}`, w.rider(), body, ...(key ? [key] : []));
const move = async (tripId: string, pickup: Place) => {
  const res = await patch(tripId, { expectedVersion: (await row(tripId)).version, pickup });
  expect(res.statusCode, res.body).toBe(200);
};
async function book(stops: Place[] = []): Promise<string> {
  const quote = (await call(w.app, "POST", "/quotes", w.rider(), { pickup: NORRMALM, dropoff: SODERMALM, stops, categoryIds: ["economy"] })).json().quotes[0];
  const res = await call(w.app, "POST", "/trips", w.rider(), { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops, kind: "live", paymentMethod: "cash" });
  expect(res.statusCode, res.body).toBe(201);
  const tripId = res.json().tripId as string;
  expect(meters((await line(tripId))[0]!, NORRMALM), "setup: the line starts at the booked pickup").toBeLessThan(5);
  w.google.calls = 0;
  w.google.asked = [];
  return tripId;
}

describe("the booked line of a ride whose pickup is moved", () => {
  it("starts at the new pickup and still goes through every stop; one reading; the price and the distance stay", async () => {
    const tripId = await book([STOP]);
    const before = await row(tripId);
    await move(tripId, MOVED);
    const points = await line(tripId);
    expect([MOVED, STOP, SODERMALM].map((p, i) => meters(points[i]!, p) < 5)).toEqual([true, true, true]);
    expect(w.google.calls).toBe(1);
    const after = await row(tripId);
    expect(after).toMatchObject({ fare_minor: before.fare_minor, fare_lines: before.fare_lines, distance_meters: before.distance_meters, duration_seconds: before.duration_seconds, driver_earnings_minor: before.driver_earnings_minor });
    expect(after.google_route_calls).toBe(before.google_route_calls + 1);
    expect(after.route_reroutes).toBe(before.route_reroutes);
    // The rider's own read carries it.
    const read = (await call(w.app, "GET", `/trips/${tripId}`, w.rider())).json() as { routePolyline: string };
    expect(meters(decodePolyline(read.routePolyline)[0]!, MOVED)).toBeLessThan(5);
  });

  it("with a driver on the way: the same, and the driver's own road is asked for as before", async () => {
    const { tripId } = await w.accepted();
    await move(tripId, MOVED);
    expect(meters((await line(tripId))[0]!, MOVED)).toBeLessThan(5);
    const road = await w.nav(FAR, MOVED);
    const [lng, lat] = road.routes[0]!.geometry.coordinates.at(-1)!;
    expect(meters({ lat: lat!, lng: lng! }, MOVED)).toBeLessThan(5);
  });

  it("the road is asked with no lock on the ride", async () => {
    const tripId = await book();
    let free = false;
    w.google.during = async () => {
      await w.database.db.transaction().execute((trx) => trx.selectFrom("trips").select("trip_id").where("trip_id", "=", tripId).forUpdate().noWait().execute());
      free = true;
    };
    await move(tripId, MOVED);
    expect(free).toBe(true);
  });

  it("no road from Google: the pickup moves, the old line stays, and nothing is counted", async () => {
    const tripId = await book();
    const before = await row(tripId);
    w.google.fail = "error";
    await move(tripId, MOVED);
    const after = await row(tripId);
    expect((after.pickup as Place).address).toBe(MOVED.address);
    expect(after.route_polyline).toBe(before.route_polyline);
    expect(after.google_route_calls).toBe(before.google_route_calls);
  });

  it("a move that is refused, sent twice, or to the same place asks for no road", async () => {
    const tripId = await book();
    const version = (await row(tripId)).version;
    const far = { address: "Far", lat: NORRMALM.lat + 0.05, lng: NORRMALM.lng };
    expect((await patch(tripId, { expectedVersion: version, pickup: far })).statusCode).toBe(400);
    expect((await patch(tripId, { expectedVersion: version + 5, pickup: MOVED })).statusCode).toBe(409);
    expect((await call(w.app, "PATCH", "/trips/no_such_trip", w.rider(), { expectedVersion: 1, pickup: MOVED })).statusCode).toBe(404);
    await w.database.db.updateTable("trips").set({ status: "arrived" }).where("trip_id", "=", tripId).execute();
    expect((await patch(tripId, { expectedVersion: version, pickup: MOVED })).statusCode).toBe(409);
    await w.database.db.updateTable("trips").set({ status: "searching" }).where("trip_id", "=", tripId).execute();
    expect(w.google.calls).toBe(0);
    await move(tripId, { ...NORRMALM, address: "The same door" });
    expect(w.google.calls).toBe(0);
    const body = { expectedVersion: (await row(tripId)).version, pickup: MOVED };
    const key = newKey();
    expect((await patch(tripId, body, key)).statusCode).toBe(200);
    expect((await patch(tripId, body, key)).statusCode).toBe(200);
    expect(w.google.calls).toBe(1);
  });

  it("the ride changed while the road was asked: the move is refused, and the line stays", async () => {
    const tripId = await book();
    const before = await row(tripId);
    w.google.during = async () => {
      await w.database.db.updateTable("trips").set({ version: before.version + 1 }).where("trip_id", "=", tripId).execute();
    };
    expect((await patch(tripId, { expectedVersion: before.version, pickup: MOVED })).statusCode).toBe(409);
    expect((await row(tripId)).route_polyline).toBe(before.route_polyline);
  });

  it("the zone's road lines are off, or the day's share is used: no reading, the pickup still moves", async () => {
    const off = await book();
    await w.setRoadLines({ on: false });
    await move(off, MOVED);
    expect(w.google.calls).toBe(0);
    await w.reset();
    await w.setRoadLines({});
    const used = await book();
    const budget = await readGoogleBudget(w.database.db);
    await countGoogleCall(w.database.db, { kind: "road_line", country: "SE" }, w.clock.now);
    await w.database.db.updateTable("google_route_calls_daily").set({ calls: budget.dailyLimit }).where("kind", "=", "road_line").execute();
    await move(used, MOVED);
    expect(w.google.calls).toBe(0);
    expect(((await row(used)).pickup as Place).address).toBe(MOVED.address);
  });
});

describe("many quick moves", () => {
  it("keep calls for the way to the drop-off", async () => {
    const { tripId } = await w.accepted();
    for (let i = 0; i < 20; i++) {
      const to = { address: `Move ${i}`, lat: NORRMALM.lat, lng: NORRMALM.lng + eastDeg((i % 2 === 0 ? 1 : -1) * (80 + i * 8)) };
      await move(tripId, to);
      await w.nav(FAR, to);
      await w.moveTo(FAR);
      w.wait(5);
    }
    const spent = (await row(tripId)).google_route_calls;
    expect(spent).toBeLessThanOrEqual(MAX_CALLS_PER_TRIP_DEFAULT - 5);
    // On board, off the booked line: a new road is still asked for.
    await w.database.db.updateTable("trips").set({ status: "in_trip", eta_route: null, eta: null }).where("trip_id", "=", tripId).execute();
    const away = { lat: NORRMALM.lat, lng: NORRMALM.lng + eastDeg(2_000) };
    w.wait(120);
    await w.moveTo(away);
    w.google.calls = 0;
    const road = await w.nav(away, SODERMALM);
    expect([road.source, w.google.calls]).toEqual(["google", 1]);
  });
});
