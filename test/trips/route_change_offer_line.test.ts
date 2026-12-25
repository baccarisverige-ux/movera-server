import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { seedDriver } from "../../src/drivers/service.js";
import { decodePolyline } from "../../src/maps/polyline.js";
import { haversineKm, type LatLng } from "../../src/maps/routing.js";
import { FAR, roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call, NORRMALM, signIn, SODERMALM } from "../support/world.js";

/**
 * contract.json#offerRouteLine, #onTrip.routeChange.whileSearching: the rider changes the destination while the ride is
 * searched. The new offer carries the new destination, price, distance and time, and the road to it: the line the route
 * price's one Google call already gave. No further call.
 */
type Place = { address: string; lat: number; lng: number };
const NEW_DROPOFF: Place = { address: "New destination", lat: SODERMALM.lat - 0.02, lng: SODERMALM.lng + 0.03 };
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
  // A real road: more than two points.
  w.google.bend = true;
});

const row = (tripId: string) => w.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const offers = async () => (await call(w.app, "GET", "/driver/offers", w.driver.headers)).json().items as Array<{ tripId: string; offerId: string; tripMeters: number; routePolyline?: string }>;
async function book(): Promise<string> {
  const quote = (await call(w.app, "POST", "/quotes", w.rider(), { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
  const res = await call(w.app, "POST", "/trips", w.rider(), { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" });
  expect(res.statusCode, res.body).toBe(201);
  await w.worker.runDue();
  return res.json().tripId as string;
}
async function changeTo(tripId: string, dropoff: Place) {
  const version = (await row(tripId)).version;
  const quote = await call(w.app, "POST", `/trips/${tripId}/route-quote`, w.rider(), { expectedVersion: version, dropoff, stops: [] });
  expect(quote.statusCode, quote.body).toBe(201);
  const patched = await call(w.app, "PATCH", `/trips/${tripId}`, w.rider(), { expectedVersion: version, routeQuoteId: quote.json().routeQuoteId });
  expect(patched.statusCode, patched.body).toBe(200);
  return quote.json() as { routeQuoteId: string; total: unknown };
}

async function secondDriver(): Promise<Record<string, string>> {
  const made = await w.database.db.transaction().execute((trx) =>
    seedDriver(trx, { phone: TEST_PHONES[2]!, firstName: "Second", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "RL0172", categoryIds: ["economy"], zoneIds: ["Z001"] }, w.clock.now),
  );
  const { headers } = await signIn(w.app, TEST_PHONES[2]!, "driver");
  await w.database.db.updateTable("drivers").set({ online_status: "online", last_free_at: w.clock.now }).where("driver_id", "=", made.driverId).execute();
  const res = await call(w.app, "POST", "/driver/location", headers, { fixes: [{ ...FAR, accuracy: 5, measuredAt: w.clock.now.toISOString() }] });
  expect(res.statusCode, res.body).toBe(200);
  return headers;
}

async function board(tripId: string) {
  for (const path of ["head-to-pickup", "arrive", "board"]) {
    if (path === "arrive") await w.moveTo(NORRMALM);
    const res = await w.step(tripId, path, (await row(tripId)).version);
    expect(res.statusCode, res.body).toBe(200);
  }
}

async function driverSaysYes(tripId: string) {
  const now = await row(tripId);
  const change = now.route_change as { changeId: string; status: string };
  if (change.status === "accepted") return;
  const res = await call(w.app, "POST", `/trips/${tripId}/route-change/accept`, w.driver.headers, { expectedVersion: now.version, changeId: change.changeId });
  expect(res.statusCode, res.body).toBe(200);
}

describe("the offer's road after a changed destination", () => {
  it("the next offer has the new destination, price, distance and time, and the road to the new destination", async () => {
    const tripId = await book();
    const [first] = await offers();
    expect(first!["routePolyline"], "setup: the first offer has a road").toEqual(expect.any(String));
    const calls = w.google.calls;
    const quote = await changeTo(tripId, NEW_DROPOFF);
    await w.worker.runDue();
    const [next] = await offers();
    expect(next, "a new offer").toBeDefined();
    expect(next!["offerId"]).not.toBe(first!["offerId"]);
    const trip = await row(tripId);
    expect(next).toMatchObject({ dropoff: { lat: NEW_DROPOFF.lat, lng: NEW_DROPOFF.lng }, fare: quote["total"], tripMeters: trip.distance_meters, tripSeconds: trip.duration_seconds });
    expect(next!["tripMeters"]).not.toBe(first!["tripMeters"]);
    expect(w.google.calls - calls, "one call: the route price's").toBe(1);
    const line = decodePolyline((next!["routePolyline"] as string | undefined) ?? "");
    expect(line.length, "points of the road on the new offer").toBeGreaterThan(2);
    expect(meters(line[0]!, NORRMALM)).toBeLessThan(5);
    expect(meters(line[line.length - 1]!, NEW_DROPOFF)).toBeLessThan(5);
  });

  it("a change the driver accepted before pickup: when he gives the ride back, the next offer has the new road", async () => {
    const { tripId } = await w.accepted();
    await changeTo(tripId, NEW_DROPOFF);
    await driverSaysYes(tripId);
    const line = decodePolyline((await row(tripId)).route_polyline ?? "");
    expect(line.length, "points of the road on the ride").toBeGreaterThan(2);
    expect(meters(line[line.length - 1]!, NEW_DROPOFF)).toBeLessThan(5);
    const other = await secondDriver();
    const back = await call(w.app, "POST", `/trips/${tripId}/cancel`, w.driver.headers, { expectedVersion: (await row(tripId)).version, reasonCode: "other_before_start" });
    expect(back.statusCode, back.body).toBe(200);
    await w.worker.runDue();
    const [offer] = (await call(w.app, "GET", "/driver/offers", other)).json().items;
    expect(offer, "the other driver's offer").toMatchObject({ tripId, dropoff: { lat: NEW_DROPOFF.lat, lng: NEW_DROPOFF.lng } });
    expect(decodePolyline(offer.routePolyline ?? "")).toEqual(line);
  });

  it("a change made on board keeps no line: the car is on its way, the next road is asked from the car", async () => {
    const { tripId } = await w.accepted();
    await board(tripId);
    await changeTo(tripId, NEW_DROPOFF);
    await driverSaysYes(tripId);
    expect((await row(tripId)).boarded_at, "setup: on board").not.toBeNull();
    expect((await row(tripId)).route_polyline).toBeNull();
  });

  it("a change accepted before pickup: on board the way to the new destination is the kept road, with no new Google call", async () => {
    // The stub's bent road is longer than the metres it answers, so the car would count as late; here the road is as long as it says.
    w.google.bend = false;
    const { tripId } = await w.accepted();
    await changeTo(tripId, NEW_DROPOFF);
    await driverSaysYes(tripId);
    await w.advance(30);
    await board(tripId);
    const calls = w.google.calls;
    await w.advance(30);
    const trip = await row(tripId);
    expect(trip.eta_route, "the road he follows").toMatchObject({ target: "dropoff", polyline: trip.route_polyline });
    expect(w.google.calls).toBe(calls);
  });
});
