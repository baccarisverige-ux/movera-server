import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { seedTestPhones, TEST_PHONES } from "../../src/auth/testPhones.js";
import { sampleForZone } from "../../src/config/seedConfig.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { readEnv } from "../../src/env.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { EstimateRouter } from "../../src/maps/routing.js";
import { redactProjection } from "../../src/realtime/events.js";
import { commissionOf } from "../../src/rules/commission.js";
import { moneyShown } from "../../src/rules/money.js";
import { adminMethodsOf, paymentOptionsOf, tipRulesOf } from "../../src/trips/finish.js";
import { earlyEndSettingsOf, rideHandlers } from "../../src/trips/ride.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, signIn, SODERMALM } from "../support/world.js";

/**
 * Driver group 8 "Finish & cash" (contract v0.18.10 §36, contract.json#finish; Rules decisions/driver-g8.md): payment
 * methods (cash "Pay in car", card, Apple Pay; no Google Pay; admin per country / zone; the server says what it takes),
 * tips per country 100 % to the driver, the rider's early end gives the driver the finish (Q1), the driver's early end keeps
 * stop waiting and re-prices only over the admin's km / minutes (Q2), one driver money number (Q3), SOS only with a driver
 * (Q4), receipts + resend, driver pay change, the rider's old debt never Movera's commission. Sweden (Z001, SEK) and
 * France (FR-PC, EUR).
 */

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
const clock = { now: new Date("2026-11-03T10:00:00Z") };
const router = new EstimateRouter();
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
/** The Swedish sample as a Paris document, with the French defaults for tips (as the seed now writes them). */
const inParis = (doc: unknown) => JSON.parse(JSON.stringify(doc).replace(/"SEK"/g, '"EUR"').replace(/"Z001"/g, '"FR-PC"').replace(/"SE"/g, '"FR"').replace(/Europe\/Stockholm/g, "Europe/Paris"));
const PARIS = { address: "Châtelet", lat: 48.8584, lng: 2.3472 };
const PARIS_DROP = { address: "Gare de Lyon", lat: 48.8443, lng: 2.3744 };
const SPOT_A = { lat: 59.3335, lng: 18.0655 };
const BROMMA = { address: "Brommaplan", lat: 59.3383, lng: 17.9393 };
const NEAR_SODER = { lat: 59.3182, lng: 18.0718 }; // ~450 m before Medborgarplatsen
const FR_TIPS = [100, 200, 500].map((amountMinor) => ({ amount: { amountMinor, currency: "EUR" }, enabled: true }));

type Doc = Record<string, unknown>;
const driverA = { id: "", headers: {} as Record<string, string> };
let rider: Record<string, string>;
let riderId = "";

async function publish(doc: "rider_app_config" | "driver_app_config" | "pricing" | "dispatch", zoneId: string, document: Doc) {
  const current = await database.db.selectFrom("config_live").select("version").where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  const version = (current?.version ?? 0) + 1;
  await database.db.deleteFrom("config_live").where("doc", "=", doc).where("zone_id", "=", zoneId).execute();
  await database.db.insertInto("config_live").values({ doc, zone_id: zoneId, version, document: JSON.stringify({ ...document, version }), published_at: clock.now, published_by: null }).execute();
  await database.db.insertInto("config_history").values({ doc, zone_id: zoneId, version, document: JSON.stringify({ ...document, version }), published_at: clock.now, published_by: null, approved_by: null, note: null }).onConflict((c) => c.doNothing()).execute();
}
const merged = (base: Doc, change: Doc): Doc => {
  for (const [k, v] of Object.entries(change)) base[k] = typeof v === "object" && v !== null && !Array.isArray(v) ? { ...(base[k] as Doc), ...(v as Doc) } : v;
  return base;
};
const driverDoc = (change: Doc = {}, paris = false): Doc => merged(paris ? inParis(sample("driver_app_config")) : sample("driver_app_config"), change);
const riderDoc = (change: Doc = {}, paris = false): Doc => merged(paris ? { ...inParis(sample("rider_app_config")), tips: FR_TIPS, tipRules: { ...sample("rider_app_config").tipRules, customMax: { amountMinor: 2000, currency: "EUR" } } } : sample("rider_app_config"), change);

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db);
  await database.db.insertInto("config_live").values({ doc: "pricing", zone_id: "Z001", version: 1, document: JSON.stringify(sample("pricing_document")), published_at: clock.now, published_by: null }).execute();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "g8-test-secret".padEnd(48, "g") }), logger: false, db: database.db, clock: () => clock.now, router });
  await publish("dispatch", "Z001", sample("dispatch_document"));
  await publish("pricing", "FR-PC", inParis(sample("pricing_document")));
  worker = new TimerWorker(database.db, { handlers: { ...dispatchHandlers, ...rideHandlers }, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const made = await database.db.transaction().execute((trx) =>
    seedDriver(trx, { phone: TEST_PHONES[1]!, firstName: "Driver A", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "G8A00", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
  );
  driverA.id = made.driverId;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

const fix = (at: { lat: number; lng: number }) => ({ fixes: [{ ...at, accuracy: 5, measuredAt: clock.now.toISOString() }] });
async function moveTo(at: { lat: number; lng: number }, seconds = 1) {
  clock.now = new Date(clock.now.getTime() + seconds * 1000);
  expect((await call(app, "POST", "/driver/location", driverA.headers, fix(at))).statusCode).toBe(200);
}

beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "cancelled_by_driver", "no_show", "expired"]).execute();
  await database.db.deleteFrom("timers").execute();
  await database.db.deleteFrom("offers").execute();
  await database.db.updateTable("rider_fees").set({ status: "waived", settled_in_wallet: true }).where("status", "=", "owed").execute();
  // S5 J8 (debtModel.riderWallet): the unpaid fee is a negative wallet balance; the reset clears it too.
  await database.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("balance_minor", "<", "0").execute();
  await database.db.updateTable("riders").set({ outstanding_minor: 0, outstanding_currency: null, outstanding_source_trip_id: null, wallet_minor: 0 }).execute();
  await database.db.deleteFrom("rider_wallets").execute();
  await publish("driver_app_config", "Z001", driverDoc());
  await publish("driver_app_config", "FR-PC", driverDoc({}, true));
  await publish("rider_app_config", "Z001", riderDoc());
  await publish("rider_app_config", "FR-PC", riderDoc({}, true));
  const signed = await signIn(app, TEST_PHONES[0]!, "rider");
  rider = signed.headers;
  riderId = (await database.db.selectFrom("riders").select("rider_id").executeTakeFirstOrThrow()).rider_id;
  driverA.headers = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
  await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now }).where("driver_id", "=", driverA.id).execute();
  await moveTo(SPOT_A);
});

/** v0.18.82 S5 J4 (moneyBase.versionGuard): the trip version the admin last saw, for driver-pay. */
const tripVersion = async (tripId: string) => (await database.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).version;
const step = (tripId: string, path: string, version: number, body: Doc = {}) => call(app, "POST", `/trips/${tripId}/${path}`, driverA.headers, { expectedVersion: version, ...body });
const view = async (tripId: string, who: Record<string, string>) => (await call(app, "GET", `/trips/${tripId}`, who)).json();
const book = async (pickup: Doc, dropoff: Doc, paymentMethod = "cash", stops: Doc[] = []) => {
  const quote = (await call(app, "POST", "/quotes", rider, { pickup, dropoff, stops, categoryIds: ["economy"] })).json().quotes[0];
  return call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup, dropoff, stops, kind: "live", paymentMethod });
};

/** Booked in Stockholm, accepted by driver A through dispatch. */
async function accepted(pickup: Doc = NORRMALM, dropoff: Doc = SODERMALM, stops: Doc[] = []) {
  const res = await book(pickup, dropoff, "cash", stops);
  expect(res.statusCode, res.body).toBe(201);
  await worker.runDue();
  const [offer] = (await call(app, "GET", "/driver/offers", driverA.headers)).json().items;
  const acc = await call(app, "POST", `/offers/${offer.offerId}/accept`, driverA.headers, { expectedVersion: offer.version });
  expect(acc.statusCode, acc.body).toBe(200);
  return { tripId: res.json().tripId as string, version: acc.json().version as number };
}
/** A Paris trip given to driver A (the Paris dispatch is not under test). */
async function forcedParis() {
  const res = await book(PARIS, PARIS_DROP);
  expect(res.statusCode, res.body).toBe(201);
  const trip = res.json();
  await database.db.updateTable("offers").set({ status: "withdrawn" }).where("trip_id", "=", trip.tripId).execute();
  await database.db.updateTable("trips").set({ status: "accepted", driver_id: driverA.id, accepted_at: clock.now, version: trip.version + 1 }).where("trip_id", "=", trip.tripId).execute();
  await database.db.updateTable("drivers").set({ online_status: "on_trip" }).where("driver_id", "=", driverA.id).execute();
  return { tripId: trip.tripId as string, version: (trip.version as number) + 1 };
}
/** To in_trip: head to pickup, arrive at the pickup, board, start. */
async function onBoard(trip: { tripId: string; version: number }, pickup: { lat: number; lng: number } = NORRMALM) {
  let v = trip.version;
  for (const [path, at] of [["head-to-pickup", null], ["arrive", pickup], ["board", null], ["start", null]] as const) {
    if (at) await moveTo(at);
    const res = await step(trip.tripId, path, v);
    expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
    v = res.json().version;
  }
  return v;
}
/** The driver completes through the preview (the app's Collect cash). */
async function complete(tripId: string, version: number) {
  const preview = (await call(app, "GET", `/driver/trips/${tripId}/complete-preview`, driverA.headers)).json();
  const done = await step(tripId, "complete", version, { previewId: preview.previewId, cashCollected: preview.cashDue });
  expect(done.statusCode, done.body).toBe(200);
  return { preview, done: done.json() };
}
/** A finished Stockholm trip (Norrmalm → Södermalm, completed at the drop-off). */
async function finished() {
  const trip = await accepted();
  const v = await onBoard(trip);
  await moveTo(SODERMALM, 600);
  return { tripId: trip.tripId, ...(await complete(trip.tripId, v)) };
}

describe("R13 (3B row 134): an old complete preview after a route change", () => {
  it("complete with the new version but the old previewId does NOT end at the old, lower price", async () => {
    const trip = await accepted();
    const v = await onBoard(trip);
    const old = (await call(app, "GET", `/driver/trips/${trip.tripId}/complete-preview`, driverA.headers)).json();
    const q = await call(app, "POST", `/trips/${trip.tripId}/route-quote`, rider, { expectedVersion: v, dropoff: BROMMA, stops: [] });
    expect(q.statusCode, q.body).toBe(201);
    const asked = await call(app, "PATCH", `/trips/${trip.tripId}`, rider, { expectedVersion: v, routeQuoteId: q.json().routeQuoteId });
    expect(asked.statusCode, asked.body).toBe(200);
    const driverSide = await view(trip.tripId, driverA.headers);
    const acc = await step(trip.tripId, "route-change/accept", driverSide.version, { changeId: driverSide.routeChange.changeId });
    expect(acc.statusCode, acc.body).toBe(200);
    const newFare = acc.json().fare.amountMinor as number;
    const oldFare = old.total.amountMinor as number;
    console.log("AUDIT old preview fare", oldFare, "new trip fare", newFare, "seconds since preview", (clock.now.getTime() - new Date(old.expiresAt).getTime()) / 1000 + 120);
    expect(newFare).toBeGreaterThan(oldFare);
    const done = await step(trip.tripId, "complete", acc.json().version, { previewId: old.previewId, cashCollected: old.cashDue });
    console.log("AUDIT complete", done.statusCode, done.statusCode === 200 ? done.json().fare : done.json().reason);
    if (done.statusCode === 200) expect(done.json().fare.amountMinor, "ended at the old preview price").toBe(newFare);
    else expect(done.json().reason).toBe("price_changed");
  });
});
