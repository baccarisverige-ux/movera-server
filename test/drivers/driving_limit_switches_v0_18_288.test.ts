import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { drivingLimitReached, drivingLimitsOf, driversAtDrivingLimit } from "../../src/drivers/drivingTime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { rideHandlers } from "../../src/trips/ride.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.288 (jobs A 4 and A 5; contract.json#drivingLimits.switches): the server follows DriverAppConfig.drivingLimits.on
 * (false = no limit, the same as 0 hours) and blockOnline (false = warn only: online is not refused, offers go on). The
 * driver of this file drove 65 minutes against a limit of 1 hour.
 */
let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
let driverId: string;
let headers: Record<string, string>;
let rider: Record<string, string>;
const clock = { now: new Date("2026-12-28T12:00:00Z") };
const SPOT = { lat: 59.3335, lng: 18.0655 };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const HOUR = { maxHoursPerDay: 1, restMinutes: 30, resetAfterOfflineHours: 6 };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await database.db.insertInto("config_live").values([
    { doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(sample("dispatch_document")), published_at: clock.now, published_by: null },
    { doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("rider_app_config")), published_at: clock.now, published_by: null },
  ]).execute();
  worker = new TimerWorker(database.db, { handlers: { ...dispatchHandlers, ...rideHandlers }, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  ({ driverId } = await database.db.transaction().execute((trx) =>
    seedDriver(trx, { phone: TEST_PHONES[1]!, firstName: "Driver A", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "RID001", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now)));
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  await call(app, "GET", "/rider/profile", rider);
  headers = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

const book = async () => {
  const quote = (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
  const trip = (await call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" })).json();
  await worker.runDue();
  return trip.tripId as string;
};

async function publish(drivingLimits: Record<string, unknown>) {
  await database.db.deleteFrom("config_live").where("doc", "=", "driver_app_config").execute();
  await database.db.insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify({ ...sample("driver_app_config"), drivingLimits }), published_at: clock.now, published_by: null }).execute();
}
const profile = async () => (await call(app, "GET", "/driver/profile", headers)).json();
const goOnline = async () => call(app, "POST", "/driver/availability", headers, { expectedVersion: (await profile()).version, onlineStatus: "online", location: { ...SPOT, accuracy: 5, measuredAt: clock.now.toISOString() } });

/** Offline since 5 minutes, 65 counted minutes behind him. */
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 60_000);
  await database.db.deleteFrom("offers").execute();
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin", accepted_at: null, boarded_at: null }).execute();
  const tripId = await book();
  await database.db.deleteFrom("offers").execute();
  const end = new Date(clock.now.getTime() - 5 * 60_000);
  const accepted = new Date(end.getTime() - 65 * 60_000);
  await database.db.updateTable("trips").set({ status: "completed", driver_id: driverId, accepted_at: accepted, arrived_at: end, ended_at: end, updated_at: end }).where("trip_id", "=", tripId).execute();
  await database.db.updateTable("drivers").set({ online_status: "offline", went_offline_at: end, driving_since: null }).where("driver_id", "=", driverId).execute();
});

/** Online, with a fresh position: is a new live trip offered to him? */
async function isOffered(): Promise<boolean> {
  await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now }).where("driver_id", "=", driverId).execute();
  clock.now = new Date(clock.now.getTime() + 1000);
  expect((await call(app, "POST", "/driver/location", headers, { fixes: [{ ...SPOT, accuracy: 5, measuredAt: clock.now.toISOString() }] })).statusCode).toBe(200);
  const tripId = await book();
  return (await call(app, "GET", "/driver/offers", headers)).json().items.some((o: { tripId: string }) => o.tripId === tripId);
}
const batched = async () => driversAtDrivingLimit(database.db, [{ driver_id: driverId, zone_ids: ["Z001"], driving_since: null }], clock.now);

describe("v0.18.288 drivingLimits.on and blockOnline on the server", () => {
  it("blockOnline false, limit reached: going online is accepted with the warning state; offers go on", async () => {
    await publish({ ...HOUR, on: true, warnFirstMin: 30, warnLastMin: 10, blockOnline: false });
    const res = await goOnline();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ onlineStatus: "online", drivingTime: { drivenMinutes: 65, maxMinutes: 60, reached: true } });
    expect(res.json().drivingTime.canDriveAt, "no rest he must wait for").toBeUndefined();
    expect(await drivingLimitReached(database.db, driverId, clock.now)).toBe(false);
    expect((await batched()).size).toBe(0);
    expect(await isOffered()).toBe(true);
  });

  it("on false: no limit at all, the same as 0 hours", async () => {
    for (const limits of [{ ...HOUR, on: false, blockOnline: true }, { ...HOUR, maxHoursPerDay: 0 }]) {
      await publish(limits);
      const time = (await profile()).drivingTime;
      expect(time).toMatchObject({ drivenMinutes: 65, maxMinutes: 0, reached: false });
      expect(time.canDriveAt).toBeUndefined();
      expect((await batched()).size).toBe(0);
      const res = await goOnline();
      expect(res.statusCode, res.body).toBe(200);
      await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", driverId).execute();
    }
    await publish({ ...HOUR, on: false });
    expect(await isOffered()).toBe(true);
  });

  it("as before: the switches on, never sent, or of a wrong type: refused at the limit, no offers", async () => {
    for (const extra of [{ on: true, blockOnline: true }, {}, { on: "no", blockOnline: 0 }]) {
      await publish({ ...HOUR, ...extra });
      const time = (await profile()).drivingTime;
      expect(time).toMatchObject({ maxMinutes: 60, reached: true });
      expect(time.canDriveAt).toEqual(expect.any(String));
      const res = await goOnline();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: "conflict", reason: "driving_limit_reached" });
      expect((await batched()).has(driverId)).toBe(true);
      expect(await drivingLimitReached(database.db, driverId, clock.now)).toBe(true);
    }
    expect(await isOffered()).toBe(false);
  });

  it("a document without drivingLimits keeps 12 h, 6 h and the block", () => {
    expect(drivingLimitsOf(null)).toMatchObject({ maxHoursPerDay: 12, resetAfterOfflineHours: 6 });
    expect(drivingLimitsOf({})).toEqual(drivingLimitsOf({ drivingLimits: { on: true, blockOnline: true } }));
  });
});
