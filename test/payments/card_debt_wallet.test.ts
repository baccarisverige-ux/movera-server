import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.228 (contract.json#debtWallet, P3 step 2: ledger + end of ride). W1: above the hold ONE off-session charge of
 * the FULL rest, never a smaller amount, not counted as a try; refused = the card debt of that ride (tries 0, no try
 * row, no 1 h retry time: the daily job owns the timing). A refund lowers the debt first (also a disputed one).
 * Fails on server main 0146f7b4: no rider_card_debt_tries table, openDebt sets a 1 h retry, a refund skips a disputed debt.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const db = () => sim.database.db;
const sweep = (at?: Date) => cardSweep(db(), at ?? sim.clock.now);
const debtOf = (tripId: string) => db().selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).executeTakeFirst();
const triesOf = async (debtId: string) => (await sim.database.pool.query(`SELECT count(*)::int AS n FROM rider_card_debt_tries WHERE debt_id = $1`, [debtId])).rows[0].n as number;

/** A booking turned into an ended card ride whose hold is `hold` (pi in the fake) and fare `fare`. */
async function endedCardTrip(fare: number, hold: number): Promise<string> {
  const tripId = (await rider.book()).tripId;
  const pi = (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id;
  await db().updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, wallet_applied_minor: 0, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: hold, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), card_state: "held" }).where("trip_id", "=", tripId).execute();
  fake.reset();
  return tripId;
}
async function refund(tripId: string, amountMinor: number) {
  const version = (await owner.trip(tripId))["version"];
  const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: version });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}
const charges = () => fake.ops("charge").map((c) => ({ amountMinor: c["amountMinor"], key: c["idempotencyKey"] }));

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await db().updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await db().deleteFrom("card_job_failures").execute();
  // Step 5 (debtWallet.nextRide): a card ride's capture takes the rider's open debts; each test starts without old ones.
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
});

describe("W1: above the hold, ONE off-session charge of the full rest", () => {
  it("(1) the Stripe fake sees exactly one charge of the full rest, never a smaller amount, also after 3 reruns", async () => {
    const tripId = await endedCardTrip(2000, 1500);
    fake.state.declineCharge = true;
    await sweep();
    for (let i = 0; i < 3; i++) await sweep(new Date(sim.clock.now.getTime() + (i + 1) * 60_000));
    expect(charges()).toEqual([{ amountMinor: 500, key: `ride_extra:${tripId}:500` }]);
    expect(fake.ops("capture").map((c) => c["amountMinor"])).toEqual([1500]);
  });
  it("(1b) a charge lost in an outage is sent again under the SAME key and amount, never a smaller one", async () => {
    const tripId = await endedCardTrip(2000, 1500);
    fake.state.chargeOutages = 1;
    fake.state.declineCharge = true;
    await sweep();
    for (let i = 0; i < 3; i++) await sweep(new Date(sim.clock.now.getTime() + (i + 1) * 3_600_000));
    expect(new Set(charges().map((c) => JSON.stringify(c)))).toEqual(new Set([JSON.stringify({ amountMinor: 500, key: `ride_extra:${tripId}:500` })]));
    expect((await debtOf(tripId))?.amount_minor).toBe("500");
  });
  it("(2) refused: debt = due − captured, tries 0, no try row (W1 not counted), no 1 h retry time", async () => {
    const tripId = await endedCardTrip(2000, 1500);
    fake.state.declineCharge = true;
    await sweep();
    const debt = (await debtOf(tripId))!;
    expect(debt).toMatchObject({ amount_minor: "500", status: "open", retries: 0, next_retry_at: null, last_try_at: null, stop_reason: null });
    expect(await triesOf(debt.debt_id)).toBe(0);
    expect((await rider.get("/rider/card-debts")).body["debts"]).toEqual(expect.arrayContaining([expect.objectContaining({ tripId, amount: sek(500), status: "open", nextRetryAt: null })]));
  });
  it("(2b) the charge goes through: no debt", async () => {
    const tripId = await endedCardTrip(2000, 1500);
    await sweep();
    expect(charges()).toEqual([{ amountMinor: 500, key: `ride_extra:${tripId}:500` }]);
    expect(await debtOf(tripId)).toBeUndefined();
    expect(fake.totalPaid()).toBe(2000);
  });
  it("(3) the hold is gone: one charge of the whole due; refused = the whole due is the debt", async () => {
    const tripId = await endedCardTrip(2000, 2500);
    await db().updateTable("trips").set({ hold_expires_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
    // Gone means gone at Stripe too (a hold still good there is taken: leading session 2026-12-23).
    const gone = (await db().selectFrom("trips").select("payment_intent_id").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).payment_intent_id;
    fake.holds.find((h) => h.id === gone)!.status = "canceled";
    fake.state.declineCharge = true;
    await sweep();
    expect(fake.ops("capture")).toEqual([]);
    expect(charges()).toEqual([{ amountMinor: 2000, key: `ride_extra:${tripId}:2000` }]);
    expect((await debtOf(tripId))).toMatchObject({ amount_minor: "2000", status: "open", next_retry_at: null });
  });
  it("(3b) Stripe refuses the capture: one charge of the whole due; refused = the whole due is the debt", async () => {
    const tripId = await endedCardTrip(2000, 2500);
    fake.state.refuseCapture = true;
    fake.state.declineCharge = true;
    await sweep();
    expect(charges()).toEqual([{ amountMinor: 2000, key: `ride_extra:${tripId}:2000` }]);
    expect((await debtOf(tripId))).toMatchObject({ amount_minor: "2000", status: "open" });
  });
});

describe("(4) a refund lowers the card debt first", () => {
  it("part of the debt: lowered, still open, nothing back to the card", async () => {
    const tripId = await endedCardTrip(2000, 1500);
    fake.state.declineCharge = true;
    await sweep();
    await refund(tripId, 200);
    fake.reset();
    await sweep();
    expect((await debtOf(tripId))).toMatchObject({ amount_minor: "300", status: "open" });
    expect(fake.refunds).toEqual([]);
  });
  it("covers it: waived, the rest goes back to the card", async () => {
    const tripId = await endedCardTrip(2000, 1500);
    fake.state.declineCharge = true;
    await sweep();
    await refund(tripId, 800);
    fake.reset();
    await sweep();
    expect((await debtOf(tripId))).toMatchObject({ status: "waived" });
    expect(fake.refunds.map((r) => r.amountMinor)).toEqual([300]);
  });
  it("a disputed debt is lowered too (debtWallet.refund) and stays disputed", async () => {
    const tripId = await endedCardTrip(2000, 1500);
    fake.state.declineCharge = true;
    await sweep();
    await db().updateTable("rider_card_debts").set({ status: "disputed", disputed_reason: "rider objects", disputed_at: sim.clock.now, disputed_by: "adm_test" }).where("trip_id", "=", tripId).execute();
    await refund(tripId, 200);
    expect((await debtOf(tripId))).toMatchObject({ amount_minor: "300", status: "disputed" });
  });
});

describe("(5) contracts fixtures/card_debt_wallet.json: endOfRide and refund cases replayed on the server", () => {
  const fx = JSON.parse(readFileSync(join(CONTRACTS_DIR, "fixtures/card_debt_wallet.json"), "utf8")) as {
    endOfRide: Array<{ id: string; hold: number; final: number; extraTry: "paid" | "declined" | null; captureRefused?: boolean; expect: { captured: number; extraTried: number[]; debt: number; triesCounted: number } }>;
    refund: Array<{ id: string; debt: number; refund: number; expect: { debt: number; status: "open" | "waived"; backToCard: number } }>;
  };
  for (const x of fx.endOfRide) {
    it(`endOfRide ${x.id}`, async () => {
      const tripId = await endedCardTrip(x.final, x.hold);
      fake.state.declineCharge = x.extraTry === "declined";
      fake.state.refuseCapture = x.captureRefused === true;
      await sweep();
      const captured = fake.ops("capture").filter(() => !x.captureRefused).reduce((s, c) => s + Number(c["amountMinor"]), 0);
      expect(captured).toBe(x.expect.captured);
      expect(charges().map((c) => c.amountMinor)).toEqual(x.expect.extraTried);
      const debt = await debtOf(tripId);
      expect(debt ? Number(debt.amount_minor) : 0).toBe(x.expect.debt);
      expect(debt ? await triesOf(debt.debt_id) : 0).toBe(x.expect.triesCounted);
    });
  }
  for (const x of fx.refund) {
    it(`refund ${x.id}`, async () => {
      const fare = Math.max(x.debt + 1_000, x.refund);
      const tripId = await endedCardTrip(fare, fare - x.debt);
      fake.state.declineCharge = true;
      await sweep();
      expect(Number((await debtOf(tripId))!.amount_minor)).toBe(x.debt);
      await refund(tripId, x.refund);
      fake.reset();
      await sweep();
      const debt = (await debtOf(tripId))!;
      expect({ debt: x.expect.status === "waived" ? 0 : Number(debt.amount_minor), status: debt.status }).toEqual({ debt: x.expect.debt, status: x.expect.status });
      expect(fake.refunds.reduce((s, r) => s + Number(r.amountMinor ?? 0), 0)).toBe(x.expect.backToCard);
    });
  }
});
