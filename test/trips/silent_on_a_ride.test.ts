import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { ensureSilentPushTimer } from "../../src/drivers/silent.js";
import { maintenanceHandlers } from "../../src/jobs/maintenance.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { riderPushAlwaysSent } from "../../src/notifications/tripPush.js";
import { rideHandlers } from "../../src/trips/ride.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld } from "../support/world.js";

/**
 * SAFETY (contract.json#silentOnRide, words PROPOSED, the owner decides them): the driver's phone goes silent on a ride.
 *   A. After silentPushSeconds (75, the setting of a silent driver without a ride) he gets ONE push, once per silence.
 *   B. Only with the zone's offers.autoOffline.silentRideOn (OFF by default), before pickup: after silentRideMinutes (3)
 *      the ride gets the staff mark and the driver_silent case, and the rider ONE push; the position back takes the mark
 *      away and tells the rider once. Nothing is cancelled, no other driver is sent, no fee changes.
 * On the trip the 30 minutes and 3 hours of silent_driver.test.ts stay.
 */

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
const clock = { now: new Date("2026-10-26T08:00:00Z") };
const MIN = 60;
/** The clock moves in steps of the job (15 s), as it does live. */
const advance = async (seconds: number) => {
  for (let left = seconds; left > 0; left -= 15) {
    clock.now = new Date(clock.now.getTime() + Math.min(15, left) * 1000);
    await worker.runDue();
  }
};
async function setting(autoOffline: Record<string, unknown>) {
  const d = sample("driver_app_config");
  await database.db.updateTable("config_live").set({ document: JSON.stringify({ ...d, offers: { ...d.offers, autoOffline: { ...d.offers.autoOffline, ...autoOffline } } }) }).where("doc", "=", "driver_app_config").execute();
  forgetLiveDocuments();
}
const pushes = (audience: "driver" | "rider", since = new Date(0)) =>
  database.db.selectFrom("notifications").select(["kind", "title", "body", "deep_link", "bell", "data", "trip_id"]).where("audience", "=", audience).where("created_at", ">=", since).orderBy("created_at").execute()
    .then((rows) => rows.filter((r) => (audience === "driver" ? r.kind === "still_online" : ["driver_lost", "driver_back"].includes((r.data as { moment?: string } | null)?.moment ?? ""))));
const cases = (tripId: string) => database.db.selectFrom("incidents").select(["kind", "status", "resolution"]).where("trip_id", "=", tripId).where("kind", "=", "driver_silent").execute();
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));

const SPOT = { lat: 59.3335, lng: 18.0655 };
const driver = { id: "", phone: TEST_PHONES[1]! };
const riderPhone = TEST_PHONES[0]!;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await database.db.insertInto("config_live").values([
    { doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(sample("dispatch_document")), published_at: clock.now, published_by: null },
    { doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("driver_app_config")), published_at: clock.now, published_by: null },
    { doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("rider_app_config")), published_at: clock.now, published_by: null },
  ]).execute();
  worker = new TimerWorker(database.db, { handlers: { ...dispatchHandlers, ...rideHandlers, ...maintenanceHandlers }, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const made = await database.db.transaction().execute((trx) =>
    seedDriver(trx, { phone: driver.phone, firstName: "Driver S", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "SIL001", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
  );
  driver.id = made.driverId;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

// Tokens do not outlive hours of test clock: sign in again once a token is a few minutes old (a new code may be
// asked for only every 30 s, so not on every call).
const tokens = new Map<string, { at: number; headers: Record<string, string> }>();
async function headersOf(phone: string, appName: "rider" | "driver") {
  const held = tokens.get(appName);
  const age = held ? clock.now.getTime() - held.at : Infinity;
  if (held && age >= 0 && age < 5 * 60_000) return held.headers;
  const { headers } = await signIn(app, phone, appName);
  tokens.set(appName, { at: clock.now.getTime(), headers });
  return headers;
}
const riderHeaders = () => headersOf(riderPhone, "rider");
const driverHeaders = () => headersOf(driver.phone, "driver");
const adminView = async (tripId: string) => (await call(app, "GET", `/admin/trips/${tripId}`, (await adminSession(app, database.db, "super", { now: clock.now })).headers)).json();

async function sendFix(at: { lat: number; lng: number } = SPOT) {
  const res = await call(app, "POST", "/driver/location", await driverHeaders(), { fixes: [{ ...at, accuracy: 5, measuredAt: clock.now.toISOString() }] });
  expect(res.statusCode).toBe(200);
}

beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 24 * 3600_000);
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "cancelled_by_driver", "cancelled_by_system", "no_show", "expired", "failed"]).execute();
  await database.db.deleteFrom("timers").execute();
  await database.db.deleteFrom("offers").execute();
  await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now }).where("driver_id", "=", driver.id).execute();
  await setting({});
  await database.db.updateTable("drivers").set({ language: "en" }).execute();
  await database.db.updateTable("riders").set({ language: "en" }).execute();
  await database.db.deleteFrom("notifications").execute();
  await sendFix();
  await ensureSilentPushTimer(database.db, clock.now);
});

async function book(rider: Record<string, string>) {
  const quote = (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
  const res = await call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" });
  await worker.runDue();
  return res;
}

/** The rider books, the driver accepts. */
async function accepted() {
  const res = await book(await riderHeaders());
  expect(res.statusCode).toBe(201);
  const tripId = res.json().tripId as string;
  const headers = await driverHeaders();
  const [offer] = (await call(app, "GET", "/driver/offers", headers)).json().items;
  expect(offer?.tripId).toBe(tripId);
  const accept = await call(app, "POST", `/offers/${offer.offerId}/accept`, headers, { expectedVersion: offer.version });
  expect(accept.statusCode).toBe(200);
  return { tripId, version: accept.json().version as number };
}

async function step(tripId: string, path: string, version: number) {
  const res = await call(app, "POST", `/trips/${tripId}/${path}`, await driverHeaders(), { expectedVersion: version });
  expect(res.statusCode).toBe(200);
  return res.json();
}

/** Accepted, at the pickup, rider on board and the trip started: the driver's last position is from the pickup. */
async function onBoard() {
  const { tripId, version } = await accepted();
  let v = version;
  await step(tripId, "head-to-pickup", v++);
  await sendFix(NORRMALM);
  await step(tripId, "arrive", v++);
  await step(tripId, "board", v++);
  const started = await step(tripId, "start", v++);
  expect(started.status).toBe("in_trip");
  return { tripId, boardedAt: new Date(clock.now), version: started.version as number };
}

const row = (tripId: string) => database.db.selectFrom("trips").select(["status", "driver_id", "version", "cancellation", "fare_minor", "driver_silent_alert"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();

describe("A. the one push to a driver whose phone is silent on a ride", () => {
  it("accepted, no position for 75 s: one push, never two; after a new position a later silence may push again", async () => {
    const { tripId } = await accepted();
    await sendFix();
    await advance(60);
    expect(await pushes("driver")).toEqual([]);
    await advance(30);
    expect(await pushes("driver")).toEqual([expect.objectContaining({ title: "Your position is old", body: "Open Movera", deep_link: `movera-driver://trips/${tripId}`, trip_id: tripId, bell: false })]);
    await advance(10 * MIN);
    expect(await pushes("driver")).toHaveLength(1);
    await sendFix();
    await advance(90);
    expect(await pushes("driver")).toHaveLength(2);
  });

  it.each([["sv", "Din position är gammal", "Öppna Movera"], ["fr", "Votre position est ancienne", "Ouvrez Movera"]])("in his language: %s", async (language, title, body) => {
    await accepted();
    await database.db.updateTable("drivers").set({ language }).execute();
    await sendFix();
    await advance(90);
    expect(await pushes("driver")).toEqual([expect.objectContaining({ title, body })]);
  });

  it("a tunnel: a position back inside 75 s causes nothing, also with the switch on", async () => {
    await setting({ silentRideOn: true });
    const { tripId } = await accepted();
    for (let i = 0; i < 6; i++) {
      await sendFix();
      await advance(60);
    }
    expect(await pushes("driver")).toEqual([]);
    expect(await pushes("rider")).toEqual([]);
    expect(await cases(tripId)).toEqual([]);
  });

  it("on the trip: the driver's push, no rider push and no early mark, also with the switch on", async () => {
    await setting({ silentRideOn: true });
    const { tripId } = await onBoard();
    await advance(20 * MIN);
    expect(await pushes("driver")).toHaveLength(1);
    expect(await pushes("rider")).toEqual([]);
    expect(await adminView(tripId)).not.toHaveProperty("driverSilentAlert");
    await advance(11 * MIN);
    expect((await adminView(tripId)).driverSilentAlert).toMatchObject({ kind: "driver_silent" });
    expect(await pushes("rider")).toEqual([]);
  });

  it("the zone's own silentPushSeconds counts on a ride too", async () => {
    await setting({ silentPushSeconds: 200 });
    await accepted();
    await sendFix();
    await advance(180);
    expect(await pushes("driver")).toEqual([]);
    await advance(30);
    expect(await pushes("driver")).toHaveLength(1);
  });
});

describe("B. before pickup, behind the zone's switch", () => {
  it("off (the default): 10 minutes of silence give no mark, no case and no rider push", async () => {
    const { tripId } = await accepted();
    await advance(10 * MIN);
    expect((await row(tripId)).driver_silent_alert).toBeNull();
    expect(await cases(tripId)).toEqual([]);
    expect(await pushes("rider")).toEqual([]);
  });

  it("on: after 3 minutes the mark, the case and one rider push; the ride, the driver and the price stay", async () => {
    await setting({ silentRideOn: true });
    const { tripId } = await accepted();
    await sendFix();
    const since = clock.now;
    const before = await row(tripId);
    await advance(2 * MIN + 45);
    expect((await row(tripId)).driver_silent_alert).toBeNull();
    expect(await pushes("rider")).toEqual([]);
    await advance(30);
    expect((await adminView(tripId)).driverSilentAlert).toEqual({ kind: "driver_silent", silentSince: since.toISOString(), lastFixAt: since.toISOString(), at: expect.any(String) });
    expect(await cases(tripId)).toEqual([{ kind: "driver_silent", status: "open", resolution: null }]);
    const lost = await pushes("rider");
    expect(lost).toEqual([expect.objectContaining({ kind: "trip_update", title: "We've lost contact with your driver", body: "We're trying to reach the driver. We'll tell you as soon as contact is back.", deep_link: `movera://trips/${tripId}`, trip_id: tripId })]);
    expect((await call(app, "GET", `/trips/${tripId}`, await riderHeaders())).json()).not.toHaveProperty("driverSilentAlert");
    await advance(12 * MIN);
    expect(await pushes("rider")).toHaveLength(1);
    expect(await cases(tripId)).toHaveLength(1);
    expect(await row(tripId)).toMatchObject({ status: before.status, driver_id: driver.id, version: before.version, cancellation: null, fare_minor: before.fare_minor });
  });

  it("the position is back: the mark goes, the case closes itself and the rider gets one back push", async () => {
    await setting({ silentRideOn: true });
    const { tripId } = await accepted();
    await advance(4 * MIN);
    expect(await pushes("rider")).toHaveLength(1);
    await sendFix();
    await advance(15);
    expect((await row(tripId)).driver_silent_alert).toBeNull();
    expect(await cases(tripId)).toEqual([{ kind: "driver_silent", status: "resolved", resolution: "position back" }]);
    const told = await pushes("rider");
    expect(told).toHaveLength(2);
    expect(told[1]).toMatchObject({ kind: "trip_update", title: "Your driver", body: "Contact with your driver is back.", trip_id: tripId });
    await sendFix();
    await advance(60);
    expect(await pushes("rider")).toHaveLength(2);
  });

  it("the switch turned off while a mark is up: the position back still takes it away", async () => {
    await setting({ silentRideOn: true });
    const { tripId } = await accepted();
    await advance(4 * MIN);
    await setting({});
    await sendFix();
    await advance(15);
    expect((await row(tripId)).driver_silent_alert).toBeNull();
    expect((await cases(tripId))[0]!.status).toBe("resolved");
  });

  it("staff send the ride to another driver: the mark leaves with the old driver, no back push", async () => {
    await setting({ silentRideOn: true });
    const { tripId } = await accepted();
    await advance(4 * MIN);
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const res = await call(app, "POST", `/admin/trips/${tripId}/reassign`, admin, { expectedVersion: (await row(tripId)).version, reasonCode: "admin_driver_request", note: "Phone silent" });
    expect(res.statusCode, res.body).toBe(200);
    expect((await row(tripId)).driver_silent_alert).toBeNull();
    expect(await cases(tripId)).toEqual([{ kind: "driver_silent", status: "resolved", resolution: "ride went to another driver" }]);
    await sendFix();
    await advance(60);
    expect(await pushes("rider")).toHaveLength(1);
  });

  it("a mark still up when the rider boards: gone with the next check, and the 30 minutes of the trip count from boarding", async () => {
    await setting({ silentRideOn: true });
    const { tripId, version } = await accepted();
    let v = version;
    await step(tripId, "head-to-pickup", v++);
    await sendFix(NORRMALM);
    await step(tripId, "arrive", v++);
    await advance(4 * MIN);
    expect((await row(tripId)).driver_silent_alert).not.toBeNull();
    await step(tripId, "board", v++);
    await advance(6 * MIN);
    expect((await row(tripId)).driver_silent_alert).toBeNull();
    expect(await pushes("rider")).toHaveLength(1);
    await advance(25 * MIN);
    expect((await row(tripId)).driver_silent_alert).toMatchObject({ kind: "driver_silent", autoFailAt: expect.any(String) });
  });

  it("the zone's own number of minutes; and the rider's words in sv and fr", async () => {
    await setting({ silentRideOn: true, silentRideMinutes: 5 });
    await database.db.updateTable("riders").set({ language: "sv" }).execute();
    await accepted();
    await advance(4 * MIN);
    expect(await pushes("rider")).toEqual([]);
    await advance(75);
    expect(await pushes("rider")).toEqual([expect.objectContaining({ title: "Vi har tappat kontakten med din förare", body: "Vi försöker nå föraren. Du får veta så fort vi har kontakt igen." })]);
    await database.db.updateTable("riders").set({ language: "fr" }).execute();
    await sendFix();
    await advance(15);
    expect((await pushes("rider"))[1]).toMatchObject({ body: "Le contact avec votre chauffeur est rétabli." });
  });

  it("both rider pushes go whatever the rider's ride-updates switch says", () => {
    for (const moment of ["driver_lost", "driver_back"]) expect(riderPushAlwaysSent("trip_update", { moment })).toBe(true);
  });

  it("the save refuses a value outside the range", async () => {
    const { silentSettingsProblem, silentRideOf } = await import("../../src/drivers/silent.js");
    const doc = (autoOffline: Record<string, unknown>) => ({ offers: { autoOffline } });
    for (const ok of [{}, { silentRideOn: true }, { silentRideOn: false, silentRideMinutes: 2 }, { silentRideMinutes: 15 }]) expect(silentSettingsProblem(doc(ok)), JSON.stringify(ok)).toBeNull();
    for (const bad of [{ silentRideOn: "yes" }, { silentRideMinutes: 1 }, { silentRideMinutes: 16 }, { silentRideMinutes: 2.5 }]) expect(silentSettingsProblem(doc(bad)), JSON.stringify(bad)).toMatch(/offers\.autoOffline\.silentRide/);
    expect(silentRideOf(undefined)).toEqual({ on: false, minutes: 3 });
    expect(silentRideOf({ silentRideOn: true, silentRideMinutes: 99 })).toEqual({ on: true, minutes: 3 });
  });
});
