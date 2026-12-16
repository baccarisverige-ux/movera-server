import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { receiptOf } from "../../src/trips/finish.js";
import { DRIVER_HISTORY_STATUSES } from "../../src/trips/ride/history.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * Step 2E (orchestrator ruling after the owner's "hide exact addresses in the driver's trip history"): GET /driver/trips
 * and GET /driver/trips/{id}/receipt show an ENDED trip's places masked (street without house number, town; lat/lng at
 * 3 decimals; nothing else). GET /trips/{id} stays exact for the driver; the rider's and the admin's views stay exact.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let near: Driver;
let admin: Admin;
let tripId = "";
const PICKUP = { address: "Storgatan 12, 151 72 Södertälje, Sverige", lat: 59.195678, lng: 17.625444, airportPointId: "X1", airportLabel: "Gate" };
const DROPOFF = { address: "12 bis Rue de Rivoli, 75001 Paris, France", lat: 48.855512, lng: 2.360021 };
const STOP = { address: "Arlanda Terminal 5, Sigtuna kommun", lat: 59.649761, lng: 17.923802 };
const MASKED = {
  pickup: { address: "Storgatan, Södertälje", lat: 59.196, lng: 17.625 },
  dropoff: { address: "Rue de Rivoli, Paris", lat: 48.856, lng: 2.36 },
  stop: { address: "Arlanda Terminal", lat: 59.65, lng: 17.924 },
};

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  near = await sim.driver(1, PLACES.nearSergels);
  admin = await sim.owner();
  ({ tripId } = await rider.book());
  await sim.tick();
  const offer = await near.offerFor(tripId);
  expect((await near.accept(offer!)).status).toBe(200);
  for (const path of ["head-to-pickup", "arrive", "board", "start"]) {
    if (path === "arrive") await near.moveTo(PLACES.sergels);
    expect((await near.command(tripId, path)).status, path).toBe(200);
  }
  await sim.advance(60);
  await near.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await near.moveTo(PLACES.medborgar);
  expect((await near.command(tripId, "complete")).status).toBe(200);
  // The places of a real geocoder (with numbers, postcodes, regions, countries), and a route change that kept places.
  await sim.db.updateTable("trips").set({
    pickup: JSON.stringify(PICKUP), dropoff: JSON.stringify(DROPOFF), stops: JSON.stringify([STOP]),
    route_change: JSON.stringify({ changeId: "rch_1", status: "accepted", pickup: PICKUP, dropoff: DROPOFF, stops: [STOP], askedAt: sim.clock.now.toISOString() }),
  } as never).where("trip_id", "=", tripId).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("2E: the driver's ended-trip places are masked", () => {
  it("GET /driver/trips: pickup, dropoff, stops and routeChange places masked", async () => {
    const res = await near.get("/driver/trips?limit=5");
    expect(res.status).toBe(200);
    const item = (res.body["items"] as Json[]).find((t) => t["tripId"] === tripId)!;
    expect(item["pickup"]).toEqual(MASKED.pickup);
    expect(item["dropoff"]).toEqual(MASKED.dropoff);
    expect(item["stops"]).toEqual([MASKED.stop]);
    expect(item["routeChange"]).toMatchObject({ pickup: MASKED.pickup, dropoff: MASKED.dropoff, stops: [MASKED.stop] });
    expect(JSON.stringify(item)).not.toMatch(/Storgatan 12|151 72|75001|Terminal 5|59\.195678|airportPointId/);
  });

  it("GET /driver/trips/{id}/receipt: places masked", async () => {
    const r = (await near.get(`/driver/trips/${tripId}/receipt`)).body;
    expect(r["pickup"]).toEqual(MASKED.pickup);
    expect(r["dropoff"]).toEqual(MASKED.dropoff);
    expect(r["stops"]).toEqual([MASKED.stop]);
  });

  it("unchanged: GET /trips/{id} for the driver, the rider's and the admin's receipts and trip", async () => {
    expect((await near.trip(tripId))["pickup"]).toEqual(PICKUP);
    expect((await near.trip(tripId))["stops"]).toEqual([STOP]);
    const mine = (await rider.get(`/trips/${tripId}/receipt`)).body;
    expect(mine["pickup"]).toEqual(PICKUP);
    expect(mine["stops"]).toEqual([STOP]);
    expect((await rider.trip(tripId))["dropoff"]).toEqual(DROPOFF);
    const adminReceipt = await admin.get(`/admin/trips/${tripId}/receipt`);
    expect(adminReceipt.status, JSON.stringify(adminReceipt.body)).toBe(200);
    expect(adminReceipt.body["pickup"]).toEqual(PICKUP);
  });

  it("receiptOf: the admin's (also used by the admin's resend) and the rider's stay exact; a not-ended trip never reaches the mask", async () => {
    const row = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    for (const viewer of ["admin", "rider"] as const) {
      const r = await receiptOf(sim.db, row, viewer);
      expect(r.pickup, viewer).toEqual(PICKUP);
      expect(r.stops, viewer).toEqual([STOP]);
    }
    expect((await receiptOf(sim.db, row, "driver")).pickup).toEqual(MASKED.pickup);
    for (const status of ["in_progress", "arrived", "accepted"]) {
      expect(DRIVER_HISTORY_STATUSES as readonly string[]).not.toContain(status);
      const live = await receiptOf(sim.db, { ...row, status } as typeof row, "driver");
      expect(live.pickup, status).toEqual(PICKUP);
      expect(live.dropoff, status).toEqual(DROPOFF);
    }
    const resend = await admin.post(`/admin/trips/${tripId}/receipt/resend`, { reason: "Rider asked" });
    expect(resend.status, JSON.stringify(resend.body)).toBe(200);
  });
});
