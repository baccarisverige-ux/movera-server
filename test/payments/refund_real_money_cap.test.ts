import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { closeFailedRefund } from "../../src/payments/cardRefundOutcome.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * contract.json#cardPayments.refunds.realMoneyCap (v0.18.343; owner rule 2026-12-15): the part paid with Movera credit
 * goes back as Movera credit; never more real money goes out than came in. The card part of a refund is what the card
 * paid less ALL real money already sent back for the ride (card, Swish, bank, hers to choose) and less lost disputes.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const walletNow = async () => Number((await sim.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).where("currency", "=", "SEK").executeTakeFirst())?.balance_minor ?? 0);

/** An ended ride: 70 kr captured on the card, 30 kr paid with Movera credit. */
async function cardRide(): Promise<string> {
  const id = (await rider.book()).tripId;
  const pm = `pm_card__${rider.id}`;
  const pi = (await fake.card.hold({ amountMinor: 7_000, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: id }, idempotencyKey: `t:${id}` })).id;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 10_000, wallet_applied_minor: 3_000, payment_method: "card", payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: 7_000, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), card_state: "held" }).where("trip_id", "=", id).execute();
  await cardSweep(sim.db, sim.clock.now);
  expect((await sim.db.selectFrom("trips").select(["card_state", "card_captured_minor"]).where("trip_id", "=", id).executeTakeFirstOrThrow())).toMatchObject({ card_state: "captured", card_captured_minor: "7000" });
  return id;
}
async function refund(id: string, amountMinor: number): Promise<Json> {
  const res = await owner.post(`/admin/trips/${id}/refund`, { amount: sek(amountMinor), reason: "audit proof", expectedVersion: (await owner.trip(id))["version"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
/** The refund rows in time order; rows of the same moment (one refund split card + credit) card first. */
const rows = async (id: string) => (await sim.db.selectFrom("refunds").select(["amount_minor", "destination", "created_at"]).where("trip_id", "=", id).execute())
  .sort((x, y) => x.created_at.getTime() - y.created_at.getTime() || Number(y.destination === "card") - Number(x.destination === "card"))
  .map((r) => [Number(r.amount_minor), r.destination]);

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
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
});

describe("refunds of a card + credit ride after a failed card refund or a lost dispute", () => {
  it("A: card 70 + credit 30. Refund 50 to the card fails for good (hers to choose = Swish). A second refund of 50: 20 to the card, 30 to her credit", async () => {
    const id = await cardRide();
    const before = await walletNow();
    await refund(id, 5_000);
    expect(await rows(id)).toEqual([[5_000, "card"]]);
    // Stripe's final no for this refund (refund.failed): the money becomes hers to choose (wallet / Swish / bank).
    const op = await sim.db.selectFrom("card_ops").select("op_key").where("ref_id", "=", id).where("kind", "=", "refund").executeTakeFirstOrThrow();
    await sim.db.transaction().execute((trx) => closeFailedRefund(trx, op.op_key, "expired_or_canceled_card", sim.clock.now));
    expect(await rows(id)).toEqual([[5_000, null]]);
    const first = await sim.db.selectFrom("refunds").select("refund_id").where("trip_id", "=", id).executeTakeFirstOrThrow();
    const bank = await rider.post(`/rider/refunds/${first.refund_id}/destination`, { method: "swish", swish: { phone: "+46701740645" } });
    expect(bank.status, JSON.stringify(bank.body)).toBe(200); // 50 kr real money, paid by hand by an admin
    await sim.advance(60);
    await refund(id, 5_000);
    const all = await rows(id);
    expect(all).toEqual([[5_000, "swish"], [2_000, "card"], [3_000, "wallet"]]);
    expect(await walletNow(), "30 back to her credit").toBe(before + 3_000);
    const queued = (await sim.db.selectFrom("card_ops").select(["status", "payload"]).where("ref_id", "=", id).where("kind", "=", "refund").where("status", "=", "pending").execute()).reduce((s, o) => s + Number((o.payload as { amountMinor: number }).amountMinor), 0);
    expect(queued, "real money out = 50 Swish + 20 card = the 70 the card paid").toBe(2_000);
  });

  it("B: card 70 + credit 30. The bank took the 70 back (lost dispute). A refund of the 30 credit part goes to her credit", async () => {
    const id = await cardRide();
    const before = await walletNow();
    const trip = await sim.db.selectFrom("trips").select("payment_intent_id").where("trip_id", "=", id).executeTakeFirstOrThrow();
    await sim.db.insertInto("card_disputes").values({ dispute_id: `dp_${id}`, trip_id: id, payment_intent_id: trip.payment_intent_id!, currency: "SEK", amount_minor: 7_000, reason: "fraudulent", status: "lost", evidence: JSON.stringify({}), created_at: sim.clock.now, closed_at: sim.clock.now } as never).execute();
    const tooMuch = await owner.post(`/admin/trips/${id}/refund`, { amount: sek(3_001), reason: "audit proof", expectedVersion: (await owner.trip(id))["version"] });
    expect([tooMuch.status, tooMuch.body["reason"]]).toEqual([400, "refund_too_large"]); // the room is right: 30
    await refund(id, 3_000);
    expect(await rows(id)).toEqual([[3_000, "wallet"]]);
    expect(await walletNow(), "her 30 credit came back").toBe(before + 3_000);
  });
});
