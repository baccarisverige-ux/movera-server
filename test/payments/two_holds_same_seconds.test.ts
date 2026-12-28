import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { extraHoldForChange } from "../../src/payments/extraHold.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-TWO-HOLDS: a card ride Movera credit covered has no hold. When its price rises, the card job holds the card part; a
 * dearer route in the same seconds holds it too. Only one of the two may stay on her card.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const db = () => sim.database.db;
const row = (id: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const live = () => fake.holds.filter((h) => h.status === "requires_capture").map((h) => h.id);

/** A going ride whose price is 20 kr above the credit, with nothing held, and a dearer route asked for. */
async function goingAboveCredit() {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const price = Number(quote["total"]["amountMinor"]);
  await db().insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: price, updated_at: sim.clock.now }).onConflict((c) => c.columns(["rider_id", "currency"]).doUpdateSet({ balance_minor: price })).execute();
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body["tripId"] as string;
  await driver.moveTo(PLACES.nearSergels);
  await sim.tick();
  expect((await driver.accept((await driver.offerFor(id))!)).status).toBe(200);
  await drive(driver, id, "arrived");
  await db().updateTable("trips").set({ fare_minor: price + 2_000 }).where("trip_id", "=", id).execute();
  const version = (await rider.trip(id))["version"];
  const route = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: version, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] });
  expect(route.status, JSON.stringify(route.body)).toBeLessThan(300);
  expect((await row(id)).card_state, "setup: nothing held").toBeNull();
  fake.calls.length = 0;
  fake.holds.length = 0;
  return { id, change: () => rider.send("PATCH", `/trips/${id}`, { expectedVersion: version, routeQuoteId: route.body["routeQuoteId"] }) };
}
/** Runs `other` while the first hold is at Stripe. */
const during = (other: () => Promise<unknown>) => {
  fake.state.probe = async (op) => {
    if (op !== "hold") return;
    fake.state.probe = null;
    await other();
  };
};

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  for (const t of await db().selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute()) {
    const res = await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  await db().updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await db().updateTable("trip_card_holds").set({ status: "released" }).where("status", "in", ["held", "to_release"]).execute();
  fake.reset();
  setCardStripe(fake.api);
});

describe("the late hold and a dearer route in the same seconds", () => {
  it("the card job runs while the route's hold is at Stripe: it places none", async () => {
    const { id, change } = await goingAboveCredit();
    during(() => cardSweep(db(), sim.clock.now));
    expect((await change()).status).toBe(200);
    await cardSweep(db(), sim.clock.now);
    const extra = await db().selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", id).where("status", "=", "held").execute();
    expect(live()).toEqual(extra.map((x) => x.payment_intent_id));
    expect(live()).toHaveLength(1);
  });

  it("the route changes while the late hold is at Stripe: the late one is given back", async () => {
    const { id, change } = await goingAboveCredit();
    let status = 0;
    during(async () => { status = (await change()).status; });
    await cardSweep(db(), sim.clock.now);
    await cardSweep(db(), new Date(sim.clock.now.getTime() + 60_000));
    expect(status).toBe(200);
    expect(live()).toHaveLength(1);
    expect((await row(id)).payment_intent_id).toBeNull();
  });

  it("the late hold landed between the route's hold and its saving: the change asks for a new price, nothing is saved", async () => {
    const { id } = await goingAboveCredit();
    await cardSweep(db(), sim.clock.now);
    const trip = await row(id);
    expect([trip.card_state, live().length], "a late hold with nothing beside it stays").toEqual(["held", 1]);
    const prepared = { intentId: "pi_whole", amountMinor: 100_000, holdEnd: new Date(sim.clock.now.getTime() + 86_400_000), bare: true };
    const save = db().transaction().execute((trx) => extraHoldForChange(trx, trip, { total_minor: Number(trip.fare_minor) + 10_000, fare_lines: trip.fare_lines }, "chg_x", sim.clock.now, prepared));
    await expect(save).rejects.toMatchObject({ code: "version_mismatch" });
  });

  // Leading session 2026-12-23 (small): a hold used after the bank's check carries the "no hold before" mark too.
  it.each(["asked again", "named by the app"] as const)("the bank's check, the late hold meanwhile, then the checked hold is used (%s): a new price is asked, one hold stays", async (how) => {
    const { id } = await goingAboveCredit();
    const version = (await rider.trip(id))["version"];
    const routeQuoteId = (await db().selectFrom("route_quotes").select("route_quote_id").where("trip_id", "=", id).orderBy("created_at", "desc").executeTakeFirstOrThrow()).route_quote_id;
    fake.state.holdStatus = "requires_action";
    const asked = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: version, routeQuoteId });
    expect(asked.status, JSON.stringify(asked.body)).toBe(402);
    const checked = fake.holds.find((h) => h.status === "requires_action")!;
    fake.state.holdStatus = "requires_capture";
    // The bank's check stays open past the half hour after which the card job no longer waits for it.
    await cardSweep(db(), new Date(sim.clock.now.getTime() + 31 * 60_000));
    expect((await row(id)).card_state, "setup: the late hold is on the ride").toBe("held");
    checked.status = "requires_capture"; // the rider finished the bank's check
    const again = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: version, routeQuoteId, ...(how === "named by the app" ? { paymentIntentId: checked.id } : {}) });
    expect([again.status, again.body["code"]], JSON.stringify(again.body)).toEqual([409, "version_mismatch"]);
    expect(await db().selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", id).where("status", "=", "held").execute()).toEqual([]);
  });

  it("the route's hold was never saved: the next run holds the card part again", async () => {
    const { id, change } = await goingAboveCredit();
    during(async () => {
      fake.state.declineHold = true;
      expect((await change()).status).toBe(402);
      fake.state.declineHold = false;
    });
    await cardSweep(db(), sim.clock.now);
    expect([(await row(id)).card_state, live().length]).toEqual(["held", 1]);
  });
});
