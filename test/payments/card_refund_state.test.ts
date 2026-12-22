import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { StripeRefused } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Plan job 13, server part: the rider's app is told what really happened to a card refund (RiderRefund.cardRefund), from
 * Stripe's own answers and events. A refund Stripe could not give back is never told as given: she chooses another way.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let n = 0;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const sweep = () => cardSweep(sim.db, sim.clock.now);
const wallet = async () => Number((await sim.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).where("currency", "=", "SEK").executeTakeFirst())?.balance_minor ?? 0);

/** An ended card ride, held for its price; `captured` = the card job took it. */
async function cardRide(fare: number, captured = true): Promise<string> {
  const id = (await rider.book()).tripId;
  const pm = `pm_card__${rider.id}`;
  const pi = (await fake.card.hold({ amountMinor: fare, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: id }, idempotencyKey: `t:${id}` })).id;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, wallet_applied_minor: 0, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: fare, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), card_state: "held" }).where("trip_id", "=", id).execute();
  if (captured) await sweep();
  return id;
}
async function refund(id: string, amountMinor: number): Promise<Json> {
  const res = await owner.post(`/admin/trips/${id}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: (await owner.trip(id))["version"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const mine = async (id: string) => ((await rider.get("/rider/refunds")).body["items"] as Json[]).filter((r) => r["tripId"] === id);
const op = async (id: string) => sim.db.selectFrom("card_ops").selectAll().where("ref_id", "=", id).where("kind", "=", "refund").orderBy("op_key").executeTakeFirstOrThrow();
/** Stripe's own event about the ride's refund. */
async function stripeSays(id: string, type: "refund.failed" | "charge.refund.updated", status: string, eventId = `evt_rs_${++n}`) {
  const o = await op(id);
  const pi = (o.payload as { paymentIntentId: string }).paymentIntentId;
  const { raw, header } = fake.signed({ id: eventId, type, data: { object: { id: o.stripe_id ?? "re_early", payment_intent: pi, status, metadata: { op: o.op_key }, ...(status === "failed" ? { failure_reason: "expired_or_canceled_card" } : {}) } } }, sim.clock.now);
  const res = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "stripe-signature": header, "content-type": "application/json" }, payload: raw });
  expect(res.statusCode, res.body).toBe(200);
}
const CHOICES = ["wallet", "swish", "bank"];

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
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

describe("what the rider is told about a card refund", () => {
  it("on its way until Stripe has given it, then sent with the date", async () => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    expect(await mine(id)).toMatchObject([{ destination: "card", amount: sek(8_000), cardRefund: { state: "on_its_way" } }]);
    expect((await mine(id))[0]!["cardRefund"]).not.toHaveProperty("sentAt");
    await sweep();
    expect((await mine(id))[0]!["cardRefund"]).toEqual({ state: "sent", sentAt: sim.clock.now.toISOString() });
  });

  it("Stripe answers 'pending': still on its way; Stripe's later 'succeeded' makes it sent", async () => {
    const id = await cardRide(20_000);
    const real = fake.api.refund.bind(fake.api);
    fake.api.refund = async (i) => ({ ...(await real(i)), status: "pending" });
    try {
      await refund(id, 8_000);
      await sweep();
    } finally {
      fake.api.refund = real;
    }
    expect((await mine(id))[0]!["cardRefund"]).toEqual({ state: "on_its_way" });
    await stripeSays(id, "charge.refund.updated", "succeeded");
    expect((await mine(id))[0]!["cardRefund"]).toMatchObject({ state: "sent" });
  });

  it("only the end of the ride takes less (nothing was charged yet): not_charged, never 'sent'", async () => {
    const id = await cardRide(20_000, false);
    await refund(id, 8_000);
    await sweep();
    expect(fake.refunds).toEqual([]);
    expect((await mine(id))[0]!["cardRefund"]).toEqual({ state: "not_charged" });
  });

  it("a refund made before this (no link to Stripe's refund): no cardRefund at all, so the app says nothing it does not know", async () => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    await sim.db.updateTable("card_ops").set({ payload: JSON.stringify({ paymentIntentId: "pi_old", amountMinor: 8_000 }) }).where("ref_id", "=", id).where("kind", "=", "refund").execute();
    expect((await mine(id))[0]).not.toHaveProperty("cardRefund");
  });
});

describe("Stripe could not give it back: she gets it another way", () => {
  it.each(["refund.failed", "charge.refund.updated"] as const)("%s after it was sent: never told as sent; she chooses where it goes, once; the same event again changes nothing", async (type) => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    await sweep();
    await stripeSays(id, type, "failed");
    await stripeSays(id, type, "failed");
    const rows = await mine(id);
    expect(rows).toMatchObject([{ destination: null, amount: sek(8_000), choices: CHOICES, cardRefund: { state: "failed" } }]);
    const before = await wallet();
    const path = `/rider/refunds/${String(rows[0]!["refundId"])}/destination`;
    expect((await rider.post(path, { method: "wallet" })).status).toBe(200);
    expect((await rider.post(path, { method: "wallet" })).status).toBe(409);
    expect(await wallet()).toBe(before + 8_000);
    await stripeSays(id, type, "failed");
    expect(await mine(id)).toMatchObject([{ destination: "wallet" }]);
    // The books stay: one refund of 8 000 on the ride; the admin still has the alert.
    expect(Number((await sim.db.selectFrom("trips").select("refunded_minor").where("trip_id", "=", id).executeTakeFirstOrThrow()).refunded_minor)).toBe(8_000);
    expect((await sim.db.selectFrom("card_alerts").select("title").where("trip_id", "=", id).execute()).map((a) => a.title)).toEqual(["A card refund failed"]);
  });

  it("Stripe refuses it at once: the same, and it is never sent again", async () => {
    const id = await cardRide(20_000);
    const real = fake.api.refund;
    fake.api.refund = async () => { throw new StripeRefused("charge_disputed"); };
    try {
      await refund(id, 8_000);
      await sweep();
    } finally {
      fake.api.refund = real;
    }
    await sweep();
    expect(fake.refunds).toEqual([]);
    expect(await mine(id)).toMatchObject([{ destination: null, amount: sek(8_000), choices: CHOICES, cardRefund: { state: "failed" } }]);
  });

  it("the failed event comes before the server wrote Stripe's answer down: still failed, not sent", async () => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    await stripeSays(id, "refund.failed", "failed");
    await sweep();
    expect(await mine(id)).toMatchObject([{ destination: null, cardRefund: { state: "failed" } }]);
  });

  it("one of two card payments could not be given back: only that part is hers to choose, together the refund", async () => {
    const id = await cardRide(20_000);
    await sim.db.insertInto("card_ops").values({ op_key: `ride_extra:${id}:5000`, kind: "charge", ref_id: id, status: "done", stripe_id: `pi_extra_${id}`, result: null, payload: JSON.stringify({ amountMinor: 5_000 }), created_at: new Date(sim.clock.now.getTime() + 1_000), done_at: sim.clock.now }).execute();
    await sim.db.updateTable("trips").set({ fare_minor: 25_000 }).where("trip_id", "=", id).execute();
    await refund(id, 25_000);
    await sweep();
    expect(fake.refunds.map((r) => r.amountMinor).sort()).toEqual([20_000, 5_000].sort());
    const extra = await sim.db.selectFrom("card_ops").select(["stripe_id", "op_key"]).where("kind", "=", "refund").where("ref_id", "=", id).where("op_key", "like", "%pi_extra%").executeTakeFirstOrThrow();
    const { raw, header } = fake.signed({ id: `evt_part_${id}`, type: "refund.failed", data: { object: { id: extra.stripe_id, payment_intent: `pi_extra_${id}`, status: "failed", metadata: { op: extra.op_key } } } }, sim.clock.now);
    expect((await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "stripe-signature": header, "content-type": "application/json" }, payload: raw })).statusCode).toBe(200);
    const rows = (await mine(id)).map((r) => [r["amount"]["amountMinor"], r["destination"], r["cardRefund"]?.["state"]]).sort();
    expect(rows).toEqual([[20_000, "card", "sent"], [5_000, null, "failed"]].sort());
  });
});
