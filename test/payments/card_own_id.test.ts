import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tripCardShown } from "../../src/payments/rideCard.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { bookAndAccept, fakeOsrm, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable L 2026-12-23 (answer to row L-METHOD-CARD-EMPTY-ID, money + privacy): with nothing to hold (the wallet pays it
 * all), a ride could be moved to ANOTHER rider's saved card or to a made-up id (200), at the switch and at booking, and
 * the receipt's card line read brand and last 4 by the id alone (rideCard.ts tripCardShown), so another rider's card
 * could show. Now "card" takes only one of her own saved cards, whatever is held, and the card line reads only hers.
 * L leftover: a made-up "pi_" id skipped that check and, with nothing held, was written as the ride's card; with nothing
 * to hold there is no bank check to adopt, so it is refused too.
 */
const F = cardFake();
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let other: Rider;
let driver: Driver;
const foreign = () => `pm_card__${other.id}`;
const MADE_UP = "pm_made_up_1";

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  rider = await sim.rider(0);
  other = await sim.rider(2);
  driver = await sim.driver(1, PLACES.nearSergels);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  expect((await other.post("/rider/cards", { paymentMethodId: foreign(), consent: true })).status).toBe(201);
  // The wallet pays it all: nothing is held, so no Stripe step looks at the card.
  await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: 1_000_000, currency: "SEK" }, null, sim.clock.now, "adjustment"));
});
beforeEach(async () => {
  // Each case starts with no open ride (a failed case may leave one).
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "cancelled_by_driver", "no_show", "expired", "failed"]).execute();
  await sim.db.deleteFrom("offers").execute();
  await sim.db.updateTable("drivers").set({ online_status: "online", last_free_at: sim.clock.now }).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("L: card takes only her own saved card", () => {
  for (const [name, id] of [["another rider's saved card", foreign], ["a made-up id", () => MADE_UP], ["a made-up bank check id (pi_)", () => "pi_made_up_1"]] as const) {
    it(`switch: a ride moved to ${name} is refused, the ride stays paid in the car`, async () => {
      await driver.moveTo(PLACES.nearSergels);
      const { tripId } = await bookAndAccept(sim, rider, driver);
      const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], paymentMethod: "card", paymentMethodId: id() });
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([400, "card_not_found"]);
      expect((await sim.db.selectFrom("trips").select(["payment_method", "payment_method_id"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow())).toEqual({ payment_method: "cash", payment_method_id: null });
    });
    it(`booking: a card ride with ${name} is refused, nothing is booked`, async () => {
      const quotes = await rider.quote({ pickup: PLACES.sergels, dropoff: PLACES.medborgar, categoryIds: ["economy"] });
      const quote = quotes.body["quotes"][0];
      const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: id() });
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([400, "card_not_found"]);
    });
  }
  it("her own saved card still books with the wallet paying it all", async () => {
    const quote = (await rider.quote({ pickup: PLACES.sergels, dropoff: PLACES.medborgar, categoryIds: ["economy"] })).body["quotes"][0];
    const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });
  it("the card line of a ride reads only its own rider's saved card", async () => {
    const card = await sim.db.selectFrom("rider_cards").select(["brand", "last4"]).where("payment_method_id", "=", foreign()).executeTakeFirstOrThrow();
    expect(card.last4, "setup: the other rider's card has its last 4").toBeTruthy();
    const shown = await tripCardShown(sim.db, { rider_id: rider.id, payment_method: "card", payment_method_id: foreign(), payment_card_brand: null, payment_card_last4: null });
    expect(shown).toBeUndefined();
    expect(await tripCardShown(sim.db, { rider_id: other.id, payment_method: "card", payment_method_id: foreign(), payment_card_brand: null, payment_card_last4: null })).toEqual({ brand: card.brand, last4: card.last4 });
  });
});
