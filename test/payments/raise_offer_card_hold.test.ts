import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Payment audit finding 2b (Fable 1, 2026-12-22): a raised offer on a card ride asks for the extra hold BEFORE the raise is
 * saved, as a dearer route change does (contract.json#cardPayments.routeChangeHold). A Stripe stand-in.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const extras = (id: string) => sim.db.selectFrom("trip_card_holds").select(["payment_intent_id", "amount_minor", "status"]).where("trip_id", "=", id).execute();

async function booked(method: "card" | "cash"): Promise<{ id: string; price: number }> {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const pay = method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" };
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...pay });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  fake.calls.length = 0;
  return { id: res.body["tripId"] as string, price: quote["total"]["amountMinor"] as number };
}
const raise = (id: string, amountMinor: number) => rider.command(id, "raise-price", { increase: sek(amountMinor) });
const wanted = (price: number, increase: number) => Math.ceil(((price + increase) * 120) / 100) - Math.ceil((price * 120) / 100);
/** Nothing of the raise is on the trip. */
async function unchanged(id: string, before: Awaited<ReturnType<typeof row>>) {
  const now = await row(id);
  expect([now.fare_minor, now.version, now.driver_earnings_minor, now.fare_lines]).toEqual([before.fare_minor, before.version, before.driver_earnings_minor, before.fare_lines]);
  expect(await extras(id)).toEqual([]);
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: "released" }).where("ended_at", "is", null).execute();
  for (const t of ["card_attempt_failures", "card_attempt_blocks"] as const) await sim.db.deleteFrom(t).execute();
});

describe("2b: a raised offer on a card ride", () => {
  it("above what is held: the rest (new price + 20 % less what is held) is held on her card, then the raise is saved", async () => {
    const { id, price } = await booked("card");
    const inc = Math.floor(price * 0.8);
    const res = await raise(id, inc);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.ops("hold").map((h) => [h["amountMinor"], h["paymentMethodId"]])).toEqual([[wanted(price, inc), `pm_card__${rider.id}`]]);
    expect((await extras(id)).map((x) => [Number(x.amount_minor), x.status])).toEqual([[wanted(price, inc), "held"]]);
    expect(Number((await row(id)).fare_minor)).toBe(price + inc);
  });

  it("the bank refuses: 402 payment_declined, no raise; the same raise again asks the bank again", async () => {
    const { id, price } = await booked("card");
    const before = await row(id);
    const inc = Math.floor(price * 0.8);
    fake.state.declineHold = true;
    const no = await raise(id, inc);
    expect([no.status, no.body["reason"]]).toEqual([402, "payment_declined"]);
    await unchanged(id, before);
    fake.state.declineHold = false;
    expect((await raise(id, inc)).status).toBe(200);
    const keys = fake.ops("hold").map((h) => h["idempotencyKey"]);
    expect(new Set(keys).size, "Stripe repeats a refusal on its old key").toBe(2);
  });

  /** A raise the bank wants to check: 402 with the id, nothing of it on the ride. */
  async function asked() {
    const { id, price } = await booked("card");
    const before = await row(id);
    const inc = Math.floor(price * 0.8);
    fake.state.holdStatus = "requires_action";
    const ask = await raise(id, inc);
    expect([ask.status, ask.body["reason"]]).toEqual([402, "payment_action_required"]);
    const pi = String((ask.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    expect(pi).toMatch(/^pi_/);
    await unchanged(id, before);
    return { id, price, inc, pi, before };
  }
  const bankSaysYes = (pi: string) => {
    fake.state.holdStatus = "requires_capture";
    fake.holds.find((h) => h.id === pi)!.status = "requires_capture";
  };

  it("the bank wants a check: no raise; after the check the SAME raise is saved with that hold (no new field), no second hold", async () => {
    const { id, price, inc, pi } = await asked();
    bankSaysYes(pi);
    const again = await raise(id, inc);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(Number((await row(id)).fare_minor)).toBe(price + inc);
    expect((await extras(id)).map((x) => [x.payment_intent_id, x.status])).toEqual([[pi, "held"]]);
    expect(fake.ops("hold")).toHaveLength(1);
    expect(fake.ops("cancel")).toEqual([]);
  });

  it("the same raise again before the check is done: the same question with the same id, still no raise", async () => {
    const { id, inc, pi, before } = await asked();
    const again = await raise(id, inc);
    expect([again.status, again.body["reason"], again.body["details"]]).toEqual([402, "payment_action_required", [`paymentIntentId:${pi}`]]);
    await unchanged(id, before);
    expect(fake.ops("cancel")).toEqual([]);
  });

  it("another amount: a new hold for the new price, and the waiting one is cancelled", async () => {
    const { id, price, inc, pi } = await asked();
    bankSaysYes(pi);
    const more = inc + 100;
    const res = await raise(id, more);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.ops("cancel").map((c) => c["id"])).toEqual([pi]);
    const held = await extras(id);
    expect(held.map((x) => Number(x.amount_minor))).toEqual([wanted(price, more)]);
    expect(held[0]!.payment_intent_id).not.toBe(pi);
  });

  it("the ride ends while the bank answers: no raise, and the new hold is cancelled", async () => {
    const { id, price } = await booked("card");
    fake.state.probe = async (op) => {
      if (op === "hold") await sim.db.updateTable("trips").set({ status: "cancelled_by_rider", ended_at: sim.clock.now }).where("trip_id", "=", id).execute();
    };
    const res = await raise(id, Math.floor(price * 0.8));
    fake.state.probe = null;
    expect(res.status).toBe(409);
    expect(await extras(id)).toEqual([]);
    expect(fake.ops("cancel")).toHaveLength(1);
  });

  it("the ride moved while the bank answered: no raise, the hold is cancelled; the same raise again gets a NEW hold, never the cancelled one", async () => {
    const { id, price } = await booked("card");
    const inc = Math.floor(price * 0.8);
    fake.state.probe = async (op) => {
      if (op === "hold") await sim.db.updateTable("trips").set((eb) => ({ version: eb("version", "+", 1) })).where("trip_id", "=", id).execute();
    };
    const no = await raise(id, inc);
    fake.state.probe = null;
    expect([no.status, no.body["code"]]).toEqual([409, "version_mismatch"]);
    const gone = fake.ops("cancel").map((c) => c["id"]);
    expect(gone).toHaveLength(1);
    expect((await raise(id, inc)).status).toBe(200);
    const held = await extras(id);
    expect(held).toHaveLength(1);
    expect(gone).not.toContain(held[0]!.payment_intent_id);
  });

  it("the bank's check failed: 402 payment_declined, that hold is cancelled; the same raise again asks anew", async () => {
    const { id, inc, pi, before } = await asked();
    fake.state.holdStatus = "requires_capture";
    fake.holds.find((h) => h.id === pi)!.status = "requires_payment_method";
    const no = await raise(id, inc);
    expect([no.status, no.body["reason"]]).toEqual([402, "payment_declined"]);
    await unchanged(id, before);
    expect(fake.ops("cancel").map((c) => c["id"])).toEqual([pi]);
    expect((await raise(id, inc)).status).toBe(200);
    expect((await extras(id))[0]!.payment_intent_id).not.toBe(pi);
  });

  it("Stripe does not answer about the waiting hold: 503, no raise, nothing new asked; Stripe does not know it any more: a new hold, the raise is saved", async () => {
    const { id, inc, pi, before } = await asked();
    fake.state.holdStatus = "requires_capture";
    fake.state.retrieveOutages = 1;
    const down = await raise(id, inc);
    expect([down.status, down.body["reason"]]).toEqual([503, "payments_unavailable"]);
    await unchanged(id, before);
    expect(fake.ops("hold")).toHaveLength(1);
    fake.holds.splice(fake.holds.findIndex((h) => h.id === pi), 1);
    const res = await raise(id, inc);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.ops("hold")).toHaveLength(2);
    const held = await extras(id);
    expect(held).toHaveLength(1);
    expect(held[0]!.payment_intent_id).not.toBe(pi);
  });

  it("Movera credit covered the whole price (nothing held): the raise's card part + 20 % is held first; refused = no raise; under Stripe's smallest charge: nothing is asked", async () => {
    const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
    const price = quote["total"]["amountMinor"] as number;
    const give = (amountMinor: number) => sim.db.insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: amountMinor, updated_at: sim.clock.now }).onConflict((c) => c.columns(["rider_id", "currency"]).doUpdateSet({ balance_minor: amountMinor })).execute();
    await give(price);
    try {
      const { id } = await booked("card");
      const before = await row(id);
      expect([before.card_state, Number(before.wallet_applied_minor)], "setup: nothing held").toEqual([null, price]);
      expect((await raise(id, 100)).status).toBe(200);
      expect(fake.ops("hold")).toEqual([]);
      const small = await row(id);
      fake.state.declineHold = true;
      expect((await raise(id, 2_000)).body["reason"]).toBe("payment_declined");
      await unchanged(id, small);
      fake.state.declineHold = false;
      expect((await raise(id, 2_000)).status).toBe(200);
      expect((await extras(id)).map((x) => [Number(x.amount_minor), x.status])).toEqual([[Math.ceil(2_100 * 1.2), "held"]]);
    } finally {
      await give(0);
    }
  });

  it("stays: a raise the hold already covers, a pay-in-car ride and a raise that is not allowed ask the bank nothing", async () => {
    const card = await booked("card");
    expect((await raise(card.id, Math.floor(card.price * 0.1))).status).toBe(200);
    expect((await raise(card.id, card.price * 3)).body["reason"]).toBe("raise_too_high");
    expect(fake.ops("hold")).toEqual([]);
    await rider.command(card.id, "cancel", { reasonCode: "plans_changed" });
    const cash = await booked("cash");
    expect((await raise(cash.id, Math.floor(cash.price * 0.8))).status).toBe(200);
    expect(fake.ops("hold")).toEqual([]);
  });
});

describe("finding 13: a refused extra hold of a dearer route change", () => {
  it("a bank check named with an id Stripe does not know: 402 like any wrong id, counted once; no answer from Stripe: 503, not counted", async () => {
    const { id } = await booked("card");
    const v = (await rider.trip(id))["version"];
    const quote = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: v, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    const counted = async () => (await sim.db.selectFrom("card_attempt_failures").select("source").where("rider_id", "=", rider.id).execute()).map((f) => f.source);
    const change = () => rider.send("PATCH", `/trips/${id}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"], paymentIntentId: "pi_nobody" });
    fake.state.retrieveOutages = 1;
    const down = await change();
    expect([down.status, down.body["reason"], await counted()]).toEqual([503, "payments_unavailable", []]);
    const no = await change();
    expect([no.status, no.body["reason"], await counted()]).toEqual([402, "payment_declined", ["adopt"]]);
    expect(await extras(id)).toEqual([]);
  });

  it("the same route price again asks the bank again (a new key), and the change is made", async () => {
    const { id } = await booked("card");
    const v = (await rider.trip(id))["version"];
    const quote = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: v, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    const change = () => rider.send("PATCH", `/trips/${id}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] });
    fake.state.declineHold = true;
    expect((await change()).body["reason"]).toBe("payment_declined");
    fake.state.declineHold = false;
    expect((await change()).status).toBe(200);
    expect(new Set(fake.ops("hold").map((h) => h["idempotencyKey"])).size).toBe(2);
  });
});
