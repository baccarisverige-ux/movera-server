import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { seedTestPhones, TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { readEnv } from "../../src/env.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { EstimateRouter } from "../../src/maps/routing.js";
import { rideHandlers } from "../../src/trips/ride.js";
import { previewPriceKey } from "../../src/trips/ride/finish.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, signIn, SODERMALM } from "../support/world.js";

/**
 * R13 (owner 2026-12-24, plan/reports/server-routes/PROOF-ORDER.md R13; red test by account 2 Fable 2, zz_audit_g2, built
 * on the set-up of the driver group 8 test): a complete preview made before a later change of the ride is never the price.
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
const SPOT_A = { lat: 59.3335, lng: 18.0655 };
const BROMMA = { address: "Brommaplan", lat: 59.3383, lng: 17.9393 };
const FR_TIPS = [100, 200, 500].map((amountMinor) => ({ amount: { amountMinor, currency: "EUR" }, enabled: true }));

type Doc = Record<string, unknown>;
const driverA = { id: "", headers: {} as Record<string, string> };
let rider: Record<string, string>;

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
  driverA.headers = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
  await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now }).where("driver_id", "=", driverA.id).execute();
  await moveTo(SPOT_A);
});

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

describe("R13: every change of the ride after the preview voids it", () => {
  const changeRoute = async (tripId: string, v: number, dropoff: Doc, stops: Doc[]) => {
    const q = await call(app, "POST", `/trips/${tripId}/route-quote`, rider, { expectedVersion: v, dropoff, stops });
    expect(q.statusCode, q.body).toBe(201);
    const asked = await call(app, "PATCH", `/trips/${tripId}`, rider, { expectedVersion: v, routeQuoteId: q.json().routeQuoteId });
    expect(asked.statusCode, asked.body).toBe(200);
    const driverSide = await view(tripId, driverA.headers);
    const acc = await step(tripId, "route-change/accept", driverSide.version, { changeId: driverSide.routeChange.changeId });
    expect(acc.statusCode, acc.body).toBe(200);
    return acc.json() as { version: number; fare: { amountMinor: number } };
  };

  it("a stop added after the preview: 409 price_changed with a fresh preview; that preview completes at the new price", async () => {
    const trip = await accepted();
    const v = await onBoard(trip);
    const old = (await call(app, "GET", `/driver/trips/${trip.tripId}/complete-preview`, driverA.headers)).json();
    const changed = await changeRoute(trip.tripId, v, SODERMALM, [{ address: "Brommaplan", lat: BROMMA.lat, lng: BROMMA.lng }]);
    const refused = await step(trip.tripId, "complete", changed.version, { previewId: old.previewId, cashCollected: old.cashDue });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().reason).toBe("price_changed");
    const fresh = refused.json().preview;
    expect(fresh.previewId).not.toBe(old.previewId);
    const done = await step(trip.tripId, "complete", changed.version, { previewId: fresh.previewId, cashCollected: fresh.cashDue });
    expect(done.statusCode, done.body).toBe(200);
    // The price shown on the fresh sheet is the price the ride ends at.
    expect(done.json().fare.amountMinor).toBe(fresh.total.amountMinor);
  });

  it.each([
    ["more", 0, 300],
    ["less", 300, 0],
  ])("the paid waiting changed by an admin to %s after the preview: 409 price_changed with a fresh preview at the new price", async (_how, before, after) => {
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const trip = await accepted();
    let v = await onBoard(trip);
    const waiting = async (waitingSeconds: number) => {
      const res = await call(app, "POST", `/admin/trips/${trip.tripId}/adjust`, admin.headers, { expectedVersion: v, waitingSeconds, reason: "The clock was wrong" });
      expect(res.statusCode, res.body).toBe(200);
      v = res.json().version;
      return res.json().fare.amountMinor as number;
    };
    const shown = await waiting(before);
    await moveTo(SODERMALM, 60);
    const old = (await call(app, "GET", `/driver/trips/${trip.tripId}/complete-preview`, driverA.headers)).json();
    expect(old.total.amountMinor).toBe(shown);
    const fare = await waiting(after);
    expect(Math.sign(fare - shown)).toBe(Math.sign(after - before));
    const refused = await step(trip.tripId, "complete", v, { previewId: old.previewId, cashCollected: old.cashDue });
    expect([refused.statusCode, refused.json().reason], refused.body).toEqual([409, "price_changed"]);
    const fresh = refused.json().preview;
    expect([fresh.total.amountMinor, fresh.cashDue.amountMinor]).toEqual([fare, fare]);
    const done = await step(trip.tripId, "complete", v, { previewId: fresh.previewId, cashCollected: fresh.cashDue });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().fare.amountMinor).toBe(fare);
  });

  it.each([
    ["at the drop-off", false],
    ["at an early end, priced again", true],
  ])("a driver bonus given by an admin after the preview, %s: 409 price_changed, then the right driver total and commission", async (_where, early) => {
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const trip = await accepted(NORRMALM, BROMMA);
    const v = await onBoard(trip);
    if (!early) await moveTo(BROMMA, 60);
    const old = (await call(app, "GET", `/driver/trips/${trip.tripId}/complete-preview`, driverA.headers)).json();
    expect(old.repriced === true).toBe(early);
    const given = await call(app, "POST", `/admin/trips/${trip.tripId}/driver-bonus`, admin.headers, { expectedVersion: v, amount: { amountMinor: 1000, currency: "SEK" } });
    expect(given.statusCode, given.body).toBe(200);
    const refused = await step(trip.tripId, "complete", given.json().version, { previewId: old.previewId, cashCollected: old.cashDue });
    expect([refused.statusCode, refused.json().reason], refused.body).toEqual([409, "price_changed"]);
    const fresh = refused.json().preview;
    // The rider's price is the same; only the driver's total has the bonus.
    expect([fresh.total, fresh.cashDue, fresh.driverTotal.amountMinor]).toEqual([old.total, old.cashDue, old.driverTotal.amountMinor + 1000]);
    const done = await step(trip.tripId, "complete", given.json().version, { previewId: fresh.previewId, cashCollected: fresh.cashDue });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().driverTotal).toEqual(fresh.driverTotal);
    const row = await database.db.selectFrom("trips").select(["fare_minor", "driver_earnings_minor", "pickup_pay_minor", "driver_bonus_minor", "commission_minor"]).where("trip_id", "=", trip.tripId).executeTakeFirstOrThrow();
    const booked = await database.db.selectFrom("earnings_entries").select("commission_minor").where("trip_id", "=", trip.tripId).where("kind", "=", "trip").executeTakeFirstOrThrow();
    expect(Number(row.driver_bonus_minor)).toBe(1000);
    expect(Number(row.commission_minor)).toBe(Number(booked.commission_minor));
  });

  it("the clock of a stop that runs on after the preview changes nothing: complete ends at the frozen preview price", async () => {
    const trip = await accepted(NORRMALM, SODERMALM, [BROMMA]);
    const v = await onBoard(trip);
    await moveTo(BROMMA, 300);
    const at = await call(app, "POST", `/driver/trips/${trip.tripId}/stops/0/arrive`, driverA.headers, { expectedVersion: (await view(trip.tripId, driverA.headers)).version });
    expect(at.statusCode, at.body).toBe(200);
    expect(at.json().version).toBeGreaterThanOrEqual(v);
    await moveTo(BROMMA, 300);
    const preview = (await call(app, "GET", `/driver/trips/${trip.tripId}/complete-preview`, driverA.headers)).json();
    await moveTo(BROMMA, 100);
    const later = (await call(app, "GET", `/trips/${trip.tripId}`, driverA.headers)).json();
    const done = await step(trip.tripId, "complete", later.version, { previewId: preview.previewId, cashCollected: preview.cashDue });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().fare.amountMinor).toBe(preview.total.amountMinor);
    expect(preview.fareLines.map((l: { code: string }) => l.code)).toContain("stop_waiting");
  });

  it("no change after the preview: complete ends at the frozen preview price, as before", async () => {
    const trip = await accepted();
    const v = await onBoard(trip);
    const preview = (await call(app, "GET", `/driver/trips/${trip.tripId}/complete-preview`, driverA.headers)).json();
    await moveTo(SODERMALM, 60);
    const done = await step(trip.tripId, "complete", v, { previewId: preview.previewId, cashCollected: preview.cashDue });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().fare.amountMinor).toBe(preview.total.amountMinor);
  });

  it("a preview written by an older server copy (no price key) keeps today's rule", async () => {
    const trip = await accepted();
    const v = await onBoard(trip);
    const preview = (await call(app, "GET", `/driver/trips/${trip.tripId}/complete-preview`, driverA.headers)).json();
    await database.db.updateTable("complete_previews").set({ price_key: null }).where("trip_id", "=", trip.tripId).execute();
    const done = await step(trip.tripId, "complete", v, { previewId: preview.previewId, cashCollected: preview.cashDue });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().fare.amountMinor).toBe(preview.total.amountMinor);
  });

  it("the key moves with the payment method, the surge and the admin's pay change, never with the version or the time", async () => {
    const trip = await accepted();
    await onBoard(trip);
    const row = await database.db.selectFrom("trips").selectAll().where("trip_id", "=", trip.tripId).executeTakeFirstOrThrow();
    const key = previewPriceKey(row);
    expect(previewPriceKey({ ...row, version: row.version + 5, updated_at: new Date(clock.now.getTime() + 60_000) })).toBe(key);
    expect(previewPriceKey({ ...row, payment_method: "card" })).not.toBe(key);
    expect(previewPriceKey({ ...row, surge_multiplier: "1.5" })).not.toBe(key);
    expect(previewPriceKey({ ...row, driver_adjustments_minor: "500" })).not.toBe(key);
  });
});
