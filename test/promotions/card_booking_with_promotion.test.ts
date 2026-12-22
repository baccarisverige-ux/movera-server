import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Json, type Res, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";

/**
 * Plan job 3 (B12b), through the HTTP API with the Stripe fake: a price with a promotion discount is for pay in the car.
 * A booking with card or Apple Pay is refused (409 discount_not_available) BEFORE money is held on the card. Red before:
 * the hold was placed first (trips/service.ts prepareBookingHold) and released after the refusal.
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
const book = (quote: Json, method: string): Promise<Res> =>
  rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...pay(method) });

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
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
    it(`${method} named in the price request: no discount, and the booking works`, async () => {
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
});

/**
 * A booking whose discount can no longer be held, for a reason that stays true after O1 is built: the promotions switch
 * goes off between the price and the booking.
 */
async function refusedBooking(method: string): Promise<Res> {
  const quote = await priceOf();
  expect(quote["appliedDiscount"]?.["amount"]["amountMinor"], "setup: the discount is shown").toBeGreaterThan(0);
  await setSwitches(false);
  try {
    return await book(quote, method);
  } finally {
    await setSwitches(true);
  }
}
