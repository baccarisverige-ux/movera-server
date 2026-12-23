import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { cardPays } from "../../src/payments/cardPays.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * L medium find on L-RESCHEDULE-HOLD (leading session 2026-12-23 14:16: yes): the extra hold of a booked card ride moved
 * to a new price is sized from the price WITH the new time's discount. Booked at 200 with no discount, moved to 230 with
 * 40 off: the card pays 190, less than before, so the bank is not asked and the move is saved.
 */
const DAY = 24 * 3_600_000;
/** About 2.5 km south of Sergels torg: dearer than the first ride and above its 20 % margin, half price below it. */
const SOUTH = { address: "Södermalm south", lat: 59.310, lng: 18.078 };
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const V = { "x-contract-version": "0.18.258" };
const inDays = (n: number) => new Date(sim.clock.now.getTime() + n * DAY).toISOString();
const quoteFor = async (dropoff: Json, at: string) => {
  const res = await sim.request("POST", "/quotes", rider.token, { pickup: PLACES.sergels, dropoff, stops: [], categoryIds: ["economy"], kind: "scheduled", scheduledAt: at, paymentMethod: "card" }, { headers: V });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["quotes"][0] as Json;
};
async function promotions(on: boolean) {
  const document = JSON.stringify({ promotions: { enabled: on }, moveraCredit: { enabled: on } });
  await sql`
    INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
    ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
  forgetLiveDocuments();
}

beforeAll(async () => {
  setLaterRideCards(true);
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  await promotions(true);
  expect((await owner.get("/admin/promotions/cards")).status).toBe(200);
  const made = await owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "50 %", en: "50 %", fr: "50 %" }, audience: "everyone", percentOff: 50, capMinor: 100_000, ridesPerRider: 20, budgetMinor: 10_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2027-03-30T00:00", cardId: PLACEHOLDER_CARD_ID });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await owner.post(`/admin/promotions/${made.body["promotionId"]}/start`, { expectedVersion: made.body["version"] })).status).toBe(200);
});
afterAll(async () => {
  setLaterRideCards(false);
  setCardStripe(null);
  await sim.stop();
});
beforeEach(() => {
  fake.reset();
  setCardStripe(fake.api);
});

describe("the extra hold of a moved booked ride is sized with the new time's discount", () => {
  it("booked with no discount, moved to a dearer price whose discount makes the card part smaller: no bank ask, the move is saved", async () => {
    const at = inDays(2);
    await promotions(false);
    const first = await quoteFor(PLACES.odenplan, at);
    expect(first["appliedDiscount"] ?? null, "setup: booked with no discount").toBeNull();
    const res = await sim.request("POST", "/trips", rider.token, { quoteId: first["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.odenplan, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` }, { headers: V });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body["tripId"] as string;
    await promotions(true);
    const next = await quoteFor(SOUTH, at);
    const before = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
    const nextCard = cardPays({ fare_minor: next["total"]["amountMinor"], wallet_applied_minor: before.wallet_applied_minor, fare_lines: [...(next["fareLines"] as Json[]), ...(next["appliedDiscount"] ? [{ code: "discount", paidBy: "movera", amount: next["appliedDiscount"]["amount"] }] : [])] });
    expect(next["total"]["amountMinor"], "setup: the new price is dearer").toBeGreaterThan(Number(first["total"]["amountMinor"]));
    expect(nextCard, "setup: with its discount the card pays less than before").toBeLessThan(cardPays(before));
    expect(Number(next["total"]["amountMinor"]), "setup: without its discount the price is above what is held").toBeGreaterThan(Number(before.hold_amount_minor));
    fake.calls.length = 0;
    const moved = await sim.request("POST", `/trips/${id}/reschedule`, rider.token, { quoteId: next["quoteId"], expectedVersion: (await rider.trip(id))["version"] }, { headers: V });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(fake.ops("hold"), "the bank is not asked").toHaveLength(0);
    expect(await sim.db.selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", id).execute()).toEqual([]);
  });
});
