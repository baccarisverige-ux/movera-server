import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * The search limit and the money held on the card (owner 2026-12-22). Stripe TEST fake only. The hold is let go by the
 * release that exists (cardSweep, every minute, for a trip whose ended_at is set); src/payments is not changed.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  const saved = await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  fake.reset();
});

const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
async function book(method: "card" | "apple_pay"): Promise<string> {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0];
  const pay = method === "card" ? { paymentMethodId: `pm_card__${rider.id}` } : { paymentMethodId: "pm_apay_limit", walletAgreement: { version: 1, accepted: true } };
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, ...pay });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const tripId = res.body["tripId"] as string;
  expect((await row(tripId)).card_state, "setup: money is held").toBe("held");
  return tripId;
}
/** The next run of the card job after the end, then one a week later (when a hold that still lives is renewed). */
async function expectReleased(tripId: string) {
  const intent = (await row(tripId)).payment_intent_id;
  await cardSweep(sim.db, sim.clock.now);
  const after = await row(tripId);
  expect({ status: after.status, cardState: after.card_state, captured: Number(after.card_captured_minor ?? 0) }).toEqual({ status: "expired", cardState: "released", captured: 0 });
  expect(fake.ops("cancel").map((c) => c["id"])).toEqual([intent]);
  await cardSweep(sim.db, new Date(sim.clock.now.getTime() + 7 * 86_400_000));
  expect(fake.ops("hold"), "no new hold is ever placed").toHaveLength(1);
  expect(fake.totalPaid()).toBe(0);
  expect(await sim.db.selectFrom("rider_card_debts").select("debt_id").where("trip_id", "=", tripId).execute()).toEqual([]);
}

describe("no driver within the limit: the held money is let go", () => {
  for (const method of ["card", "apple_pay"] as const) {
    it(`${method}: released by the next run of the card job, nothing taken, never renewed`, async () => {
      const tripId = await book(method);
      await sim.advance(15 * 60 + 5);
      await expectReleased(tripId);
    });
  }

  it("bug today: the end that exists (a zone without dispatch rules, 10 minutes) writes no end time, so the hold stays", async () => {
    const tripId = await book("card");
    // The search row and timer as startSearch writes them for a zone with no published rules.
    const end = new Date(sim.clock.now.getTime() + 10 * 60_000);
    await sim.db.updateTable("searches").set({ doc_version: 0, state: null, end_at: end }).where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("timers").where("ref_id", "like", `${tripId}%`).execute();
    await sim.db.insertInto("timers").values({ kind: "search_end", ref_id: tripId, due_at: end, payload: JSON.stringify({}) }).execute();
    await sim.advance(10 * 60 + 5);
    expect((await row(tripId)).status, "setup: today's end ran").toBe("expired");
    await expectReleased(tripId);
  });
});
