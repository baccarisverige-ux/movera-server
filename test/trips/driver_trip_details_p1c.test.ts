import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { seedTestPhones, TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { readEnv } from "../../src/env.js";
import { newId } from "../../src/ids.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { EstimateRouter } from "../../src/maps/routing.js";
import { schemaProblem } from "../../src/contract/schemas.js";
import { rideHandlers } from "../../src/trips/ride.js";
import { LINE_GROUPS, maskedAddress } from "../../src/trips/ride/tripDetails.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { call, NORRMALM, signIn, SODERMALM } from "../support/world.js";

/**
 * v0.18.226 P1c (contract.json#driverTripDetails; owner 2026-12-16, Rules mockups/receipts-2026-12-16/driver-trip-details-sv-v5-*):
 * GET /driver/trips/{tripId}/details — the driver app's Trip details page and the waybill of ONE past trip. Fail-before: the
 * route did not exist (404 on every call below). Every trip kind: cash, card, a rider cancel with a fee share, a no-show,
 * the rider's early end, a refund taken from the driver, a booked ride, a fleet member's ride (fleetPayoutWhole); the rows
 * add up on every paid end (passengerPaid − moveraKeepsNow + tip = driverTotal = earned); nobody but the trip's own driver
 * reads it; GET /driver/trips (the old app's read) is unchanged. Stockholm (SEK); a Paris row (EUR) for the currency.
 */

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
let admin: Record<string, string>;
const clock = { now: new Date("2026-12-16T10:00:00Z") };
const router = new EstimateRouter();
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const SPOT_A = { lat: 59.3335, lng: 18.0655 };
const NEAR_SODER = { lat: 59.3182, lng: 18.0718 };
type Doc = Record<string, unknown>;
type Money = { amountMinor: number; currency: string };
const driverA = { id: "", headers: {} as Record<string, string> };
const driverB = { id: "", headers: {} as Record<string, string> };
let rider: Record<string, string>;

async function publish(doc: "rider_app_config" | "driver_app_config" | "pricing" | "dispatch", zoneId: string, document: Doc) {
  const current = await database.db.selectFrom("config_live").select("version").where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  const version = (current?.version ?? 0) + 1;
  await database.db.deleteFrom("config_live").where("doc", "=", doc).where("zone_id", "=", zoneId).execute();
  await database.db.insertInto("config_live").values({ doc, zone_id: zoneId, version, document: JSON.stringify({ ...document, version }), published_at: clock.now, published_by: null }).execute();
}

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db);
  await database.db.insertInto("config_live").values({ doc: "pricing", zone_id: "Z001", version: 1, document: JSON.stringify(sample("pricing_document")), published_at: clock.now, published_by: null }).execute();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "p1c-test-secret".padEnd(48, "p") }), logger: false, db: database.db, clock: () => clock.now, router });
  await publish("dispatch", "Z001", sample("dispatch_document"));
  await publish("driver_app_config", "Z001", sample("driver_app_config"));
  await publish("rider_app_config", "Z001", sample("rider_app_config"));
  worker = new TimerWorker(database.db, { handlers: { ...dispatchHandlers, ...rideHandlers }, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const a = await database.db.transaction().execute((trx) => seedDriver(trx, { phone: TEST_PHONES[1]!, firstName: "Driver A", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "P1C00", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
  const b = await database.db.transaction().execute((trx) => seedDriver(trx, { phone: TEST_PHONES[2]!, firstName: "Driver B", make: "Kia", model: "Niro", year: 2022, color: "White", plate: "P1C01", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
  driverA.id = a.driverId;
  driverB.id = b.driverId;
  await database.db.updateTable("vehicles").set({ seats: 4 }).where("vehicle_id", "=", a.vehicleId).execute();
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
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
  await database.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  driverA.headers = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
  driverB.headers = (await signIn(app, TEST_PHONES[2]!, "driver")).headers;
  await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now }).where("driver_id", "=", driverA.id).execute();
  await database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", driverB.id).execute();
  await moveTo(SPOT_A);
});

const step = (tripId: string, path: string, version: number, body: Doc = {}) => call(app, "POST", `/trips/${tripId}/${path}`, driverA.headers, { expectedVersion: version, ...body });
async function details(tripId: string, who: Record<string, string> = driverA.headers) {
  const res = await call(app, "GET", `/driver/trips/${tripId}/details`, who);
  // Every 200 answer is exactly the contract's DriverTripDetails (openapi part 2346).
  if (res.statusCode === 200) expect(schemaProblem("DriverTripDetails", res.json())).toBeNull();
  return res;
}
const version = async (tripId: string) => (await database.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).version;

async function accepted() {
  const quote = (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
  const res = await call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" });
  expect(res.statusCode, res.body).toBe(201);
  await worker.runDue();
  const [offer] = (await call(app, "GET", "/driver/offers", driverA.headers)).json().items;
  const acc = await call(app, "POST", `/offers/${offer.offerId}/accept`, driverA.headers, { expectedVersion: offer.version });
  expect(acc.statusCode, acc.body).toBe(200);
  return { tripId: res.json().tripId as string, version: acc.json().version as number };
}
async function onBoard(trip: { tripId: string; version: number }) {
  let v = trip.version;
  for (const [path, at] of [["head-to-pickup", null], ["arrive", NORRMALM], ["board", null], ["start", null]] as const) {
    if (at) await moveTo(at);
    const res = await step(trip.tripId, path, v);
    expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
    v = res.json().version;
  }
  return v;
}

/**
 * Owner 2026-12-16 (replaces Q6's net fee): the three rows need NOT add up. Movera fee = Movera's REAL commission on the
 * ride, never negative, = fare − debtCollected − driverEarnings of the stored row (not changed by refunds, pay changes or
 * credit); your earnings = his entries without the tip; the tip is its own row, counted once.
 */
async function rowsOk(s: Record<string, Money | unknown>, tripId: string) {
  const n = (k: string) => (s[k] as Money | undefined)?.amountMinor ?? 0;
  const row = await database.db.selectFrom("trips").select(["fare_minor", "driver_earnings_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  expect(n("moveraCommission")).toBeGreaterThanOrEqual(0);
  expect(n("moveraCommission")).toBe(Math.max(0, Number(row.fare_minor) - n("debtCollected") - Number(row.driver_earnings_minor ?? 0)));
  expect(s["moveraFeeShown"]).toBeUndefined();
  expect(n("earnings") + n("tip")).toBe(n("driverTotal"));
  expect(n("earned")).toBe(n("driverTotal"));
  // The fare lines the rider pays are the fare: base + extras + discount + the earlier fee.
  const lines = s["lines"] as Array<{ group: string; amount: Money }>;
  const riderSum = lines.filter((l) => l.group !== "driverOnly").reduce((a, l) => a + l.amount.amountMinor, 0);
  expect(riderSum).toBe(n("fare"));
  expect(n("base") + n("extras") + n("discount") + n("debtCollected")).toBe(n("fare"));
  expect(n("passengerPaid") + n("moveraCredit") + n("refunded") + n("debtCollected")).toBe(n("fare"));
  paidSummaries.push({ s, tripId });
}
const paidSummaries: Array<{ s: Record<string, unknown>; tripId: string }> = [];
/** Owner Q6 report: the three numbers the page would show in the awkward cases (printed at the end for the supervisor). */
const awkward: Record<string, unknown> = {};

describe("P1c GET /driver/trips/{tripId}/details: a real cash trip (Stockholm, SEK)", () => {
  it("completed in cash, a cash tip, a refund taken from him and a pay change: every row of the page and the owner fee case 5", async () => {
    const trip = await accepted();
    const v = await onBoard(trip);
    await moveTo(SODERMALM, 600);
    const preview = (await call(app, "GET", `/driver/trips/${trip.tripId}/complete-preview`, driverA.headers)).json();
    const done = await step(trip.tripId, "complete", v, { previewId: preview.previewId, cashCollected: preview.cashDue });
    expect(done.statusCode, done.body).toBe(200);
    const fresh = await details(trip.tripId);
    expect(fresh.statusCode, fresh.body).toBe(200);
    await rowsOk(fresh.json().summary, trip.tripId);
    // Owner fee case 5 (before the refund): 95,00 / Movera fee 25,78 / your earnings 70,27.
    expect(fresh.json().summary).toMatchObject({ passengerPaid: { amountMinor: 9_500 }, moveraCommission: { amountMinor: 2_578 }, earnings: { amountMinor: 7_027 } });

    expect((await call(app, "POST", `/trips/${trip.tripId}/tip`, rider, { amount: { amountMinor: 2000, currency: "SEK" }, method: "cash" })).statusCode).toBe(201);
    admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const refund = await call(app, "POST", `/admin/trips/${trip.tripId}/refund`, admin, { expectedVersion: await version(trip.tripId), amount: { amountMinor: 5000, currency: "SEK" }, reason: "Long detour", fromDriver: true });
    expect(refund.statusCode, refund.body).toBe(201);
    const pay = await call(app, "POST", `/admin/trips/${trip.tripId}/driver-pay`, admin, { expectedVersion: await version(trip.tripId), change: { amountMinor: 1000, currency: "SEK" }, reason: "Traffic" });
    expect(pay.statusCode, pay.body).toBe(200);

    const res = await details(trip.tripId);
    expect(res.statusCode, res.body).toBe(200);
    const d = res.json();
    const s = d.summary;
    expect(d).toMatchObject({ tripId: trip.tripId, status: "completed", kind: "live", booked: false, paymentMethod: "cash", cardNoCollect: false, riderFirstName: expect.any(String) });
    // Owner Q1: the history hides the exact place (street without number + town, point to 3 decimals); the waybill keeps it.
    expect(d.pickup).toEqual({ address: maskedAddress(NORRMALM.address), lat: 59.333, lng: 18.065 });
    expect(d.dropoff).toEqual({ address: maskedAddress(SODERMALM.address), lat: 59.314, lng: 18.074 });
    expect(d.stops).toEqual([]);
    // The waybill keeps the full address text, without a point (the sheet draws no map).
    expect(d.waybill.pickup).toEqual({ address: NORRMALM.address });
    expect(d.waybill.dropoff).toEqual({ address: SODERMALM.address });
    expect(d.pickedUp).toBe(true);
    // Owner Q2: the call button only while the 1-hour window is open (inAppCalls.callOpenUntil).
    expect(Date.parse(d.callOpenUntil) - Date.parse(d.endedAt)).toBe(60 * 60_000);
    expect(Date.parse(d.endedAt) - Date.parse(d.pickedUpAt)).toBe(d.durationSeconds * 1000);
    expect(d.durationSeconds).toBeGreaterThanOrEqual(600);
    expect(d.end).toEqual({ endedEarly: false });
    // Money: the server's own numbers, the same as his trip view.
    const trip2 = (await call(app, "GET", `/trips/${trip.tripId}`, driverA.headers)).json();
    expect(s.fare).toEqual(trip2.fare);
    expect(s.moveraKeepsNow).toEqual(trip2.moveraKeepsNow);
    expect(s.driverTotal).toEqual(trip2.driverTotal);
    expect(s.tip).toEqual({ amountMinor: 2000, currency: "SEK" });
    // P1b point 1 (today's screen shows the tip twice: "Dina intäkter" = earned with the tip, and the Tip row): earnings has no tip.
    expect(s.earnings.amountMinor).toBe(s.earned.amountMinor - 2000);
    // After the refund taken from him + an admin +10 kr: 45,00 / 25,78 (the ledger's commission does not move) / 43,84.
    expect(s).toMatchObject({ passengerPaid: { amountMinor: 4_500 }, moveraCommission: { amountMinor: 2_578 }, earnings: { amountMinor: 4_384 } });
    awkward.refundFromDriver = { passengerPaid: s.passengerPaid, moveraCommission: s.moveraCommission, earnings: s.earnings, tip: s.tip, refunded: s.refunded, driverAdjustments: s.driverAdjustments };
    expect(s.refunded).toEqual({ amountMinor: 5000, currency: "SEK" });
    expect(s.driverAdjustments.amount).toEqual(trip2.driverAdjustments);
    expect(s.driverAdjustments.reasons).toEqual(["Long detour"]);
    expect(s.cashCollected.amountMinor).toBe(preview.cashDue.amountMinor + 2000);
    expect(s.owedToMovera).toEqual(trip2.finish.owedToMovera);
    expect(s.base.amountMinor).toBeGreaterThan(0);
    for (const l of s.lines) expect(l.group).toBe(LINE_GROUPS[l.code] ?? "extras");
    await rowsOk(s, trip.tripId);
    // Waybill of this one past trip.
    expect(d.waybill).toMatchObject({ issuedAt: expect.any(String), driverFirstName: "Driver A", vehicle: { make: "Volvo", model: "V60", plate: "P1C00" }, seats: 4, matchedVia: expect.stringMatching(/^(radar|exclusive|assigned|reservation|next_trip)$/) });
    // Nobody else: another driver, a rider, no token; a bad id.
    expect((await details(trip.tripId, driverB.headers)).statusCode).toBe(404);
    expect((await details(trip.tripId, driverB.headers)).json()).toMatchObject({ code: "not_found", reason: "trip_not_found" });
    expect((await details(trip.tripId, rider)).statusCode).toBe(403);
    expect((await details(trip.tripId, {})).statusCode).toBe(401);
    expect((await details("bad id!", driverA.headers)).statusCode).toBe(400);
  });

  it("the rider's early end: end.endedEarly with who ended it, the rows are the server's numbers", async () => {
    const trip = await accepted();
    const v = await onBoard(trip);
    await moveTo(NEAR_SODER, 300);
    const ended = await call(app, "POST", `/trips/${trip.tripId}/end-early`, rider, { expectedVersion: v, reasonCode: "plans_changed" });
    expect(ended.statusCode, ended.body).toBe(200);
    const d = (await details(trip.tripId)).json();
    expect(d.status).toBe("cancelled_by_rider");
    expect(d.end).toEqual({ endedEarly: true, endedBy: "rider", reasonCode: "plans_changed" });
    expect(d.summary.passengerPaid).toBeDefined();
    await rowsOk(d.summary, trip.tripId);
  });
});

describe("P1c details: the other trip kinds (seeded rows, as GET /driver/trips reads them)", () => {
  let riderId = "";
  async function seeded(status: string, set: Doc, entries: Array<[string, number, number | null]>, driverId = driverA.id, kind: "live" | "scheduled" = "live") {
    if (!riderId) riderId = await insertRider(database.db);
    const id = await insertTrip(database.db, riderId, { status, driverId, kind });
    await database.db.updateTable("trips").set({ ended_at: clock.now, accepted_at: new Date(clock.now.getTime() - 1800_000), ...set }).where("trip_id", "=", id).execute();
    for (const [k, amount, cash] of entries) {
      await database.db.insertInto("earnings_entries").values({ entry_id: newId("ern"), driver_id: driverId, trip_id: id, kind: k as never, currency: (set["currency"] as string) ?? "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: cash, at: clock.now }).execute();
    }
    return id;
  }
  const lines = (...l: Array<[string, number]>) => JSON.stringify(l.map(([code, amountMinor]) => ({ code, amount: { amountMinor, currency: "SEK" } })));

  it("card: cardNoCollect, no cash rows", async () => {
    const id = await seeded("completed", { payment_method: "card", payment_status: "captured", fare_minor: 25_000, fare_lines: lines(["base", 20_000], ["waiting", 2_000], ["airport", 3_000]), driver_earnings_minor: 20_000, commission_minor: 5_000, boarded_at: new Date(clock.now.getTime() - 900_000) }, [["trip", 20_000, null]]);
    const d = (await details(id)).json();
    expect(d).toMatchObject({ paymentMethod: "card", cardNoCollect: true, durationSeconds: 900 });
    expect(d.summary).toMatchObject({ base: { amountMinor: 20_000 }, extras: { amountMinor: 5_000 }, waiting: { amountMinor: 2_000 }, passengerPaid: { amountMinor: 25_000 }, moveraKeepsNow: { amountMinor: 5_000 } });
    expect(d.summary.cashCollected).toBeUndefined();
    expect(d.pickedUp).toBe(true);
    expect(d.waybill).toMatchObject({ pickup: { address: "Pickup" }, issuedAt: expect.any(String) });
    expect(d.summary.owedToMovera).toBeUndefined();
    await rowsOk(d.summary, id);
  });

  it("a cash trip that collected the rider's earlier fee and had pickup pay + a bonus: the fee is not his (owner fee case 4)", async () => {
    const id = await seeded("completed", { payment_method: "cash", payment_status: "captured", fare_minor: 30_000, fare_lines: lines(["base", 25_000], ["outstanding_fee", 5_000], ["pickup_pay", 1_500], ["driver_bonus", 4_000]), driver_earnings_minor: 20_000, pickup_pay_minor: 1_500, driver_bonus_minor: 4_000, commission_minor: 5_000, cash_collected_minor: 30_000, ended_by_command: "complete" }, [["trip", 20_000, 30_000], ["pickup_pay", 1_500, null], ["bonus", 4_000, null]]);
    const s = (await details(id)).json().summary;
    expect(s).toMatchObject({ debtCollected: { amountMinor: 5_000 }, pickupPay: { amountMinor: 1_500 }, driverBonus: { amountMinor: 4_000 }, passengerPaid: { amountMinor: 25_000 }, cashCollected: { amountMinor: 30_000 } });
    expect(s.lines.filter((l: { group: string }) => l.group === "driverOnly").map((l: { code: string }) => l.code)).toEqual(["pickup_pay", "driver_bonus"]);
    // He holds 300 kr cash, earned 255 kr: he owes Movera 45 kr.
    expect(s.owedToMovera).toEqual({ amountMinor: 4_500, currency: "SEK" });
    // Owner fee case 4: 250,00 / Movera fee 50,00 (300 − 50 earlier fee − 200 trip earnings) / your earnings 255,00.
    expect(s).toMatchObject({ moveraCommission: { amountMinor: 5_000 }, earnings: { amountMinor: 25_500 } });
    awkward.earlierFeeWithBonus = { passengerPaid: s.passengerPaid, moveraCommission: s.moveraCommission, earnings: s.earnings, debtCollected: s.debtCollected, pickupPay: s.pickupPay, driverBonus: s.driverBonus };
    await rowsOk(s, id);
  });

  it("a rider cancel with a fee share: no passenger-paid / Movera rows (not a paid end), earned = his fee share, the cancellation as his trip view has it", async () => {
    const fee = { amountMinor: 4_500, currency: "SEK" };
    const id = await seeded("cancelled_by_rider", { payment_method: "cash", fare_minor: 4_500, fare_lines: lines(["cancel_fee", 4_500]), driver_earnings_minor: 3_000, commission_minor: 1_500, ended_by_command: "cancel", cancellation: JSON.stringify({ actor: "rider", reasonCode: "plans_changed", at: clock.now.toISOString(), fee, feeKind: "cancel", feeStatus: "owed", driverShare: { amountMinor: 3_000, currency: "SEK" } }) }, [["fee_share", 3_000, null]]);
    const d = (await details(id)).json();
    expect(d.status).toBe("cancelled_by_rider");
    expect(d.end).toBeUndefined();
    expect(d.cancellation).toMatchObject({ actor: "rider", fee, driverShare: { amountMinor: 3_000 } });
    expect(d.summary.earned).toEqual({ amountMinor: 3_000, currency: "SEK" });
    expect(d.summary.passengerPaid).toBeUndefined();
    expect(d.summary.moveraKeepsNow).toBeUndefined();
    expect(d.pickedUpAt).toBeUndefined();
    expect(d.durationSeconds).toBeUndefined();
    // Owner 2026-12-16 (cancelled picture) + ruling: no pickup = no ride = no waybill, no ride check, no call.
    expect(d.pickedUp).toBe(false);
    expect(d.waybill).toBeUndefined();
    expect(d.rideCheck).toBeUndefined();
    expect(d.callOpenUntil).toBeUndefined();
    expect(d.summary).toMatchObject({ cancelFee: fee, earnings: { amountMinor: 3_000 }, moveraCommission: { amountMinor: 1_500 } });
    awkward.cancelFeeShare = { cancelFee: d.summary.cancelFee, moveraCommission: d.summary.moveraCommission, earnings: d.summary.earnings, feeStatus: "owed" };
  });

  it("a no-show: the fee share is his earnings; no paid-end rows", async () => {
    const id = await seeded("no_show", { payment_method: "cash", fare_minor: 5_000, fare_lines: lines(["cancel_fee", 5_000]), driver_earnings_minor: 4_000, ended_by_command: "no_show", cancellation: JSON.stringify({ actor: "driver", reasonCode: "rider_no_show", at: clock.now.toISOString(), fee: { amountMinor: 5_000, currency: "SEK" }, feeStatus: "owed", feeKind: "no_show", driverShare: { amountMinor: 4_000, currency: "SEK" } }), commission_minor: 1_000 }, [["fee_share", 4_000, null]]);
    const d = (await details(id)).json();
    expect(d.status).toBe("no_show");
    expect(d.pickedUp).toBe(false);
    expect(d.waybill).toBeUndefined();
    expect(d.summary.earned).toEqual({ amountMinor: 4_000, currency: "SEK" });
    expect(d.summary.passengerPaid).toBeUndefined();
    // Owner fee case 7: no-show fee 50,00 / Movera fee 10,00 (the stored fee part) / your earnings 40,00.
    expect(d.summary).toMatchObject({ cancelFee: { amountMinor: 5_000 }, moveraCommission: { amountMinor: 1_000 }, earnings: { amountMinor: 4_000 } });
  });

  it("the Movera fee is never negative: an admin fare correction that leaves the driver's earnings above the fare shows 0,00", async () => {
    const id = await seeded("completed", { payment_method: "cash", payment_status: "captured", fare_minor: 5_000, fare_lines: lines(["base", 5_000]), driver_earnings_minor: 6_000, commission_minor: -1_000, cash_collected_minor: 5_000, boarded_at: new Date(clock.now.getTime() - 600_000) }, [["trip", 6_000, 5_000]]);
    const s = (await details(id)).json().summary;
    expect(s.moveraCommission).toEqual({ amountMinor: 0, currency: "SEK" });
    await rowsOk(s, id);
  });

  it("a booked ride: booked true, kind scheduled; Paris in euros", async () => {
    const id = await seeded("completed", { currency: "EUR", payment_method: "cash", payment_status: "captured", fare_minor: 3_000, fare_lines: JSON.stringify([{ code: "base", amount: { amountMinor: 2_500, currency: "EUR" } }, { code: "reservation_fee", amount: { amountMinor: 500, currency: "EUR" } }]), driver_earnings_minor: 2_400, commission_minor: 600, cash_collected_minor: 3_000 }, [["trip", 2_400, 3_000]], driverA.id, "scheduled");
    const d = (await details(id)).json();
    expect(d).toMatchObject({ booked: true, kind: "scheduled" });
    expect(d.summary).toMatchObject({ currency: "EUR", base: { amountMinor: 2_500, currency: "EUR" }, extras: { amountMinor: 500, currency: "EUR" }, earned: { amountMinor: 2_400, currency: "EUR" } });
    await rowsOk(d.summary, id);
  });

  it("a fleet member's ride (fleetPayoutWhole): his own numbers, exactly as an own driver's; the fleet owner may not read it", async () => {
    const fleetId = newId("flt");
    await database.db.insertInto("fleets").values({ fleet_id: fleetId, owner_driver_id: driverB.id, name: "P1C Fleet AB", org_number: "556000-0000", address: "Gatan 1", country: "SE", city_id: "stockholm", zone_id: "Z001", created_at: clock.now, updated_at: clock.now } as never).execute();
    await database.db.updateTable("drivers").set({ fleet_id: fleetId }).where("driver_id", "=", driverA.id).execute();
    try {
      const id = await seeded("completed", { payment_method: "cash", payment_status: "captured", fare_minor: 11_000, fare_lines: lines(["base", 9_500], ["extras", 1_500]), driver_earnings_minor: 8_250, commission_minor: 2_750, cash_collected_minor: 11_000 }, [["trip", 8_250, 11_000]]);
      const d = (await details(id)).json();
      expect(d.summary).toMatchObject({ earned: { amountMinor: 8_250 }, passengerPaid: { amountMinor: 11_000 }, moveraKeepsNow: { amountMinor: 2_750 }, base: { amountMinor: 9_500 }, extras: { amountMinor: 1_500 }, cashCollected: { amountMinor: 11_000 } });
      await rowsOk(d.summary, id);
      expect((await details(id, driverB.headers)).statusCode).toBe(404);
    } finally {
      await database.db.updateTable("drivers").set({ fleet_id: null }).where("driver_id", "=", driverA.id).execute();
    }
  });

  it("owner fee case: a bonus larger than the commission → Movera fee = the ride commission 20,00 (never negative), earnings 120,00", async () => {
    const id = await seeded("completed", { payment_method: "cash", payment_status: "captured", fare_minor: 10_000, fare_lines: lines(["base", 10_000], ["driver_bonus", 4_000]), driver_earnings_minor: 8_000, driver_bonus_minor: 4_000, commission_minor: 2_000, cash_collected_minor: 10_000, boarded_at: new Date(clock.now.getTime() - 600_000) }, [["trip", 8_000, 10_000], ["bonus", 4_000, null]]);
    const s = (await details(id)).json().summary;
    expect(s).toMatchObject({ passengerPaid: { amountMinor: 10_000 }, earnings: { amountMinor: 12_000 }, moveraCommission: { amountMinor: 2_000 } });
    await rowsOk(s, id);
    awkward.negativeFeeBonus = { passengerPaid: s.passengerPaid, moveraCommission: s.moveraCommission, earnings: s.earnings, driverBonus: s.driverBonus };
  });

  it("owner fee case: a Movera promotion credit paid part of a pay-in-car ride → passenger paid 80,00, Movera fee 27,50, earnings 82,50", async () => {
    const id = await seeded("completed", { payment_method: "cash", payment_status: "captured", fare_minor: 11_000, fare_lines: lines(["base", 9_500], ["extras", 1_500]), driver_earnings_minor: 8_250, commission_minor: 2_750, movera_credit_minor: 3_000, cash_collected_minor: 8_000, boarded_at: new Date(clock.now.getTime() - 600_000) }, [["trip", 8_250, 8_000], ["movera_credit", 3_000, null]]);
    const s = (await details(id)).json().summary;
    expect(s).toMatchObject({ fare: { amountMinor: 11_000 }, moveraCredit: { amountMinor: 3_000 }, passengerPaid: { amountMinor: 8_000 }, earnings: { amountMinor: 8_250 }, moveraCommission: { amountMinor: 2_750 } });
    await rowsOk(s, id);
    awkward.moveraPromotion = { fare: s.fare, moveraCredit: s.moveraCredit, passengerPaid: s.passengerPaid, moveraCommission: s.moveraCommission, earnings: s.earnings };
  });

  it("maskedAddress: street without the house number + town; country, region and postal code dropped (SE, FR, TN)", () => {
    expect(maskedAddress("Storgatan 12, 151 72 Södertälje, Sverige")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Stationsvägen 3B, Södertälje")).toBe("Stationsvägen, Södertälje");
    expect(maskedAddress("Drottninggatan 10-12, 111 51 Stockholm, Stockholms län, Sweden")).toBe("Drottninggatan, Stockholm");
    expect(maskedAddress("12 bis Rue de Rivoli, 75001 Paris, France")).toBe("Rue de Rivoli, Paris");
    expect(maskedAddress("Avenue Habib Bourguiba, Tunis, Gouvernorat Tunis, Tunisie")).toBe("Avenue Habib Bourguiba, Tunis");
    expect(maskedAddress("Sergels torg")).toBe("Sergels torg");
    expect(maskedAddress("Arlanda Terminal 5, Sigtuna kommun")).toBe("Arlanda Terminal");
    expect(maskedAddress("Arlanda Terminal 5")).toBe("Arlanda Terminal");
    expect(maskedAddress("")).toBe("");
    // Supervisor a: a number that is part of the street NAME (a date) stays; every house / flat number goes (privacy first).
    expect(maskedAddress("12 Avenue du 8 Mai 1945, 69008 Lyon, France")).toBe("Avenue du 8 Mai 1945, Lyon");
    expect(maskedAddress("3 Rue du 4 Septembre, 75002 Paris")).toBe("Rue du 4 Septembre, Paris");
    expect(maskedAddress("Väg 73, Nynäshamn")).toBe("Väg, Nynäshamn");
    expect(maskedAddress("E4, Södertälje")).toBe("E4, Södertälje");
    expect(maskedAddress("Storgatan 12 lgh 1101, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan 12 Södertälje")).toBe("Storgatan Södertälje");
    expect(maskedAddress("Rue de Mars 5, Paris")).toBe("Rue de Mars, Paris");
    // Supervisor 1b-1: any token with a digit goes, except a road code (letters then digits) and the date rule.
    expect(maskedAddress("Rue Victor Hugo N°12, Lyon")).toBe("Rue Victor Hugo, Lyon");
    expect(maskedAddress("Rue Victor Hugo n° 12, Lyon")).toBe("Rue Victor Hugo, Lyon");
    expect(maskedAddress("Storgatan nr12, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan nr 12, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("12bis Rue de la Paix, Paris")).toBe("Rue de la Paix, Paris");
    expect(maskedAddress("Storgatan 12:a, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan 12A-C, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan 5 3tr, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("Storgatan 4:e, Södertälje")).toBe("Storgatan, Södertälje");
    expect(maskedAddress("A6, Évry")).toBe("A6, Évry");
    expect(maskedAddress("N7, Fontainebleau")).toBe("N7, Fontainebleau");
    expect(maskedAddress("Route D906, Sens")).toBe("Route D906, Sens");
    expect(maskedAddress("RN7, Avignon")).toBe("RN7, Avignon");
  });

  it("ended AFTER the pickup (the driver's end on board): a ride — waybill and ride check present, the cancel note never sent", async () => {
    const check = { checkId: "rck_p1c", trigger: "long_stop", askedAt: clock.now.toISOString(), answerBy: clock.now.toISOString(), answers: { driver: "ok" } };
    const id = await seeded("cancelled_by_driver", { payment_method: "cash", payment_status: "captured", fare_minor: 6_000, fare_lines: lines(["base", 6_000]), driver_earnings_minor: 4_500, commission_minor: 1_500, cash_collected_minor: 6_000, ended_by_command: "cancel", boarded_at: new Date(clock.now.getTime() - 300_000), ride_check: JSON.stringify(check), cancellation: JSON.stringify({ actor: "driver", reasonCode: "rider_behavior", at: clock.now.toISOString(), fee: null, note: "free text from the driver" }) }, [["trip", 4_500, 6_000]]);
    const d = (await details(id)).json();
    expect(d).toMatchObject({ status: "cancelled_by_driver", pickedUp: true, end: { endedEarly: true, endedBy: "driver" }, rideCheck: check });
    expect(d.waybill).toMatchObject({ pickup: { address: "Pickup" } });
    expect(d.cancellation).toEqual({ actor: "driver", reasonCode: "rider_behavior", at: clock.now.toISOString(), fee: null });
    await rowsOk(d.summary, id);
  });

  it("a trip not ended yet is refused (409 trip_not_ended): the page is for past trips only", async () => {
    const id = await insertTrip(database.db, riderId || (riderId = await insertRider(database.db)), { status: "accepted", driverId: driverA.id });
    const res = await details(id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "invalid_transition", reason: "trip_not_ended" });
  });

  it("Movera fee never negative and = the stored ride commission on every paid end above; GET /driver/trips (the old app's read) has no new key", async () => {
    expect(paidSummaries.length).toBeGreaterThanOrEqual(10);
    console.log("P1C-AWKWARD " + JSON.stringify(awkward));
    for (const { s, tripId } of [...paidSummaries]) await rowsOk(s, tripId);
    const list = (await call(app, "GET", "/driver/trips?limit=50", driverA.headers)).json();
    for (const item of list.items) for (const key of ["summary", "waybill", "pickedUpAt", "durationSeconds", "cardNoCollect", "booked"]) expect(item[key]).toBeUndefined();
  });
});
