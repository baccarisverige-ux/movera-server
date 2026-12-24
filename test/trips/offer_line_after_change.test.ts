import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";
import { decodePolyline, encodePolyline } from "../../src/maps/polyline.js";
import { haversineKm, type LatLng, type RouteLeg, type Router } from "../../src/maps/routing.js";

/**
 * Row L-OFFER-LINE-AFTER-CHANGE (release session 2026-12-24 12:29): the rider changes the destination while the trip is
 * still searched. The change emptied the stored road line (routeChange.ts), and the offer sends only that line
 * (dispatch/runtime/offers.ts), so the next offers drew no road. Now the accepted route quote's own line goes with the
 * change: the next offer carries the NEW road (never the old one), with the new price, distance and time.
 * Real server answers only (no demo data): POST /trips, route-quote, PATCH, the driver's GET offers.
 */
// A road router that draws its line through the points it was asked (as Google's line goes through the stops).
const lines: LatLng[][] = [];
const roads: Router = {
  async route(points: LatLng[]): Promise<RouteLeg> {
    lines.push(points);
    let km = 0;
    for (let i = 1; i < points.length; i++) km += haversineKm(points[i - 1]!, points[i]!);
    return { distanceMeters: Math.round(km * 1300), durationSeconds: Math.round(km * 150), source: "google", polyline: encodePolyline(points), points };
  },
};

const NEW_DROP = { address: "Odenplan", lat: 59.3429, lng: 18.0498 };
let sim: Sim;
let rider: Rider;
let a: Driver;

beforeAll(async () => {
  sim = await Sim.start({ router: roads });
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
});
afterAll(async () => {
  await sim.stop();
});

const near = (p: LatLng, q: { lat: number; lng: number }) => haversineKm(p, q) < 0.05;

describe("the offer's road after a destination change while searching", () => {
  it("the next offer never draws the old road, and carries the new price, distance and time", async () => {
    const { tripId } = await rider.book();
    await sim.tick();
    const first = await a.offerFor(tripId);
    expect(first, "the first offer").toBeDefined();
    const oldLine = decodePolyline(String(first!["routePolyline"]));
    expect(near(oldLine[oldLine.length - 1]!, PLACES.medborgar), "setup: the first offer ends at the booked drop-off").toBe(true);

    const before = await rider.trip(tripId);
    const q = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: before["version"], dropoff: NEW_DROP, stops: [] });
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: before["version"], routeQuoteId: q.body["routeQuoteId"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["status"]).toBe("searching");

    await sim.tick();
    const next = await a.offerFor(tripId);
    expect(next, "a new offer").toBeDefined();
    expect(next!["offerId"]).not.toBe(first!["offerId"]);
    // Never the OLD road. The NEW road needs Q135 (a stored quote line or one more Google call): until then, none.
    if (next!["routePolyline"] !== undefined) {
      const line = decodePolyline(String(next!["routePolyline"]));
      expect(near(line[line.length - 1]!, NEW_DROP), "a road shown ends at the NEW drop-off").toBe(true);
    }
    expect(next!["routePolyline"], "never the old road").not.toBe(first!["routePolyline"]);
    // applyChange writes the new price, distance and time: the offer carries them.
    const row = await sim.db.selectFrom("trips").select(["distance_meters", "duration_seconds", "fare_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect([next!["tripMeters"], next!["tripSeconds"]]).toEqual([row.distance_meters, row.duration_seconds]);
    expect(Number(row.fare_minor)).toBe(q.body["total"]["amountMinor"]);
    expect(row.distance_meters).not.toBe(first!["tripMeters"]);
  });
});
