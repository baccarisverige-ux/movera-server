import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { standardKey } from "../../src/config/service.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { makePayouts, payoutViews } from "../../src/admin/payouts.js";
type PayoutRow = Parameters<typeof payoutViews>[1][number];
import { freezePayoutSummary } from "../../src/admin/payoutSummary.js";
import { reverseMoveraCredit } from "../../src/finance/moveraCredit.js";
import { receiptNumberSet, receiptNumberText, taximeterLineAtAccept, taximeterOf } from "../../src/finance/taximeter.js";
import { taximeterLineProblem } from "../../src/finance/taximeterSetting.js";
import { redactProjection } from "../../src/realtime/events.js";
import { commissionOf } from "../../src/rules/commission.js";
import { receiptOf } from "../../src/trips/finish.js";
import { tripProjection } from "../../src/trips/projection.js";
import { completePreview, completeTrip } from "../../src/trips/ride/finish.js";
import { driverStep } from "../../src/trips/ride/steps.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { previewTaximeter } from "../../src/finance/taximeter.js";

/**
 * v0.18.209 owner 2026-12-11 (contract.json#moveraCredit.taximeter / receiptNumber / payoutParts; Fable build order B):
 * the full fare as the taximeter's fixed price with the split rider + "faktura/kredit Movera" (driver view only, behind
 * CountryRules.moveraCredit.taximeterLine), the running receipt number per country and year (gap-free, never twice), and
 * the Movera parts of a payout (driver and admin views; signed rows summing to the movera_credit line).
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-09T10:00:00Z") };
const NOW = clock.now;
const FARE = 15_000;
const EARNINGS = 12_000; // commission 3 000
const Z = { zone: "Z001", currency: "SEK" };

type Money = { amountMinor: number; currency: string };
type TaxCase = { name: string; boarded: boolean; settingOn: boolean; total: number; earlierFee?: number; discount: number; discountAtAccept?: number; commission: number; wallet: number; storedCredit: number | null; expect: { fixedPrice: number; collectFromRider: number; moveraPart: number; final: boolean; earlierFee?: number } | null };
const fixture = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/movera_credit.json`, "utf8")) as { taximeter: TaxCase[]; receiptNumber: { valid: string[]; invalid: string[] } };
const contract = JSON.parse(readFileSync(`${CONTRACTS_DIR}/contract.json`, "utf8")) as { moveraCredit: { receiptNumber: { pattern: string } } };

async function setRules(country: string, moveraCredit: Record<string, unknown> | undefined) {
  const key = standardKey(country);
  const live = await database.db.selectFrom("config_live").select(["document", "version"]).where("doc", "=", "country_rules").where("zone_id", "=", key).executeTakeFirst();
  const { moveraCredit: _old, ...rest } = (live?.document as Record<string, unknown>) ?? {};
  const document = { ...rest, ...(moveraCredit ? { moveraCredit } : {}) };
  if (live) await database.db.updateTable("config_live").set({ document: JSON.stringify(document), version: Number(live.version) + 1 }).where("doc", "=", "country_rules").where("zone_id", "=", key).execute();
  else await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: key, version: 1, document: JSON.stringify(document), published_at: NOW, published_by: null }).execute();
}
const sek = (amountMinor: number): Money => ({ amountMinor, currency: "SEK" });
const discountLines = (discount: number, fare = FARE) => [{ code: "base", amount: sek(fare) }, { code: "discount", amount: sek(-discount), paidBy: "movera" }];
const row = async (id: string) => (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;

/** A pay-in-car trip with an injected Movera discount, accepted (the taximeter line read as accept does), at the pickup. */
async function trip(o: { driverId?: string; discount?: number; status?: string; method?: string } = {}) {
  const riderId = await insertRider(database.db);
  const driverId = o.driverId ?? (await insertDriver(database.db));
  const id = await insertTrip(database.db, riderId, { status: o.status ?? "arrived", driverId });
  const lines = discountLines(o.discount ?? 1_500);
  const method = o.method ?? "cash";
  await database.db.updateTable("trips").set({
    zone_id: Z.zone, category_id: "economy", currency: Z.currency, fare_minor: FARE, booked_fare_minor: FARE, fare_lines: JSON.stringify(lines), driver_earnings_minor: EARNINGS, pickup_pay_minor: 0, driver_bonus_minor: 0,
    commission_minor: commissionOf(FARE, lines as never, EARNINGS, 0, 0), payment_method: method, accepted_at: new Date(NOW.getTime() - 30 * 60_000),
    taximeter_line: await taximeterLineAtAccept(database.db, { zone_id: Z.zone, payment_method: method, fare_lines: o.discount === 0 ? [{ code: "base", amount: sek(FARE) }] : lines }),
  }).where("trip_id", "=", id).execute();
  return { id, riderId, driverId };
}
const board = async (t: { id: string; driverId: string }) => {
  const before = await row(t.id);
  return database.db.transaction().execute((trx) => driverStep(trx, t.driverId, t.id, "board", before.version, NOW));
};
async function finish(t: { id: string; driverId: string }) {
  const boarded = await row(t.id);
  if (boarded.status === "rider_onboard") await database.db.transaction().execute((trx) => driverStep(trx, t.driverId, t.id, "start_trip", boarded.version, NOW));
  const preview = await completePreview(database.db, t.driverId, t.id, NOW);
  const before = await row(t.id);
  const done = await database.db.transaction().execute((trx) => completeTrip(trx, { actor: "driver", subjectId: t.driverId }, t.id, { expectedVersion: before.version, previewId: preview.previewId, cashCollected: preview.cashDue } as never, NOW));
  return { preview: preview as Record<string, unknown> & { cashDue: Money }, done };
}
type Tx = { fixedPrice: Money; collectFromRider: Money; moveraPart: Money; final: boolean; keyedPrice?: Money; earlierFee?: Money };
const plain = (t: Tx | undefined | null) => (t ? { fixedPrice: t.fixedPrice.amountMinor, collectFromRider: t.collectFromRider.amountMinor, moveraPart: t.moveraPart.amountMinor, final: t.final, ...(t.earlierFee ? { earlierFee: t.earlierFee.amountMinor } : {}) } : null);
const walletOf = (p: Record<string, unknown>) => ((p["walletApplied"] as Money | undefined)?.amountMinor ?? 0);

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("taximeterOf: the contract's taximeter cases (before / after boarding, wallet first, weekly cap, route change, off)", () => {
  it("every fixture case, and collectFromRider + moveraPart + walletPart = fixedPrice", () => {
    for (const c of fixture.taximeter) {
      const r = {
        taximeter_line: c.settingOn && (c.discountAtAccept ?? c.discount) > 0 ? true : null, payment_method: "cash", accepted_at: NOW, driver_id: "drv_x", ended_at: null, status: c.boarded ? "on_trip" : "arrived", payment_status: null,
        fare_minor: String(c.total), wallet_applied_minor: String(c.wallet), boarded_at: c.boarded ? NOW : null, movera_credit_minor: c.storedCredit === null ? null : String(c.storedCredit),
        fare_lines: [...discountLines(c.discount, c.total - (c.earlierFee ?? 0)), ...(c.earlierFee ? [{ code: "outstanding_fee", amount: sek(c.earlierFee) }] : [])], commission_minor: String(c.commission), currency: "SEK",
      } as unknown as TripRow;
      const got = taximeterOf(r, false);
      expect(plain(got), c.name).toEqual(c.expect);
      if (got) expect(got.collectFromRider.amountMinor + (got.earlierFee?.amountMinor ?? 0) + got.moveraPart.amountMinor + Math.min(c.wallet, c.total), c.name).toBe(got.fixedPrice.amountMinor + (c.earlierFee ?? 0));
    }
  });

  it("not on a card trip, not before accept, not on a trip cancelled without a paid end", () => {
    const base = { taximeter_line: true, payment_method: "cash", accepted_at: NOW, driver_id: "drv_x", ended_at: null, fare_minor: "15000", wallet_applied_minor: "0", boarded_at: null, movera_credit_minor: null, fare_lines: discountLines(1_500), commission_minor: "3000", currency: "SEK" };
    expect(taximeterOf({ ...base } as unknown as TripRow, false)).not.toBeNull();
    expect(taximeterOf({ ...base, payment_method: "card" } as unknown as TripRow, false)).toBeNull();
    expect(taximeterOf({ ...base, accepted_at: null } as unknown as TripRow, false)).toBeNull();
    expect(taximeterOf({ ...base, ended_at: NOW } as unknown as TripRow, false)).toBeNull();
  });
});

describe("the setting CountryRules.moveraCredit.taximeterLine", () => {
  it("taximeterLineProblem: { enabled: boolean } only, and on only with the credit switch on", () => {
    expect(taximeterLineProblem({ moveraCredit: { enabled: true, taximeterLine: { enabled: true } } })).toBeNull();
    expect(taximeterLineProblem({ moveraCredit: { enabled: false, taximeterLine: { enabled: false } } })).toBeNull();
    expect(taximeterLineProblem({ moveraCredit: { enabled: false } })).toBeNull();
    expect(taximeterLineProblem({ moveraCredit: { enabled: false, taximeterLine: { enabled: true } } })?.reason).toBe("taximeter_needs_credit");
    expect(taximeterLineProblem({ moveraCredit: { taximeterLine: { enabled: true } } })?.reason).toBe("taximeter_needs_credit");
    for (const bad of [null, true, { enabled: "yes" }, { enabled: true, extra: 1 }, []]) expect(taximeterLineProblem({ moveraCredit: { enabled: true, taximeterLine: bad } })?.reason, JSON.stringify(bad)).toBe("invalid_document");
  });

  it("PUT /admin/config/country_rules: on without the credit = 400 taximeter_needs_credit; with the credit it saves", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
    const r = sample("rider_app_config"), d = sample("driver_app_config");
    const doc = (moveraCredit: unknown) => ({ version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: r.tips ?? [], raiseSteps: r.raiseSteps ?? [], driverBonus: d.driverBonus ?? {}, moveraCredit });
    const version = async () => ((await call(app, "GET", "/admin/config/country_rules?country=SE", admin)).json().version as number | undefined) ?? 1;
    const bad = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: await version(), country: "SE", document: doc({ enabled: false, taximeterLine: { enabled: true } }) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().reason).toBe("taximeter_needs_credit");
    for (const good of [{ enabled: true, taximeterLine: { enabled: true } }, { enabled: false, taximeterLine: { enabled: false } }]) {
      const res = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: await version(), country: "SE", document: doc(good) });
      expect(res.statusCode, res.body).toBe(200);
    }
  });

  it("read at accept: true only with the credit AND the line on, on a pay-in-car trip; else null", async () => {
    const at = (method: string, discount = 1_500) => taximeterLineAtAccept(database.db, { zone_id: Z.zone, payment_method: method, fare_lines: discount ? discountLines(discount) : [{ code: "base", amount: sek(FARE) }] });
    await setRules("SE", undefined);
    expect(await at("cash")).toBeNull();
    await setRules("SE", { enabled: false, taximeterLine: { enabled: true } });
    expect(await at("cash")).toBeNull();
    await setRules("SE", { enabled: true });
    expect(await at("cash")).toBeNull();
    await setRules("SE", { enabled: true, taximeterLine: { enabled: true } });
    expect(await at("cash")).toBe(true);
    expect(await at("card")).toBeNull();
    // No Movera discount at accept: never shown.
    expect(await at("cash", 0)).toBeNull();
  });
});

describe("TripProjection.taximeter and CompletePreview.taximeter (line ON)", () => {
  it("before boarding the expected split (final=false); from boarding final; the preview final; driver view only; the trip end", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const t = await trip({ discount: 1_500 });
    const before = tripProjection(await row(t.id), "driver");
    expect(plain(before["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 1_500, moveraPart: 1_500, final: false });
    for (const viewer of ["rider", "admin"] as const) expect(tripProjection(await row(t.id), viewer)).not.toHaveProperty("taximeter");
    const boarded = await board(t);
    const onBoard = tripProjection(boarded, "driver");
    expect(plain(onBoard["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 1_500, moveraPart: 1_500, final: true });
    expect((onBoard["taximeter"] as Tx).collectFromRider).toEqual(onBoard["cashToCollect"]);
    expect((onBoard["taximeter"] as Tx).moveraPart).toEqual(onBoard["moveraCredit"]);
    const { preview, done } = await finish(t);
    expect(plain(preview["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: preview.cashDue.amountMinor, moveraPart: 1_500, final: true });
    const end = tripProjection(done, "driver");
    expect(plain(end["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 1_500, moveraPart: 1_500, final: true });
    // The stored event carries it for the driver's stream; the admin and the rider streams never get it.
    const stored = tripProjection(done, "admin", { forEvent: true, sequence: 1 });
    expect(stored).toHaveProperty("taximeter");
    expect(redactProjection(stored, "driver")).toHaveProperty("taximeter");
    expect(redactProjection(stored, "admin")).not.toHaveProperty("taximeter");
    expect(redactProjection(stored, "rider")).not.toHaveProperty("taximeter");
  });

  it("the commission caps the expected Movera part before boarding (min(discount, commission))", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const t = await trip({ discount: 5_000 });
    expect(plain(tripProjection(await row(t.id), "driver")["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 3_000, moveraPart: 3_000, final: false });
  });

  it("weekly cap: the stored credit is the Movera part from boarding; a cap leaving 0 keeps the field with part 0 and the full collect", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: sek(2_000), taximeterLine: { enabled: true } });
    const driverId = await insertDriver(database.db);
    const one = await trip({ driverId, discount: 1_500 });
    expect(plain(tripProjection(await board(one), "driver")["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 1_500, moveraPart: 1_500, final: true });
    await finish(one);
    const two = await trip({ driverId, discount: 1_500 });
    expect(plain(tripProjection(await board(two), "driver")["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 500, moveraPart: 500, final: true });
    await finish(two);
    const three = await trip({ driverId, discount: 1_500 });
    expect(tripProjection(await row(three.id), "driver")).toHaveProperty("taximeter"); // expected before boarding
    // Fable review point 1: the line never disappears at boarding; the cap used up = part 0, collect the full fare.
    const onBoard = tripProjection(await board(three), "driver");
    expect(plain(onBoard["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE, moveraPart: 0, final: true });
    expect((onBoard["taximeter"] as Tx).collectFromRider).toEqual(onBoard["cashToCollect"]);
    const { preview, done } = await finish(three);
    expect(plain(preview["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE, moveraPart: 0, final: true });
    expect(preview.cashDue.amountMinor).toBe(FARE);
    expect(Number(done.cash_collected_minor)).toBe(FARE);
  });

  it("the discount line removed at boarding: the field stays, part 0, the full fare to collect before the trip can end", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const t = await trip({ discount: 1_500 });
    expect(plain(tripProjection(await row(t.id), "driver")["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 1_500, moveraPart: 1_500, final: false });
    // The promotion is refused at boarding (e.g. a shared account): the line goes before the credit is fixed.
    await database.db.updateTable("trips").set({ fare_lines: JSON.stringify([{ code: "base", amount: sek(FARE) }]) }).where("trip_id", "=", t.id).execute();
    const boarded = await board(t);
    expect(Number(boarded.movera_credit_minor)).toBe(0);
    expect(plain(tripProjection(boarded, "driver")["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE, moveraPart: 0, final: true });
    const { preview } = await finish(t);
    expect(plain(preview["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE, moveraPart: 0, final: true });
    expect(preview.cashDue.amountMinor).toBe(FARE);
  });

  it("no Movera discount at accept: never shown (also with the line on)", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const t = await trip({ discount: 0 });
    expect((await row(t.id)).taximeter_line).toBeNull();
    expect(tripProjection(await board(t), "driver")).not.toHaveProperty("taximeter");
  });

  it("a route change gives the new fare: fixedPrice and collectFromRider follow, the Movera part stays", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const t = await trip({ discount: 1_500 });
    await board(t);
    await database.db.updateTable("trips").set({ fare_minor: 19_000 }).where("trip_id", "=", t.id).execute();
    const p = tripProjection(await row(t.id), "driver");
    expect(plain(p["taximeter"] as Tx)).toEqual({ fixedPrice: 19_000, collectFromRider: 17_500, moveraPart: 1_500, final: true });
    // Review point 2: the fixed price keyed at boarding is the server's (an app restart keeps the re-key line).
    expect((p["taximeter"] as { keyedPrice?: Money }).keyedPrice).toEqual(sek(FARE));
  });

  it("wallet first: the wallet part is taken first and the invariant holds with walletApplied", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const t = await trip({ discount: 1_500 });
    await board(t);
    await database.db.updateTable("trips").set({ wallet_applied_minor: 14_000 }).where("trip_id", "=", t.id).execute();
    const p = tripProjection(await row(t.id), "driver");
    const tx = p["taximeter"] as Tx;
    expect(plain(tx)).toEqual({ fixedPrice: FARE, collectFromRider: 0, moveraPart: 1_000, final: true });
    expect(tx.collectFromRider.amountMinor + tx.moveraPart.amountMinor + walletOf(p)).toBe(FARE);
  });
});

describe("the line OFF = the field absent, every answer byte-identical", () => {
  it("the same trip with the line off at accept: projections and preview equal the line-on ones without the field", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: false } });
    const t = await trip({ discount: 1_500 });
    expect((await row(t.id)).taximeter_line).toBeNull();
    const boarded = await board(t);
    const off = JSON.stringify(tripProjection(boarded, "driver"));
    expect(off).not.toContain("taximeter");
    const on = tripProjection({ ...boarded, taximeter_line: true }, "driver");
    const { taximeter: _t, ...rest } = on;
    void _t;
    expect(JSON.stringify(rest)).toBe(off);
    const { preview } = await finish(t);
    expect(JSON.stringify(preview)).not.toContain("taximeter");
  });
});

describe("the receipt number (every paid end; per country and year; gap-free; never twice)", () => {
  it("the format; a completed trip gets one, on the receipt and the trip end; a retried completion keeps it", async () => {
    const pat = new RegExp(contract.moveraCredit.receiptNumber.pattern);
    for (const v of fixture.receiptNumber.valid) expect(pat.test(v), v).toBe(true);
    for (const v of fixture.receiptNumber.invalid) expect(pat.test(v), v).toBe(false);
    expect(receiptNumberText("SE", 2027, 123)).toBe("SE-2027-000123");
    expect(receiptNumberText("TN", 2027, 1_000_000)).toBe("TN-2027-1000000");
    await setRules("SE", undefined); // credit off: the number is given all the same
    const t = await trip({ discount: 0 });
    await board(t);
    const { done } = await finish(t);
    expect(done.receipt_number).toMatch(/^SE-2026-\d{6}$/);
    expect((await receiptOf(database.db, done, "rider")).receiptNumber).toBe(done.receipt_number);
    expect((await receiptOf(database.db, done, "driver")).receiptNumber).toBe(done.receipt_number);
    expect((tripProjection(done, "driver")["finish"] as Record<string, unknown>)["receiptNumber"]).toBe(done.receipt_number);
    expect(await database.db.transaction().execute((trx) => receiptNumberSet(trx, done, NOW))).toEqual({});
  });

  it("parallel paid ends: unique and 1, 2, 3, … with no gap; a rolled-back one takes none", async () => {
    const at = new Date("2031-03-01T12:00:00Z"); // its own counter (SE, 2031)
    const ids: string[] = [];
    for (let k = 0; k < 8; k++) ids.push((await trip({ discount: 0, status: "completed" })).id);
    const results = await Promise.allSettled(ids.map((id, k) => database.db.transaction().execute(async (trx) => {
      const set = await receiptNumberSet(trx, await row(id), at);
      await trx.updateTable("trips").set(set).where("trip_id", "=", id).execute();
      if (k === 3) throw new Error("rolled back");
      return set.receipt_number;
    })));
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const numbers = (await database.db.selectFrom("trips").select("receipt_number").where("trip_id", "in", ids).execute()).map((r) => r.receipt_number).filter((n): n is string => n !== null).sort();
    expect(numbers).toEqual(Array.from({ length: 7 }, (_, k) => receiptNumberText("SE", 2031, k + 1)));
    expect((await row(ids[3]!)).receipt_number).toBeNull();
  });
});

describe("Payout.moveraParts (driver and admin; signed rows summing to the movera_credit line)", () => {
  it("one row per credit entry with date/time and receipt number; a reversal is a negative row; frozen when paid", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const driverId = await insertDriver(database.db);
    const a = await trip({ driverId, discount: 1_500 });
    await board(a);
    const doneA = (await finish(a)).done;
    const b = await trip({ driverId, discount: 1_000 });
    await board(b);
    const doneB = (await finish(b)).done;
    await database.db.transaction().execute((trx) => reverseMoveraCredit(trx, b.id, "refund", NOW));
    const made = await database.db.transaction().execute((trx) => makePayouts(trx, { driverId, from: new Date(NOW.getTime() - 86_400_000), to: new Date(NOW.getTime() + 1_000), source: "manual", by: null }, new Date(NOW.getTime() + 2_000)));
    expect(made).toHaveLength(1);
    const line = (made[0]!.lines as Array<{ code: string; amountMinor: number }>).find((l) => l.code === "movera_credit")!.amountMinor;
    expect(line).toBe(1_500);
    for (const viewer of ["driver", "admin"] as const) {
      const [view] = await payoutViews(database.db, made as PayoutRow[], viewer);
      const parts = (view as unknown as { moveraParts: Array<{ tripId: string; endedAt: string; receiptNumber?: string; amount: Money }> }).moveraParts;
      expect(parts.map((p) => [p.tripId, p.amount.amountMinor]), viewer).toHaveLength(3);
      expect(parts.map((p) => [p.tripId, p.amount.amountMinor]), viewer).toEqual(expect.arrayContaining([[a.id, 1_500], [b.id, 1_000], [b.id, -1_000]]));
      expect(parts.reduce((s, p) => s + p.amount.amountMinor, 0), viewer).toBe(line);
      expect(parts.find((p) => p.tripId === a.id)).toMatchObject({ endedAt: doneA.ended_at!.toISOString(), receiptNumber: doneA.receipt_number });
      for (const p of parts.filter((x) => x.tripId === b.id)) expect(p).toMatchObject({ endedAt: doneB.ended_at!.toISOString(), receiptNumber: doneB.receipt_number });
      // The credit row before its reversal.
      const bRows = parts.filter((p) => p.tripId === b.id).map((p) => p.amount.amountMinor);
      expect(bRows).toEqual([1_000, -1_000]);
    }
    // Marked paid: the rows are frozen with the summary and served from there.
    await database.db.updateTable("payouts").set({ status: "paid", paid_at: NOW }).where("payout_id", "=", made[0]!.payout_id).execute();
    await freezePayoutSummary(database.db, { payout_id: made[0]!.payout_id, currency: "SEK" });
    const paid = await database.db.selectFrom("payouts").selectAll().where("payout_id", "=", made[0]!.payout_id).executeTakeFirstOrThrow();
    expect((paid.paid_summary as { moveraParts?: unknown[] }).moveraParts).toHaveLength(3);
    const [frozen] = await payoutViews(database.db, [paid as unknown as PayoutRow], "driver");
    expect((frozen as unknown as { moveraParts: unknown[] }).moveraParts).toEqual((paid.paid_summary as { moveraParts: unknown[] }).moveraParts);
  });

  it("a payout without credits has no moveraParts and an unchanged frozen summary", async () => {
    await setRules("SE", undefined);
    const driverId = await insertDriver(database.db);
    const t = await trip({ driverId, discount: 0 });
    await board(t);
    await finish(t);
    const made = await database.db.transaction().execute((trx) => makePayouts(trx, { driverId, from: new Date(NOW.getTime() - 86_400_000), to: new Date(NOW.getTime() + 1_000), source: "manual", by: null }, new Date(NOW.getTime() + 2_000)));
    for (const viewer of ["driver", "admin"] as const) expect((await payoutViews(database.db, made as PayoutRow[], viewer))[0]).not.toHaveProperty("moveraParts");
    await database.db.updateTable("payouts").set({ status: "paid", paid_at: NOW }).where("payout_id", "=", made[0]!.payout_id).execute();
    await freezePayoutSummary(database.db, { payout_id: made[0]!.payout_id, currency: "SEK" });
    const paid = await database.db.selectFrom("payouts").select("paid_summary").where("payout_id", "=", made[0]!.payout_id).executeTakeFirstOrThrow();
    expect(Object.keys(paid.paid_summary as object).sort()).toEqual(["admin", "driver"]);
  });
});

describe("second review: an earlier unpaid fee, waiting charged at boarding, no taximeter in admin / rider payloads", () => {
  it("S1: an earlier trip's unpaid fee is never in the taximeter: fixedPrice = this ride, earlierFee its own collect line", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const t = await trip({ discount: 1_500 });
    // The rider owes 20 kr from an earlier cancel: read and added at the paid end (priceWithDebt).
    const earlier = await insertTrip(database.db, t.riderId, { status: "cancelled_by_rider" });
    await database.db.insertInto("rider_fees").values({ trip_id: earlier, rider_id: t.riderId, kind: "cancel", currency: "SEK", amount_minor: 2_000, status: "owed", carried_by: null, created_at: NOW, settled_at: null }).execute();
    await board(t);
    const { preview, done } = await finish(t);
    expect(preview["cashDueOutstandingFee"]).toEqual(sek(2_000));
    const tx = preview["taximeter"] as Tx;
    expect(plain(tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 1_500, moveraPart: 1_500, earlierFee: 2_000, final: true });
    expect(tx.collectFromRider.amountMinor + tx.earlierFee!.amountMinor).toBe(preview.cashDue.amountMinor);
    expect(plain(tripProjection(done, "driver")["taximeter"] as Tx)).toEqual({ fixedPrice: FARE, collectFromRider: FARE - 1_500, moveraPart: 1_500, earlierFee: 2_000, final: true });
    // previewTaximeter on its own: a fee larger than the cash is capped (as cashDueSplit).
    expect(plain(previewTaximeter({ taximeter_line: true, payment_method: "cash", currency: "SEK", taximeter_keyed_minor: null }, 10_000, 0, 500, [{ code: "outstanding_fee", amount: sek(2_000) }]))).toEqual({ fixedPrice: 8_000, collectFromRider: 0, moveraPart: 0, earlierFee: 500, final: true });
  });

  it("S2: waiting charged at boarding changes the fare: keyedPrice is the price shown before boarding, so the app re-keys", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const t = await trip({ discount: 1_500 });
    const arrivedAt = new Date(NOW.getTime() - 20 * 60_000), freeUntil = new Date(NOW.getTime() - 10 * 60_000);
    await database.db.updateTable("trips").set({ arrived_at: arrivedAt, waiting: JSON.stringify({ arrivedAt: arrivedAt.toISOString(), freeUntil: freeUntil.toISOString(), noShowAt: NOW.toISOString(), chargedSeconds: 0, perMin: sek(500) }) }).where("trip_id", "=", t.id).execute();
    const shownBefore = plain(tripProjection(await row(t.id), "driver")["taximeter"] as Tx)!.fixedPrice;
    expect(shownBefore).toBe(FARE);
    const boarded = await board(t);
    const tx = tripProjection(boarded, "driver")["taximeter"] as Tx;
    expect(Number(boarded.fare_minor)).not.toBe(FARE); // the fare was priced again with the waiting at boarding
    expect(tx.fixedPrice.amountMinor).toBe(Number(boarded.fare_minor));
    expect(tx.keyedPrice).toEqual(sek(shownBefore)); // ≠ fixedPrice: the driver app shows the re-key line
    const { preview } = await finish(t);
    expect((preview["taximeter"] as Tx).keyedPrice).toEqual(sek(shownBefore));
  });

  it("S6: no admin or rider REST answer or event (GET /trips/{id}, /admin/trips/{id}, /trips/{id}/events) holds taximeter; the driver's does", async () => {
    await setRules("SE", { enabled: true, weeklyCapPerDriver: null, taximeterLine: { enabled: true } });
    const rider = await signIn(app, TEST_PHONES[0]!, "rider");
    const riderId = (await database.db.selectFrom("riders").select("rider_id").where("phone", "=", TEST_PHONES[0]!).executeTakeFirstOrThrow()).rider_id;
    const t = await trip({ discount: 1_500 });
    await database.db.updateTable("trips").set({ rider_id: riderId }).where("trip_id", "=", t.id).execute();
    await board({ id: t.id, driverId: t.driverId }); // writes a stored trip event (forEvent: true) with the taximeter
    const stored = await database.db.selectFrom("trip_events").select("projection").where("trip_id", "=", t.id).orderBy("sequence", "desc").executeTakeFirstOrThrow();
    expect(JSON.stringify(stored.projection)).toContain("taximeter");
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    for (const [who, headers, url] of [["rider", rider.headers, `/trips/${t.id}`], ["rider", rider.headers, `/trips/${t.id}/events?after=0`], ["admin", admin, `/admin/trips/${t.id}`], ["admin", admin, `/trips/${t.id}/events?after=0`]] as const) {
      const res = await call(app, "GET", url, headers);
      expect(res.statusCode, `${who} ${url} ${res.body.slice(0, 200)}`).toBe(200);
      expect(res.body, `${who} ${url}`).not.toContain("taximeter");
    }
    expect(JSON.stringify(tripProjection(await row(t.id), "driver"))).toContain("taximeter");
    expect(JSON.stringify(tripProjection(await row(t.id), "admin"))).not.toContain("taximeter");
  });
});

