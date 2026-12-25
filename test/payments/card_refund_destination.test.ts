import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Fable security C1 (2026-12-15, contract.json#cardPayments.refundDestinationCard): a card refund could be paid twice,
 * once back to the card (queued by the card job) and once more to the wallet / Swish / bank the rider chose, because the
 * refund row was written with destination null. Now the card part is written with destination card (no choices; the
 * rider's destination call is 409 destination_chosen) and only the rest of a partly-card refund is choosable.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const sweep = () => cardSweep(sim.database.db, sim.clock.now);
const walletOf = async (riderId: string) =>
  Number((await sim.database.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", riderId).where("currency", "=", "SEK").executeTakeFirst())?.balance_minor ?? 0);

/** A booked ride turned into an ended card ride held for `hold`, fare `fare`, wallet part `wallet` (not yet captured). */
async function heldCardTrip(fare: number, hold: number, wallet = 0): Promise<string> {
  const db = sim.database.db;
  const tripId = (await rider.book()).tripId;
  const pi = (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id;
  await db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, wallet_applied_minor: wallet, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: hold, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), card_state: "held" }).where("trip_id", "=", tripId).execute();
  fake.reset();
  return tripId;
}
/** The same ride after the sweep captured it. */
async function capturedCardTrip(fare: number, hold: number, wallet = 0): Promise<string> {
  const tripId = await heldCardTrip(fare, hold, wallet);
  await sweep();
  fake.reset();
  return tripId;
}
async function cashTrip(fare: number): Promise<string> {
  const tripId = (await rider.book()).tripId;
  await sim.database.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "cash", payment_status: "captured", fare_minor: fare, cash_collected_minor: fare, wallet_applied_minor: 0 }).where("trip_id", "=", tripId).execute();
  return tripId;
}
async function refund(tripId: string, amountMinor: number) {
  const version = (await owner.trip(tripId))["version"];
  const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: version });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
async function refundsOf(tripId: string) {
  const res = await rider.get("/rider/refunds");
  expect(res.status).toBe(200);
  return (res.body["items"] as Array<Record<string, unknown>>).filter((r) => r["tripId"] === tripId).sort((a, b) => Number((a["amount"] as { amountMinor: number }).amountMinor) - Number((b["amount"] as { amountMinor: number }).amountMinor));
}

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
  await sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.database.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
});

describe("C1 a card refund is paid once: back to the card, never also to the wallet", () => {
  it("card trip captured 300, refund 100: destination card, no choices; choosing the wallet is 409 and the wallet is unchanged", async () => {
    const tripId = await capturedCardTrip(300, 300);
    const made = await refund(tripId, 100);
    expect(made).toMatchObject({ destination: "card", amount: sek(100) });
    const before = await walletOf(rider.id);
    const [row] = await refundsOf(tripId);
    expect(row).toMatchObject({ destination: "card", amount: sek(100) });
    expect(row).not.toHaveProperty("choices");
    const chosen = await rider.post(`/rider/refunds/${String(row!["refundId"])}/destination`, { method: "wallet" });
    expect(chosen.status).toBe(409);
    expect(chosen.body).toMatchObject({ reason: "destination_chosen" });
    expect(await walletOf(rider.id)).toBe(before);
    // The card gets it back once.
    await sweep();
    expect(fake.refunds.reduce((a, r) => a + (r.amountMinor ?? 0), 0)).toBe(100);
  });

  it("a refund partly on card (card 15000 of a 20000 fare, wallet 5000; refund 20000): the card part is card, the credit part 5000 is back on her credit at once", async () => {
    const tripId = await capturedCardTrip(20000, 30000, 5000);
    const before = await walletOf(rider.id);
    await refund(tripId, 20000);
    const rows = await refundsOf(tripId);
    expect(rows).toHaveLength(2);
    // Owner 2026-12-15 (audit finding 9): the credit part goes back to her credit at once, nothing to choose.
    expect(rows[0]).toMatchObject({ amount: sek(5000), destination: "wallet" });
    expect(rows[0]).not.toHaveProperty("choices");
    expect(rows[1]).toMatchObject({ amount: sek(15000), destination: "card" });
    expect(rows[1]).not.toHaveProperty("choices");
    expect(await walletOf(rider.id)).toBe(before + 5000);
    expect((await rider.post(`/rider/refunds/${String(rows[1]!["refundId"])}/destination`, { method: "wallet" })).status).toBe(409);
    expect((await rider.post(`/rider/refunds/${String(rows[0]!["refundId"])}/destination`, { method: "wallet" })).status).toBe(409);
    expect(await walletOf(rider.id)).toBe(before + 5000);
    await sweep();
    expect(fake.refunds.reduce((a, r) => a + (r.amountMinor ?? 0), 0)).toBe(15000);
    // Fable: the admin's refund list (read again) shows both rows (the credit part: wallet); the audit keeps the full amount the admin typed.
    const listed = await owner.get(`/admin/refunds?tripId=${tripId}`);
    expect(listed.status).toBe(200);
    expect((listed.body["items"] as Array<{ amount: { amountMinor: number }; destination: string | null }>).map((r) => [r.amount.amountMinor, r.destination]).sort()).toEqual([[15000, "card"], [5000, "wallet"]].sort());
    const audits = await sim.database.db.selectFrom("admin_audit").select(["detail"]).where("target_id", "=", tripId).where("action", "like", "%refund%").execute();
    expect(audits.map((a) => (a.detail as { amount?: unknown }).amount)).toEqual([sek(20000)]);
  });

  it("held card (ended, not yet captured; fare 20000, hold 30000), refund 10000: one card row, wallet call 409, the end captures 10000 less and Stripe gets NO refund", async () => {
    const tripId = await heldCardTrip(20000, 30000);
    expect((await refund(tripId, 10000))).toMatchObject({ destination: "card", amount: sek(10000) });
    const rows = await refundsOf(tripId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ destination: "card", amount: sek(10000) });
    expect(rows[0]).not.toHaveProperty("choices");
    const before = await walletOf(rider.id);
    expect((await rider.post(`/rider/refunds/${String(rows[0]!["refundId"])}/destination`, { method: "wallet" })).status).toBe(409);
    expect(await walletOf(rider.id)).toBe(before);
    await sweep();
    expect(fake.totalPaid()).toBe(10000);
    expect(fake.refunds).toEqual([]);
  });

  it("card ride with an open card debt 5000, refund 3000: a card row, the debt is lowered to 2000, wallet call 409, wallet unchanged, no Stripe refund", async () => {
    // v0.18.228 (debtWallet.creditPaysDebt, W3): Movera credit left by earlier tests would pay the new debt at once;
    // this test is about a refund on an OPEN debt, so the rider starts with an empty wallet.
    await sim.database.db.deleteFrom("rider_wallets").where("rider_id", "=", rider.id).execute();
    const tripId = await heldCardTrip(20000, 15000);
    fake.state.declineCharge = true;
    await sweep();
    expect(await sim.database.db.selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow()).toEqual({ amount_minor: "5000", status: "open" });
    fake.state.declineCharge = false;
    fake.reset();
    expect((await refund(tripId, 3000))).toMatchObject({ destination: "card", amount: sek(3000) });
    const rows = await refundsOf(tripId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ destination: "card", amount: sek(3000) });
    expect(await sim.database.db.selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow()).toEqual({ amount_minor: "2000", status: "open" });
    const before = await walletOf(rider.id);
    expect((await rider.post(`/rider/refunds/${String(rows[0]!["refundId"])}/destination`, { method: "wallet" })).status).toBe(409);
    expect(await walletOf(rider.id)).toBe(before);
    expect(fake.refunds).toEqual([]);
  });

  it("a pay-in-car refund still offers wallet / Swish / bank (unchanged)", async () => {
    const tripId = await cashTrip(200);
    const made = await refund(tripId, 80);
    expect(made).toMatchObject({ destination: null });
    const [row] = await refundsOf(tripId);
    expect(row).toMatchObject({ destination: null, choices: ["wallet", "swish", "bank"], amount: sek(80) });
    const before = await walletOf(rider.id);
    // v0.18.228 (debtWallet.creditPaysDebt, W3): money put in the wallet first pays the rider's open card debts (here the
    // 20 left by the test above), oldest first; only the rest stays as credit.
    const open = (await sim.database.db.selectFrom("rider_card_debts").select("amount_minor").where("rider_id", "=", rider.id).where("status", "in", ["open", "next_payment"]).execute()).reduce((s, d) => s + Number(d.amount_minor), 0);
    expect((await rider.post(`/rider/refunds/${String(row!["refundId"])}/destination`, { method: "wallet" })).status).toBe(200);
    expect(await walletOf(rider.id)).toBe(before + 80 - Math.min(80, open));
    expect(fake.refunds).toEqual([]);
  });
});
