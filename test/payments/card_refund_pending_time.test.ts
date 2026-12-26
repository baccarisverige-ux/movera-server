import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-REFUND-PENDING-TIME: a card refund that Stripe answered with "pending" was learned only from Stripe's event; without
 * the event it said "on its way" for ever. The card job now asks Stripe about it again once it is a day old, then once a
 * day, and records what it hears exactly as the event does (refundReported). No answer changes nothing.
 */
const fake = cardFake();
const HOUR = 3_600_000;
let sim: Sim;
let rider: Rider;
let owner: Admin;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const at = (t0: Date, hours: number) => new Date(t0.getTime() + hours * HOUR);
const reads = () => fake.ops("refund_status").length;

async function cardRide(fare: number): Promise<string> {
  const id = (await rider.book()).tripId;
  const pm = `pm_card__${rider.id}`;
  const pi = (await fake.card.hold({ amountMinor: fare, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: id }, idempotencyKey: `t:${id}` })).id;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, wallet_applied_minor: 0, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: fare, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), card_state: "held" }).where("trip_id", "=", id).execute();
  await cardSweep(sim.db, sim.clock.now);
  return id;
}
/** A card refund Stripe answers with "pending"; no event follows. */
async function pendingRefund(amountMinor = 8_000): Promise<{ id: string; stripeId: string; t0: Date }> {
  const id = await cardRide(20_000);
  const res = await owner.post(`/admin/trips/${id}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: (await owner.trip(id))["version"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const real = fake.api.refund.bind(fake.api);
  fake.api.refund = async (i) => ({ ...(await real(i)), status: "pending" });
  try {
    await cardSweep(sim.db, sim.clock.now);
  } finally {
    fake.api.refund = real;
  }
  const op = await sim.db.selectFrom("card_ops").select(["stripe_id", "status", "done_at"]).where("ref_id", "=", id).where("kind", "=", "refund").executeTakeFirstOrThrow();
  expect(op.status).toBe("done");
  fake.refundStatuses.set(op.stripe_id!, "pending");
  return { id, stripeId: op.stripe_id!, t0: op.done_at! };
}
const told = async (id: string) => (((await rider.get("/rider/refunds")).body["items"] as Json[]).find((r) => r["tripId"] === id) ?? {})["cardRefund"];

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

describe("a card refund Stripe answered 'pending', and no event came", () => {
  it("before a day nobody asks; after a day the card job asks Stripe: given = sent", async () => {
    const { id, stripeId, t0 } = await pendingRefund();
    const before = reads();
    await cardJobRun(sim.db, at(t0, 23));
    expect(reads() - before, "not before a day").toBe(0);
    expect(await told(id)).toEqual({ state: "on_its_way" });
    fake.refundStatuses.set(stripeId, "succeeded");
    await cardJobRun(sim.db, at(t0, 25));
    expect(reads() - before).toBe(1);
    expect(await told(id)).toEqual({ state: "sent", sentAt: at(t0, 25).toISOString() });
    await cardJobRun(sim.db, at(t0, 60));
    expect(reads() - before, "given is the last word: never asked again").toBe(1);
  });

  it("still pending at Stripe: on its way, asked again once a day, not every minute", async () => {
    const { id, stripeId, t0 } = await pendingRefund();
    const before = reads();
    await cardJobRun(sim.db, at(t0, 25));
    await cardJobRun(sim.db, at(t0, 26));
    await cardJobRun(sim.db, at(t0, 48));
    expect(reads() - before).toBe(1);
    expect(await told(id)).toEqual({ state: "on_its_way" });
    fake.refundStatuses.set(stripeId, "succeeded");
    await cardJobRun(sim.db, at(t0, 50));
    expect(reads() - before).toBe(2);
    expect((await told(id))["state"]).toBe("sent");
  });

  it("Stripe says failed after a day: the same as its event, hers to choose", async () => {
    const { id, stripeId, t0 } = await pendingRefund();
    fake.refundStatuses.set(stripeId, "failed");
    await cardJobRun(sim.db, at(t0, 25));
    expect(await told(id)).toEqual({ state: "failed" });
  });

  it("no answer from Stripe: nothing changes, asked again the next day", async () => {
    const { id, stripeId, t0 } = await pendingRefund();
    const before = reads();
    fake.state.retrieveOutages = 1;
    await cardJobRun(sim.db, at(t0, 25));
    expect(reads() - before).toBe(1);
    expect(await told(id)).toEqual({ state: "on_its_way" });
    fake.refundStatuses.set(stripeId, "succeeded");
    await cardJobRun(sim.db, at(t0, 30));
    expect(reads() - before, "not again the same day").toBe(1);
    await cardJobRun(sim.db, at(t0, 50));
    expect((await told(id))["state"]).toBe("sent");
  });
});
