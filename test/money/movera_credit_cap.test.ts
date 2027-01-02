import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { standardKey } from "../../src/config/service.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { makePayouts } from "../../src/admin/payouts.js";
import { payoutSummaries } from "../../src/admin/payoutSummary.js";
import { netByDriver } from "../../src/drivers/owes.js";
import { creditPairs } from "../../src/finance/creditPairs.js";
import { incomeRows } from "../../src/finance/driverIncome.js";
import { driverEarnings } from "../../src/trips/ride/earnings.js";
import { creditSetting, fixCreditAtStart, lowerMoveraLines, weekCreditUsed } from "../../src/finance/moveraCredit.js";
import { capProblem, pairTripsOf, weeklyCapOf } from "../../src/finance/moveraCreditCap.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { commissionOf } from "../../src/rules/commission.js";
import { receiptOf } from "../../src/trips/finish.js";
import { tripProjection } from "../../src/trips/projection.js";
import { completePreview, completeTrip } from "../../src/trips/ride/finish.js";
import { driverStep } from "../../src/trips/ride/steps.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * v0.18.209 owner decisions (promotions batch 1; contract.json#moveraCredit.order / weeklyCap / pairs,
 * fixtures/movera_credit.json walletFirst / weeklyCap / pairs): D4 the WALLET FIRST, then the Movera credit; D6 the weekly
 * cap per driver (SE 1 000 kr, FR 100 EUR, TN 100 DT; over it the discount is lowered and the rider pays the difference,
 * never the driver) and the admin report of rider-driver pairs. Also the board command end to end (board → preview →
 * complete) and: with the switch OFF everything is exactly as today.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-09T10:00:00Z") }; // a Wednesday; the payout week starts Mon 2026-12-07 00:00 Stockholm
const NOW = clock.now;
const FARE = 15_000;
const EARNINGS = 12_000;
const Z = { zone: "Z001", currency: "SEK" };

type Fx = {
  walletFirst: Array<{ name: string; total: number; wallet: number; credit: number; expect: { walletPart: number; moveraCredit: number; cashDue: number } }>;
  weeklyCap: Array<{ name: string; cap: number | null; weekUsed: number; discount: number; expect: { moveraCredit: number; discountPaidByMovera: number } }>;
  commissionCap: Array<{ name: string; total: number; discount: number; commission: number; expect: Record<string, number> }>;
  pairs: { threshold: number; trips: Array<{ riderId: string; driverId: string; week: string; count: number; credits: number }>; expect: Array<{ riderId: string; driverId: string; trips: number; creditTrips: number; weeksOver: number }> };
};
const fixture = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/movera_credit.json`, "utf8")) as Fx;
const contract = JSON.parse(readFileSync(`${CONTRACTS_DIR}/contract.json`, "utf8")) as { moveraCredit: { texts: Record<string, Record<string, string>>; labels: string } };

async function setRules(country: string, moveraCredit: Record<string, unknown> | undefined) {
  const key = standardKey(country);
  const live = await database.db.selectFrom("config_live").select(["document", "version"]).where("doc", "=", "country_rules").where("zone_id", "=", key).executeTakeFirst();
  const { moveraCredit: _old, ...rest } = (live?.document as Record<string, unknown>) ?? {};
  const document = { ...rest, ...(moveraCredit ? { moveraCredit } : {}) };
  if (live) await database.db.updateTable("config_live").set({ document: JSON.stringify(document), version: Number(live.version) + 1 }).where("doc", "=", "country_rules").where("zone_id", "=", key).execute();
  else await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: key, version: 1, document: JSON.stringify(document), published_at: NOW, published_by: null }).execute();
}
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const discountLines = (discount: number, fare = FARE) => [{ code: "base", amount: sek(fare) }, { code: "discount", amount: sek(-discount), paidBy: "movera" }];
const row = async (id: string) => (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;

/** A pay-in-car trip with an injected Movera discount line, waiting at the pickup (status arrived) or as given. */
async function trip(o: { driverId?: string; riderId?: string; discount?: number; fare?: number; earnings?: number; wallet?: number; status?: string; method?: string } = {}) {
  const riderId = o.riderId ?? (await insertRider(database.db));
  const driverId = o.driverId ?? (await insertDriver(database.db));
  const id = await insertTrip(database.db, riderId, { status: o.status ?? "arrived", driverId });
  const fare = o.fare ?? FARE;
  const earnings = o.earnings ?? (fare === FARE ? EARNINGS : Math.round(fare * 0.8));
  const lines = discountLines(o.discount ?? 1_500, fare);
  if ((o.wallet ?? 0) > 0) await database.db.transaction().execute((trx) => creditWallet(trx, riderId, sek(o.wallet!), null, NOW, "adjustment"));
  await database.db.updateTable("trips").set({
    zone_id: Z.zone, category_id: "economy", currency: Z.currency, fare_minor: fare, booked_fare_minor: fare, fare_lines: JSON.stringify(lines), driver_earnings_minor: earnings, pickup_pay_minor: 0, driver_bonus_minor: 0,
    commission_minor: commissionOf(fare, lines as never, earnings, 0, 0), payment_method: o.method ?? "cash", accepted_at: new Date(NOW.getTime() - 30 * 60_000),
  }).where("trip_id", "=", id).execute();
  return { id, riderId, driverId };
}
const board = async (t: { id: string; driverId: string }, at = NOW) => {
  const before = await row(t.id);
  return database.db.transaction().execute((trx) => driverStep(trx, t.driverId, t.id, "board", before.version, at));
};
async function finish(t: { id: string; driverId: string }, at = NOW) {
  const boarded = await row(t.id);
  if (boarded.status === "rider_onboard") await database.db.transaction().execute((trx) => driverStep(trx, t.driverId, t.id, "start_trip", boarded.version, at));
  const preview = await completePreview(database.db, t.driverId, t.id, at);
  const before = await row(t.id);
  const done = await database.db.transaction().execute((trx) => completeTrip(trx, { actor: "driver", subjectId: t.driverId }, t.id, { expectedVersion: before.version, previewId: preview.previewId, cashCollected: preview.cashDue } as never, at));
  return { preview, done };
}
const entriesOf = async (tripId: string) => (await database.db.selectFrom("earnings_entries").select(["kind", "amount_minor", "cash_minor", "gross_minor"]).where("trip_id", "=", tripId).orderBy("kind").execute()).map((e) => ({ kind: e.kind, amount: Number(e.amount_minor), cash: e.cash_minor === null ? null : Number(e.cash_minor), gross: e.gross_minor === null ? null : Number(e.gross_minor) }));
const movera = (lines: unknown) => (lines as Array<{ code: string; paidBy?: string; amount: { amountMinor: number } }>).filter((l) => l.code === "discount" && l.paidBy === "movera");

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("switch OFF = exactly today (also with a cap and a pairs threshold stored)", () => {
  it("board → preview → complete: the full fare in cash, one trip entry, the discount line untouched, no credit anywhere", async () => {
    await setRules("SE", { enabled: false, weeklyCapPerDriver: sek(100_000), pairTripsPerWeek: 5 });
    const t = await trip();
    const linesBefore = (await row(t.id)).fare_lines;
    const boarded = await board(t);
    expect(Number(boarded.movera_credit_minor)).toBe(0);
    expect(boarded.fare_lines).toEqual(linesBefore);
    const { preview, done } = await finish(t);
    expect(preview.cashDue.amountMinor).toBe(FARE);
    expect(preview).not.toHaveProperty("moveraCredit");
    expect(Number(done.cash_collected_minor)).toBe(FARE);
    expect(done.fare_lines).toEqual(linesBefore);
    expect(await entriesOf(t.id)).toEqual([{ kind: "trip", amount: EARNINGS, cash: FARE, gross: FARE }]);
    for (const viewer of ["rider", "driver", "admin"] as const) expect(tripProjection(done, viewer)).not.toHaveProperty("moveraCredit");
    expect(tripProjection(boarded, "rider")).not.toHaveProperty("cashToCollect");
    expect(await weekCreditUsed(database.db, t.driverId, null, NOW, "Europe/Stockholm")).toBe(0);
  });

  it("no setting at all is OFF, with the contract's default cap and threshold", async () => {
    await setRules("SE", undefined);
    expect(await creditSetting(database.db, "SE")).toEqual({ enabled: false, weeklyCapMinor: 100_000, pairTripsPerWeek: 5 });
    expect(await creditSetting(database.db, "FR")).toEqual({ enabled: false, weeklyCapMinor: 10_000, pairTripsPerWeek: 5 });
    expect(await creditSetting(database.db, "TN")).toEqual({ enabled: false, weeklyCapMinor: 100_000, pairTripsPerWeek: 5 });
  });
});

describe("the setting: defaults, ranges, 400 invalid_credit_cap", () => {
  it("weeklyCapOf: never set = default, null = no cap, 0 = no credit, out of range or another currency reads as the default", () => {
    expect(weeklyCapOf("SE", undefined)).toBe(100_000);
    expect(weeklyCapOf("SE", null)).toBeNull();
    expect(weeklyCapOf("SE", sek(0))).toBe(0);
    expect(weeklyCapOf("SE", sek(1_000_000))).toBe(1_000_000);
    expect(weeklyCapOf("SE", sek(1_000_001))).toBe(100_000);
    expect(weeklyCapOf("SE", { amountMinor: 5_000, currency: "EUR" })).toBe(100_000);
    expect(weeklyCapOf("FR", { amountMinor: 100_000, currency: "EUR" })).toBe(100_000);
    expect(weeklyCapOf("FR", { amountMinor: 100_001, currency: "EUR" })).toBe(10_000);
    expect(weeklyCapOf("TN", { amountMinor: 1_000_000, currency: "TND" })).toBe(1_000_000);
    expect(capProblem("SE", "SEK", sek(-1))).not.toBeNull();
    expect(capProblem("SE", "SEK", sek(12.5))).not.toBeNull();
    expect(capProblem("SE", "SEK", null)).toBeNull();
    expect([pairTripsOf(undefined), pairTripsOf(2), pairTripsOf(50), pairTripsOf(1), pairTripsOf(51), pairTripsOf(4.5)]).toEqual([5, 2, 50, 5, 5, 5]);
  });

  it("PUT /admin/config/country_rules: a cap out of range or in another currency is 400 invalid_credit_cap; a good one saves", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
    const r = sample("rider_app_config"), d = sample("driver_app_config");
    const doc = (moveraCredit: unknown) => ({ version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: r.tips ?? [], raiseSteps: r.raiseSteps ?? [], driverBonus: d.driverBonus ?? {}, moveraCredit });
    const version = async () => ((await call(app, "GET", "/admin/config/country_rules?country=SE", admin)).json().version as number | undefined) ?? 1;
    for (const bad of [sek(1_000_001), sek(-1), { amountMinor: 5_000, currency: "EUR" }]) {
      const res = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: await version(), country: "SE", document: doc({ enabled: false, weeklyCapPerDriver: bad }) });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().reason, JSON.stringify(bad)).toBe("invalid_credit_cap");
    }
    for (const bad of [{ enabled: false, pairTripsPerWeek: 1 }, { enabled: false, pairTripsPerWeek: 51 }, { enabled: false, voucher: true }]) {
      const res = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: await version(), country: "SE", document: doc(bad) });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().reason, JSON.stringify(bad)).toBe("invalid_document");
    }
    for (const good of [{ enabled: false, weeklyCapPerDriver: sek(50_000), pairTripsPerWeek: 7 }, { enabled: false, weeklyCapPerDriver: null }, { enabled: false }]) {
      const res = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: await version(), country: "SE", document: doc(good) });
      expect(res.statusCode, res.body).toBe(200);
    }
  });
});

describe("D6 weekly cap per driver (switch ON)", () => {
  it("lowerMoveraLines: the discount lines add up to the credit; a line left at 0 is dropped; nothing to lower = null", () => {
    expect(lowerMoveraLines(discountLines(1_500), 1_500)).toBeNull();
    expect(movera(lowerMoveraLines(discountLines(1_500), 1_000))).toEqual([{ code: "discount", paidBy: "movera", amount: sek(-1_000) }]);
    expect(movera(lowerMoveraLines(discountLines(1_500), 0))).toEqual([]);
    // A rider-paid discount line is never touched.
    expect(lowerMoveraLines([{ code: "base", amount: sek(FARE) }, { code: "discount", amount: sek(-1_500) }], 0)).toBeNull();
  });

  it("the contract's weeklyCap cases: credit = min(discount, cap − used this week), never below 0; the line is lowered to it", async () => {
    for (const c of fixture.weeklyCap) {
      await setRules("SE", { enabled: true, weeklyCapPerDriver: c.cap === null ? null : sek(c.cap) });
      const driverId = await insertDriver(database.db);
      if (c.weekUsed > 0) {
        // Credits already fixed on his trips that started this week.
        const earlier = await trip({ driverId, status: "completed" });
        await database.db.updateTable("trips").set({ movera_credit_minor: c.weekUsed, boarded_at: new Date("2026-12-08T09:00:00Z"), ended_at: new Date("2026-12-08T09:30:00Z"), payment_status: "captured" }).where("trip_id", "=", earlier.id).execute();
      }
      const t = await trip({ driverId, discount: c.discount });
      const boarded = await board(t);
      expect(Number(boarded.movera_credit_minor), c.name).toBe(c.expect.moveraCredit);
      expect(movera(boarded.fare_lines).reduce((s, l) => s - l.amount.amountMinor, 0), c.name).toBe(c.expect.discountPaidByMovera);
    }
  });

  it("over the cap the rider pays the difference, never the driver: board → preview → complete", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: sek(2_000) });
    const driverId = await insertDriver(database.db);
    // Trip 1: 15 kr of the 20 kr cap.
    const one = await trip({ driverId });
    expect(Number((await board(one)).movera_credit_minor)).toBe(1_500);
    const first = await finish(one);
    expect(first.preview.cashDue.amountMinor).toBe(FARE - 1_500);
    expect(await weekCreditUsed(database.db, driverId, null, NOW, "Europe/Stockholm")).toBe(1_500);
    // Trip 2: only 5 kr is left, so the discount is 5 kr and the rider pays 145 kr; the driver earns the same.
    const two = await trip({ driverId });
    const boarded = await board(two);
    expect(Number(boarded.movera_credit_minor)).toBe(500);
    expect(tripProjection(boarded, "rider")["moveraCredit"]).toEqual(sek(500));
    expect(tripProjection(boarded, "rider")["cashToCollect"]).toEqual(sek(FARE - 500));
    expect(tripProjection(boarded, "driver")["cashToCollect"]).toEqual(sek(FARE - 500));
    const second = await finish(two);
    expect(second.preview.cashDue.amountMinor).toBe(FARE - 500);
    expect(second.preview.moveraCredit).toEqual(sek(500));
    expect(second.preview.driverEarnings.amountMinor).toBe(first.preview.driverEarnings.amountMinor);
    expect(Number(second.done.cash_collected_minor)).toBe(FARE - 500);
    expect(await entriesOf(two.id)).toEqual([{ kind: "movera_credit", amount: 500, cash: null, gross: null }, { kind: "trip", amount: EARNINGS, cash: FARE, gross: FARE }]);
    // Trip 3: the cap is used up: no credit, the full fare in cash, today's entries.
    const three = await trip({ driverId });
    expect(Number((await board(three)).movera_credit_minor)).toBe(0);
    const third = await finish(three);
    expect(third.preview.cashDue.amountMinor).toBe(FARE);
    expect(third.preview).not.toHaveProperty("moveraCredit");
    expect(await entriesOf(three.id)).toEqual([{ kind: "trip", amount: EARNINGS, cash: FARE, gross: FARE }]);
    // The receipt's discount line is the credit to the minor unit; cash + credit = the full fare.
    const receipt = await receiptOf(database.db, second.done, "rider");
    expect(movera(receipt.fareLines)).toEqual([{ code: "discount", paidBy: "movera", amount: sek(-500) }]);
    expect(receipt.total.amountMinor).toBe(FARE);
    expect(receipt.cashPaid.amountMinor + 500).toBe(FARE);
    expect(movera((await receiptOf(database.db, third.done, "rider")).fareLines)).toEqual([]);
  });

  it("a week ago does not count; a cancelled trip frees its amount; another driver has his own cap", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: sek(2_000) });
    const driverId = await insertDriver(database.db);
    const old = await trip({ driverId, status: "completed" });
    await database.db.updateTable("trips").set({ movera_credit_minor: 2_000, boarded_at: new Date("2026-12-06T21:00:00Z"), payment_status: "captured" }).where("trip_id", "=", old.id).execute(); // Sunday 22:00 Stockholm
    const cancelled = await trip({ driverId, status: "cancelled_by_driver" });
    await database.db.updateTable("trips").set({ movera_credit_minor: 2_000, boarded_at: new Date("2026-12-08T09:00:00Z") }).where("trip_id", "=", cancelled.id).execute();
    expect(await weekCreditUsed(database.db, driverId, null, NOW, "Europe/Stockholm")).toBe(0);
    await database.db.updateTable("trips").set({ boarded_at: new Date("2026-12-06T23:00:00Z") }).where("trip_id", "=", old.id).execute(); // Monday 00:00 Stockholm
    expect(await weekCreditUsed(database.db, driverId, null, NOW, "Europe/Stockholm")).toBe(2_000);
    const other = await trip();
    expect((await fixCreditAtStart(database.db, { ...(await row(other.id)) }, NOW)).creditMinor).toBe(1_500);
  });

  it("cap 0 = no Movera credit at all; a card trip never gets one", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: sek(0) });
    expect(Number((await board(await trip())).movera_credit_minor)).toBe(0);
    await setRules("SE", { enabled: true });
    const card = await trip({ method: "card" });
    const boarded = await board(card);
    expect(Number(boarded.movera_credit_minor)).toBe(0);
    expect(movera(boarded.fare_lines)).toHaveLength(1);
  });
});

describe("D4 wallet first (switch ON, no cap)", () => {
  it("the contract's walletFirst cases through board → preview → complete: wallet, then credit, then cash; the parts add up", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null });
    for (const c of fixture.walletFirst) {
      const t = await trip({ fare: c.total, discount: c.credit, wallet: c.wallet });
      const onBoard = tripProjection(await board(t), "driver") as Record<string, { amountMinor: number } | undefined>;
      // While the trip runs the three parts already add up to the fare (the offline driver sheet reads them).
      expect((onBoard["cashToCollect"]?.amountMinor ?? 0) + (onBoard["moveraCredit"]?.amountMinor ?? 0) + (onBoard["walletApplied"]?.amountMinor ?? 0), c.name).toBe(c.total);
      const { preview, done } = await finish(t);
      const got = { walletPart: Number(done.wallet_applied_minor), moveraCredit: Number(done.movera_credit_minor), cashDue: preview.cashDue.amountMinor };
      expect(got, c.name).toEqual(c.expect);
      expect(got.walletPart + got.moveraCredit + Number(done.cash_collected_minor), c.name).toBe(c.total);
      const credit = (await entriesOf(t.id)).find((e) => e.kind === "movera_credit");
      expect(credit?.amount ?? 0, c.name).toBe(c.expect.moveraCredit);
      // The part of the discount that no longer fits is not credited: the receipt's line is the credit.
      expect(movera((await receiptOf(database.db, done, "rider")).fareLines).reduce((s, l) => s - l.amount.amountMinor, 0), c.name).toBe(c.expect.moveraCredit);
    }
  });
});

describe("owner 2026-12-11: the promotion is covered from Movera's commission by settlement; never above the commission", () => {
  // The owner's worked example: fare 200, promotion 30 % (60), commission 20 % (40) → driver pay 160.
  // Movera never pays from its pocket: the credit is capped at the commission (40), the rider pays the other 20.
  const F = 20_000, PAY = 16_000, COMMISSION = 4_000;
  const ride = async (driverId: string, promo: number, wallet = 0) => {
    const t = await trip({ driverId, fare: F, earnings: PAY, discount: promo, wallet });
    const boarded = await board(t);
    return { ...t, boarded, ...(await finish(t)) };
  };
  const week = { period: "week" as const, from: "2026-12-06T23:00:00Z", to: "2026-12-13T23:00:00Z", timeZone: "Europe/Stockholm", currency: "SEK" };
  const statement = async (driverId: string) => {
    const p = (await driverEarnings(database.db, driverId, week, NOW)).periods.find((x) => x.tripCount === 1)! as unknown as Record<string, { amountMinor: number } | undefined>;
    const income = (await incomeRows(database.db, { year: 2026, detail: "quarter", zones: null }, [{ payeeId: driverId, currency: "SEK" }]))[0] as Record<string, { amountMinor: number } | undefined>;
    const [payout] = await database.db.transaction().execute((trx) => makePayouts(trx, { driverId, from: new Date(week.from), to: new Date(week.to), source: "manual", by: null }, NOW));
    const lines = Object.fromEntries((payout!.lines as Array<{ code: string; amountMinor: number }>).map((l) => [l.code, l.amountMinor]));
    const summary = (await payoutSummaries(database.db, [payout as never], "admin")).get(payout!.payout_id)!;
    return {
      driver: [p["gross"]!.amountMinor, p["commission"]!.amountMinor, p["net"]!.amountMinor, p["cashCollected"]!.amountMinor, p["moveraCredit"]?.amountMinor ?? 0],
      dac7: [income["grossFares"]!.amountMinor, income["moveraCommission"]!.amountMinor, income["netEarnings"]!.amountMinor, income["cashCollectedByDriver"]!.amountMinor, income["moveraCredit"]?.amountMinor ?? 0],
      payout: Number(payout!.amount_minor), lines, driverGets: summary.driverGets.amountMinor, moveraGets: summary.moveraGets.amountMinor,
    };
  };

  it("200 fare, 30 % promotion (60), 20 % commission (40): the credit is 40, the rider pays 160, Movera's net commission is 0, the driver ends with 160", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null });
    const driverId = await insertDriver(database.db);
    const r = await ride(driverId, 6_000);
    // The credit is capped at the commission at boarding; the discount line is lowered to it.
    expect(Number(r.boarded.movera_credit_minor)).toBe(COMMISSION);
    expect(movera(r.boarded.fare_lines)).toEqual([{ code: "discount", paidBy: "movera", amount: sek(-COMMISSION) }]);
    expect(r.preview.cashDue.amountMinor).toBe(F - COMMISSION);
    expect(r.preview.moveraCredit).toEqual(sek(COMMISSION));
    expect(r.preview.driverEarnings.amountMinor).toBe(PAY);
    // On paper: the commission is on the FULL fare, the credit is its own line.
    expect(await entriesOf(r.id)).toEqual([{ kind: "movera_credit", amount: COMMISSION, cash: null, gross: null }, { kind: "trip", amount: PAY, cash: F, gross: F }]);
    // Settlement: the credit 40 is netted against the commission 40: nothing is owed either way.
    expect((await netByDriver(database.db, [driverId], "SEK")).get(driverId)).toBe(0);
    expect(await statement(driverId)).toEqual({
      driver: [F, COMMISSION, PAY, F - COMMISSION, COMMISSION], dac7: [F, COMMISSION, PAY, F - COMMISSION, COMMISSION],
      payout: 0, lines: { trips: PAY, cash_collected: -F, movera_credit: COMMISSION }, driverGets: PAY, moveraGets: 0,
    });
    const split = tripProjection(r.done, "admin")["moneySplit"] as Record<string, { amountMinor: number }>;
    expect([split["riderPaid"]!.amountMinor, split["driverTotal"]!.amountMinor, split["movera"]!.amountMinor]).toEqual([F - COMMISSION, PAY, 0]);
  });

  it("a 10 % promotion (20) under the commission (40): the rider pays 180, the driver owes Movera 20 and ends with 160; Movera keeps 20", async () => {
    const driverId = await insertDriver(database.db);
    const r = await ride(driverId, 2_000);
    expect(r.preview.cashDue.amountMinor).toBe(18_000);
    expect((await netByDriver(database.db, [driverId], "SEK")).get(driverId)).toBe(2_000 - COMMISSION);
    expect(await statement(driverId)).toEqual({
      driver: [F, COMMISSION, PAY, 18_000, 2_000], dac7: [F, COMMISSION, PAY, 18_000, 2_000],
      payout: 2_000 - COMMISSION, lines: { trips: PAY, cash_collected: -F, movera_credit: 2_000 }, driverGets: PAY, moveraGets: COMMISSION - 2_000,
    });
    // The cash he took + the settlement = the full fare less the commission.
    expect(18_000 + (2_000 - COMMISSION)).toBe(F - COMMISSION);
  });

  it("the contract's commissionCap cases through board → preview → complete", async () => {
    for (const c of fixture.commissionCap) {
      const driverId = await insertDriver(database.db);
      const t = await trip({ driverId, fare: c.total, earnings: c.total - c.commission, discount: c.discount });
      await board(t);
      const { preview, done } = await finish(t);
      const owes = (await netByDriver(database.db, [driverId], "SEK")).get(driverId) ?? 0;
      expect({ moveraCredit: Number(done.movera_credit_minor), cashDue: preview.cashDue.amountMinor, settlement: owes, driverEndsWith: preview.cashDue.amountMinor + owes, moveraNetCommission: c.commission - Number(done.movera_credit_minor) }, c.name).toEqual(c.expect);
    }
  });

  it("credit ≤ commission on every trip: a ride with no commission gets no credit, and Movera's net commission is never below 0", async () => {
    for (const [promo, earnings] of [[6_000, 20_000], [6_000, 19_000], [500, 16_000], [20_000, 16_000]] as const) {
      const t = await trip({ fare: F, earnings, discount: promo });
      await board(t);
      const { done } = await finish(t);
      const commission = F - earnings;
      const credit = Number(done.movera_credit_minor);
      expect(credit, `${promo}/${earnings}`).toBe(Math.min(promo, commission));
      expect(commission - credit, `${promo}/${earnings}`).toBeGreaterThanOrEqual(0);
      expect(Number(done.cash_collected_minor) + credit, `${promo}/${earnings}`).toBe(F);
    }
  });
});

describe("D6 the rider-driver pairs report", () => {
  const ids = new Map<string, string>();
  let finance: Record<string, string>;
  const idOf = (fixtureId: string) => ids.get(fixtureId)!;
  const nameOf = (id: string) => [...ids.entries()].find(([, v]) => v === id)![0];

  beforeAll(async () => {
    finance = (await adminSession(app, database.db, "finance", { now: clock.now })).headers;
    for (const p of fixture.pairs.trips) {
      if (!ids.has(p.riderId)) ids.set(p.riderId, await insertRider(database.db));
      if (!ids.has(p.driverId)) ids.set(p.driverId, await insertDriver(database.db));
      for (let i = 0; i < p.count; i++) {
        const t = await trip({ riderId: idOf(p.riderId), driverId: idOf(p.driverId), status: "completed" });
        const endedAt = new Date(new Date(`${p.week}T08:00:00Z`).getTime() + i * 3_600_000);
        await database.db.updateTable("trips").set({ ended_at: endedAt, payment_status: "captured" }).where("trip_id", "=", t.id).execute();
        if (i < p.credits) await database.db.insertInto("earnings_entries").values({ entry_id: `ern_pair_${t.id}`, driver_id: idOf(p.driverId), trip_id: t.id, kind: "movera_credit", currency: "SEK", amount_minor: 1_500, at: endedAt }).execute();
      }
    }
    // A cancelled trip (no paid end) of a pair never counts.
    const c = await trip({ riderId: idOf("rid_b"), driverId: idOf("drv_1"), status: "cancelled_by_driver" });
    await database.db.updateTable("trips").set({ ended_at: new Date("2026-12-08T08:00:00Z") }).where("trip_id", "=", c.id).execute();
  });

  it("lists the contract's expected pairs (most trips first), ids, counts and Money only", async () => {
    const res = await call(app, "GET", "/admin/finance/credit-pairs?country=SE&from=2026-11-29T23:00:00Z&to=2026-12-13T23:00:00Z", finance);
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json() as { country: string; threshold: number; items: Array<Record<string, unknown> & { riderId: string; driverId: string; credit: { amountMinor: number; currency: string } }> };
    expect(page.threshold).toBe(fixture.pairs.threshold);
    expect(page.items.map((r) => ({ riderId: nameOf(r.riderId), driverId: nameOf(r.driverId), trips: r["trips"], creditTrips: r["creditTrips"], weeksOver: r["weeksOver"] }))).toEqual(fixture.pairs.expect);
    expect(page.items.map((r) => r.credit)).toEqual([sek(3 * 1_500), sek(7 * 1_500)]);
    // v0.18.261 (moveraCredit.pairsSamePerson): plus walletPaid, walletTrips and the same-person sign; still no name, phone or position.
    for (const r of page.items) expect(Object.keys(r).sort()).toEqual(["credit", "creditTrips", "driverId", "firstAt", "lastAt", "riderId", "samePerson", "trips", "walletPaid", "walletTrips", "weeksOver"]);
    expect(res.body).not.toMatch(/phone|name|lat|lng|\+46/);
  });

  it("minTrips, the country setting, paging, and the default period (the current payout week and the 3 before)", async () => {
    const four = (await call(app, "GET", "/admin/finance/credit-pairs?country=SE&minTrips=4", finance)).json() as { threshold: number; from: string; to: string; items: Array<{ riderId: string }> };
    expect(four.threshold).toBe(4);
    expect(four.items.map((r) => nameOf(r.riderId))).toEqual(["rid_a", "rid_b", "rid_c"]);
    expect(four.from).toBe("2026-11-15T23:00:00.000Z");
    expect(four.to).toBe(NOW.toISOString());
    await setRules("SE", { enabled: false, pairTripsPerWeek: 7 });
    const seven = (await call(app, "GET", "/admin/finance/credit-pairs?country=SE", finance)).json() as { threshold: number; items: Array<{ riderId: string }> };
    expect(seven.threshold).toBe(7);
    expect(seven.items.map((r) => nameOf(r.riderId))).toEqual(["rid_c"]);
    const first = (await call(app, "GET", "/admin/finance/credit-pairs?country=SE&minTrips=4&limit=2", finance)).json() as { items: unknown[]; nextCursor?: string };
    expect(first.items).toHaveLength(2);
    const next = (await call(app, "GET", `/admin/finance/credit-pairs?country=SE&minTrips=4&limit=2&cursor=${first.nextCursor}`, finance)).json() as { items: unknown[]; nextCursor?: string };
    expect(next.items).toHaveLength(1);
    expect(next.nextCursor).toBeUndefined();
  });

  it("400 invalid_period over 26 weeks or from after to; finance.read and the country scope are needed; it only reads", async () => {
    for (const q of ["from=2026-01-01T00:00:00Z&to=2026-12-01T00:00:00Z", "from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z", "from=yesterday"]) {
      const res = await call(app, "GET", `/admin/finance/credit-pairs?country=SE&${q}`, finance);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().reason, q).toBe("invalid_period");
    }
    expect((await call(app, "GET", "/admin/finance/credit-pairs", finance)).statusCode).toBe(400);
    expect((await call(app, "GET", "/admin/finance/credit-pairs?country=SE&minTrips=1", finance)).statusCode).toBe(400);
    const support = (await adminSession(app, database.db, "support", { now: clock.now })).headers;
    expect((await call(app, "GET", "/admin/finance/credit-pairs?country=SE", support)).statusCode).toBe(403);
    const france = (await adminSession(app, database.db, "finance", { zoneIds: ["FR-PC"], now: clock.now })).headers;
    const out = await call(app, "GET", "/admin/finance/credit-pairs?country=SE", france);
    expect(out.statusCode).toBe(403);
    expect(out.json().reason).toBe("zone_out_of_scope");
    const who = { subjectId: "adm_x", actor: "admin", zones: ["*"], perms: ["finance.read"] } as never;
    const before = await database.db.selectFrom("trips").select((eb) => eb.fn.countAll().as("n")).executeTakeFirstOrThrow();
    await creditPairs(database.db, who, { country: "SE", limit: 50 }, NOW);
    expect(await database.db.selectFrom("trips").select((eb) => eb.fn.countAll().as("n")).executeTakeFirstOrThrow()).toEqual(before);
  });
});

describe("tax labels (contract.json#moveraCredit.labels)", () => {
  it("Movera's part is a promotion paid on behalf of the rider, part of the fare; never a bonus", () => {
    const t = contract.moveraCredit.texts;
    expect(t["ledgerLine"]!["en"]).toBe("Promotion paid by Movera on behalf of the rider, part of the fare for trip {trip}");
    expect(t["line"]!["en"]).toBe("Movera promotion");
    expect(JSON.stringify(t).toLowerCase()).not.toContain("bonus");
    expect(contract.moveraCredit.labels).toContain("FULL fare");
  });
});
