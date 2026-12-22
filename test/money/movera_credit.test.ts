import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countDay } from "../../src/admin/kpis.js";
import { makePayouts } from "../../src/admin/payouts.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { standardKey } from "../../src/config/service.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { netByDriver } from "../../src/drivers/owes.js";
import { incomeRows } from "../../src/finance/driverIncome.js";
import { discountMinorOf, fixMoveraCredit, reverseMoveraCredit } from "../../src/finance/moveraCredit.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { commissionOf } from "../../src/rules/commission.js";
import { receiptOf } from "../../src/trips/finish.js";
import { tripProjection } from "../../src/trips/projection.js";
import { driverEarnings } from "../../src/trips/ride/earnings.js";
import { completePreview, completeTrip, endEarly } from "../../src/trips/ride/finish.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * v0.18.209 (contract.json#moveraCredit; Lane B job 1, Rules plan/LANE-B-JOB1-STEPS-S2.md incl. Fable round 3 fixes): a
 * rider discount paid by Movera on a pay-in-car trip. The driver earns on the full fare; the rider pays fare − discount in
 * the car; Movera credits the driver one movera_credit entry (+discount) in the same transaction as the paid end. The
 * switch CountryRules.moveraCredit.enabled (country standard, default false) gates only the credit. No discount source
 * exists yet: the trips carry an injected discount line (paidBy movera), as fixtures/movera_credit.json.
 */

let database: TestDatabase;
const ADMIN = { actor: "admin" as const, subjectId: "adm_mc" };
const FROM = new Date("2026-11-09T00:00:00Z");
const NOW = new Date("2026-11-14T10:00:00Z");
const TO = new Date("2026-11-16T00:00:00Z");

type Zone = { zone: string; currency: "SEK" | "EUR"; country: "SE" | "FR"; tz: string };
const SE: Zone = { zone: "Z001", currency: "SEK", country: "SE", tz: "Europe/Stockholm" };
const FR: Zone = { zone: "FR-PC", currency: "EUR", country: "FR", tz: "Europe/Paris" };
const FARE = 15_000;
const DISCOUNT = 1_500;
const EARNINGS = 12_000;

const fixture = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/movera_credit.json`, "utf8")) as { trips: Array<{ name: string; expect: { cashDue: number; moveraCredit: number } }>; rounding: { discountMajor: string; creditMinor: number } };

async function setSwitch(country: string, enabled: boolean) {
  const key = standardKey(country);
  const live = await database.db.selectFrom("config_live").select(["document", "version"]).where("doc", "=", "country_rules").where("zone_id", "=", key).executeTakeFirst();
  const document = { ...((live?.document as Record<string, unknown>) ?? {}), moveraCredit: { enabled } };
  if (live) await database.db.updateTable("config_live").set({ document: JSON.stringify(document), version: Number(live.version) + 1 }).where("doc", "=", "country_rules").where("zone_id", "=", key).execute();
  else await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: key, version: 1, document: JSON.stringify(document), published_at: NOW, published_by: null }).execute();
}

function lines(z: Zone, paidBy: "movera" | "rider" | null = "movera", discount = DISCOUNT) {
  const out: Array<Record<string, unknown>> = [{ code: "base", amount: { amountMinor: FARE, currency: z.currency } }];
  if (paidBy !== null) out.push({ code: "discount", amount: { amountMinor: -discount, currency: z.currency }, ...(paidBy === "rider" ? {} : { paidBy }) });
  return out;
}

/** A trip on board with the injected discount line; the credit is fixed as at boarding (fixMoveraCredit). */
async function onBoard(z: Zone, o: { method?: "cash" | "card"; wallet?: number; paidBy?: "movera" | "rider" | null; fix?: boolean; driverId?: string } = {}) {
  const riderId = await insertRider(database.db);
  const driverId = o.driverId ?? (await insertDriver(database.db));
  const id = await insertTrip(database.db, riderId, { status: "in_trip", driverId });
  const fareLines = lines(z, o.paidBy === undefined ? "movera" : o.paidBy);
  const wallet = o.wallet ?? 0;
  if (wallet > 0) await database.db.transaction().execute((trx) => creditWallet(trx, riderId, { amountMinor: wallet, currency: z.currency }, null, NOW, "adjustment"));
  await database.db.updateTable("trips").set({
    zone_id: z.zone, category_id: "economy", currency: z.currency, fare_minor: FARE, booked_fare_minor: FARE, fare_lines: JSON.stringify(fareLines), driver_earnings_minor: EARNINGS,
    pickup_pay_minor: 0, driver_bonus_minor: 0, commission_minor: commissionOf(FARE, fareLines as never, EARNINGS, 0, 0), payment_method: o.method ?? "cash",
    accepted_at: new Date(NOW.getTime() - 30 * 60_000), boarded_at: new Date(NOW.getTime() - 20 * 60_000), wallet_applied_minor: wallet,
  }).where("trip_id", "=", id).execute();
  let trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;
  if (o.fix !== false) {
    const credit = await fixMoveraCredit(database.db, trip);
    await database.db.updateTable("trips").set({ movera_credit_minor: credit }).where("trip_id", "=", id).execute();
    trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;
  }
  return { trip, driverId, riderId };
}

async function complete(trip: TripRow) {
  return database.db.transaction().execute((trx) => completeTrip(trx, ADMIN, trip.trip_id, { expectedVersion: trip.version, fare: { amountMinor: FARE, currency: trip.currency } }, NOW));
}

async function entries(tripId: string) {
  return (await database.db.selectFrom("earnings_entries").select(["kind", "amount_minor", "cash_minor", "gross_minor", "payout_id"]).where("trip_id", "=", tripId).orderBy("at").orderBy("entry_id").execute())
    .map((e) => ({ kind: e.kind, amount: Number(e.amount_minor), cash: e.cash_minor === null ? null : Number(e.cash_minor), gross: e.gross_minor === null ? null : Number(e.gross_minor), payoutId: e.payout_id }));
}

async function payWeek(driverId: string, from = FROM, to = TO) {
  const [payout] = await database.db.transaction().execute((trx) => makePayouts(trx, { driverId, from, to, source: "manual", by: null }, NOW));
  return payout!;
}

beforeAll(async () => {
  database = await freshDatabase();
  // The rider's early end prices what was driven: the Swedish pricing sample.
  const pricing = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/pricing_document.json`, "utf8"));
  await database.db.insertInto("config_live").values({ doc: "pricing", zone_id: "Z001", version: 1, document: JSON.stringify(pricing), published_at: NOW, published_by: null }).execute();
});
afterAll(async () => {
  await database.drop();
});

describe("v0.18.209 movera credit: switch OFF = today's behaviour", () => {
  it("switch_off_no_entry_today_behaviour: the rider pays and the driver collects the full fare, no credit entry", async () => {
    await setSwitch("SE", false);
    const { trip } = await onBoard(SE);
    expect(Number(trip.movera_credit_minor)).toBe(0);
    const done = await complete(trip);
    expect(Number(done.cash_collected_minor)).toBe(FARE);
    const e = await entries(trip.trip_id);
    expect(e.map((x) => x.kind)).toEqual(["trip"]);
    expect(e[0]).toMatchObject({ amount: EARNINGS, cash: FARE, gross: FARE });
    expect(tripProjection(done, "driver")["moveraCredit"]).toBeUndefined();
    expect(fixture.trips.find((t) => t.name === "switch_off_full_fare")!.expect).toMatchObject({ cashDue: FARE, moveraCredit: 0 });
  });

  it("default (no setting) is OFF in every country", async () => {
    const { trip } = await onBoard({ ...SE, zone: "Z001" }, { fix: true });
    // SE was set false above; FR has no country_rules row at all.
    const fr = await onBoard(FR);
    expect(Number(trip.movera_credit_minor)).toBe(0);
    expect(Number(fr.trip.movera_credit_minor)).toBe(0);
  });
});

describe("v0.18.209 movera credit: switch ON", () => {
  beforeAll(async () => {
    await setSwitch("SE", true);
  });

  it("switch_on_discount_trip_writes_credit_once: 15 kr on 150 kr → collect 135, credit 15, idempotent on retry", async () => {
    const { trip } = await onBoard(SE);
    expect(Number(trip.movera_credit_minor)).toBe(DISCOUNT);
    const done = await complete(trip);
    expect(Number(done.cash_collected_minor)).toBe(FARE - DISCOUNT);
    // A retried completion (same paid end) writes nothing more.
    const { creditTrip } = await import("../../src/trips/ride/finish.js");
    await database.db.transaction().execute((trx) => creditTrip(trx, done, NOW));
    const credits = (await entries(trip.trip_id)).filter((x) => x.kind === "movera_credit");
    expect(credits).toEqual([{ kind: "movera_credit", amount: DISCOUNT, cash: null, gross: null, payoutId: null }]);
    expect(fixture.trips.find((t) => t.name === "discount_15_of_150")!.expect).toMatchObject({ cashDue: 13_500, moveraCredit: 1_500 });
  });

  it("driver_earnings_full_price: the trip entry has the full gross and earnings; collect + credit = fare", async () => {
    const { trip } = await onBoard(SE);
    const done = await complete(trip);
    const e = await entries(trip.trip_id);
    const tripEntry = e.find((x) => x.kind === "trip")!;
    expect(tripEntry).toMatchObject({ amount: EARNINGS, gross: FARE });
    expect(Number(done.driver_earnings_minor)).toBe(EARNINGS);
    expect(Number(done.commission_minor)).toBe(FARE - EARNINGS);
    expect(Number(done.cash_collected_minor) + DISCOUNT).toBe(FARE);
  });

  it("cash_due_is_discounted: the complete preview shows cashDue = total − credit and moveraCredit", async () => {
    const { trip, driverId } = await onBoard(SE);
    const preview = await completePreview(database.db, driverId, trip.trip_id, NOW);
    expect(preview.total.amountMinor).toBe(FARE);
    expect(preview.cashDue.amountMinor).toBe(FARE - DISCOUNT);
    expect((preview as { moveraCredit?: { amountMinor: number } }).moveraCredit).toEqual({ amountMinor: DISCOUNT, currency: "SEK" });
    expect(preview.driverEarnings.amountMinor).toBe(EARNINGS);
  });

  it("with a wallet part: cash = fare − wallet − credit; capped so the cash never goes below 0", async () => {
    const a = await onBoard(SE, { wallet: 2_500 });
    const doneA = await complete(a.trip);
    expect(Number(doneA.cash_collected_minor)).toBe(FARE - 2_500 - DISCOUNT);
    const b = await onBoard(SE, { wallet: 14_000 });
    const doneB = await complete(b.trip);
    expect(Number(doneB.cash_collected_minor)).toBe(0);
    expect((await entries(b.trip.trip_id)).find((x) => x.kind === "movera_credit")!.amount).toBe(1_000);
  });

  it("a card trip and a rider-paid discount never get a credit", async () => {
    const card = await onBoard(SE, { method: "card" });
    expect(Number(card.trip.movera_credit_minor)).toBe(0);
    const rider = await onBoard(SE, { paidBy: "rider" });
    expect(Number(rider.trip.movera_credit_minor)).toBe(0);
  });

  it("credit_lowers_owed: the credit lowers what the driver owes Movera by exactly the credit", async () => {
    const withCredit = await onBoard(SE);
    await complete(withCredit.trip);
    const plain = await onBoard(SE, { paidBy: null });
    await complete(plain.trip);
    const a = (await netByDriver(database.db, [withCredit.driverId], "SEK")).get(withCredit.driverId) ?? 0;
    const b = (await netByDriver(database.db, [plain.driverId], "SEK")).get(plain.driverId) ?? 0;
    // Without a credit he holds the full fare and owes Movera fare − earnings; with it he holds fare − discount, so he
    // owes exactly the discount less.
    expect(b).toBe(EARNINGS - FARE);
    expect(a).toBe(EARNINGS - (FARE - DISCOUNT));
    expect(a - b).toBe(DISCOUNT);
  });

  it("credit_above_owed_paid_in_weekly_payout + payout_line_movera_credit_shown: a week with only credits pays out", async () => {
    const driverId = await insertDriver(database.db);
    // A driver with nothing but a credit in the week (an entry with no cash): the payout is positive.
    const { trip } = await onBoard(SE, { driverId });
    const done = await complete(trip);
    await database.db.deleteFrom("earnings_entries").where("trip_id", "=", done.trip_id).where("kind", "=", "trip").execute();
    const payout = await payWeek(driverId);
    const lines = payout.lines as Array<{ code: string; amountMinor: number }>;
    expect(lines.find((l) => l.code === "movera_credit")?.amountMinor).toBe(DISCOUNT);
    expect(Number(payout.amount_minor)).toBe(DISCOUNT);
  });

  it("the payout of a normal credit trip = earnings − cash collected + credit (as if full price)", async () => {
    const { trip, driverId } = await onBoard(SE);
    await complete(trip);
    const payout = await payWeek(driverId);
    const lines = payout.lines as Array<{ code: string; amountMinor: number }>;
    expect(lines.find((l) => l.code === "movera_credit")?.amountMinor).toBe(DISCOUNT);
    // His earnings less the cash he really holds (fare − discount): the credit is paid exactly once.
    expect(Number(payout.amount_minor)).toBe(EARNINGS - (FARE - DISCOUNT));
    expect(lines.find((l) => l.code === "cash_collected")?.amountMinor).toBe(-FARE);
  });

  it("driver earnings period: moveraCredit total as its own field; net is the earnings on the full fare (the credit is not added)", async () => {
    const { trip, driverId } = await onBoard(SE);
    await complete(trip);
    const report = await driverEarnings(database.db, driverId, { period: "week", from: FROM.toISOString(), to: TO.toISOString(), timeZone: SE.tz, currency: "SEK" }, NOW);
    const p = report.periods[0]! as { moveraCredit?: { amountMinor: number }; net: { amountMinor: number } };
    expect(p.moveraCredit).toEqual({ amountMinor: DISCOUNT, currency: "SEK" });
    // Owner 2026-12-11 (moveraCredit.settlement): the driver earns fare − commission once; the credit is not extra income.
    expect(p.net.amountMinor).toBe(EARNINGS);
  });

  it("dac7_counts_credit: netEarnings = earnings on the full fare (the credit is its own total, not added); cash = the cash really taken", async () => {
    const { trip, driverId } = await onBoard(SE);
    await complete(trip);
    const rows = await incomeRows(database.db, { year: 2026, detail: "quarter", zones: null }, [{ payeeId: driverId, currency: "SEK" }]);
    const totals = rows[0] as Record<string, { amountMinor: number }>;
    expect(totals["netEarnings"]!.amountMinor).toBe(EARNINGS);
    expect(totals["cashCollectedByDriver"]!.amountMinor).toBe(FARE - DISCOUNT);
    expect(totals["moveraCredit"]).toEqual({ amountMinor: DISCOUNT, currency: "SEK" });
  });

  it("kpi_cost_report_promotion_cost: moveraEarnings − credit, promotionCost = credit", async () => {
    const before = await countDay(database.db, { zone_id: "Z001", time_zone: SE.tz, currency: "SEK" }, "2026-11-14");
    const { trip } = await onBoard(SE);
    await complete(trip);
    const after = await countDay(database.db, { zone_id: "Z001", time_zone: SE.tz, currency: "SEK" }, "2026-11-14");
    expect(after.promotionCost - before.promotionCost).toBe(DISCOUNT);
    expect(after.moveraEarnings - before.moveraEarnings).toBe(FARE - EARNINGS - DISCOUNT);
  });

  it("se_off_fr_on_per_country: the switch is read per country", async () => {
    await setSwitch("SE", false);
    await setSwitch("FR", true);
    const se = await onBoard(SE);
    const fr = await onBoard(FR);
    expect(Number(se.trip.movera_credit_minor)).toBe(0);
    expect(Number(fr.trip.movera_credit_minor)).toBe(DISCOUNT);
    await setSwitch("SE", true);
    await setSwitch("FR", false);
  });

  it("cancel_no_credit: a trip that never reaches a paid end gets no credit", async () => {
    const { trip } = await onBoard(SE);
    await database.db.updateTable("trips").set({ status: "cancelled_by_driver" }).where("trip_id", "=", trip.trip_id).execute();
    expect((await entries(trip.trip_id)).filter((x) => x.kind === "movera_credit")).toEqual([]);
  });

  it("the rider's early end books the credit too (same creditTrip)", async () => {
    const { trip } = await onBoard(SE);
    const ended = await database.db.transaction().execute((trx) => endEarly(trx, trip.rider_id, trip.trip_id, { expectedVersion: trip.version }, NOW));
    const credit = (await entries(trip.trip_id)).find((x) => x.kind === "movera_credit");
    expect(credit?.amount).toBe(Math.min(DISCOUNT, Number(ended.fare_minor)));
    expect(Number(ended.cash_collected_minor) + credit!.amount).toBe(Number(ended.fare_minor));
  });

  it("completion rollback: no credit entry", async () => {
    const { trip } = await onBoard(SE);
    await expect(database.db.transaction().execute(async (trx) => {
      await completeTrip(trx, ADMIN, trip.trip_id, { expectedVersion: trip.version, fare: { amountMinor: FARE, currency: "SEK" } }, NOW);
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await entries(trip.trip_id)).toEqual([]);
  });

  it("fixed at trip start: a promotion changed mid-trip does not move the amount", async () => {
    const { trip } = await onBoard(SE);
    // The discount line changes after boarding (a later promotion change): the stored credit stands.
    await database.db.updateTable("trips").set({ fare_lines: JSON.stringify(lines(SE, "movera", 4_000)) }).where("trip_id", "=", trip.trip_id).execute();
    const fresh = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow()) as unknown as TripRow;
    const done = await complete(fresh);
    expect(Number(done.cash_collected_minor)).toBe(FARE - DISCOUNT);
    // The driver app reads the stored amount (also offline at the end): the projection carries it.
    expect(tripProjection(done, "driver")["moveraCredit"]).toEqual({ amountMinor: DISCOUNT, currency: "SEK" });
  });

  it("rounding: 33.335 kr rounds half-up once to 3334 öre", () => {
    expect(discountMinorOf(fixture.rounding.discountMajor, 2)).toBe(3_334);
    expect(fixture.rounding.creditMinor).toBe(3_334);
    expect(discountMinorOf("0.005", 2)).toBe(1);
    expect(discountMinorOf("1.2345", 3)).toBe(1_235);
  });
});

describe("v0.18.209 movera credit: reversal = one opposite entry", () => {
  beforeAll(async () => {
    await setSwitch("SE", true);
  });

  it("refund before payout → the credit nets to 0, never edited", async () => {
    const { trip, driverId } = await onBoard(SE);
    const done = await complete(trip);
    await database.db.transaction().execute((trx) => reverseMoveraCredit(trx, done.trip_id, "refund", NOW));
    await database.db.transaction().execute((trx) => reverseMoveraCredit(trx, done.trip_id, "refund", NOW));
    const credits = (await entries(trip.trip_id)).filter((x) => x.kind === "movera_credit").map((x) => x.amount);
    expect(credits.sort((x, y) => y - x)).toEqual([DISCOUNT, -DISCOUNT]);
    const payout = await payWeek(driverId);
    expect((payout.lines as Array<{ code: string }>).find((l) => l.code === "movera_credit")).toBeUndefined();
    const after = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow()) as unknown as TripRow;
    expect(tripProjection(after, "admin")["moveraCreditReversed"]).toBe(true);
  });

  it("reversal after payout → the next payout is −credit; above the next payout the balance goes below 0", async () => {
    const { trip, driverId } = await onBoard(SE);
    const done = await complete(trip);
    const first = await payWeek(driverId);
    expect((first.lines as Array<{ code: string; amountMinor: number }>).find((l) => l.code === "movera_credit")?.amountMinor).toBe(DISCOUNT);
    const later = new Date("2026-11-20T10:00:00Z");
    await database.db.transaction().execute((trx) => reverseMoveraCredit(trx, done.trip_id, "dispute", later));
    const [next] = await database.db.transaction().execute((trx) => makePayouts(trx, { driverId, from: TO, to: new Date("2026-11-23T00:00:00Z"), source: "manual", by: null }, later));
    expect((next!.lines as Array<{ code: string; amountMinor: number }>).find((l) => l.code === "movera_credit")?.amountMinor).toBe(-DISCOUNT);
    expect(Number(next!.amount_minor)).toBe(-DISCOUNT);
  });

  it("no credit → no reversal entry", async () => {
    await setSwitch("SE", false);
    const { trip } = await onBoard(SE);
    const done = await complete(trip);
    await database.db.transaction().execute((trx) => reverseMoveraCredit(trx, done.trip_id, "fraud", NOW));
    expect((await entries(trip.trip_id)).filter((x) => x.kind === "movera_credit")).toEqual([]);
    await setSwitch("SE", true);
  });
});

describe("v0.18.209 movera credit: one agreement", () => {
  it("rider receipt, driver trip line and admin ledger agree to the minor unit (with and without reversal)", async () => {
    await setSwitch("SE", true);
    const { trip } = await onBoard(SE);
    const done = await complete(trip);
    const receipt = await receiptOf(database.db, done, "rider");
    const driver = tripProjection(done, "driver") as { moveraCredit?: { amountMinor: number } };
    const ledger = (await entries(trip.trip_id)).filter((x) => x.kind === "movera_credit").reduce((s, x) => s + x.amount, 0);
    const discount = (receipt.fareLines as Array<{ code: string; amount: { amountMinor: number }; paidBy?: string }>).find((l) => l.code === "discount" && l.paidBy === "movera")!;
    expect(-discount.amount.amountMinor).toBe(DISCOUNT);
    expect(driver.moveraCredit!.amountMinor).toBe(DISCOUNT);
    expect(ledger).toBe(DISCOUNT);
    expect(receipt.cashPaid.amountMinor + DISCOUNT).toBe(FARE);
    await database.db.transaction().execute((trx) => reverseMoveraCredit(trx, done.trip_id, "refund", NOW));
    const after = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow()) as unknown as TripRow;
    const ledgerAfter = (await entries(trip.trip_id)).filter((x) => x.kind === "movera_credit").reduce((s, x) => s + x.amount, 0);
    expect(ledgerAfter).toBe(0);
    expect(tripProjection(after, "admin")["moveraCreditReversed"]).toBe(true);
    expect(tripProjection(after, "driver")["moveraCreditReversed"]).toBe(true);
  });
});

describe("migration_0162_additive", () => {
  it("adds the trip columns, the kind and the once-per-trip indexes; old kinds still accepted", async () => {
    const cols = await database.db.selectFrom("information_schema.columns" as never).select(["column_name" as never]).where("table_name" as never, "=", "trips" as never).execute();
    const names = (cols as Array<{ column_name: string }>).map((c) => c.column_name);
    expect(names).toEqual(expect.arrayContaining(["movera_credit_minor", "movera_credit_reversed_at"]));
    const idx = await database.db.selectFrom("pg_indexes" as never).select(["indexname" as never]).where("tablename" as never, "=", "earnings_entries" as never).execute();
    expect((idx as Array<{ indexname: string }>).map((i) => i.indexname)).toEqual(expect.arrayContaining(["earnings_movera_credit_once", "earnings_movera_credit_reversal_once"]));
    const driverId = await insertDriver(database.db);
    for (const kind of ["trip", "pickup_pay", "fee_share", "adjustment", "tip", "bonus", "paid_to_movera", "movera_credit"] as const) {
      await database.db.insertInto("earnings_entries").values({ entry_id: `ern_m162_${kind}`, driver_id: driverId, trip_id: null, kind, currency: "SEK", amount_minor: 1, gross_minor: null, commission_minor: null, cash_minor: null, at: NOW }).execute();
    }
    await expect(database.db.insertInto("earnings_entries").values({ entry_id: "ern_m162_bad", driver_id: driverId, trip_id: null, kind: "nope" as never, currency: "SEK", amount_minor: 1, gross_minor: null, commission_minor: null, cash_minor: null, at: NOW }).execute()).rejects.toThrow();
  });
});

// v0.18.242 (moveraCredit.reversal): only money the DRIVER carries, once it covers the whole ride, takes the credit back.
describe("v0.18.242 movera credit: a full refund the driver carries reverses the credit; one Movera carries never does", () => {
  it.each([["Movera", false], ["the driver", true]])("carried by %s: a partial refund does not reverse; the full one only when the driver carries it", async (_who, fromDriver) => {
    const { adminRefund } = await import("../../src/admin/trips.js");
    const SUPER = { actor: "admin", subjectId: "adm_mc", sessionId: "s_mc", zones: ["*"], role: "super", perms: [] } as never;
    await setSwitch("SE", true);
    const { trip } = await onBoard(SE);
    const done = await complete(trip);
    // The refund room is what the rider really paid (cash + wallet = fare − credit), never Movera's credit.
    const left = Number(done.cash_collected_minor) + Number(done.wallet_applied_minor);
    expect(left).toBe(FARE - DISCOUNT);
    await database.db.transaction().execute((trx) => adminRefund(trx, SUPER, done.trip_id, { expectedVersion: done.version, amount: { amountMinor: 100, currency: "SEK" }, reason: "other", destination: "wallet", fromDriver } as never, NOW));
    expect((await entries(trip.trip_id)).filter((x) => x.kind === "movera_credit").map((x) => x.amount)).toEqual([DISCOUNT]);
    const again = await database.db.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
    await database.db.transaction().execute((trx) => adminRefund(trx, SUPER, done.trip_id, { expectedVersion: again.version, amount: { amountMinor: left - 100, currency: "SEK" }, reason: "other", destination: "wallet", fromDriver } as never, NOW));
    expect((await entries(trip.trip_id)).filter((x) => x.kind === "movera_credit").map((x) => x.amount).sort((x, y) => y - x)).toEqual(fromDriver ? [DISCOUNT, -DISCOUNT] : [DISCOUNT]);
  });
});

describe("v0.18.209 movera credit: cashToCollect is net of the credit", () => {
  it("cash_to_collect_net_of_credit_test: trip and finish cashToCollect = fare − wallet − credit, min 0", async () => {
    await setSwitch("SE", true);
    // Under way (accepted, on board): the driver's and admin's cashToCollect.
    const { trip } = await onBoard(SE);
    for (const viewer of ["driver", "admin"] as const) {
      expect(tripProjection(trip, viewer)["cashToCollect"]).toEqual({ amountMinor: FARE - DISCOUNT, currency: "SEK" });
    }
    // With a wallet part (also shown to the rider).
    const w = await onBoard(SE, { wallet: 2_500 });
    for (const viewer of ["driver", "admin", "rider"] as const) {
      expect(tripProjection(w.trip, viewer)["cashToCollect"]).toEqual({ amountMinor: FARE - 2_500 - DISCOUNT, currency: "SEK" });
    }
    // Never below 0.
    const big = await onBoard(SE, { wallet: 14_000 });
    expect(tripProjection(big.trip, "driver")["cashToCollect"]).toEqual({ amountMinor: 0, currency: "SEK" });
    // After the paid end: finish.cashToCollect on every view, and owedToMovera from the cash really held.
    const done = await complete(trip);
    for (const viewer of ["driver", "admin", "rider"] as const) {
      const finish = tripProjection(done, viewer)["finish"] as { cashToCollect: { amountMinor: number }; owedToMovera?: { amountMinor: number } };
      expect(finish.cashToCollect.amountMinor).toBe(FARE - DISCOUNT);
      if (viewer !== "rider") expect(finish.owedToMovera!.amountMinor).toBe(FARE - DISCOUNT - EARNINGS);
    }
    // Switch OFF: today's full fare.
    await setSwitch("SE", false);
    const off = await onBoard(SE);
    expect(tripProjection(off.trip, "driver")["cashToCollect"]).toEqual({ amountMinor: FARE, currency: "SEK" });
    await setSwitch("SE", true);
  });
});
