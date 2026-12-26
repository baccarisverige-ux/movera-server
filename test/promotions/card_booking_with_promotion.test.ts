import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { creditWallet, walletBalance } from "../../src/riders/wallet.js";
import { createTrip } from "../../src/trips/service.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Json, type Res, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Plan job 3 (B12b), through the HTTP API with the Stripe fake: a booking whose discount cannot be given (an older app, or a
 * promotion that ended meanwhile) is refused (409 discount_not_available) BEFORE money is held on the card. The discount on
 * a card price itself: discount_every_method.test.ts.
 */
const F = cardFake();
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let owner: Admin;

async function setSwitches(on: boolean) {
  const document = JSON.stringify({ promotions: { enabled: on }, moveraCredit: { enabled: on } });
  await sql`
    INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
    ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
  forgetLiveDocuments();
}
async function priceOf(body: Json = {}): Promise<Json> {
  const res = await rider.quote({ categoryIds: ["economy"], ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["quotes"][0];
}
const pay = (method: string): Json =>
  method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` }
  : method === "apple_pay" ? { paymentMethod: "apple_pay", paymentMethodId: "pm_apple_pay_1", walletAgreement: { version: 1, accepted: true } }
  : { paymentMethod: "cash" };
const book = (quote: Json, method: string, version = "0.18.246"): Promise<Res> =>
  sim.request("POST", "/trips", rider.token, { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...pay(method) }, { headers: { "x-contract-version": version } });

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  await setSwitches(true);
  expect((await owner.get("/admin/promotions/cards")).status).toBe(200); // makes the placeholder picture
  const made = await owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "10 %", en: "10 %", fr: "10 %" }, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 20, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00", cardId: PLACEHOLDER_CARD_ID });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const start = await owner.post(`/admin/promotions/${made.body["promotionId"]}/start`, { expectedVersion: made.body["version"] });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  F.reset();
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
});

describe("job 3: a promotion with card and Apple Pay", () => {
  it("the same price books with pay in the car, with the discount line", async () => {
    const quote = await priceOf();
    expect(quote["appliedDiscount"]?.["amount"]["amountMinor"]).toBeGreaterThan(0);
    const res = await book(quote, "cash");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((res.body["fareLines"] as Json[]).filter((l) => l["code"] === "discount")).toHaveLength(1);
  });

  for (const method of ["card", "apple_pay"]) {
    it(`${method} named in the price request by an app that sends no version: no discount, and the booking works`, async () => {
      const quote = await priceOf({ paymentMethod: method });
      expect(quote).not.toHaveProperty("appliedDiscount");
      const res = await book(quote, method);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(F.ops("hold")).toHaveLength(1);
    });

    it(`a booking refused for its promotion never holds money (${method})`, async () => {
      const res = await refusedBooking(method);
      expect([res.status, res.body["reason"]], "setup: refused").toEqual([409, "discount_not_available"]);
      expect(F.ops("hold").map((h) => h["amountMinor"])).toEqual([]);
    });
  }

  it("a refused booking makes no hold, no release and no card attempt", async () => {
    await refusedBooking("card");
    expect(F.ops("hold")).toEqual([]);
    expect(F.ops("cancel")).toEqual([]);
    expect(await sim.db.selectFrom("card_attempt_failures").selectAll().execute()).toEqual([]);
  });

  it("a price with a discount and a method that is off in the zone: one answer, the same as without a discount", async () => {
    const off = { paymentMethod: "google_pay", paymentMethodId: "pm_google_pay_1", walletAgreement: { version: 1, accepted: true } };
    const answer = async (quote: Json) => {
      const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...off });
      const { requestId: _id, ...body } = res.body;
      return { status: res.status, body };
    };
    const quote = await priceOf();
    expect(quote["appliedDiscount"]?.["amount"]["amountMinor"], "setup: the discount is shown").toBeGreaterThan(0);
    const discounted = await answer(quote);
    expect(discounted).toMatchObject({ status: 400, body: { code: "invalid_request", reason: "payment_method_off" } });
    expect(await answer(await priceOf({ paymentMethod: "card" }))).toEqual(discounted);
    expect(F.ops("hold")).toEqual([]);
    expect(await sim.db.selectFrom("trips").select("trip_id").where("quote_id", "=", quote["quoteId"]).execute()).toEqual([]);
  });

  describe("a card booking that reaches the transaction with no prepared hold (no discount)", () => {
    /** createTrip as POST /trips calls it when prepareBookingHold answered undefined. */
    const inTransaction = async () => {
      const quote = await priceOf({ paymentMethod: "card" });
      const request = { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...pay("card") };
      const run = sim.db.transaction().execute((trx) => createTrip(trx, rider.id, request, { paymentMethods: ["cash", "card", "apple_pay"], now: sim.clock.now, pool: sim.db }));
      const trips = () => sim.db.selectFrom("trips").select(["payment_intent_id", "card_state", "hold_amount_minor"]).where("quote_id", "=", quote["quoteId"]).execute();
      return { run, trips };
    };

    it("the hold cannot be placed (card refused, or Stripe down): nothing is booked", async () => {
      F.state.declineHold = true;
      const refused = await inTransaction();
      await expect(refused.run).rejects.toMatchObject({ options: { reason: "payment_declined" } });
      expect(await refused.trips()).toEqual([]);
      F.reset();
      F.state.probe = async () => { throw new Error("stripe outage"); };
      const down = await inTransaction();
      await expect(down.run).rejects.toThrow("stripe outage");
      expect(await down.trips()).toEqual([]);
    });

    it("the hold can be placed: the transaction places it itself, and the ride is booked only with that hold on it", async () => {
      const { run, trips } = await inTransaction();
      await run;
      expect(F.ops("hold")).toHaveLength(1);
      expect(await trips()).toEqual([{ payment_intent_id: F.holds.at(-1)!.id, card_state: "held", hold_amount_minor: String(F.ops("hold")[0]!["amountMinor"]) }]);
    });
  });

  it("the wallet covers the whole price: booked by card with no hold, and nothing is taken from the card at the end", async () => {
    const quote = await priceOf({ paymentMethod: "card" });
    const price = quote["total"]["amountMinor"] as number;
    await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: price, currency: "SEK" }, null, sim.clock.now, "adjustment"));
    const driver = await sim.driver(1, PLACES.nearSergels);
    const res = await book(quote, "card");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const tripId = res.body["tripId"] as string;
    const trip = () => sim.db.selectFrom("trips").select(["payment_method", "payment_intent_id", "wallet_applied_minor", "fare_minor", "status"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(await trip()).toMatchObject({ payment_method: "card", payment_intent_id: null, wallet_applied_minor: String(price) });
    await sim.tick();
    const offer = await driver.offerFor(tripId);
    expect((await driver.accept(offer!)).status).toBe(200);
    await drive(driver, tripId, "in_trip");
    await sim.advance(60);
    await driver.moveTo(PLACES.medborgar);
    await sim.advance(17 * 60);
    await driver.moveTo(PLACES.medborgar);
    const done = await driver.command(tripId, "complete");
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await cardSweep(sim.db, sim.clock.now);
    expect(await trip()).toMatchObject({ status: "completed", fare_minor: String(price), wallet_applied_minor: String(price) });
    expect(await walletBalance(sim.db, rider.id, "SEK")).toBe(0);
    expect([...F.ops("hold"), ...F.ops("capture"), ...F.ops("charge")]).toEqual([]);
    expect(await sim.db.selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).execute()).toEqual([]);
  });
});

/**
 * A booking whose discount can no longer be held, for a reason that is true for every app: the promotions switch
 * goes off between the price and the booking.
 */
async function refusedBooking(method: string): Promise<Res> {
  const quote = await priceOf();
  expect(quote["appliedDiscount"]?.["amount"]["amountMinor"], "setup: the discount is shown").toBeGreaterThan(0);
  await setSwitches(false);
  try {
    return await book(quote, method, "0.18.247");
  } finally {
    await setSwitches(true);
  }
}
