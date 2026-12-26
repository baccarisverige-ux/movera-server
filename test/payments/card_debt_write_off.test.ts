import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { contract, CONTRACTS_DIR } from "../../src/contract/contract.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { claimOp } from "../../src/payments/cardOps.js";
import { healCreditPaysCardDebt } from "../../src/payments/cardDebtWallet.js";
import { queueTripRefund } from "../../src/payments/cardRefund.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Admin } from "../e2e/harness.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.230 L-ERASED-DEBT-WRITEOFF (contract.json#debtWallet.erasedRider; spec Rules audits/erased-debt-writeoff-spec-
 * 2026-12-19.md section 4). A card debt of an ERASED rider finishes its daily tries with no notice, then the card job
 * writes it off (written_off, 'system:erased_rider', audited once) so her card data can be erased. Fails on server
 * 5c624db3 (no src/payments/cardDebtWriteOff.ts, no status written_off).
 */
const fake = cardFake();
let sim: Sim;
let owner: Admin;
const H = 3_600_000;
const DAY = 24 * H;
const db = () => sim.database.db;
const fx = JSON.parse(readFileSync(join(CONTRACTS_DIR, "fixtures/card_debt_wallet.json"), "utf8")) as {
  erasedWriteOff: { cases: Array<{ id: string; expect: { writtenOff: boolean; reason: string | null; alert: string | null } } & Record<string, unknown>> };
};
const writeOff = async () => import("../../src/payments/cardDebtWriteOff.js");
let t0: Date;
const at = (h: number) => new Date(t0.getTime() + h * H);
const job = (h: number) => cardJobRun(db(), at(h));
const debtOf = (id: string) => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow();
const chargesOf = (id: string) => fake.ops("charge").filter((c) => (c["metadata"] as Record<string, string>)["debtId"] === id);
const auditsOf = (action: string, debtId: string) => db().selectFrom("admin_audit").selectAll().where("action", "=", action).where(sql`detail->>'debtId'`, "=", debtId).execute();
const noticesTo = (riderId: string) => db().selectFrom("notifications").select(["kind"]).where("subject_id", "=", riderId).execute();
const decline = (code: string, advice: string | null = null) => Object.assign(fake.state, { declineCharge: true, chargeDeclineCode: code, chargeAdviceCode: advice });
let seq = 0;
/** A rider with a saved card; erased (erased_at set) unless live. */
async function riderWithCard(o: { erasedAt?: Date | null } = {}): Promise<string> {
  const riderId = await insertRider(db());
  await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en", erased_at: o.erasedAt === undefined ? t0 : o.erasedAt }).where("rider_id", "=", riderId).execute();
  await db().insertInto("rider_cards").values({ payment_method_id: `pm_card__${riderId}`, rider_id: riderId, brand: "visa", last4: "4242", created_at: t0, removed_at: null, consent_at: t0 }).execute();
  return riderId;
}
/** A card debt of `amount` made `ageH` hours before t0, on a Z001 card trip. */
async function debt(riderId: string, amount = 700, o: { ageH?: number; status?: "open" | "next_payment" | "disputed"; retries?: number; pm?: string | null; lastTryAt?: Date | null } = {}): Promise<string> {
  const tripId = await insertTrip(db(), riderId, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", card_state: "debt" }).where("trip_id", "=", tripId).execute();
  const id = `cdb_w_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: riderId, trip_id: tripId, currency: "SEK", amount_minor: amount, payment_method_id: o.pm === undefined ? `pm_card__${riderId}` : o.pm, retries: o.retries ?? 0, next_retry_at: null, status: o.status ?? "open", created_at: new Date(t0.getTime() - (o.ageH ?? 24) * H), paid_at: null, paid_by: null, last_try_at: o.lastTryAt ?? null }).execute();
  return id;
}
async function settings(s: { enabled?: boolean; triesPerDay?: number; maxTries?: number }) {
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8, ...s } }));
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  Object.assign(fake.state, { declineCharge: false, chargeDeclineCode: "card_declined", chargeAdviceCode: null });
  setCardStripe(fake.api);
  await sim.advance(60);
  t0 = sim.clock.now;
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  await db().deleteFrom("card_job_failures").execute();
  await settings({});
});

describe("contracts fixtures replayed one to one (writeOffReason, N = 14 days)", () => {
  it("N is the contract's writeOffDays (14)", async () => {
    const w = await writeOff();
    expect(w.WRITE_OFF_DAYS).toBe(14);
    expect((contract as unknown as { debtWallet: { erasedRider: { writeOffDays: number } } }).debtWallet.erasedRider.writeOffDays).toBe(w.WRITE_OFF_DAYS);
    expect(w.WRITTEN_OFF_BY).toBe("system:erased_rider");
  });
  for (const x of fx.erasedWriteOff.cases) {
    it(`erasedWriteOff ${x.id}`, async () => {
      const w = await writeOff();
      const d = (v: unknown) => (typeof v === "string" ? new Date(v) : null);
      const reason = w.writeOffReason({ erased: x["erased"] as boolean, status: x["status"] as string, tries: x["tries"] as number, maxTries: x["maxTries"] as number, paymentMethodId: x["paymentMethodId"] as string | null, cardOpPending: x["cardOpPending"] as boolean, erasedAt: d(x["erasedAt"]), lastTryAt: d(x["lastTryAt"]), createdAt: d(x["createdAt"])!, now: d(x["now"])! });
      expect(reason).toBe(x.expect.reason);
      expect(reason !== null).toBe(x.expect.writtenOff);
      expect(w.erasedDisputedAlertKey(x["debtId"] as string, x["status"] as string, x["erased"] as boolean)).toBe(x.expect.alert);
    });
  }
});

describe("test 1 + 2 + 5: an erased rider's open debt finishes its tries, silently, then is written off once", () => {
  it("3 daily tries (maxTries 3), no 4th charge; written off by the card job; a second run changes nothing and audits nothing", async () => {
    await settings({ maxTries: 3 });
    const riderId = await riderWithCard();
    const id = await debt(riderId);
    decline("insufficient_funds");
    for (let d = 0; d < 6; d++) await job(d * 24);
    expect(chargesOf(id).map((c) => c["idempotencyKey"])).toEqual([0, 1, 2].map((k) => `card_debt:${id}:${k}`));
    const after = await debtOf(id);
    expect(after).toMatchObject({ status: "written_off", written_off_by: "system:erased_rider", next_retry_at: null, paid_by: null });
    expect(after.written_off_at).toBeInstanceOf(Date);
    const audits = await auditsOf("card_debt.write_off", id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ admin_id: null, target_type: "trip", target_id: after.trip_id });
    expect(audits[0]!.detail).toEqual({ debtId: id, riderId, amountMinor: 700, currency: "SEK", tries: 3, reason: "erased_rider", rule: "next_payment" });
    const writtenAt = after.written_off_at!.getTime();
    await job(7 * 24);
    await job(30 * 24);
    expect(chargesOf(id)).toHaveLength(3);
    expect((await debtOf(id)).written_off_at!.getTime()).toBe(writtenAt);
    expect(await auditsOf("card_debt.write_off", id)).toHaveLength(1);
    // test 5: no notice of any kind, for any try or the write-off.
    expect(await noticesTo(riderId)).toEqual([]);
    expect(await db().selectFrom("outbound_notices").select("notice_id").where("created_at", ">=", t0).execute()).toEqual([]);
  });
  it("open with tries >= maxTries (maxTries lowered after the tries): written off at once, reason max_tries", async () => {
    const riderId = await riderWithCard();
    const id = await debt(riderId, 500, { retries: 2 });
    await settings({ maxTries: 2 });
    await job(0);
    expect(await debtOf(id)).toMatchObject({ status: "written_off" });
    expect((await auditsOf("card_debt.write_off", id))[0]!.detail).toMatchObject({ reason: "erased_rider", rule: "max_tries", tries: 2 });
    expect(chargesOf(id)).toEqual([]);
  });
});

describe("test 3: a disputed debt of an erased rider", () => {
  it("is not written off; exactly one card alert (zone, trip, debt id + amount only); a replay writes none", async () => {
    const riderId = await riderWithCard();
    const id = await debt(riderId, 900, { status: "disputed" });
    const tripId = (await debtOf(id)).trip_id;
    await job(0);
    await job(24);
    await job(15 * 24);
    expect(await debtOf(id)).toMatchObject({ status: "disputed", written_off_at: null, written_off_by: null });
    const alerts = await db().selectFrom("card_alerts").selectAll().where("alert_key", "like", `erased_disputed:${id}`).execute();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ zone_id: "Z001", trip_id: tripId, driver_id: null });
    expect(alerts[0]!.detail).toContain(id);
    expect(alerts[0]!.detail).toContain("900");
    expect(`${alerts[0]!.title} ${alerts[0]!.detail}`).not.toContain(riderId);
    expect(alerts[0]!.detail).not.toContain("4242");
    expect(await auditsOf("card_debt.write_off", id)).toEqual([]);
  });
});

describe("test 6: a live (not erased) rider", () => {
  it("at max tries stays next_payment, never written off, even after 30 days", async () => {
    const riderId = await riderWithCard({ erasedAt: null });
    const id = await debt(riderId, 700, { status: "next_payment", retries: 8, ageH: 24 * 40 });
    await job(0);
    await job(30 * 24);
    expect(await debtOf(id)).toMatchObject({ status: "next_payment", written_off_at: null });
    expect(await auditsOf("card_debt.write_off", id)).toEqual([]);
  });
});

describe("test 7: driver earnings are never touched", () => {
  it("earnings entries and payout sums identical before and after a write-off", async () => {
    const riderId = await riderWithCard();
    const id = await debt(riderId, 1200, { status: "next_payment", retries: 8 });
    const driverId = await insertDriver(db());
    const tripId = (await debtOf(id)).trip_id;
    await db().updateTable("trips").set({ driver_id: driverId }).where("trip_id", "=", tripId).execute();
    await db().insertInto("earnings_entries").values({ entry_id: `ern_w_${id}`, driver_id: driverId, trip_id: tripId, kind: "trip", currency: "SEK", amount_minor: 960, gross_minor: 1200, commission_minor: 240, cash_minor: 0, at: t0 }).execute();
    const snap = async () => ({
      entries: await db().selectFrom("earnings_entries").selectAll().orderBy("entry_id").execute(),
      payouts: await db().selectFrom("payouts").select(["payout_id", "amount_minor"]).orderBy("payout_id").execute(),
    });
    const before = await snap();
    await job(0);
    expect(await debtOf(id)).toMatchObject({ status: "written_off" });
    expect(await snap()).toEqual(before);
  });
});

describe("test 9: races (debt row lock + status WHERE)", () => {
  it("(a) a refund that waived the debt first: the write-off does nothing; write-off first: the refund leaves the debt alone", async () => {
    const riderId = await riderWithCard();
    const a = await debt(riderId, 700, { status: "next_payment", retries: 8 });
    const tripA = (await debtOf(a)).trip_id;
    await db().updateTable("trips").set({ payment_intent_id: `pi_ref_${a}`, card_state: "debt" }).where("trip_id", "=", tripA).execute();
    await db().transaction().execute((trx) => queueTripRefund(trx, { trip_id: tripA, payment_intent_id: `pi_ref_${a}`, card_state: "debt" }, 700, t0));
    await job(0);
    expect(await debtOf(a)).toMatchObject({ status: "waived", paid_by: "refund", written_off_at: null });
    expect(await auditsOf("card_debt.write_off", a)).toEqual([]);
    const b = await debt(riderId, 700, { status: "next_payment", retries: 8 });
    const tripB = (await debtOf(b)).trip_id;
    await job(1);
    expect(await debtOf(b)).toMatchObject({ status: "written_off" });
    const cut = await db().transaction().execute((trx) => queueTripRefund(trx, { trip_id: tripB, payment_intent_id: `pi_ref_${b}`, card_state: "debt" }, 300, at(1)));
    expect(cut.debtCut).toBe(0);
    expect(await debtOf(b)).toMatchObject({ status: "written_off", amount_minor: "700" });
  });
  it("(c) Movera credit runs first: a debt credit can pay is paid, not written off", async () => {
    const riderId = await riderWithCard();
    const id = await debt(riderId, 400, { status: "next_payment", retries: 8 });
    await db().insertInto("rider_wallets").values({ rider_id: riderId, currency: "SEK", balance_minor: 1_000, updated_at: t0 }).execute();
    await job(0);
    expect(await debtOf(id)).toMatchObject({ status: "paid", paid_by: "credit", written_off_at: null });
    expect(await auditsOf("card_debt.write_off", id)).toEqual([]);
  });
  it("Fable F1: a positive wallet balance (heal not run yet) blocks the write-off; after the heal pays part, the rest is written off", async () => {
    const riderId = await riderWithCard();
    const id = await debt(riderId, 700, { status: "next_payment", retries: 8 });
    await db().insertInto("rider_wallets").values({ rider_id: riderId, currency: "SEK", balance_minor: 300, updated_at: t0 }).execute();
    const w = await writeOff();
    await w.writeOffErasedDebts(db(), t0);
    expect(await debtOf(id)).toMatchObject({ status: "next_payment", amount_minor: "700", written_off_at: null });
    expect(await auditsOf("card_debt.write_off", id)).toEqual([]);
    expect(await healCreditPaysCardDebt(db(), t0)).toBe(300);
    await w.writeOffErasedDebts(db(), t0);
    expect(await debtOf(id)).toMatchObject({ status: "written_off", amount_minor: "400" });
    expect((await auditsOf("card_debt.write_off", id))[0]!.detail).toMatchObject({ amountMinor: 400 });
  });
  it("a card op still pending for the debt (a try is out): it waits", async () => {
    const riderId = await riderWithCard();
    const id = await debt(riderId, 700, { status: "next_payment", retries: 8 });
    await claimOp(db(), { key: `card_debt:${id}:pay:abc`, kind: "charge", ref: id, payload: { amountMinor: 700 } }, t0);
    await job(0);
    expect(await debtOf(id)).toMatchObject({ status: "next_payment" });
  });
  it("a live claim on the debt (a try running now): it waits", async () => {
    const riderId = await riderWithCard();
    const id = await debt(riderId, 700, { status: "next_payment", retries: 8 });
    await db().updateTable("rider_card_debts").set({ paid_by: `claim:pay_now:${t0.getTime() + H}:card_debt:${id}:pay:x` }).where("debt_id", "=", id).execute();
    await (await writeOff()).writeOffErasedDebts(db(), t0);
    expect(await debtOf(id)).toMatchObject({ status: "next_payment" });
  });
});

describe("test 10: stuck open debts of an erased rider", () => {
  it("(a) no card (no payment_method_id): written off at once, reason no_card", async () => {
    const riderId = await riderWithCard();
    const id = await debt(riderId, 700, { pm: null, ageH: 1 });
    await job(0);
    expect(await debtOf(id)).toMatchObject({ status: "written_off" });
    expect((await auditsOf("card_debt.write_off", id))[0]!.detail).toMatchObject({ reason: "erased_rider", rule: "no_card" });
  });
  it("(b) zone retry switched off: not before day 14 (clock = greatest(erased_at, last try)), once after", async () => {
    await settings({ enabled: false });
    const lastTry = new Date(t0.getTime() - 2 * DAY);
    const riderId = await riderWithCard({ erasedAt: new Date(t0.getTime() - 5 * DAY) });
    const id = await debt(riderId, 700, { retries: 2, ageH: 24 * 10, lastTryAt: lastTry });
    await job(12 * 24 - 1);
    expect(await debtOf(id)).toMatchObject({ status: "open" });
    expect(chargesOf(id)).toEqual([]);
    const due = (lastTry.getTime() + 14 * DAY - t0.getTime()) / H;
    await job(due - 0.01);
    expect(await debtOf(id)).toMatchObject({ status: "open" });
    await job(due);
    expect(await debtOf(id)).toMatchObject({ status: "written_off" });
    expect((await auditsOf("card_debt.write_off", id))[0]!.detail).toMatchObject({ reason: "erased_rider", rule: "day_14" });
    await job(due + 24);
    expect(await auditsOf("card_debt.write_off", id)).toHaveLength(1);
  });
});

describe("test 12: no notice for any try of an erased rider (tried, declined, action_required, paid)", () => {
  for (const [label, code] of [["declined (tryFailed)", "insufficient_funds"], ["hard stop (tryStopped)", "lost_card"], ["action_required (tryNeedsYou)", "authentication_required"], ["paid", null]] as const) {
    it(label, async () => {
      const riderId = await riderWithCard();
      const id = await debt(riderId);
      if (code) decline(code);
      await job(0);
      expect(chargesOf(id)).toHaveLength(1);
      expect(await noticesTo(riderId)).toEqual([]);
    });
  }
  it("control: a live rider still gets the tryFailed notice", async () => {
    const riderId = await riderWithCard({ erasedAt: null });
    await debt(riderId);
    decline("insufficient_funds");
    await job(0);
    expect((await noticesTo(riderId)).map((n) => n.kind)).toEqual(["card_debt_try_failed"]);
  });
});
