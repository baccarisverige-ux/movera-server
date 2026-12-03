import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { tripLeg, tripLegVersion } from "../../src/trips/projection.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld } from "../support/world.js";

// route-eta-2026-12-01 (Fable single-source design; owner "fix it COMPLETELY"): ONE leg object on the trip reads of the
// rider, the driver and the admin, the same numbers for all; its version changes with every new stored route.
const LINE = "_p~iF~ps|U_ulLnnqC_mqNvxq`@";
const at = "2026-12-01T10:00:00.000Z";
const route = (target: "pickup" | "dropoff", when = at) => ({ target, polyline: LINE, meters: 1200, seconds: 300, at: when, offSince: null, calls: 1 });

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-01T10:00:00Z") };
let rider: Record<string, string>;
let driver: Record<string, string>;
let driverId: string;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
  driverId = (await database.db.selectFrom("drivers").select("driver_id").where("phone", "=", TEST_PHONES[1]!).executeTakeFirstOrThrow()).driver_id;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired"]).execute();
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
});

async function book(): Promise<string> {
  const quote = (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
  const res = await call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" });
  expect(res.statusCode).toBe(201);
  return res.json().tripId as string;
}

describe("TripProjection.leg (route-eta-2026-12-01)", () => {
  it("the same leg object for rider, driver and admin; a new route raises the version", async () => {
    const tripId = await book();
    await database.db.updateTable("trips").set({ status: "driver_to_pickup", driver_id: driverId, eta_route: JSON.stringify(route("pickup")) as never }).where("trip_id", "=", tripId).execute();
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const reads = [
      (await call(app, "GET", `/trips/${tripId}`, rider)).json(),
      (await call(app, "GET", `/trips/${tripId}`, driver)).json(),
      (await call(app, "GET", `/admin/trips/${tripId}`, admin.headers)).json(),
    ];
    const version = Math.floor(Date.parse(at) / 1000);
    for (const body of reads) expect(typeof body.tripSeconds).toBe("number");
    for (const body of reads) expect(body.leg).toEqual({ legId: `${tripId}:pickup:${version}`, target: "pickup", polyline: LINE, meters: 1200, seconds: 300, source: "google", version, computedAt: at });
    await database.db.updateTable("trips").set({ eta_route: JSON.stringify(route("pickup", "2026-12-01T10:02:00.000Z")) as never }).where("trip_id", "=", tripId).execute();
    const row = await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(tripLeg(row)!.version).toBeGreaterThan(version);
    expect(tripLegVersion(row)).toBe(tripLeg(row)!.version);
  });

  it("no stored route: no leg (never a straight line), version 0", async () => {
    const tripId = await book();
    await database.db.updateTable("trips").set({ status: "driver_to_pickup", driver_id: driverId, eta_route: null }).where("trip_id", "=", tripId).execute();
    expect((await call(app, "GET", `/trips/${tripId}`, rider)).json()).not.toHaveProperty("leg");
    const row = await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(tripLegVersion(row)).toBe(0);
  });

  it("quotes carry pickupEtaSeconds (null with no driver online), never a constant", async () => {
    const quotes = (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes;
    expect(quotes[0]).toHaveProperty("pickupEtaSeconds");
    expect(quotes[0].pickupEtaSeconds).toBeNull();
  });

  it("history planned line: the stored quote route (more than 2 points), never a straight join", async () => {
    const tripId = await book();
    const road = "_p~iF~ps|U_ulLnnqC_mqNvxq`@_seK_seK";
    await database.db.updateTable("trips").set({ status: "completed", driver_id: driverId, route_polyline: road, boarded_at: null, started_at: null }).where("trip_id", "=", tripId).execute();
    const res = await call(app, "GET", `/trips/${tripId}/path`, rider);
    expect(res.statusCode).toBe(200);
    expect(res.json().source).toBe("planned");
    expect(res.json().points.length).toBeGreaterThan(2);
  });
});
