import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { countDay } from "../../src/admin/kpis.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { standardKey } from "../../src/config/service.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { fixMoveraCredit } from "../../src/finance/moveraCredit.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { commissionOf } from "../../src/rules/commission.js";
import { chargeRiderFee } from "../../src/trips/ride/money.js";
import { completeTrip, creditTrip } from "../../src/trips/ride/finish.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld } from "../support/world.js";

/**
 * Rider wallet on pay-in-car trips (Rules plan/WALLET-STEPS-S2.md step b1 + owner notes 2026-12-09), stacked on the
 * Lane B Movera credit ledger (v0.18.209). The rider's Movera balance pays first on a pay-in-car trip, per ride
 * (CreateTripRequest.useWalletBalance, alias of walletFirst, default ON; a negative balance forces it ON). The cash to
 * collect is fare − Movera discount − wallet part (min 0). With CountryRules.wallet.enabled (money.wallet.enabled,
 * country standard, default OFF) the wallet part is credited to the driver as Movera credit (movera_credit, source
 * wallet), once, and reversed with a full refund. OFF = today's behaviour exactly.
 */

let database: TestDatabase;
const ADMIN = { actor: "admin" as const, subjectId: "adm_wpc" };
const NOW = new Date("2026-11-14T10:00:00Z");
const FARE = 15_000;
const DISCOUNT = 1_500;
const EARNINGS = 12_000;
const SEK = (amountMinor: number) => ({ amountMinor, currency: "SEK" });

async function setCountry(country: string, patch: Record<string, unknown>) {
  const key = standardKey(country);
  const live = await database.db.selectFrom("config_live").select(["document", "version"]).where("doc", "=", "country_rules").where("zone_id", "=", key).executeTakeFirst();
  const document = { ...((live?.document as Record<string, unknown>) ?? {}), ...patch };
  if (live) await database.db.updateTable("config_live").set({ document: JSON.stringify(document), version: Number(live.version) + 1 }).where("doc", "=", "country_rules").where("zone_id", "=", key).execute();
  else await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: key, version: 1, document: JSON.stringify(document), published_at: NOW, published_by: null }).execute();
}
const walletSetting = (enabled: boolean) => setCountry("SE", { wallet: { enabled } });

/** A pay-in-car trip on board in Z001 (SE) whose wallet part was reserved at booking/boarding, as the booking left it. */
async function onBoard(o: { wallet?: number; discount?: boolean; walletCredit?: boolean; walletFirst?: boolean; method?: "cash" | "card" } = {}) {
  const riderId = await insertRider(database.db);
  const driverId = await insertDriver(database.db);
  const id = await insertTrip(database.db, riderId, { status: "in_trip", driverId });
  const fareLines: Array<Record<string, unknown>> = [{ code: "base", amount: SEK(FARE) }];
  if (o.discount) fareLines.push({ code: "discount", amount: SEK(-DISCOUNT), paidBy: "movera" });
  const wallet = o.wallet ?? 0;
  if (wallet > 0) await database.db.transaction().execute((trx) => creditWallet(trx, riderId, SEK(wallet), null, NOW, "adjustment"));
  const rules = { walletFirst: o.walletFirst !== false, ...(o.walletCredit === undefined ? {} : { walletCredit: o.walletCredit }) };
  await database.db.updateTable("trips").set({
    zone_id: "Z001", category_id: "economy", currency: "SEK", fare_minor: FARE, booked_fare_minor: FARE, fare_lines: JSON.stringify(fareLines), driver_earnings_minor: EARNINGS,
    pickup_pay_minor: 0, driver_bonus_minor: 0, commission_minor: commissionOf(FARE, fareLines as never, EARNINGS, 0, 0), payment_method: o.method ?? "cash",
    accepted_at: new Date(NOW.getTime() - 30 * 60_000), boarded_at: new Date(NOW.getTime() - 20 * 60_000), wallet_applied_minor: o.walletFirst === false ? 0 : Math.min(wallet, FARE),
    booking_rules: JSON.stringify(rules),
  }).where("trip_id", "=", id).execute();
  let trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;
  await database.db.updateTable("trips").set({ movera_credit_minor: await fixMoveraCredit(database.db, trip) }).where("trip_id", "=", id).execute();
  trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;
  return { trip, driverId, riderId };
}

const complete = (trip: TripRow) => database.db.transaction().execute((trx) => completeTrip(trx, ADMIN, trip.trip_id, { expectedVersion: trip.version, fare: SEK(FARE) }, NOW));

async function credits(tripId: string) {
  return (await database.db.selectFrom("earnings_entries").select(["amount_minor", "credit_source"]).where("trip_id", "=", tripId).where("kind", "=", "movera_credit").orderBy("at").orderBy("entry_id").execute())
    .map((e) => ({ amount: Number(e.amount_minor), source: e.credit_source ?? "discount" }));
}
const tripEntry = async (tripId: string) => database.db.selectFrom("earnings_entries").select(["amount_minor", "cash_minor"]).where("trip_id", "=", tripId).where("kind", "=", "trip").executeTakeFirstOrThrow();
const balance = async (riderId: string) => Number((await database.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", riderId).where("currency", "=", "SEK").executeTakeFirst())?.balance_minor ?? 0);

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

describe("wallet pay-in-car: setting money.wallet.enabled OFF = today's behaviour", () => {
  it("setting_off_today_behaviour: wallet lowers the cash, no wallet credit entry, trip entry cash = cash taken", async () => {
    await walletSetting(false);
    const { trip, riderId } = await onBoard({ wallet: 4_000, walletCredit: false });
    const done = await complete(trip);
    expect(Number(done.wallet_applied_minor)).toBe(4_000);
    expect(Number(done.cash_collected_minor)).toBe(FARE - 4_000);
    expect(await credits(trip.trip_id)).toEqual([]);
    expect(Number((await tripEntry(trip.trip_id)).cash_minor)).toBe(FARE - 4_000);
    expect(await balance(riderId)).toBe(0);
  });
});

describe("wallet pay-in-car: setting ON", () => {
  beforeAll(async () => {
    await walletSetting(true);
  });

  it("wallet_part_credited_to_driver: 40 kr wallet on 150 kr → collect 110, Movera credits the driver 40 (source wallet)", async () => {
    const { trip, riderId } = await onBoard({ wallet: 4_000, walletCredit: true });
    const done = await complete(trip);
    expect(Number(done.cash_collected_minor)).toBe(FARE - 4_000);
    expect(await credits(trip.trip_id)).toEqual([{ amount: 4_000, source: "wallet" }]);
    // The driver earns on the full price: the trip entry holds the cash of the full price (cash + wallet credit).
    expect(await tripEntry(trip.trip_id)).toMatchObject({ amount_minor: String(EARNINGS), cash_minor: String(FARE) });
    expect(await balance(riderId)).toBe(0);
  });

  it("idempotent: a retried completion writes no second wallet credit", async () => {
    const { trip } = await onBoard({ wallet: 2_500, walletCredit: true });
    const done = await complete(trip);
    await database.db.transaction().execute((trx) => creditTrip(trx, done, NOW));
    await database.db.transaction().execute((trx) => creditTrip(trx, done, NOW));
    expect(await credits(trip.trip_id)).toEqual([{ amount: 2_500, source: "wallet" }]);
  });

  it("discount_and_wallet: cash = fare − discount − wallet; one discount credit and one wallet credit", async () => {
    await setCountry("SE", { moveraCredit: { enabled: true } });
    const { trip } = await onBoard({ wallet: 4_000, discount: true, walletCredit: true });
    expect(Number(trip.movera_credit_minor)).toBe(DISCOUNT);
    const done = await complete(trip);
    expect(Number(done.cash_collected_minor)).toBe(FARE - DISCOUNT - 4_000);
    const c = await credits(trip.trip_id);
    expect(c.sort((a, b) => a.source.localeCompare(b.source))).toEqual([{ amount: DISCOUNT, source: "discount" }, { amount: 4_000, source: "wallet" }]);
    // The driver's trip entry holds the cash of the full price: cash + discount credit + wallet credit.
    expect(Number((await tripEntry(trip.trip_id)).cash_minor)).toBe(FARE);
    await setCountry("SE", { moveraCredit: { enabled: false } });
  });

  it("min 0: a wallet above fare − discount → cash 0, cash + credits = fare (cap as contract 0.18.209 moveraCredit.fixedAtStart)", async () => {
    await setCountry("SE", { moveraCredit: { enabled: true } });
    const { trip } = await onBoard({ wallet: 20_000, discount: true, walletCredit: true });
    const done = await complete(trip);
    expect(Number(done.cash_collected_minor)).toBe(0);
    const c = await credits(trip.trip_id);
    expect(c.reduce((t, x) => t + x.amount, 0)).toBe(FARE);
    await setCountry("SE", { moveraCredit: { enabled: false } });
  });

  it("switch_off_pays_full: the rider's per-ride switch OFF → wallet untouched, full fare in the car, no credit", async () => {
    const { trip, riderId } = await onBoard({ wallet: 4_000, walletCredit: true, walletFirst: false });
    const done = await complete(trip);
    expect(Number(done.wallet_applied_minor)).toBe(0);
    expect(Number(done.cash_collected_minor)).toBe(FARE);
    expect(await credits(trip.trip_id)).toEqual([]);
    expect(await balance(riderId)).toBe(4_000);
  });

  it("card trip: no wallet credit (Rule D: only pay in the car)", async () => {
    const { trip } = await onBoard({ wallet: 4_000, walletCredit: true, method: "card" });
    await complete(trip);
    expect(await credits(trip.trip_id)).toEqual([]);
  });

  it("the wallet credit is not a promotion cost (KPI promotionCost counts discount credits only)", async () => {
    const day = new Date("2026-11-20T10:00:00Z");
    const { trip } = await onBoard({ wallet: 3_000, walletCredit: true });
    await database.db.updateTable("trips").set({ ended_at: day }).where("trip_id", "=", trip.trip_id).execute();
    const before = await countDay(database.db, { zone_id: "Z001", time_zone: "Europe/Stockholm", currency: "SEK" }, "2026-11-20");
    await database.db.transaction().execute((trx) => completeTrip(trx, ADMIN, trip.trip_id, { expectedVersion: trip.version, fare: SEK(FARE) }, day));
    const after = await countDay(database.db, { zone_id: "Z001", time_zone: "Europe/Stockholm", currency: "SEK" }, "2026-11-20");
    expect(after.promotionCost - before.promotionCost).toBe(0);
  });

  it("refund_reverses_wallet_credit: a full refund adds one opposite wallet entry; the refund room includes the wallet part", async () => {
    const { adminRefund } = await import("../../src/admin/trips.js");
    const SUPER = { actor: "admin", subjectId: "adm_wpc", sessionId: "s_wpc", zones: ["*"], role: "super", perms: [] } as never;
    const { trip } = await onBoard({ wallet: 4_000, walletCredit: true });
    const done = await complete(trip);
    const left = Number(done.cash_collected_minor) + Number(done.wallet_applied_minor);
    expect(left).toBe(FARE);
    await database.db.transaction().execute((trx) => adminRefund(trx, SUPER, done.trip_id, { expectedVersion: done.version, amount: SEK(left), reason: "other", destination: "wallet" } as never, NOW));
    expect((await credits(trip.trip_id)).map((x) => `${x.source}:${x.amount}`).sort()).toEqual(["wallet:-4000", "wallet:4000"]);
  });
});

describe("wallet pay-in-car: negative balance", () => {
  it("negative_balance_added_to_cash_due: a 30 kr debt is paid in the car on top of the fare, nothing credited", async () => {
    await walletSetting(true);
    const { trip, riderId } = await onBoard({ walletCredit: true });
    const owing = await insertTrip(database.db, riderId, { status: "no_show" });
    const owingRow = await database.db.selectFrom("trips").selectAll().where("trip_id", "=", owing).executeTakeFirstOrThrow();
    await database.db.transaction().execute((trx) => chargeRiderFee(trx, owingRow, "no_show", SEK(3_000), NOW));
    expect(await balance(riderId)).toBe(-3_000);
    const done = await complete(trip);
    expect(Number(done.cash_collected_minor)).toBe(FARE + 3_000);
    expect(await credits(trip.trip_id)).toEqual([]);
    expect(await balance(riderId)).toBe(0);
  });
});

/* ---------------------------------------------------------------- booking: the per-ride switch */

describe("wallet pay-in-car: booking with useWalletBalance", () => {
  let app: FastifyInstance;
  let db: TestDatabase;
  let rider: Record<string, string>;
  let riderId: string;
  const clock = { now: new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 86_400_000) };
  const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));

  beforeAll(async () => {
    db = await freshDatabase();
    app = await testWorld(db.db, db.url, clock);
    await db.db.insertInto("config_live").values([
      { doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(sample("dispatch_document")), published_at: clock.now, published_by: null },
      { doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("rider_app_config")), published_at: clock.now, published_by: null },
      { doc: "country_rules", zone_id: "standard-SE", version: 1, document: JSON.stringify({ country: "SE", currency: "SEK", wallet: { enabled: true } }), published_at: clock.now, published_by: null },
    ]).execute();
    rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    riderId = (await call(app, "GET", "/rider/profile", rider)).json().riderId;
  });
  afterAll(async () => {
    await app.close();
    await db.drop();
  });
  beforeEach(async () => {
    clock.now = new Date(clock.now.getTime() + 3600_000);
    await db.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "cancelled_by_driver", "no_show", "expired"]).execute();
    await db.db.updateTable("rider_fees").set({ status: "waived", settled_in_wallet: true }).where("status", "=", "owed").execute();
    await db.db.deleteFrom("rider_wallets").execute();
    rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  });

  async function book(extra: Record<string, unknown> = {}) {
    const q = await call(app, "POST", "/quotes", { ...rider, "x-contract-version": "0.18.85" }, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] });
    expect(q.statusCode, q.body).toBe(201);
    const quote = q.json().quotes[0];
    const res = await call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash", ...extra });
    expect(res.statusCode, res.body).toBe(201);
    const row = await db.db.selectFrom("trips").select(["booking_rules", "wallet_applied_minor"]).where("trip_id", "=", res.json().tripId).executeTakeFirstOrThrow();
    return { body: res.json(), rules: row.booking_rules as { walletFirst?: boolean; walletCredit?: boolean }, walletApplied: Number(row.wallet_applied_minor) };
  }
  const topUp = (amountMinor: number) => db.db.transaction().execute((trx) => creditWallet(trx, riderId, SEK(amountMinor), null, clock.now, "adjustment"));

  it("default ON: no flag → the balance is reserved; the country setting is kept on the trip", async () => {
    await topUp(2_000);
    const b = await book();
    expect(b.body.walletFirst).toBe(true);
    expect(b.walletApplied).toBe(2_000);
    expect(b.rules.walletCredit).toBe(true);
  });

  it("switch_off_pays_full at booking: useWalletBalance false → nothing reserved", async () => {
    await topUp(2_000);
    const b = await book({ useWalletBalance: false });
    expect(b.body.walletFirst).toBe(false);
    expect(b.walletApplied).toBe(0);
  });

  it("negative_balance_forces_use: while the balance is below 0, useWalletBalance false is read as true", async () => {
    const owing = await insertTrip(db.db, riderId, { status: "no_show" });
    const row = await db.db.selectFrom("trips").selectAll().where("trip_id", "=", owing).executeTakeFirstOrThrow();
    await db.db.transaction().execute((trx) => chargeRiderFee(trx, { ...row, zone_id: "Z001", currency: "SEK" } as never, "no_show", SEK(2_000), clock.now));
    const b = await book({ useWalletBalance: false });
    expect(b.body.walletFirst).toBe(true);
    expect(b.rules.walletFirst).toBe(true);
  });

  it("setting OFF in the country → walletCredit false kept on the trip (OFF = today)", async () => {
    await db.db.updateTable("config_live").set({ document: JSON.stringify({ country: "SE", currency: "SEK", wallet: { enabled: false } }), version: 2 }).where("doc", "=", "country_rules").execute();
    const b = await book();
    expect(b.rules.walletCredit).toBe(false);
  });
});
