import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { seedDriver } from "../../src/drivers/service.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.175 (contract.json#pinPerZone; owner 2026-11-28 "PIN per zone - Fix now" and "Rider also can chose pin
 * from his account"; Rules plan/PLAN-0.18.175-pin-per-zone.md §6 / A6):
 * - GET /rider/config features.pin = the zone's live DriverAppConfig.pickupPin.required (own, else the country Standard's,
 *   else false), never the rider document's stale features.pin;
 * - Rider.safety { pinAlways } on GET / PATCH /rider/profile (audited);
 * - POST /trips: pinRequired = zone OR rider, TripProjection.pinSource zone | rider | both (not for the driver).
 */

type Doc = Record<string, unknown>;
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-28T10:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Doc;
let rider: Record<string, string>;
const driver = { id: "", headers: {} as Record<string, string> };
const NEW_APP = { "x-contract-version": "0.18.175" };

async function publish(doc: "rider_app_config" | "driver_app_config", zoneId: string, document: Doc) {
  const current = await database.db.selectFrom("config_live").select("version").where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  const version = (current?.version ?? 0) + 1;
  await database.db.deleteFrom("config_live").where("doc", "=", doc).where("zone_id", "=", zoneId).execute();
  await database.db.insertInto("config_live").values({ doc, zone_id: zoneId, version, document: JSON.stringify({ ...document, version }), published_at: clock.now, published_by: null }).execute();
}
const unpublish = (doc: string, zoneId: string) => database.db.deleteFrom("config_live").where("doc", "=", doc as never).where("zone_id", "=", zoneId).execute();
const driverDoc = (required: boolean) => ({ ...sample("driver_app_config"), pickupPin: { required, maxAttempts: 5, lockMinutes: 5 } });
/** A rider document whose own features.pin says the opposite of what the zone decides (stale, must be ignored). */
const staleRiderDoc = (pin: boolean) => {
  const doc = sample("rider_app_config");
  return { ...doc, features: { ...((doc["features"] as Doc) ?? {}), pin } };
};
const featuresPin = async (zoneId: string) => {
  const res = await call(app, "GET", `/rider/config?zoneId=${zoneId}`, rider);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json().features as Doc)["pin"];
};
const profile = async () => (await call(app, "GET", "/rider/profile", rider)).json() as Doc;
const setPinAlways = async (pinAlways: unknown) => call(app, "PATCH", "/rider/profile", rider, { expectedVersion: (await profile())["version"], safety: { pinAlways } });

const endOpenTrips = () => database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "cancelled_by_driver", "no_show", "expired"]).execute();
/** One live booking (the rider's earlier open trip, if any, is ended first: one live ride per rider). */
async function book(): Promise<Doc> {
  await endOpenTrips();
  const quote = (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
  const res = await call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as Doc;
}
/** The trip given to the driver and arrived (the dispatch is not under test). */
async function arrived(tripId: string): Promise<number> {
  const row = await database.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  await database.db.updateTable("offers").set({ status: "withdrawn" }).where("trip_id", "=", tripId).execute();
  await database.db.updateTable("trips").set({ status: "arrived", driver_id: driver.id, accepted_at: clock.now, arrived_at: clock.now, version: row.version + 1 } as never).where("trip_id", "=", tripId).execute();
  return row.version + 1;
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await database.db
    .insertInto("zones")
    .values({ zone_id: "ZUP", name: "Uppsala", country: "SE", currency: "SEK", time_zone: "Europe/Stockholm", kind: "operating", center_lat: 59.86, center_lng: 17.64, open: true, south: 59.8, west: 17.5, north: 59.9, east: 17.8, names: JSON.stringify({ sv: "Uppsala", fr: "Uppsala", en: "Uppsala" }), polygon: JSON.stringify([[59.8, 17.5], [59.9, 17.5], [59.9, 17.8], [59.8, 17.8]]) } as never)
    .onConflict((c) => c.column("zone_id").doNothing())
    .execute();
  const made = await database.db.transaction().execute((trx) =>
    seedDriver(trx, { phone: TEST_PHONES[1]!, firstName: "Driver P", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "PZ175", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
  );
  driver.id = made.driverId;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  await endOpenTrips();
  await database.db.deleteFrom("timers").execute();
  await database.db.updateTable("riders").set({ pin_always: false }).execute();
  // Both SE zones read the SE Standard rider document (features.pin stale TRUE) unless a test gives one its own.
  for (const zone of ["Z001", "ZUP", "standard-SE"]) {
    await unpublish("rider_app_config", zone);
    await unpublish("driver_app_config", zone);
  }
  await publish("rider_app_config", "standard-SE", staleRiderDoc(true));
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  driver.headers = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
});

describe("v0.18.175 GET /rider/config features.pin follows the zone's driver document", () => {
  it("1. Standard off, zone A (Z001) own driver document on, zone B (ZUP) none: A true, B false (not the stale true)", async () => {
    await publish("driver_app_config", "standard-SE", driverDoc(false));
    await publish("driver_app_config", "Z001", driverDoc(true));
    expect(await featuresPin("Z001")).toBe(true);
    expect(await featuresPin("ZUP")).toBe(false);
  });

  it("2. flip: Standard on, A own off: A false, B true (even with a stale false in the rider document)", async () => {
    await publish("rider_app_config", "standard-SE", staleRiderDoc(false));
    await publish("driver_app_config", "standard-SE", driverDoc(true));
    await publish("driver_app_config", "Z001", driverDoc(false));
    expect(await featuresPin("Z001")).toBe(false);
    expect(await featuresPin("ZUP")).toBe(true);
  });

  it("3. no driver document anywhere: false (configDefaults.pickupPin.required); other features and shareTrip unchanged", async () => {
    const res = (await call(app, "GET", "/rider/config?zoneId=ZUP", rider)).json();
    expect(res.features.pin).toBe(false);
    expect(res.features.shareTrip).toBe(res.shareTrip.on);
    const stored = staleRiderDoc(true)["features"] as Doc;
    for (const [key, value] of Object.entries(stored)) if (key !== "pin" && key !== "shareTrip") expect(res.features[key]).toBe(value);
  });

  it("4. a booked trip's zone PIN equals the served features.pin (same source)", async () => {
    await publish("driver_app_config", "Z001", driverDoc(true));
    expect(await featuresPin("Z001")).toBe(true);
    expect((await book())["pinRequired"]).toBe(true);
    await publish("driver_app_config", "Z001", driverDoc(false));
    expect(await featuresPin("Z001")).toBe(false);
    expect((await book())["pinRequired"]).toBe(false);
  });
});

describe("v0.18.175 the rider's own PIN (Rider.safety.pinAlways)", () => {
  it("GET /rider/profile always carries safety { pinAlways: false } by default; PATCH turns it on (version + 1, audited)", async () => {
    const before = await profile();
    expect(before["safety"]).toEqual({ pinAlways: false, tripShare: false, tripShareAuto: false });
    const res = await setPinAlways(true);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ safety: { pinAlways: true }, version: (before["version"] as number) + 1 });
    const line = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "rider.safety_changed").where("target_id", "=", before["riderId"] as string).orderBy("at", "desc").executeTakeFirstOrThrow();
    expect(line.admin_id).toBeNull();
    expect(line.detail).toEqual({ pinAlways: { from: false, to: true } });
  });

  it("9. PATCH safety.pinAlways not a boolean → 400 invalid_body, nothing saved", async () => {
    const res = await setPinAlways("yes");
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("invalid_body");
    expect((await profile())["safety"]).toEqual({ pinAlways: false, tripShare: false, tripShareAuto: false });
  });

  it("6. zone off, rider on: pinRequired, pinSource rider, the code for the rider, never for the driver; board 409 pin_required", async () => {
    await publish("driver_app_config", "Z001", driverDoc(false));
    expect((await setPinAlways(true)).statusCode).toBe(200);
    const trip = await book();
    expect(trip).toMatchObject({ pinRequired: true, pinSource: "rider" });
    expect(trip["pickupPin"]).toMatch(/^\d{4}$/);
    const version = await arrived(trip["tripId"] as string);
    const seen = (await call(app, "GET", `/trips/${trip["tripId"]}`, driver.headers)).json();
    expect(seen).toMatchObject({ pinRequired: true, pinVerified: false });
    expect(seen).not.toHaveProperty("pickupPin");
    expect(seen).not.toHaveProperty("pinSource");
    const board = await call(app, "POST", `/trips/${trip["tripId"]}/board`, { ...driver.headers, ...NEW_APP }, { expectedVersion: version });
    expect(board.statusCode).toBe(409);
    expect(board.json().reason).toBe("pin_required");
    const right = await call(app, "POST", `/trips/${trip["tripId"]}/board`, { ...driver.headers, ...NEW_APP }, { expectedVersion: version, pin: trip["pickupPin"] });
    expect(right.statusCode, right.body).toBe(200);
  });

  it("7. zone on, rider off → zone; both on → both; both off → no PIN", async () => {
    await publish("driver_app_config", "Z001", driverDoc(true));
    expect(await book()).toMatchObject({ pinRequired: true, pinSource: "zone" });
    await setPinAlways(true);
    expect(await book()).toMatchObject({ pinRequired: true, pinSource: "both" });
    await publish("driver_app_config", "Z001", driverDoc(false));
    await setPinAlways(false);
    const none = await book();
    expect(none["pinRequired"]).toBe(false);
    expect(none).not.toHaveProperty("pinSource");
    expect(none).not.toHaveProperty("pickupPin");
  });

  it("8. the rider turns pinAlways on after booking: the booked trip stays without a PIN", async () => {
    await publish("driver_app_config", "Z001", driverDoc(false));
    const trip = await book();
    expect(trip["pinRequired"]).toBe(false);
    await setPinAlways(true);
    const again = (await call(app, "GET", `/trips/${trip["tripId"]}`, rider)).json();
    expect(again["pinRequired"]).toBe(false);
    expect(again).not.toHaveProperty("pickupPin");
  });

  it("booking_rules keep pin { required, source, the zone's tries and lock }", async () => {
    await publish("driver_app_config", "Z001", driverDoc(false));
    await setPinAlways(true);
    const trip = await book();
    const row = await database.db.selectFrom("trips").select(["booking_rules", "pin_required"]).where("trip_id", "=", trip["tripId"] as string).executeTakeFirstOrThrow();
    expect(row.pin_required).toBe(true);
    expect((row.booking_rules as { pin: Doc }).pin).toMatchObject({ required: true, source: "rider", maxAttempts: 5, lockMinutes: 5 });
  });
});
