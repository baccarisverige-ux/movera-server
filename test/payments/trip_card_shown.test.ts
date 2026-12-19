import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCardStripe, tripCardShown } from "../../src/payments/rideCard.js";
import { receiptOf } from "../../src/trips/finish.js";
import { WALLET_AGREEMENT } from "../../src/payments/walletAgreement.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * P1 step 8 (b) (Fable B1-B8; contract finish.receipt payment.wallet): the card behind a ride (brand + last 4) is stored
 * on the trip when its hold is recorded, also for Apple Pay / Google Pay (read from the PaymentMethod at hold time, no
 * transaction open); tripCardShown gives { wallet?, brand, last4 } for the receipt and invoice. Never to the driver.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const db = () => sim.database.db;
type Json = Record<string, unknown>;
const WA = { version: WALLET_AGREEMENT.version, accepted: true };
const shownCols = async (tripId: string) => db().selectFrom("trips").select(["payment_card_brand", "payment_card_last4"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const row = (tripId: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const endAll = () => db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
async function book(method: string, pm: string, extra: Json = {}) {
  const quotes = await rider.quote({ categoryIds: ["economy"] });
  return rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, paymentMethodId: pm, ...(method === "card" ? {} : { walletAgreement: WA }), ...extra });
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await endAll();
});

describe("stored at hold time, shown for the receipt", () => {
  it("Apple Pay: brand (as Stripe gives it) + last 4 on the trip; tripCardShown names the wallet", async () => {
    const res = await book("apple_pay", "pm_apple_pay_mc_1");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const tripId = String(res.body["tripId"]);
    expect(await shownCols(tripId)).toEqual({ payment_card_brand: "mastercard", payment_card_last4: "4444" });
    expect(await tripCardShown(db(), await row(tripId))).toEqual({ wallet: "apple_pay", brand: "mastercard", last4: "4444" });
  });

  it("a saved card: the trip takes its brand + last 4 (no wallet)", async () => {
    const pm = `pm_card__${rider.id}`;
    const saved = await db().selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
    if (!saved) expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    const res = await book("card", pm);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const tripId = String(res.body["tripId"]);
    expect(await shownCols(tripId)).toEqual({ payment_card_brand: "visa", payment_card_last4: "4242" });
    expect(await tripCardShown(db(), await row(tripId))).toEqual({ brand: "visa", last4: "4242" });
  });

  it("B8: a switch to Google Pay replaces them; a refused switch leaves them; a switch to cash is locked", async () => {
    const res = await book("apple_pay", "pm_apple_pay_2");
    const tripId = String(res.body["tripId"]);
    expect(await shownCols(tripId)).toEqual({ payment_card_brand: "visa", payment_card_last4: "4242" });
    const v = () => rider.get(`/trips/${tripId}`).then((r) => r.body["version"]);
    fake.state.declineHold = true;
    const refused = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: await v(), paymentMethod: "google_pay", paymentMethodId: `pm_gp_mc_${tripId}`, walletAgreement: WA }); // the bank declines the new hold = no switch
    expect(refused.status, JSON.stringify(refused.body)).toBe(402);
    expect(JSON.stringify(refused.body)).toContain("payment_declined");
    fake.state.declineHold = false;
    expect(await shownCols(tripId)).toEqual({ payment_card_brand: "visa", payment_card_last4: "4242" });
    const ok = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: await v(), paymentMethod: "google_pay", paymentMethodId: `pm_gp_mc_${tripId}`, walletAgreement: WA });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await shownCols(tripId)).toEqual({ payment_card_brand: "mastercard", payment_card_last4: "4444" });
    // Builder note (main 0d6bb05b): a wallet ride can never switch to cash (400 payment_method_locked, contract
    // finish.switch; switchMethod.ts L94), so the kept file's "a switch to cash clears them" cannot happen; the locked
    // switch leaves them as they are.
    const cash = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: await v(), paymentMethod: "cash" });
    expect(cash.status, JSON.stringify(cash.body)).toBe(400);
    expect(await shownCols(tripId)).toEqual({ payment_card_brand: "mastercard", payment_card_last4: "4444" });
  });

  it("an old trip (columns empty) falls back as today: a card from rider_cards, a wallet shows none", async () => {
    const res = await book("apple_pay", "pm_apple_pay_3");
    const tripId = String(res.body["tripId"]);
    await db().updateTable("trips").set({ payment_card_brand: null, payment_card_last4: null }).where("trip_id", "=", tripId).execute();
    expect(await tripCardShown(db(), await row(tripId))).toBeUndefined();
  });
});

describe("B5: never to the driver", () => {
  it("the driver's trip view and his stream carry no payment_card_* and not the card", async () => {
    const stream = await sim.stream("/driver/stream?zoneId=Z001", driver.token);
    const res = await book("google_pay", "pm_gp_mc_b5");
    const tripId = String(res.body["tripId"]);
    const offer = await driver.offerFor(tripId);
    if (offer) await driver.command(tripId, "accept", { offerId: offer["offerId"] });
    const view = JSON.stringify(await driver.get(`/driver/trips/${tripId}`).then((r) => r.body));
    await new Promise((r) => setTimeout(r, 300));
    const events = JSON.stringify(stream.events.map((e) => e.data));
    for (const text of [view, events]) {
      expect(text).not.toMatch(/payment_card|paymentCard|"4444"|mastercard/i);
    }
  });
});

describe("0.18.230 B4: the receipt shows the card behind Apple Pay / Google Pay", () => {
  const ended = async (tripId: string) => ({ ...(await row(tripId)), ended_at: sim.clock.now, payment_status: "captured" });
  it("Apple Pay with the card stored at hold time: rider and admin receipt carry payment { brand, last4 }", async () => {
    const tripId = String((await book("apple_pay", "pm_apple_pay_mc_r1")).body["tripId"]);
    for (const viewer of ["rider", "admin"] as const) expect((await receiptOf(db(), await ended(tripId), viewer))["payment"]).toEqual({ brand: "mastercard", last4: "4444" });
  });
  it("Google Pay without a stored card: no payment", async () => {
    const tripId = String((await book("google_pay", "pm_gp_mc_r2")).body["tripId"]);
    await db().updateTable("trips").set({ payment_card_brand: null, payment_card_last4: null }).where("trip_id", "=", tripId).execute();
    expect(await receiptOf(db(), await ended(tripId), "rider")).not.toHaveProperty("payment");
  });
  it("never to the driver: his receipt of a wallet ride has no payment", async () => {
    const tripId = String((await book("google_pay", "pm_gp_mc_r3")).body["tripId"]);
    expect(JSON.stringify(await receiptOf(db(), await ended(tripId), "driver"))).not.toMatch(/"payment"|mastercard|"4444"/);
  });
  it("a card ride is unchanged: payment { brand, last4 }", async () => {
    const pm = `pm_card__${rider.id}`;
    const saved = await db().selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
    if (!saved) expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    const tripId = String((await book("card", pm)).body["tripId"]);
    expect((await receiptOf(db(), await ended(tripId), "rider"))["payment"]).toEqual({ brand: "visa", last4: "4242" });
  });
});

describe("B6: erase", () => {
  it("an erased rider's trips (two) lose the card brand and last 4 with her card data", async () => {
    const a = String((await book("apple_pay", "pm_apple_pay_e1")).body["tripId"]);
    await endAll();
    const b = String((await book("google_pay", "pm_gp_mc_e2")).body["tripId"]);
    await endAll();
    const { eraseStripeCustomers } = await import("../../src/payments/cardErase.js");
    const customer = await db().selectFrom("rider_stripe_customers").select("customer_id").where("rider_id", "=", rider.id).executeTakeFirst();
    await db().insertInto("card_ops").values({ op_key: `customer_delete:${rider.id}`, kind: "customer_delete", ref_id: rider.id, status: "pending", payload: JSON.stringify({ customerId: customer?.customer_id ?? `cus_${rider.id}` }), created_at: sim.clock.now }).onConflict((oc) => oc.column("op_key").doNothing()).execute();
    await db().deleteFrom("rider_card_debts").where("rider_id", "=", rider.id).execute();
    await eraseStripeCustomers(db(), sim.clock.now);
    for (const id of [a, b]) expect(await shownCols(id)).toEqual({ payment_card_brand: null, payment_card_last4: null });
  });
});
