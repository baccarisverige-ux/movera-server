import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { notSilentRow } from "../../src/drivers/fixAge.js";
import { setOfflineWithoutPosition } from "../../src/drivers/presence.js";
import { seedDriver } from "../../src/drivers/service.js";
import { SILENT_PUSH, SILENT_PUSH_EVERY_SECONDS, SILENT_RANGES, ensureSilentPushTimer, sendSilentPushes, silentPushHandler, silentSecondsOf, silentSettingsProblem } from "../../src/drivers/silent.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { startSession } from "../../src/auth/service.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { setMapCars } from "../support/mapCars.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * Contract v0.18.220 (contract.json#silentWhileOnline). A driver who closes the app while online stops sending
 * positions but stays online for noFixMinutes (5). Now he is left out of nearby cars and dispatch after
 * silentExcludeSeconds (35) without a position, gets ONE push after silentPushSeconds (75), and is set offline by the
 * unchanged no-position rule. A position that arrives (a tunnel ends, the app is opened) brings him back at once.
 * A and B stand near Sergels torg. "Closes the app" = stops sending; the other keeps sending every 10 s.
 */

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
let admin: Record<string, string>;
let rider: Record<string, string>;
let riderId = "";
const clock = { now: new Date("2026-12-11T08:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
async function setDriverDoc(autoOffline: Record<string, unknown>) {
  const d = sample("driver_app_config");
  await database.db.updateTable("config_live").set({ document: JSON.stringify({ ...d, offers: { ...d.offers, autoOffline: { ...d.offers.autoOffline, ...autoOffline } } }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
  forgetLiveDocuments();
}
const SPOTS = { A: { lat: 59.3335, lng: 18.0655 }, B: { lat: 59.3345, lng: 18.0665 } };
type Key = keyof typeof SPOTS;
const drivers: Record<Key, { id: string; vehicleId: string; headers: Record<string, string> }> = {} as never;
/** When each driver's phone last measured a position. */
const measured: Record<Key, Date> = { A: clock.now, B: clock.now };
const later = (seconds: number) => void (clock.now = new Date(clock.now.getTime() + seconds * 1000));

/** A newly measured position (what every app sends while the phone gives positions). */
async function fresh(key: Key, moving = false) {
  measured[key] = clock.now;
  return call(app, "POST", "/driver/location", drivers[key].headers, { fixes: [{ ...SPOTS[key], accuracy: 5, moving, measuredAt: clock.now.toISOString() }] });
}
/** The phone gave nothing new: the last position again. The new app adds resentAt, the old app does not. */
async function again(key: Key, opts: { moving?: boolean; resentAt?: string | null } = {}) {
  const resentAt = opts.resentAt === null ? undefined : opts.resentAt ?? (key === "A" ? clock.now.toISOString() : undefined);
  return call(app, "POST", "/driver/location", drivers[key].headers, { fixes: [{ ...SPOTS[key], accuracy: 5, moving: opts.moving ?? false, measuredAt: measured[key].toISOString(), ...(resentAt ? { resentAt } : {}) }] });
}
/** The test clock jumps far: new access tokens for the three apps (the drivers' by refresh, as the app does). */
async function renew() {
  const made = await database.db.transaction().execute((trx) => startSession(trx, { jwtSecret: WORLD_JWT_SECRET }, { actor: "rider", subjectId: riderId, zones: [] }, {}, clock.now));
  rider = { authorization: `Bearer ${made.accessToken}` };
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  for (const key of ["A", "B"] as const) drivers[key].headers = (await signIn(app, ({ A: TEST_PHONES[1], B: TEST_PHONES[2] } as const)[key]!, "driver")).headers;
}
/** Both phones stand still for `seconds` and keep sending their last position every 60 s. */
async function standStill(seconds: number, opts: { movingA?: boolean } = {}) {
  for (let done = 0; done < seconds; done += 60) {
    later(Math.min(60, seconds - done));
    if (done % 300 === 240) await renew();
    await again("A", { moving: opts.movingA ?? false });
    await again("B");
  }
}
async function setRules(extra: Record<string, unknown> | null) {
  await database.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  if (extra !== null) await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 1, document: JSON.stringify(rules(extra)), published_at: clock.now, published_by: null }).execute();
  forgetLiveDocuments();
}
const rules = (extra: Record<string, unknown>) => {
  const r = sample("rider_app_config"), d = sample("driver_app_config");
  return { version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: r.tips ?? [], raiseSteps: r.raiseSteps ?? [], driverBonus: d.driverBonus ?? {}, ...extra };
};
const nearbyCount = async () => {
  const res = await call(app, "GET", `/rider/nearby-vehicles?lat=${NORRMALM.lat}&lng=${NORRMALM.lng}`, rider);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json().items as unknown[]).length;
};
const quote = async () => (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0] as { quoteId: string; pickupEtaSeconds: number | null; availability: string };
async function book() {
  const q = await quote();
  const trip = (await call(app, "POST", "/trips", rider, { quoteId: q.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" })).json();
  if (typeof trip.tripId !== "string") throw new Error(`booking failed: ${JSON.stringify(trip)}`);
  await worker.runDue();
  return trip.tripId as string;
}
const openOffers = async (key: Key) => (await call(app, "GET", "/driver/offers", drivers[key].headers)).json().items as Array<{ offerId: string; tripId: string; pickupDistanceMeters?: number }>;
const version = async (tripId: string) => (await call(app, "GET", `/admin/trips/${tripId}`, admin)).json().version as number;
const pause = async (paused: boolean) => {
  await database.db.deleteFrom("dispatch_controls").execute();
  if (paused) await database.db.insertInto("dispatch_controls").values({ zone_id: "Z001", paused: true, mode: null, by: null, at: clock.now, version: 1 }).execute();
};
const onlineStatus = async (key: Key) => (await call(app, "GET", "/driver/profile", drivers[key].headers)).json().onlineStatus as string;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await database.db.insertInto("config_live").values([
    { doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify({ ...sample("dispatch_document"), livePickupEta: { on: true } }), published_at: clock.now, published_by: null },
    { doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("driver_app_config")), published_at: clock.now, published_by: null },
    { doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("rider_app_config")), published_at: clock.now, published_by: null },
  ]).execute();
  // The plain nearby answer (no road engine in this file): one item per free car that counts.
  await setMapCars(database.db, "SE", { enabled: false }, clock.now);
  worker = new TimerWorker(database.db, { handlers: { ...dispatchHandlers, [SILENT_PUSH]: silentPushHandler }, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const phones = { A: TEST_PHONES[1]!, B: TEST_PHONES[2]! };
  for (const key of ["A", "B"] as const) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: phones[key], firstName: `Driver ${key}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `SWO00${key}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
    );
    drivers[key] = { id: made.driverId, vehicleId: made.vehicleId, headers: {} };
    await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", made.driverId).execute();
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

beforeEach(async () => {
  later(3 * 3600);
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "expired"]).execute();
  await database.db.deleteFrom("timers").execute();
  await database.db.deleteFrom("offers").execute();
  await database.db.deleteFrom("driver_locations").execute();
  await pause(true);
  await setRules(null);
  await setDriverDoc({});
  await database.db.deleteFrom("notifications").execute();
  await database.db.updateTable("drivers").set({ language: "sv" }).execute();
  await setMapCars(database.db, "SE", { enabled: false }, clock.now);
  const signed = await signIn(app, TEST_PHONES[0]!, "rider");
  rider = signed.headers;
  riderId = JSON.parse(Buffer.from(signed.token.split(".")[1]!, "base64url").toString()).sub;
  for (const key of ["A", "B"] as const) {
    drivers[key].headers = (await signIn(app, ({ A: TEST_PHONES[1], B: TEST_PHONES[2] } as const)[key]!, "driver")).headers;
    await database.db.updateTable("drivers").set({ online_status: "online", online_since: clock.now, last_free_at: clock.now, account_status: "active", offline_reason: null, offline_note: null, offline_at: null }).where("driver_id", "=", drivers[key].id).execute();
    await database.db.updateTable("vehicles").set({ status: "approved" }).where("vehicle_id", "=", drivers[key].vehicleId).execute();
    expect((await fresh(key)).json()).toMatchObject({ accepted: 1 });
  }
});


/** `key` keeps the app open and sends a new position every 10 s for `seconds`; the other driver's app is closed. */
async function onlySends(key: Key, seconds: number) {
  for (let done = 0; done < seconds; done += 10) {
    later(Math.min(10, seconds - done));
    await fresh(key);
  }
}
const pushes = (key: Key) => database.db.selectFrom("notifications").select(["kind", "title", "body", "deep_link", "bell", "push_until", "created_at"]).where("subject_id", "=", drivers[key].id).where("kind", "=", "still_online").orderBy("created_at").execute();
const runPushJob = () => database.db.transaction().execute((trx) => sendSilentPushes(trx, clock.now));

describe("the settings and the rule (drivers/silent.ts = contract.json#silentWhileOnline)", () => {
  it("defaults 35 / 75; ranges 20-120 and 40-300; the push must come after the exclude; wrong stored values read as the defaults", () => {
    expect(SILENT_RANGES).toEqual({ silentExcludeSeconds: { min: 20, max: 120, default: 35 }, silentPushSeconds: { min: 40, max: 300, default: 75 } });
    expect(SILENT_PUSH_EVERY_SECONDS).toBe(15);
    expect(silentSecondsOf(undefined)).toEqual({ excludeSeconds: 35, pushSeconds: 75 });
    expect(silentSecondsOf({ silentExcludeSeconds: 60, silentPushSeconds: 120 })).toEqual({ excludeSeconds: 60, pushSeconds: 120 });
    expect(silentSecondsOf({ silentExcludeSeconds: 19, silentPushSeconds: 301 })).toEqual({ excludeSeconds: 35, pushSeconds: 75 });
    expect(silentSecondsOf({ silentExcludeSeconds: 100 }), "100 with the default push 75 is not a valid pair").toEqual({ excludeSeconds: 35, pushSeconds: 75 });
    const doc = (autoOffline: unknown) => ({ offers: { autoOffline } });
    expect([{}, doc({}), doc({ noFixMinutes: 5 }), doc({ silentExcludeSeconds: 20, silentPushSeconds: 40 }), doc({ silentExcludeSeconds: 120, silentPushSeconds: 300 })].map(silentSettingsProblem)).toEqual([null, null, null, null, null]);
    for (const bad of [19, 121, 30.5, "35", null]) expect(silentSettingsProblem(doc({ silentExcludeSeconds: bad })), String(bad)).toContain("20 to 120");
    for (const bad of [39, 301, "75"]) expect(silentSettingsProblem(doc({ silentPushSeconds: bad })), String(bad)).toContain("40 to 300");
    expect(silentSettingsProblem(doc({ silentExcludeSeconds: 80 }))).toContain("greater than");
    expect(silentSettingsProblem(doc({ silentExcludeSeconds: 60, silentPushSeconds: 60 }))).toContain("greater than");
  });

  it("a row from before the migration (no silent_after) keeps the 120 s rule", () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const ago = (s: number) => new Date(now.getTime() - s * 1000);
    expect(notSilentRow({ received_at: ago(100) }, now)).toBe(true);
    expect(notSilentRow({ received_at: ago(121) }, now)).toBe(false);
    expect(notSilentRow({ received_at: ago(100), silent_after: ago(65) }, now)).toBe(false);
    expect(notSilentRow({ received_at: ago(10), silent_after: new Date(now.getTime() + 25_000) }, now)).toBe(true);
  });
});

describe("a driver closes the app while online", () => {
  it("nearby cars: he counts at 34 s, is left out from 35 s, and stays online", async () => {
    expect(await nearbyCount()).toBe(2);
    await onlySends("B", 30);
    later(4);
    expect(await nearbyCount(), "34 s").toBe(2);
    later(1);
    expect(await nearbyCount(), "35 s").toBe(1);
    expect(await onlineStatus("A")).toBe("online");
    // The admin live map: stale follows the same moment, so a silent driver is never shown as live.
    const live = (await call(app, "GET", "/admin/live/drivers?zoneIds=Z001", admin)).json().items as Array<{ driverId: string; stale: boolean; onlineStatus: string }>;
    expect(live.find((d) => d.driverId === drivers.A.id)).toMatchObject({ stale: true, onlineStatus: "online" });
    expect(live.find((d) => d.driverId === drivers.B.id)).toMatchObject({ stale: false });
    const row = await database.db.selectFrom("driver_locations").select(["received_at", "silent_after", "silent_push_due", "silent_push_at"]).where("driver_id", "=", drivers.A.id).executeTakeFirstOrThrow();
    expect(row.silent_after!.getTime() - row.received_at.getTime()).toBe(35_000);
    expect(row.silent_push_due!.getTime() - row.received_at.getTime()).toBe(75_000);
    expect(row.silent_push_at).toBeNull();
  });

  it("dispatch and the admin tools leave him out; before this change he was offered the ride for 120 s", async () => {
    await pause(false);
    await onlySends("B", 40);
    const tripId = await book();
    expect(await openOffers("A")).toEqual([]);
    expect((await openOffers("B")).map((o) => o.tripId)).toEqual([tripId]);
    const near = (await call(app, "GET", `/admin/trips/${tripId}/nearby-drivers?scope=radius&radiusKm=5`, admin)).json();
    expect((near.items as Array<{ driverId: string }>).map((d) => d.driverId)).toEqual([drivers.B.id]);
    const toA = await call(app, "POST", `/admin/trips/${tripId}/assign`, admin, { expectedVersion: await version(tripId), driverId: drivers.A.id });
    expect(toA.statusCode, toA.body).toBeGreaterThanOrEqual(400);
    expect(await openOffers("A")).toEqual([]);
  });

  it("the pickup time: alone and silent, the category reads busy with no pickup time", async () => {
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.B.id).execute();
    later(34);
    expect((await quote()).pickupEtaSeconds).toBe(60);
    later(2);
    const q = await quote();
    expect([q.pickupEtaSeconds, q.availability]).toEqual([null, "busy"]);
  });

  it("a tunnel: the positions come back and he is included again at once, with no push", async () => {
    await pause(false);
    await onlySends("B", 50);
    expect(await nearbyCount()).toBe(1);
    await fresh("A");
    expect(await nearbyCount()).toBe(2);
    expect(await runPushJob()).toEqual([]);
    const tripId = await book();
    // Nearest first again: A is about 100 m from the pickup.
    expect((await openOffers("A")).map((o) => o.tripId)).toEqual([tripId]);
    expect(await pushes("A")).toEqual([]);
  });

  it("ONE push at 75 s, in his language, push only; no second push in the same silence; a new silence may push again", async () => {
    await onlySends("B", 70);
    later(4);
    await fresh("B");
    expect(await runPushJob(), "74 s").toEqual([]);
    later(1);
    await fresh("B");
    expect(await runPushJob(), "75 s").toEqual([drivers.A.id]);
    const [first] = await pushes("A");
    expect(first).toMatchObject({ kind: "still_online", title: "Du är fortfarande online", body: "Öppna Movera för att fortsätta få resor", deep_link: "movera-driver://home", bell: false });
    expect(first!.push_until).not.toBeNull();
    // Never a bell notice.
    const bell = (await call(app, "GET", "/notifications", drivers.A.headers)).json().items as Array<{ kind: string }>;
    expect(bell.filter((n) => n.kind === "still_online")).toEqual([]);
    for (const wait of [15, 15, 30]) {
      later(wait);
      await fresh("B");
      expect(await runPushJob(), "no second push").toEqual([]);
    }
    expect(await pushes("A")).toHaveLength(1);
    expect(await pushes("B"), "a driver who keeps sending is never pushed").toEqual([]);
    // He opens the app (a position arrives), then closes it again: a new silence.
    await fresh("A");
    expect(await runPushJob()).toEqual([]);
    await onlySends("B", 80);
    expect(await runPushJob()).toEqual([drivers.A.id]);
    expect(await pushes("A")).toHaveLength(2);
  });

  it("the job runs every 15 s by its own timer and two runs at the same moment send one push", async () => {
    await ensureSilentPushTimer(database.db, clock.now);
    await onlySends("B", 80);
    await worker.runDue();
    expect(await pushes("A")).toHaveLength(1);
    const next = await database.db.selectFrom("timers").select("due_at").where("kind", "=", SILENT_PUSH).executeTakeFirstOrThrow();
    expect(next.due_at.getTime()).toBe(clock.now.getTime() + 15_000);
    const both = await Promise.all([runPushJob(), runPushJob()]);
    expect(both.flat()).toEqual([]);
    expect(await pushes("A")).toHaveLength(1);
  });

  it("no push to a driver on a trip, to one who went offline, or in English / French by the driver's language", async () => {
    await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.A.id).execute();
    await database.db.updateTable("drivers").set({ language: "fr" }).where("driver_id", "=", drivers.B.id).execute();
    later(80);
    expect(await runPushJob()).toEqual([drivers.B.id]);
    expect(await pushes("A")).toEqual([]);
    expect((await pushes("B"))[0]).toMatchObject({ title: "Vous êtes toujours en ligne", body: "Ouvrez Movera pour continuer à recevoir des courses" });
    // On a trip: never this push.
    await database.db.updateTable("drivers").set({ online_status: "online", language: "en" }).where("driver_id", "=", drivers.A.id).execute();
    await pause(true);
    await fresh("A");
    const tripId = await book();
    expect((await call(app, "POST", `/admin/trips/${tripId}/assign`, admin, { expectedVersion: await version(tripId), driverId: drivers.A.id })).statusCode).toBe(200);
    const [offer] = await openOffers("A");
    const accepted = await call(app, "POST", `/offers/${offer!.offerId}/accept`, drivers.A.headers, { expectedVersion: (offer as unknown as { version: number }).version });
    expect(accepted.statusCode, accepted.body).toBe(200);
    later(80);
    expect(await runPushJob()).toEqual([]);
    expect(await pushes("A")).toEqual([]);
  });

  it("the offline rule is unchanged: set offline after noFixMinutes with the set_offline notice, and no still_online push after it", async () => {
    await onlySends("B", 80);
    expect(await runPushJob()).toEqual([drivers.A.id]);
    await onlySends("B", 225);
    const done = await database.db.transaction().execute((trx) => setOfflineWithoutPosition(trx, clock.now));
    expect(done).toEqual([drivers.A.id]);
    expect(await onlineStatus("A")).toBe("offline");
    const notices = await database.db.selectFrom("notifications").select(["kind"]).where("subject_id", "=", drivers.A.id).orderBy("created_at").execute();
    expect(notices.map((n) => n.kind)).toEqual(["still_online", "set_offline"]);
    later(60);
    expect(await runPushJob()).toEqual([]);
  });

  it("the zone's settings: 60 / 120 keeps him in for 59 s and pushes at 120 s", async () => {
    await setDriverDoc({ silentExcludeSeconds: 60, silentPushSeconds: 120 });
    later(5);
    await fresh("A");
    await onlySends("B", 50);
    later(9);
    expect(await nearbyCount(), "59 s").toBe(2);
    later(1);
    expect(await nearbyCount(), "60 s").toBe(1);
    later(59);
    expect(await runPushJob(), "119 s").toEqual([]);
    later(1);
    expect(await runPushJob(), "120 s").toEqual([drivers.A.id]);
  });

  it("nothing depends on the app version: a re-sending phone (new or old app) is never silent; an old app that goes silent is treated the same", async () => {
    // Both phones stand still and keep re-sending their last position: neither is silent, neither is pushed.
    await standStill(180);
    expect(await runPushJob()).toEqual([]);
    expect(await nearbyCount(), "both measured 3 min ago, both sending").toBe(2);
    // The old app (B, no resentAt) is closed: left out at 35 s, pushed at 75 s.
    later(36);
    await again("A");
    expect(await nearbyCount()).toBe(1);
    later(40);
    await again("A");
    expect(await runPushJob()).toEqual([drivers.B.id]);
  });
});

describe("the admin settings", () => {
  const draftVersion = async () => ((await call(app, "GET", "/admin/config/driver_app_config?zoneId=Z001", admin)).json().version as number | undefined) ?? 1;
  const docWith = (autoOffline: Record<string, unknown>) => { const d = sample("driver_app_config"); return { ...d, offers: { ...d.offers, autoOffline: { ...d.offers.autoOffline, ...autoOffline } } }; };
  it("PUT driver_app_config: out of range or push not after exclude is 400 invalid_document; both are kept keys", async () => {
    for (const bad of [{ silentExcludeSeconds: 19 }, { silentExcludeSeconds: 121 }, { silentPushSeconds: 39 }, { silentPushSeconds: 301 }, { silentExcludeSeconds: 80, silentPushSeconds: 80 }]) {
      const res = await call(app, "PUT", "/admin/config/driver_app_config", admin, { expectedVersion: await draftVersion(), zoneId: "Z001", document: docWith(bad) });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().reason, JSON.stringify(bad)).toBe("invalid_document");
    }
    const saved = await call(app, "PUT", "/admin/config/driver_app_config", admin, { expectedVersion: await draftVersion(), zoneId: "Z001", document: docWith({ silentExcludeSeconds: 45, silentPushSeconds: 90 }) });
    expect(saved.statusCode, saved.body).toBe(200);
    // A save from a screen that does not know the two keys keeps them.
    const other = await call(app, "PUT", "/admin/config/driver_app_config", admin, { expectedVersion: saved.json().version, zoneId: "Z001", document: docWith({}) });
    expect(other.statusCode, other.body).toBe(200);
    expect(other.json().keptKeys).toEqual(expect.arrayContaining(["offers.autoOffline.silentExcludeSeconds", "offers.autoOffline.silentPushSeconds"]));
    expect(other.json().document.offers.autoOffline).toMatchObject({ silentExcludeSeconds: 45, silentPushSeconds: 90 });
  });
});
