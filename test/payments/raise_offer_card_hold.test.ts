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
const raise = (id: string, amountMinor: number, more: Json = {}) => rider.command(id, "raise-price", { increase: sek(amountMinor), ...more });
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

  it("the bank wants a check: 402 payment_action_required with the id, no raise; after the check the repeat with that id is saved, no second hold", async () => {
    const { id, price } = await booked("card");
    const before = await row(id);
    const inc = Math.floor(price * 0.8);
    fake.state.holdStatus = "requires_action";
    const ask = await raise(id, inc);
    expect([ask.status, ask.body["reason"]]).toEqual([402, "payment_action_required"]);
    const pi = String((ask.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    await unchanged(id, before);
    fake.state.holdStatus = "requires_capture";
    fake.holds.find((h) => h.id === pi)!.status = "requires_capture";
    const more = await raise(id, inc + 100, { paymentIntentId: pi });
    expect([more.status, more.body["reason"]], "the checked hold is for that raise only").toEqual([402, "payment_declined"]);
    const again = await raise(id, inc, { paymentIntentId: pi });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((await extras(id)).map((x) => x.payment_intent_id)).toEqual([pi]);
    expect(fake.ops("hold")).toHaveLength(1);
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
