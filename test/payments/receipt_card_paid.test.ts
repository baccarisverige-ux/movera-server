import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/** L-RECEIPT-PAID-BY-CARD (contract 0.18.247): Receipt.cardPart, cardPaid and cardOpen say what the card really paid. */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const db = () => sim.database.db;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const sweep = (hours = 0) => cardSweep(db(), new Date(sim.clock.now.getTime() + hours * 3_600_000));

/** An ended card ride: price, what is held on the card, her credit part. */
async function ended(fare: number, hold: number, wallet = 0, set: Json = {}): Promise<string> {
  const tripId = (await rider.book()).tripId;
  const pm = `pm_card__${rider.id}`;
  const pi = hold > 0 ? (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id : null;
  await db().updateTable("trips").set({ status: "completed", driver_id: driver.id, ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, fare_lines: JSON.stringify([{ code: "base", amount: sek(fare) }]), wallet_applied_minor: wallet, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: pi ? hold : null, hold_expires_at: pi ? new Date(sim.clock.now.getTime() + 3 * 86_400_000) : null, card_state: pi ? "held" : null, ...set } as never).where("trip_id", "=", tripId).execute();
  return tripId;
}
const amounts = (r: Json) => [r["cardPart"], r["cardPaid"], r["cardOpen"]].map((m) => (m as { amountMinor: number } | undefined)?.amountMinor);
const receipt = async (tripId: string) => amounts((await rider.get(`/trips/${tripId}/receipt`)).body);
const debt = (tripId: string) => db().selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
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
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
});

describe("what the card paid, on the receipt", () => {
  it("not charged yet: nothing paid, nothing open; charged: all paid", async () => {
    const id = await ended(10_000, 12_000);
    expect(await receipt(id)).toEqual([10_000, 0, undefined]);
    await sweep();
    expect(await receipt(id)).toEqual([10_000, 10_000, undefined]);
  });

  it("credit and card: the card's part only; credit paid all: 0 and nothing open", async () => {
    const id = await ended(10_000, 12_000, 4_000);
    await sweep();
    expect(await receipt(id)).toEqual([6_000, 6_000, undefined]);
    expect(await receipt(await ended(10_000, 0, 10_000))).toEqual([0, 0, undefined]);
  });

  it("the card refuses the rest: a part paid, a part open; paid later by card: all paid", async () => {
    const id = await ended(10_000, 6_000);
    fake.state.declineCharge = true;
    await sweep();
    expect(await receipt(id)).toEqual([10_000, 6_000, 4_000]);
    fake.state.declineCharge = false;
    const paid = await rider.post(`/rider/card-debts/${id}/pay`, { paymentMethodId: `pm_apple__${rider.id}` });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(await receipt(id)).toEqual([10_000, 10_000, undefined]);
  });

  it.each(["waived", "written_off"] as const)("the open part is %s: neither paid nor open", async (status) => {
    const id = await ended(10_000, 6_000);
    fake.state.declineCharge = true;
    await sweep();
    await db().updateTable("rider_card_debts").set({ status }).where("debt_id", "=", (await debt(id)).debt_id).execute();
    expect(await receipt(id)).toEqual([10_000, 6_000, undefined]);
  });

  it("under Stripe's smallest charge: nothing paid, nothing open", async () => {
    const id = await ended(10_200, 0, 10_000);
    expect(await receipt(id)).toEqual([200, 0, undefined]);
  });

  it("a refund does not lower what was paid", async () => {
    const id = await ended(10_000, 12_000);
    await sweep();
    const version = (await owner.trip(id))["version"];
    expect((await owner.post(`/admin/trips/${id}/refund`, { amount: sek(3_000), reason: "test refund", expectedVersion: version })).status).toBeLessThan(300);
    await sweep();
    expect(await receipt(id)).toEqual([10_000, 10_000, undefined]);
  });

  it("the admin's copy has them, the driver's copy and a ride paid in the car do not", async () => {
    const id = await ended(10_000, 12_000);
    await sweep();
    expect(amounts((await owner.get(`/admin/trips/${id}/receipt`)).body)).toEqual([10_000, 10_000, undefined]);
    const his = await driver.get(`/driver/trips/${id}/receipt`);
    expect(his.status, JSON.stringify(his.body)).toBe(200);
    expect(amounts(his.body)).toEqual([undefined, undefined, undefined]);
    expect(await receipt(await ended(10_000, 0, 0, { payment_method: "cash", payment_method_id: null, cash_collected_minor: 10_000 }))).toEqual([undefined, undefined, undefined]);
  });
});
