import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { payCardDebtWithCredit } from "../../src/payments/cardDebtWallet.js";
import { queueTripRefund } from "../../src/payments/cardRefund.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { STRIPE_MINIMUM_MINOR, StripeRefused, chargeable } from "../../src/payments/stripe.js";
import { Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Plan job 7: Stripe refuses a charge under 3.00 SEK / 0.50 EUR. Before, a rest of 0.20 kr (fee 65.00, hold 64.80) became a
 * card debt that was tried 8 times with 8 messages. Owner 2026-12-22: Movera drops it (written off, 'system:under_minimum').
 */
const fake = cardFake();
const realCharge = fake.card.charge.bind(fake.card);
let sim: Sim;
let rider: Rider;
let owner: Admin;
let t0: Date;
let n = 0;
const DAY = 86_400_000;
const db = () => sim.database.db;
const pm = () => `pm_card__${rider.id}`;
const debtOf = (tripId: string) => db().selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).executeTakeFirst();
const audits = async (tripId: string) => (await db().selectFrom("admin_audit").select("detail").where("action", "=", "card_debt.write_off").where("target_id", "=", tripId).execute()).map((a) => a.detail);
const messages = () => db().selectFrom("notifications").select("kind").where("subject_id", "=", rider.id).where("kind", "like", "card_debt%").where("created_at", ">=", t0).execute();

/** A ride that ended at `due` with `hold` held on the card. */
async function ended(due: number, hold: number): Promise<string> {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  const pi = (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm(), metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `small:${++n}` })).id;
  await db().updateTable("trips").set({ zone_id: "Z001", ended_at: t0, payment_method: "card", payment_status: "captured", fare_minor: due, wallet_applied_minor: 0, payment_method_id: pm(), payment_intent_id: pi, hold_amount_minor: hold, hold_expires_at: new Date(t0.getTime() + 3 * DAY), card_state: "held" }).where("trip_id", "=", tripId).execute();
  return tripId;
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await db().insertInto("rider_cards").values({ payment_method_id: pm(), rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  // Like Stripe: too small = HTTP 400 amount_too_small.
  fake.card.charge = async (i) => {
    if (i.amountMinor >= STRIPE_MINIMUM_MINOR[i.currency]!) return realCharge(i);
    fake.calls.push({ op: "charge", ...i });
    throw new StripeRefused("amount_too_small");
  };
  sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
  t0 = sim.clock.now;
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment"]).execute();
});

it("the smallest charge per currency", () => {
  expect([chargeable(299, "SEK"), chargeable(300, "SEK"), chargeable(49, "EUR"), chargeable(50, "EUR"), chargeable("300", "SEK"), chargeable(0, "SEK")]).toEqual([false, true, false, true, true, false]);
});

const DROPPED = { status: "written_off", written_off_by: "system:under_minimum", next_retry_at: null };

describe("a rest of 0.20 kr (fee 65.00, hold 64.80)", () => {
  it("the hold is taken, the rest dropped at once: no try, no message in 10 days, audited once, seen by the admin", async () => {
    const tripId = await ended(6_500, 6_480);
    const driverBefore = await db().selectFrom("earnings_entries").selectAll().execute();
    await cardSweep(db(), t0);
    expect(await debtOf(tripId)).toMatchObject({ ...DROPPED, amount_minor: "20" });
    for (let d = 1; d <= 10; d++) await cardJobRun(db(), new Date(t0.getTime() + d * DAY));
    expect({ taken: fake.totalPaid(), tries: fake.ops("charge").length, messages: (await messages()).length }).toEqual({ taken: 6_480, tries: 0, messages: 0 });
    expect(await audits(tripId)).toEqual([expect.objectContaining({ amountMinor: 20, currency: "SEK", reason: "under_minimum" })]);
    const listed = ((await owner.get("/admin/payments/card")).body["debts"] as Json[]).find((x) => x["tripId"] === tripId);
    expect(listed).toMatchObject({ status: "written_off", writtenOffBy: "system:under_minimum", amount: { amountMinor: 20, currency: "SEK" } });
    expect(await db().selectFrom("earnings_entries").selectAll().execute()).toEqual(driverBefore);
  });
  it("the rider owes nothing: no debt in the list, wallet as before, Pay now has nothing to pay, she books as normal", async () => {
    const tripId = await ended(6_500, 6_480);
    await cardSweep(db(), t0);
    expect((await rider.get("/rider/card-debts")).body["debts"]).toEqual([]);
    const res = await rider.post(`/rider/card-debts/${tripId}/pay`, { paymentMethodId: pm() });
    expect([res.status, res.body["reason"], fake.ops("charge").length]).toEqual([409, "card_debt_not_open", 0]);
    expect((await rider.book()).tripId).toMatch(/^trp_/);
    await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: t0 }).where("ended_at", "is", null).execute();
  });
  it("Movera credit is not used for it", async () => {
    await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 5_000, updated_at: t0 }).execute();
    await ended(6_500, 6_480);
    await cardSweep(db(), t0);
    expect((await db().selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).balance_minor).toBe("5000");
    await db().deleteFrom("rider_wallets").where("rider_id", "=", rider.id).execute();
  });
});

describe("a rest that becomes that small", () => {
  async function openDebt(amount: number, status: "open" | "next_payment" | "disputed" = "open"): Promise<string> {
    const tripId = await insertTrip(db(), rider.id, { status: "completed" });
    await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", payment_status: "captured", card_state: "debt", fare_minor: 10_000, payment_intent_id: `pi_part_${++n}` }).where("trip_id", "=", tripId).execute();
    await db().insertInto("rider_card_debts").values({ debt_id: `cdb_part_${n}_${tripId}`, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: amount, payment_method_id: pm(), retries: 0, next_retry_at: null, status, created_at: t0, paid_at: null }).execute();
    return tripId;
  }
  it("Movera credit pays 5.00 of 7.99: the last 2.99 is dropped; of 8.00: 3.00 stays owed", async () => {
    for (const [amount, expected] of [[799, { ...DROPPED, amount_minor: "299" }], [800, { status: "open", amount_minor: "300" }]] as const) {
      const tripId = await openDebt(amount);
      await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 500, updated_at: t0 }).execute();
      await payCardDebtWithCredit(db(), rider.id, "SEK", t0);
      expect(await debtOf(tripId)).toMatchObject(expected);
      await db().deleteFrom("rider_wallets").where("rider_id", "=", rider.id).execute();
      await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "=", "open").execute();
    }
  });
  it("a refund lowers it from 7.00 to 1.00: dropped, nothing back to the card", async () => {
    const tripId = await openDebt(700);
    const cut = await db().transaction().execute((trx) => queueTripRefund(trx, { trip_id: tripId, payment_intent_id: "pi_x", card_state: "debt" }, 600, t0));
    expect(cut).toEqual({ debtCut: 600, queued: 0 });
    expect(await debtOf(tripId)).toMatchObject({ ...DROPPED, amount_minor: "100" });
  });
  it("small debts from before this rule: the card job drops open and next_payment ones, once; a disputed one waits for its admin", async () => {
    const [a, b, c] = [await openDebt(20), await openDebt(299, "next_payment"), await openDebt(20, "disputed")];
    await cardJobRun(db(), t0);
    await cardJobRun(db(), new Date(t0.getTime() + DAY));
    expect([(await debtOf(a!))!.status, (await debtOf(b!))!.status, (await debtOf(c!))!.status]).toEqual(["written_off", "written_off", "disputed"]);
    expect([(await audits(a!)).length, fake.ops("charge").length, (await messages()).length]).toEqual([1, 0, 0]);
  });
  it("Pay now drops only the paying rider's own debt: another rider's small debt, and her own other one, stay for the card job", async () => {
    const mine = await openDebt(20);
    const alsoMine = await openDebt(30);
    const other = await openDebt(40);
    const otherRider = await insertRider(db());
    await db().updateTable("rider_card_debts").set({ rider_id: otherRider }).where("trip_id", "=", other).execute();
    expect((await rider.post(`/rider/card-debts/${other}/pay`, { paymentMethodId: pm() })).status).toBe(404);
    expect((await debtOf(other))!.status).toBe("open");
    const res = await rider.post(`/rider/card-debts/${mine}/pay`, { paymentMethodId: pm() });
    expect([res.status, res.body["reason"]]).toEqual([409, "card_debt_not_open"]);
    expect(await Promise.all([mine, alsoMine, other].map(async (t) => (await debtOf(t))!.status))).toEqual(["written_off", "open", "open"]);
  });
  it("a charge of 7.00 is out while a refund leaves 1.00: Stripe says paid later: 6.00 goes back to the card", async () => {
    const tripId = await openDebt(700);
    fake.state.chargeOutages = 1;
    await rider.post(`/rider/card-debts/${tripId}/pay`, { paymentMethodId: pm() });
    const later = new Date(t0.getTime() + 3_600_000);
    await db().transaction().execute((trx) => queueTripRefund(trx, { trip_id: tripId, payment_intent_id: "pi_x", card_state: "debt" }, 600, later));
    await cardJobRun(db(), later);
    await cardJobRun(db(), new Date(later.getTime() + 3_600_000));
    expect((await debtOf(tripId))!.status).toBe("paid");
    expect([fake.totalPaid(), fake.refunds.map((r) => r.amountMinor)]).toEqual([700, [600]]);
  });
});

it("a rest of exactly 3.00 kr is charged as before", async () => {
  const tripId = await ended(6_800, 6_500);
  await cardSweep(db(), t0);
  expect([fake.totalPaid(), await debtOf(tripId)]).toEqual([6_800, undefined]);
});
