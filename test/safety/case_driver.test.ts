/**
 * Contract 0.18.295 (M16): a case says who drives and in which car, to everyone who may read the case. A safety admin has
 * no drivers.read. Never the phone (reveal-contacts, logged), never another car's plate, never on the stored feed events.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { permissionsOf } from "../../src/admin/permissions.js";
// The ride module first: safety/incidents.ts and safety/rideCheck.ts import each other through trips/ride.ts.
import "../../src/trips/ride.js";
import { appendIncidentEvent } from "../../src/safety/incidents.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

const now = new Date("2026-11-25T09:00:00Z");
const CAR = { vehicleId: "veh_1", make: "Volvo", model: "V60", color: "Black", plate: "ABC123", categoryId: "standard" };
let database: TestDatabase;
let app: FastifyInstance;
let safety: { headers: Record<string, string> };
let other: { headers: Record<string, string> };
let rider: string;
let driver: string;
let n = 0;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, { now });
  safety = await adminSession(app, database.db, "safety", { now, zoneIds: ["Z001"] });
  other = await adminSession(app, database.db, "safety", { now, zoneIds: ["Z003"] });
  rider = await insertRider(database.db);
  driver = await insertDriver(database.db);
  await database.db.updateTable("drivers").set({ first_name: "Sara", last_name: "Lind" }).where("driver_id", "=", driver).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

async function ride(driverId: string | null, vehicle: Record<string, unknown> | null) {
  const id = await insertTrip(database.db, rider, { status: "completed", driverId });
  await database.db.updateTable("trips").set({ driver_summary: vehicle === null ? null : JSON.stringify({ driverId, firstName: "Sara", vehicle }) }).where("trip_id", "=", id).execute();
  return id;
}
async function incident(tripId: string | null, driverId: string | null) {
  const id = `inc_case_${++n}`;
  await database.db.insertInto("incidents").values({ incident_id: id, trip_id: tripId, kind: "sos", severity: "critical", status: "open", raised_by: "rider", zone_id: "Z001", rider_id: rider, driver_id: driverId, opened_at: new Date(now.getTime() + n * 1000), updated_at: now } as never).execute();
  return id;
}
async function read(id: string) {
  const res = await call(app, "GET", `/admin/incidents/${id}`, safety.headers);
  expect(res.statusCode, res.body).toBe(200);
  const list = await call(app, "GET", "/admin/incidents?limit=100", safety.headers);
  expect(list.statusCode, list.body).toBe(200);
  const one = res.json() as Record<string, unknown>;
  // The list says the same as the case.
  expect((list.json().items as Array<Record<string, unknown>>).find((i) => i["incidentId"] === id)!["driver"]).toEqual(one["driver"]);
  return one;
}

describe("Incident.driver", () => {
  it("a safety admin without drivers.read reads the driver's name, car and plate on the case and on the list; no phone", async () => {
    expect(permissionsOf("safety")).not.toContain("drivers.read");
    const id = await incident(await ride(driver, CAR), driver);
    expect((await read(id))["driver"]).toEqual({ name: "Sara Lind", car: "Volvo V60, Black", plate: "ABC123" });
  });

  it("the answer of a case command carries it too", async () => {
    const id = await incident(await ride(driver, CAR), driver);
    const taken = await call(app, "POST", `/admin/incidents/${id}/take`, safety.headers, { expectedVersion: 1 });
    expect(taken.statusCode, taken.body).toBe(200);
    expect(taken.json().driver).toEqual({ name: "Sara Lind", car: "Volvo V60, Black", plate: "ABC123" });
  });

  it("an admin of another zone is still refused, and his list is empty", async () => {
    const id = await incident(await ride(driver, CAR), driver);
    expect((await call(app, "GET", `/admin/incidents/${id}`, other.headers)).statusCode).toBe(403);
    expect((await call(app, "GET", "/admin/incidents", other.headers)).json().items).toEqual([]);
  });

  it("no ride or no driver: no driver on the case", async () => {
    expect(await read(await incident(null, driver))).not.toHaveProperty("driver");
    expect(await read(await incident(await ride(null, null), null))).not.toHaveProperty("driver");
  });

  it("the ride went to another driver: the case keeps its own driver's name and never shows the other's car", async () => {
    const second = await insertDriver(database.db);
    const id = await incident(await ride(second, { ...CAR, plate: "XYZ789" }), driver);
    expect((await read(id))["driver"]).toEqual({ name: "Sara Lind" });
  });

  it("a ride without a kept car: only the name; an erased driver: nothing", async () => {
    expect((await read(await incident(await ride(driver, {}), driver)))["driver"]).toEqual({ name: "Sara Lind" });
    const gone = await insertDriver(database.db);
    await database.db.updateTable("drivers").set({ erased_at: now }).where("driver_id", "=", gone).execute();
    expect(await read(await incident(await ride(gone, CAR), gone))).not.toHaveProperty("driver");
  });

  it("the stored feed events never hold it", async () => {
    const id = await incident(await ride(driver, CAR), driver);
    const row = await database.db.selectFrom("incidents").selectAll().where("incident_id", "=", id).executeTakeFirstOrThrow();
    await database.db.transaction().execute((trx) => appendIncidentEvent(trx, row, "incident_opened", now));
    const events = await database.db.selectFrom("incident_events").selectAll().execute();
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(e.incident).not.toHaveProperty("driver");
  });
});
