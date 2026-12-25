import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { claimOp } from "../../src/payments/cardOps.js";
import { afterTry, chargeDebtTry, mayTry } from "../../src/payments/cardDebtRetry.js";
import { payCardDebtWithCredit } from "../../src/payments/cardDebtWallet.js";
import { cardSweep, customerOf, setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Admin, type Rider } from "../e2e/harness.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.228 (contract.json#debtWallet.dailyRetry / tries / hardStop / networkGuard / notices; P3 step 4): the daily
 * card debt try replaces the 1 h / 24 h / 72 h retries. Fails on server 80b5440a (no src/payments/cardDebtRetry.ts).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const H = 3_600_000;
const db = () => sim.database.db;
const fx = JSON.parse(readFileSync(join(CONTRACTS_DIR, "fixtures/card_debt_wallet.json"), "utf8")) as {
  mayTry: Array<{ id: string; expect: boolean } & Record<string, unknown>>;
  afterTry: Array<{ id: string; expect: Record<string, unknown> } & Record<string, unknown>>;
};
let t0: Date;
const at = (h: number) => new Date(t0.getTime() + h * H);
const sweep = (h: number) => cardSweep(db(), at(h));
const debtOf = (id: string) => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow();
const rowsOf = (id: string) => db().selectFrom("rider_card_debt_tries").selectAll().where("debt_id", "=", id).orderBy("n").execute();
const chargesOf = (id: string) => fake.ops("charge").filter((c) => (c["metadata"] as Record<string, string>)["debtId"] === id);
const noticesOf = async (kind: string) => db().selectFrom("notifications").select(["kind", "body", "deep_link"]).where("subject_id", "=", rider.id).where("kind", "=", kind).execute();
let seq = 0;

/** A card debt of `amount` made `ageH` hours before t0 (as settleTrip writes it: tries 0, no retry time). */
async function debt(amount = 700, o: { ageH?: number; status?: "open" | "next_payment" | "disputed"; retries?: number; nextRetryAt?: Date | null; pm?: string; paidBy?: string | null } = {}): Promise<string> {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", card_state: "debt" }).where("trip_id", "=", tripId).execute();
  const id = `cdb_r_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: amount, payment_method_id: o.pm ?? `pm_card__${rider.id}`, retries: o.retries ?? 0, next_retry_at: o.nextRetryAt ?? null, status: o.status ?? "open", created_at: new Date(t0.getTime() - (o.ageH ?? 24) * H), paid_at: null, paid_by: o.paidBy ?? null }).execute();
  return id;
}
async function settings(s: { enabled?: boolean; triesPerDay?: number; maxTries?: number }) {
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8, ...s } }));
}
const decline = (code: string, advice: string | null = null) => Object.assign(fake.state, { declineCharge: true, chargeDeclineCode: code, chargeAdviceCode: advice });

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en" }).where("rider_id", "=", rider.id).execute();
  await db().insertInto("rider_cards").values({ payment_method_id: `pm_card__${rider.id}`, rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.advance(60);
  t0 = sim.clock.now;
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  await db().deleteFrom("card_job_failures").execute();
  await db().deleteFrom("rider_wallets").execute();
  await db().deleteFrom("notifications").where("subject_id", "=", rider.id).execute();
  await settings({});
});

describe("contracts fixtures replayed one to one (pure rules)", () => {
  for (const x of fx.mayTry) it(`mayTry ${x.id}`, () => expect(mayTry(x as never).ok).toBe(x.expect));
  for (const x of fx.afterTry) it(`afterTry ${x.id}`, () => expect(afterTry(x as never)).toEqual(x.expect));
});

describe("the daily try (debtWallet.dailyRetry)", () => {
  it("8 daily tries, one key each (card_debt:<id>:0..7), then next_payment / max_tries and no 9th daily try", async () => {
    const id = await debt();
    decline("insufficient_funds");
    for (let d = 0; d < 9; d++) await sweep(d * 24);
    expect(chargesOf(id).map((c) => c["idempotencyKey"])).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((k) => `card_debt:${id}:${k}`));
    expect(chargesOf(id).every((c) => c["amountMinor"] === 700)).toBe(true);
    expect((await rowsOf(id)).map((r) => [r.n, r.kind, r.off_session, r.result, r.decline_code])).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, "daily", true, "declined", "insufficient_funds"]));
    expect(await debtOf(id)).toMatchObject({ status: "next_payment", stop_reason: "max_tries", last_decline_code: "insufficient_funds" });
    expect(await noticesOf("card_debt_try_failed")).toHaveLength(8);
  });
  it("not due at 23 h after the debt; due at 24 h", async () => {
    const id = await debt(700, { ageH: 23 });
    decline("insufficient_funds");
    await sweep(0);
    expect(chargesOf(id)).toEqual([]);
    await sweep(1);
    expect(chargesOf(id)).toHaveLength(1);
  });
  it("triesPerDay 2: the next try 12 h after the last one", async () => {
    await settings({ triesPerDay: 2 });
    const id = await debt();
    decline("insufficient_funds");
    await sweep(0);
    await sweep(11);
    expect(chargesOf(id)).toHaveLength(1);
    await sweep(12);
    expect(chargesOf(id)).toHaveLength(2);
  });
  it("enabled false: no daily try; disputed: no try", async () => {
    await settings({ enabled: false });
    const a = await debt();
    await sweep(48);
    expect(chargesOf(a)).toEqual([]);
    await settings({});
    const b = await debt(700, { status: "disputed" });
    await sweep(72);
    expect(chargesOf(b)).toEqual([]);
    expect(await rowsOf(b)).toEqual([]);
  });
  it("success: the debt is paid (paid_by retry), one row result paid, notice paid", async () => {
    const id = await debt();
    await sweep(0);
    expect(await debtOf(id)).toMatchObject({ status: "paid", paid_by: "retry" });
    expect((await rowsOf(id)).map((r) => [r.n, r.result])).toEqual([[1, "paid"]]);
    const paid = await noticesOf("card_debt_paid");
    expect(paid).toHaveLength(1);
    expect(paid[0]!.deep_link).toBe("movera-rider://wallet");
    await sweep(48);
    expect(chargesOf(id)).toHaveLength(1);
  });
});

describe("hard stops (debtWallet.hardStop)", () => {
  it("lost_card stops after 1 try; that card is never tried again; notice tryStopped", async () => {
    const id = await debt();
    decline("lost_card");
    await sweep(0);
    for (let d = 1; d < 4; d++) await sweep(d * 24);
    expect(chargesOf(id)).toHaveLength(1);
    expect(await debtOf(id)).toMatchObject({ status: "next_payment", stop_reason: "lost_card" });
    expect(await noticesOf("card_debt_try_stopped")).toHaveLength(1);
  });
  it("do_not_try_again as a decline code and as an advice code both stop", async () => {
    const a = await debt();
    decline("do_not_try_again");
    await sweep(0);
    expect(await debtOf(a)).toMatchObject({ status: "next_payment", stop_reason: "do_not_try_again" });
    const b = await debt();
    decline("generic_decline", "do_not_try_again");
    await sweep(24);
    expect(await debtOf(b)).toMatchObject({ status: "next_payment", stop_reason: "do_not_try_again" });
    expect((await rowsOf(b))[0]).toMatchObject({ decline_code: "generic_decline", advice_code: "do_not_try_again" });
  });
  for (const code of ["authentication_required", "authentication_not_handled"]) {
    it(`${code}: off-session tries stop (result action_required), notice tryNeedsYou, no more daily tries`, async () => {
      const id = await debt();
      decline(code);
      await sweep(0);
      await sweep(48);
      expect(chargesOf(id)).toHaveLength(1);
      expect(await debtOf(id)).toMatchObject({ status: "next_payment", stop_reason: code });
      expect((await rowsOf(id)).map((r) => r.result)).toEqual(["action_required"]);
      expect(await noticesOf("card_debt_try_needs_you")).toHaveLength(1);
    });
  }
});

describe("never twice (outbox, crashes, concurrency)", () => {
  it("two job runs at the same time: one charge, one row", async () => {
    const id = await debt();
    decline("insufficient_funds");
    await Promise.all([sweep(0), sweep(0)]);
    expect(chargesOf(id)).toHaveLength(1);
    expect(await rowsOf(id)).toHaveLength(1);
  });
  it("a crash after the claim (outbox row, no Stripe call): the rerun sends that one charge, one row", async () => {
    const id = await debt();
    const customerId = await customerOf(db(), fake.card, rider.id, t0);
    await claimOp(db(), { key: `card_debt:${id}:0`, kind: "charge", ref: id, payload: { amountMinor: 700, currency: "SEK", customerId, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_debt", debtId: id } } }, t0);
    await sweep(0);
    expect(chargesOf(id).map((c) => c["idempotencyKey"])).toEqual([`card_debt:${id}:0`]);
    expect((await rowsOf(id)).map((r) => r.result)).toEqual(["paid"]);
    expect(await debtOf(id)).toMatchObject({ status: "paid" });
  });
  it("a crash after the charge, before the record: the rerun records it, never charges again", async () => {
    const id = await debt();
    const d = await debtOf(id);
    await chargeDebtTry(db(), fake.card, d, t0);
    expect(chargesOf(id)).toHaveLength(1);
    expect(await rowsOf(id)).toEqual([]);
    await sweep(0);
    expect(chargesOf(id)).toHaveLength(1);
    expect((await rowsOf(id)).map((r) => r.result)).toEqual(["paid"]);
    expect(await debtOf(id)).toMatchObject({ status: "paid", paid_by: "retry" });
  });
  it("a Stripe outage is not a try: no row, nothing changed; the next run sends the same key once", async () => {
    const id = await debt();
    fake.state.chargeOutages = 1;
    await sweep(0);
    expect(await rowsOf(id)).toEqual([]);
    expect(await debtOf(id)).toMatchObject({ status: "open", last_try_at: null });
    await db().deleteFrom("card_job_failures").execute();
    await sweep(1);
    expect(new Set(chargesOf(id).map((c) => c["idempotencyKey"]))).toEqual(new Set([`card_debt:${id}:0`]));
    expect((await rowsOf(id)).map((r) => r.result)).toEqual(["paid"]);
  });
  it("a refund that lowers the debt while the charge is out: the over-charge goes back to the card", async () => {
    const id = await debt();
    const d = await debtOf(id);
    await chargeDebtTry(db(), fake.card, d, t0);
    await db().updateTable("rider_card_debts").set({ amount_minor: 400 }).where("debt_id", "=", id).execute();
    await sweep(0);
    expect(await debtOf(id)).toMatchObject({ status: "paid" });
    expect(await db().selectFrom("card_ops").select("payload").where("kind", "=", "refund").where("ref_id", "=", d.trip_id).execute()).toEqual([expect.objectContaining({ payload: expect.objectContaining({ amountMinor: 300 }) })]);
  });
  it("Movera credit pays the debt between the claim and the record: the whole charge goes back to the card (never paid twice)", async () => {
    const id = await debt();
    const d = await debtOf(id);
    await chargeDebtTry(db(), fake.card, d, t0);
    await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 1_000, updated_at: t0 }).execute();
    await payCardDebtWithCredit(db(), rider.id, "SEK", t0);
    expect(await debtOf(id)).toMatchObject({ status: "paid", paid_by: "credit" });
    await sweep(0);
    expect(await debtOf(id)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await db().selectFrom("card_ops").select("payload").where("kind", "=", "refund").where("ref_id", "=", d.trip_id).execute()).toEqual([expect.objectContaining({ payload: expect.objectContaining({ amountMinor: 700 }) })]);
  });
});

describe("the old model and dead claims", () => {
  it("an old open debt (retries 2, an old next_retry_at): its retries count; the next key continues at :2", async () => {
    const id = await debt(700, { ageH: 96, retries: 2, nextRetryAt: new Date(t0.getTime() - 24 * H) });
    decline("insufficient_funds");
    await sweep(0);
    expect(chargesOf(id).map((c) => c["idempotencyKey"])).toEqual([`card_debt:${id}:2`]);
    expect((await rowsOf(id)).map((r) => r.n)).toEqual([3]);
  });
  it("an old retry still pending in the outbox at the switch is finished under its own key, never sent twice", async () => {
    const id = await debt(700, { ageH: 96, retries: 1 });
    const customerId = await customerOf(db(), fake.card, rider.id, t0);
    await claimOp(db(), { key: `card_debt:${id}:1`, kind: "charge", ref: id, payload: { amountMinor: 700, currency: "SEK", customerId, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_debt", debtId: id } } }, t0);
    await sweep(0);
    expect(chargesOf(id).map((c) => c["idempotencyKey"])).toEqual([`card_debt:${id}:1`]);
    expect(await debtOf(id)).toMatchObject({ status: "paid" });
  });
  it("an old next_payment debt (3 old retries) gets no daily try", async () => {
    const id = await debt(700, { ageH: 96, retries: 3, status: "next_payment" });
    await sweep(48);
    expect(chargesOf(id)).toEqual([]);
  });
  it("a dead claim (lease over) does not block the daily try or Movera credit; a live claim does", async () => {
    const live = await debt(500, { paidBy: `claim:trp_x:${t0.getTime() + H}:trp_x` });
    const dead = await debt(600, { paidBy: `claim:trp_y:${t0.getTime() - H}:trp_y` });
    decline("insufficient_funds");
    await sweep(0);
    expect(chargesOf(live)).toEqual([]);
    expect(chargesOf(dead)).toHaveLength(1);
    await db().updateTable("rider_card_debts").set({ status: "waived" }).where("debt_id", "=", dead).execute();
    const dead2 = await debt(300, { status: "next_payment", paidBy: `claim:trp_z:${t0.getTime() - H}:trp_z` });
    await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 300, updated_at: t0 }).execute();
    await payCardDebtWithCredit(db(), rider.id, "SEK", t0);
    expect(await debtOf(dead2)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await debtOf(live)).toMatchObject({ status: "open" });
  });
});

describe("notices in the rider's language (debtWallet.texts)", () => {
  for (const [lang, word] of [["en", "We could not take"], ["sv", "Vi kunde inte dra"], ["fr", "Nous n'avons pas pu"]] as const) {
    it(`tryFailed in ${lang}`, async () => {
      await db().updateTable("riders").set({ language: lang }).where("rider_id", "=", rider.id).execute();
      await debt();
      decline("insufficient_funds");
      await sweep(0);
      const n = await noticesOf("card_debt_try_failed");
      expect(n).toHaveLength(1);
      expect(n[0]!.body.startsWith(word)).toBe(true);
      expect(n[0]!.body).toContain("4242");
      await db().updateTable("riders").set({ language: "en" }).where("rider_id", "=", rider.id).execute();
    });
  }
});

describe("v0.18.230 erased rider (contract.json#debtWallet.erasedRider)", () => {
  /** A second rider, erased (riders.erased_at set), with a saved card and one open card debt. */
  async function erasedDebt(amount = 700): Promise<{ riderId: string; id: string }> {
    const riderId = await insertRider(db());
    await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en", erased_at: t0 }).where("rider_id", "=", riderId).execute();
    await db().insertInto("rider_cards").values({ payment_method_id: `pm_card__${riderId}`, rider_id: riderId, brand: "visa", last4: "4242", created_at: t0, removed_at: null, consent_at: t0 }).execute();
    const tripId = await insertTrip(db(), riderId, { status: "completed" });
    await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", card_state: "debt" }).where("trip_id", "=", tripId).execute();
    const id = `cdb_e_${++seq}_${tripId}`;
    await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: riderId, trip_id: tripId, currency: "SEK", amount_minor: amount, payment_method_id: `pm_card__${riderId}`, retries: 0, next_retry_at: null, status: "open", created_at: new Date(t0.getTime() - 24 * H), paid_at: null }).execute();
    return { riderId, id };
  }
  const allNotices = (riderId: string) => db().selectFrom("notifications").select("kind").where("subject_id", "=", riderId).execute();

  it("a late paid try after the write-off: the debt becomes paid (paid_by retry), written_off_* kept, audited, the money kept (no refund)", async () => {
    const { riderId, id } = await erasedDebt();
    const d = await debtOf(id);
    await chargeDebtTry(db(), fake.card, d, t0); // the charge was sent before the write-off; its answer is recorded after it
    const offAt = new Date(t0.getTime() + 60_000);
    await db().updateTable("rider_card_debts").set({ status: "written_off" as never, written_off_at: offAt, written_off_by: "system:erased_rider", next_retry_at: null, paid_by: null } as never).where("debt_id", "=", id).execute();
    await sweep(1);
    expect(chargesOf(id)).toHaveLength(1);
    const after = await debtOf(id);
    expect(after).toMatchObject({ status: "paid", paid_by: "retry", written_off_by: "system:erased_rider" });
    expect((after as unknown as { written_off_at: Date }).written_off_at.getTime()).toBe(offAt.getTime());
    expect(await db().selectFrom("card_ops").select("op_key").where("kind", "=", "refund").where("ref_id", "=", d.trip_id).execute()).toEqual([]);
    const audits = await db().selectFrom("admin_audit").selectAll().where("action", "=", "card_debt.paid_after_write_off").where("target_id", "=", d.trip_id).execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ admin_id: null, target_type: "trip" });
    expect(audits[0]!.detail).toMatchObject({ debtId: id, amountMinor: 700, currency: "SEK" });
    expect(await allNotices(riderId)).toEqual([]);
  });
  it("noticeTry is skipped for an erased rider: no tryFailed, no paid", async () => {
    const a = await erasedDebt();
    decline("insufficient_funds");
    await sweep(0);
    expect(chargesOf(a.id)).toHaveLength(1);
    expect(await allNotices(a.riderId)).toEqual([]);
    Object.assign(fake.state, { declineCharge: false });
    const b = await erasedDebt();
    await sweep(24);
    expect(await debtOf(b.id)).toMatchObject({ status: "paid" });
    expect(await allNotices(b.riderId)).toEqual([]);
  });
  it("paidByCredit is skipped for an erased rider (credit still pays the debt)", async () => {
    const { riderId, id } = await erasedDebt(300);
    await db().insertInto("rider_wallets").values({ rider_id: riderId, currency: "SEK", balance_minor: 300, updated_at: t0 }).execute();
    await payCardDebtWithCredit(db(), riderId, "SEK", t0);
    expect(await debtOf(id)).toMatchObject({ status: "paid", paid_by: "credit" });
    expect(await allNotices(riderId)).toEqual([]);
  });
});
