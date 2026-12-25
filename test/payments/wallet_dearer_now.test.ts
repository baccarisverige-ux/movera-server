import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Owner 2026-12-25 ("If you only ask if he change the address or change something, you ask Google Pay or Apple Pay"): on an
 * Apple Pay / Google Pay ride a change the RIDER makes that needs more held than the ride has is approved by her in the
 * wallet's own sheet. The app brings the sheet's new payment method (walletPaymentMethodId); without it nothing is asked
 * at Stripe: 402 wallet_no_higher_price. The ride's saved wallet id is never confirmed as an in-app payment again.
 * The wallet agreement stays turned off here, as in the contract. A Stripe stand-in.
 */
const DAY = 24 * 3_600_000;
const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
const FAR_BOOKED = { address: "Far away in the zone", lat: 59.22, lng: 18.15 };
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
const SAVED = { apple_pay: "pm_apple_first", google_pay: "pm_google_first" } as const;
const FRESH = { apple_pay: "pm_apple_second", google_pay: "pm_google_second" } as const;
type Wallet = keyof typeof SAVED;
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const extras = (id: string) => sim.db.selectFrom("trip_card_holds").select(["payment_intent_id", "amount_minor", "status"]).where("trip_id", "=", id).execute();
const counted = async () => (await sim.db.selectFrom("card_attempt_failures").select("source").where("rider_id", "=", rider.id).execute()).map((f) => f.source);
const plus20 = (minor: number) => Math.ceil((minor * 120) / 100);
const version = async (id: string) => (await rider.trip(id))["version"] as number;
const pay = (method: Wallet | "card") => (method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: method, paymentMethodId: SAVED[method] });

async function book(method: Wallet | "card", later = false): Promise<{ id: string; price: number; at: string }> {
  const at = new Date(sim.clock.now.getTime() + 2 * DAY).toISOString();
  const dropoff = later ? PLACES.odenplan : PLACES.medborgar;
  const quote = (await rider.quote({ categoryIds: ["economy"], dropoff: dropoff as never, ...(later ? { kind: "scheduled", scheduledAt: at } : {}) })).body["quotes"][0] as Json;
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff, stops: [], ...(later ? { kind: "scheduled", scheduledAt: at } : { kind: "live" }), ...pay(method) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  fake.calls.length = 0;
  return { id: res.body["tripId"] as string, price: quote["total"]["amountMinor"] as number, at };
}

/** One dearer change made by the rider: send(more) sends the very same change with more fields. */
type Change = { id: string; oldPrice: number; newPrice: number; send: (more?: Json) => Promise<{ status: number; body: Json }> };
const KINDS: Record<string, (method: Wallet | "card") => Promise<Change>> = {
  "a dearer route": async (method) => {
    const { id, price } = await book(method);
    const v = await version(id);
    const quote = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: v, dropoff: FAR, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    return { id, oldPrice: price, newPrice: quote.body["total"]["amountMinor"], send: (more = {}) => rider.send("PATCH", `/trips/${id}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"], ...more }) };
  },
  "a raised offer": async (method) => {
    const { id, price } = await book(method);
    const inc = Math.floor(price * 0.8);
    const v = await version(id);
    return { id, oldPrice: price, newPrice: price + inc, send: (more = {}) => sim.request("POST", `/trips/${id}/raise-price`, rider.token, { increase: { amountMinor: inc, currency: "SEK" }, expectedVersion: v, ...more }, { headers: { "x-contract-version": "0.18.245" } }) };
  },
  "a booked ride changed to a dearer one": async (method) => {
    const { id, price, at } = await book(method, true);
    const q = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at, dropoff: FAR_BOOKED as never })).body["quotes"][0] as Json;
    const v = await version(id);
    return { id, oldPrice: price, newPrice: q["total"]["amountMinor"], send: (more = {}) => rider.post(`/trips/${id}/reschedule`, { quoteId: q["quoteId"], expectedVersion: v, ...more }) };
  },
};
async function unchanged(id: string, before: Awaited<ReturnType<typeof row>>) {
  const now = await row(id);
  expect([now.fare_minor, now.version, now.payment_intent_id, now.payment_method_id, now.dropoff]).toEqual([before.fare_minor, before.version, before.payment_intent_id, before.payment_method_id, before.dropoff]);
  expect(await extras(id)).toEqual([]);
}

beforeAll(async () => {
  setLaterRideCards(true);
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
afterAll(async () => {
  setLaterRideCards(false);
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: "released" }).where("ended_at", "is", null).execute();
  for (const t of ["card_attempt_failures", "card_attempt_blocks"] as const) await sim.db.deleteFrom(t).execute();
});

for (const [kind, make] of Object.entries(KINDS)) {
  describe(`${kind}, made by the rider`, () => {
    for (const wallet of ["apple_pay", "google_pay"] as const) {
      it(`${wallet}, without a new approval: 402 wallet_no_higher_price, nothing asked at Stripe, the ride as it was`, async () => {
        const c = await make(wallet);
        const before = await row(c.id);
        const no = await c.send();
        expect([no.status, no.body["reason"]]).toEqual([402, "wallet_no_higher_price"]);
        expect([fake.ops("hold"), fake.ops("charge"), await counted()]).toEqual([[], [], []]);
        await unchanged(c.id, before);
      });

      it(`${wallet}, with the sheet's new approval: only the missing part is held, on the NEW method; the first hold stays`, async () => {
        const c = await make(wallet);
        const before = await row(c.id);
        expect((await c.send()).status).toBe(402);
        const res = await c.send({ walletPaymentMethodId: FRESH[wallet] });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(fake.ops("hold").map((h) => [h["amountMinor"], h["paymentMethodId"], h["offSession"] ?? false])).toEqual([[plus20(c.newPrice) - plus20(c.oldPrice), FRESH[wallet], false]]);
        expect((await extras(c.id)).map((x) => [Number(x.amount_minor), x.status])).toEqual([[plus20(c.newPrice) - plus20(c.oldPrice), "held"]]);
        const now = await row(c.id);
        expect([now.payment_intent_id, now.payment_method_id]).toEqual([before.payment_intent_id, SAVED[wallet]]);
        expect(fake.ops("cancel")).toEqual([]);
      });
    }

    it("a card, the other wallet's or another rider's method as the approval: refused, nothing held", async () => {
      for (const wrong of ["pm_card__someone", FRESH.google_pay, "pm_apple__someone_else"]) {
        const c = await make("apple_pay");
        const before = await row(c.id);
        const no = await c.send({ walletPaymentMethodId: wrong });
        expect([no.status, no.body["reason"]], wrong).toEqual([400, "payment_method_not_available"]);
        expect(fake.ops("hold")).toEqual([]);
        await unchanged(c.id, before);
        await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: "released" }).where("ended_at", "is", null).execute();
      }
    });

    it("a value that is no payment method id: 400, nothing held", async () => {
      const c = await make("apple_pay");
      expect((await c.send({ walletPaymentMethodId: "pi_not_a_method" })).status).toBe(400);
      expect((await c.send({ walletPaymentMethodId: 7 })).status).toBe(400);
      expect(fake.ops("hold")).toEqual([]);
    });

    it("the bank wants a check of the new approval: 402, no change; after the check the same change is saved with that one hold", async () => {
      const c = await make("apple_pay");
      const before = await row(c.id);
      fake.state.holdStatus = "requires_action";
      const ask = await c.send({ walletPaymentMethodId: FRESH.apple_pay });
      expect([ask.status, ask.body["reason"]]).toEqual([402, "payment_action_required"]);
      const pi = String((ask.body["details"] as string[])[0]).replace("paymentIntentId:", "");
      await unchanged(c.id, before);
      fake.state.holdStatus = "requires_capture";
      fake.confirm3ds(pi);
      // Only the route change names the checked hold (contract routeChangeHold); the others find it by themselves.
      const res = await c.send({ walletPaymentMethodId: FRESH.apple_pay, ...(kind === "a dearer route" ? { paymentIntentId: pi } : {}) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await extras(c.id)).map((x) => [x.payment_intent_id, x.status])).toEqual([[pi, "held"]]);
      expect(fake.ops("hold")).toHaveLength(1);
    });

    it("the check is left and the sheet approved again: the new method is held, the waiting hold is cancelled", async () => {
      const c = await make("apple_pay");
      fake.state.holdStatus = "requires_action";
      const ask = await c.send({ walletPaymentMethodId: FRESH.apple_pay });
      const pi = String((ask.body["details"] as string[])[0]).replace("paymentIntentId:", "");
      fake.state.holdStatus = "requires_capture";
      const res = await c.send({ walletPaymentMethodId: "pm_apple_third" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(fake.ops("cancel").map((x) => x["id"])).toEqual([pi]);
      expect(fake.ops("hold").map((h) => h["paymentMethodId"])).toEqual([FRESH.apple_pay, "pm_apple_third"]);
      expect(new Set(fake.ops("hold").map((h) => h["idempotencyKey"])).size).toBe(2);
    });

    it("the bank refuses the new approval: 402 payment_declined, the ride as it was; a new approval asks again", async () => {
      const c = await make("apple_pay");
      const before = await row(c.id);
      fake.state.declineHold = true;
      const no = await c.send({ walletPaymentMethodId: FRESH.apple_pay });
      expect([no.status, no.body["reason"]]).toEqual([402, "payment_declined"]);
      await unchanged(c.id, before);
      fake.state.declineHold = false;
      expect((await c.send({ walletPaymentMethodId: "pm_apple_third" })).status).toBe(200);
    });

    it("a card ride: as before, the rest on her saved card, and a wallet method sent along is not used", async () => {
      const c = await make("card");
      const res = await c.send({ walletPaymentMethodId: FRESH.apple_pay });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(fake.ops("hold").map((h) => [h["amountMinor"], h["paymentMethodId"]])).toEqual([[plus20(c.newPrice) - plus20(c.oldPrice), `pm_card__${rider.id}`]]);
    });
  });
}

describe("a wallet ride's change around the hold", () => {
  it("a change that fits inside the first hold asks for no approval and holds nothing", async () => {
    const { id, price } = await book("apple_pay");
    const res = await sim.request("POST", `/trips/${id}/raise-price`, rider.token, { increase: { amountMinor: Math.floor(price * 0.1), currency: "SEK" }, expectedVersion: await version(id) }, { headers: { "x-contract-version": "0.18.245" } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([fake.ops("hold"), await extras(id)]).toEqual([[], []]);
  });

  it("the driver says no to the dearer route: the new hold is let go, the first hold and the price are as before", async () => {
    const { id } = await book("apple_pay");
    await driver.moveTo(PLACES.nearSergels);
    await sim.tick();
    expect((await driver.accept((await driver.offerFor(id))!)).status).toBe(200);
    const before = await row(id);
    const v = await version(id);
    const quote = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: v, dropoff: FAR, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    const asked = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"], walletPaymentMethodId: FRESH.apple_pay });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect((await extras(id)).map((x) => x.status)).toEqual(["held"]);
    const no = await driver.command(id, "route-change/refuse", { changeId: asked.body["routeChange"]["changeId"] });
    expect(no.status, JSON.stringify(no.body)).toBe(200);
    const after = await row(id);
    expect([after.fare_minor, after.payment_intent_id, after.payment_method_id, after.card_state]).toEqual([before.fare_minor, before.payment_intent_id, before.payment_method_id, "held"]);
    expect((await extras(id)).map((x) => x.status)).toEqual(["to_release"]);
  });
});
