import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { seedDriver } from "../../src/drivers/service.js";
import { encodePolyline } from "../../src/maps/polyline.js";
import { haversineKm } from "../../src/maps/routing.js";
import { insertTrip } from "../support/seed.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.226 P1c step 1b (owner 2026-12-16 Q1 "the driver's trip history hides exact addresses", supervisor GO): GET
 * /trips/{tripId}/path for a DRIVER on an ended trip rounds the pickup / drop-off / stop pins to 3 decimals (about 100 m)
 * and cuts the first and last ~150 m of the line (driven trace and stored planned route alike); a line under 300 m is
 * not sent (pins only). The rider's answer is byte-for-byte as before. Fail-before: the driver got the exact pins and the
 * whole line, whose ends ARE the exact pickup and drop-off.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-16T12:00:00Z") };
let driverId = "";
let riderId = "";
let driver: Record<string, string>;
let rider: Record<string, string>;

const PICKUP = { address: "Storgatan 12, 151 72 Södertälje", lat: 59.19555, lng: 17.62551 };
const DROPOFF = { address: "Stationsvägen 3, Södertälje", lat: 59.16411, lng: 17.64821 };
const STOP = { address: "Kungsgatan 7, Södertälje", lat: 59.18077, lng: 17.63211 };
/** A road-like line from the pickup to the drop-off: 41 points (~3.9 km). */
const LINE = Array.from({ length: 41 }, (_, i) => ({ lat: PICKUP.lat + ((DROPOFF.lat - PICKUP.lat) * i) / 40, lng: PICKUP.lng + ((DROPOFF.lng - PICKUP.lng) * i) / 40 + (i % 2 ? 0.0004 : 0) }));

async function endedTrip(set: Record<string, unknown>, fixes: Array<{ lat: number; lng: number }> = []) {
  const id = await insertTrip(database.db, riderId, { status: "completed", driverId });
  const boarded = new Date(clock.now.getTime() - 3600_000);
  await database.db.updateTable("trips").set({ pickup: JSON.stringify(PICKUP), dropoff: JSON.stringify(DROPOFF), stops: JSON.stringify([]), boarded_at: boarded, started_at: boarded, ended_at: new Date(clock.now.getTime() - 60_000), ...set } as never).where("trip_id", "=", id).execute();
  for (let i = 0; i < fixes.length; i++) {
    await database.db.insertInto("trip_locations").values({ trip_id: id, driver_id: driverId, measured_at: new Date(boarded.getTime() + (i + 1) * 30_000), lat: fixes[i]!.lat, lng: fixes[i]!.lng, accuracy: 5, heading: null, speed_mps: null }).execute();
  }
  return id;
}
const path = (id: string, who: Record<string, string>, headers: Record<string, string> = {}) => call(app, "GET", `/trips/${id}/path`, { ...who, ...headers });
const r3 = (v: number) => Math.round(v * 1000) / 1000;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const made = await database.db.transaction().execute((trx) => seedDriver(trx, { phone: TEST_PHONES[1]!, firstName: "Driver P", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "PTH01", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
  driverId = made.driverId;
  driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  riderId = (await call(app, "GET", "/rider/profile", rider)).json().riderId;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

/** The driver's answer is masked: rounded pins and a line whose ends stay at least ~150 m from the true places. */
function masked(body: { pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number }; stops: Array<{ lat: number; lng: number }>; points: Array<{ lat: number; lng: number }> }) {
  expect(body.pickup).toMatchObject({ lat: r3(PICKUP.lat), lng: r3(PICKUP.lng) });
  expect(body.dropoff).toMatchObject({ lat: r3(DROPOFF.lat), lng: r3(DROPOFF.lng) });
  expect(JSON.stringify(body)).not.toContain(String(PICKUP.lat));
  expect(JSON.stringify(body)).not.toContain(String(DROPOFF.lng));
  expect(body.points.length).toBeGreaterThanOrEqual(2);
  expect(haversineKm(body.points[0]!, PICKUP)).toBeGreaterThanOrEqual(0.14);
  expect(haversineKm(body.points[body.points.length - 1]!, DROPOFF)).toBeGreaterThanOrEqual(0.14);
}

describe("P1c 1b GET /trips/{tripId}/path: the driver's map cannot give the address the text hides", () => {
  it("driven line: the rider's answer is unchanged (exact pins, whole line); the driver's is rounded and cut ~150 m at both ends", async () => {
    const id = await endedTrip({}, LINE);
    const forRider = await path(id, rider);
    expect(forRider.statusCode, forRider.body).toBe(200);
    const r = forRider.json();
    expect(r.source).toBe("driven");
    expect(r.pickup).toEqual({ lat: PICKUP.lat, lng: PICKUP.lng });
    expect(r.points[0]).toEqual({ lat: LINE[0]!.lat, lng: LINE[0]!.lng });
    expect(r.points).toHaveLength(LINE.length);
    const d = (await path(id, driver)).json();
    expect(d.source).toBe("driven");
    expect(d.keptUntil).toBe(r.keptUntil);
    masked(d);
  });

  it("stored planned route (no trace): the rider's answer is unchanged; the driver's is rounded and cut", async () => {
    const id = await endedTrip({ route_polyline: encodePolyline(LINE) });
    const r = (await path(id, rider)).json();
    expect(r.source).toBe("planned");
    expect(r.pickup).toEqual({ lat: PICKUP.lat, lng: PICKUP.lng });
    expect(r.points[0]).toEqual({ lat: LINE[0]!.lat, lng: LINE[0]!.lng });
    const d = (await path(id, driver)).json();
    expect(d.source).toBe("planned");
    masked(d);
  });

  it("stops are rounded for the driver, exact for the rider", async () => {
    const id = await endedTrip({ route_polyline: encodePolyline(LINE), stops: JSON.stringify([STOP]) });
    expect((await path(id, rider)).json().stops).toEqual([{ lat: STOP.lat, lng: STOP.lng }]);
    expect((await path(id, driver)).json().stops[0]).toMatchObject({ lat: r3(STOP.lat), lng: r3(STOP.lng) });
  });

  it("a line under 300 m: the driver gets no line (pins only); the rider still gets it", async () => {
    const short = Array.from({ length: 6 }, (_, i) => ({ lat: PICKUP.lat - 0.0004 * i, lng: PICKUP.lng }));
    const id = await endedTrip({ dropoff: JSON.stringify({ ...DROPOFF, lat: short[5]!.lat, lng: short[5]!.lng }) }, short);
    expect((await path(id, rider)).json().points.length).toBeGreaterThanOrEqual(2);
    const d = (await path(id, driver)).json();
    expect(d.points).toEqual([]);
    expect(d.pickup).toMatchObject({ lat: r3(PICKUP.lat), lng: r3(PICKUP.lng) });
  });

  it("an old driver build (x-contract-version before 0.18.194) with no line gets the ROUNDED pins as its line (legacy geometry)", async () => {
    const short = Array.from({ length: 6 }, (_, i) => ({ lat: PICKUP.lat - 0.0004 * i, lng: PICKUP.lng }));
    const id = await endedTrip({ dropoff: JSON.stringify({ ...DROPOFF, lat: short[5]!.lat, lng: short[5]!.lng }) }, short);
    const d = (await path(id, driver, { "x-contract-version": "0.18.150" })).json();
    expect(d.source).toBe("planned");
    expect(d.points[0]).toMatchObject({ lat: r3(PICKUP.lat), lng: r3(PICKUP.lng) });
    expect(JSON.stringify(d)).not.toContain(String(PICKUP.lat));
  });

  it("a trip still running is refused as before (409 trip_not_ended) for both", async () => {
    const id = await insertTrip(database.db, riderId, { status: "in_trip", driverId });
    expect((await path(id, driver)).json()).toMatchObject({ reason: "trip_not_ended" });
    expect((await path(id, rider)).json()).toMatchObject({ reason: "trip_not_ended" });
  });
});
