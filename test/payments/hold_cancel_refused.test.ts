import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-HOLD-CANCEL-REFUSED-RELEASED (Fable L 2026-12-23, money): the release queue (trip_card_holds to_release) cancels a hold
 * at Stripe. Stripe refuses to cancel a hold that is already taken (captured by hand in the dashboard) or already
 * cancelled. Such a refusal must not be read as "nothing happened": the hold is read again; cancelled = released; taken =
 * one alert (money left her card outside the server), never written as released.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const db = () => sim.database.db;
const holdRow = (pi: string) => db().selectFrom("trip_card_holds").select("status").where("payment_intent_id", "=", pi).executeTakeFirstOrThrow();
const alerts = (pi: string) => db().selectFrom("card_alerts").select(["alert_key", "title", "detail"]).where("detail", "like", `%${pi}%`).execute();
const run = async (times = 1) => { for (let i = 0; i < times; i++) { await cardSweep(db(), sim.clock.now); sim.clock.now = new Date(sim.clock.now.getTime() + 6 * 3600_000); } };

/** A card ride with its hold, then that hold put in the release queue, as a switched-away hold is. */
async function queued(): Promise<string> {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const trip = await db().selectFrom("trips").selectAll().where("trip_id", "=", res.body["tripId"] as string).executeTakeFirstOrThrow();
  const pi = trip.payment_intent_id!;
  await db().updateTable("trips").set({ status: "cancelled_by_admin", payment_intent_id: null, card_state: null }).where("trip_id", "=", trip.trip_id).execute();
  await db().insertInto("trip_card_holds").values({ payment_intent_id: pi, trip_id: trip.trip_id, change_id: "switch:1", amount_minor: Number(trip.hold_amount_minor ?? 1), hold_expires_at: new Date(sim.clock.now.getTime() + 4 * 86_400_000), status: "to_release", created_at: sim.clock.now }).execute();
  return pi;
}
const stripeHold = (pi: string) => fake.holds.find((h: { id: string }) => h.id === pi)! as { id: string; status: string };

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
beforeEach(() => {
  fake.state.refuseCancelWhenDone = true;
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});

describe("a refused hold cancel in the release queue", () => {
  it("taken by hand at Stripe: one alert, never \"released\", however often the queue asks again", async () => {
    const pi = await queued();
    stripeHold(pi).status = "succeeded";
    await run(3);
    expect((await holdRow(pi)).status).not.toBe("released");
    expect(await alerts(pi)).toHaveLength(1);
  });
  it("already cancelled at Stripe: released, no alert", async () => {
    const pi = await queued();
    stripeHold(pi).status = "canceled";
    await run(2);
    expect((await holdRow(pi)).status).toBe("released");
    expect(await alerts(pi)).toHaveLength(0);
  });
  it("holds: a hold still held is cancelled and released as before", async () => {
    const pi = await queued();
    await run();
    expect(stripeHold(pi).status).toBe("canceled");
    expect((await holdRow(pi)).status).toBe("released");
  });
});

describe("supervisor NO on #478: the amount, and an end to the tries", () => {
  it("the alert names the amount Stripe really took (amount_received), in money words", async () => {
    const pi = await queued();
    const h = stripeHold(pi) as unknown as { status: string; amountMinor: number; amountReceivedMinor?: number };
    h.status = "succeeded";
    h.amountReceivedMinor = 1234;
    await run();
    const [alert] = await alerts(pi);
    expect(alert?.detail).toContain("12,34 kr");
    expect(alert?.detail).not.toContain(String(h.amountMinor) + " ");
  });
  it("a hold taken outside leaves the queue: Stripe is asked once, never again, whatever the back-off", async () => {
    const pi = await queued();
    stripeHold(pi).status = "succeeded";
    for (let i = 0; i < 4; i++) {
      await run();
      await db().deleteFrom("card_job_failures").execute(); // no back-off: only the end of the tries stops it
    }
    expect(fake.ops("cancel").filter((c) => c["id"] === pi)).toHaveLength(1);
    expect((await holdRow(pi)).status).toBe("taken_outside");
    expect(await alerts(pi)).toHaveLength(1);
  });
  it("L-HOLD-TAKEN-NO-AMOUNT: Stripe does not say how much it took: the alert names no amount (never the hold's size)", async () => {
    const pi = await queued();
    const h = stripeHold(pi) as unknown as { status: string; amountMinor: number; amountReceivedMinor?: number };
    h.status = "succeeded";
    delete h.amountReceivedMinor;
    await run();
    const [alert] = await alerts(pi);
    expect(alert?.detail).toContain("amount not known");
    expect(alert?.detail).not.toMatch(/\d+,\d\d kr|in minor units/);
  });
});
