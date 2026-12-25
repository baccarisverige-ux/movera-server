import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-RESCHEDULE-HOLD: a booked card ride changed to a dearer ride has its rest held BEFORE the change is saved, as a dearer
 * route change and a raised offer do (contract.json#cardPayments.routeChangeHold). A Stripe stand-in.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FAR = { address: "Far away in the zone", lat: 59.22, lng: 18.15 };
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const extras = async (id: string) => (await sim.db.selectFrom("trip_card_holds").select(["payment_intent_id", "amount_minor", "status"]).where("trip_id", "=", id).orderBy("created_at").execute()).map((x) => ({ id: x.payment_intent_id, amount: Number(x.amount_minor), status: x.status }));
const plus20 = (minor: number) => Math.ceil((minor * 120) / 100);
const inDays = (n: number) => new Date(sim.clock.now.getTime() + n * DAY).toISOString();

type Booked = { id: string; quoteId: string; price: number; at: string };
const quoteFor = async (dropoff: Json, at: string) => (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at, dropoff: dropoff as never })).body["quotes"][0] as Json;
async function booked(method: "card" | "cash" = "card", dropoff: Json = PLACES.odenplan, at = inDays(2)): Promise<Booked> {
  const q = await quoteFor(dropoff, at);
  const pay = method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" };
  const res = await rider.post("/trips", { quoteId: q["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff, stops: [], kind: "scheduled", scheduledAt: at, ...pay });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  fake.calls.length = 0;
  return { id: res.body["tripId"] as string, quoteId: q["quoteId"] as string, price: q["total"]["amountMinor"] as number, at };
}
const change = async (id: string, quoteId: unknown, more: Json = {}) => rider.post(`/trips/${id}/reschedule`, { quoteId, expectedVersion: (await rider.trip(id))["version"], ...more });
async function unchanged(id: string, before: Awaited<ReturnType<typeof row>>) {
  const now = await row(id);
  expect([now.fare_minor, now.version, now.quote_id, now.scheduled_at]).toEqual([before.fare_minor, before.version, before.quote_id, before.scheduled_at]);
  expect(await extras(id)).toEqual([]);
}

beforeAll(async () => {
  setLaterRideCards(true);
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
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

describe("a booked card ride changed to a dearer ride", () => {
  it("the rest (new price + 20 % less what is held) is held on her card, then the change is saved", async () => {
    const b = await booked();
    const q = await quoteFor(FAR, b.at);
    const res = await change(b.id, q["quoteId"]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const price = q["total"]["amountMinor"] as number;
    expect(Number((await row(b.id)).fare_minor)).toBe(price);
    expect((await extras(b.id)).map((x) => [x.amount, x.status])).toEqual([[plus20(price) - plus20(b.price), "held"]]);
    expect(fake.ops("hold")).toHaveLength(1);
  });

  it("the bank refuses: 402 payment_declined and nothing changes; the same change again asks the bank again", async () => {
    const b = await booked();
    const before = await row(b.id);
    const q = await quoteFor(FAR, b.at);
    fake.state.declineHold = true;
    const no = await change(b.id, q["quoteId"]);
    expect([no.status, no.body["reason"]]).toEqual([402, "payment_declined"]);
    await unchanged(b.id, before);
    fake.state.declineHold = false;
    expect((await change(b.id, q["quoteId"])).status).toBe(200);
    expect(new Set(fake.ops("hold").map((h) => h["idempotencyKey"])).size).toBe(2);
  });

  it("the bank wants a check: 402 with the id and no change; after the check the same change is saved with that one hold", async () => {
    const b = await booked();
    const before = await row(b.id);
    const q = await quoteFor(FAR, b.at);
    fake.state.holdStatus = "requires_action";
    const ask = await change(b.id, q["quoteId"]);
    expect([ask.status, ask.body["reason"]]).toEqual([402, "payment_action_required"]);
    const pi = String((ask.body["details"] as string[])[0]).replace("paymentIntentId:", "");
    await unchanged(b.id, before);
    fake.state.holdStatus = "requires_capture";
    fake.confirm3ds(pi);
    expect((await change(b.id, q["quoteId"])).status).toBe(200);
    expect((await extras(b.id)).map((x) => [x.id, x.status])).toEqual([[pi, "held"]]);
    expect(fake.ops("hold")).toHaveLength(1);
  });

  it("a change the server refuses asks the bank nothing: an unaccepted rise, a wrong version", async () => {
    const b = await booked();
    const before = await row(b.id);
    const q = await quoteFor(FAR, b.at);
    const ask = await change(b.id, q["quoteId"], { agreedQuoteId: b.quoteId });
    expect([ask.status, ask.body["reason"]]).toEqual([409, "price_changed_ask"]);
    expect((await change(b.id, q["quoteId"], { expectedVersion: 99 })).status).toBe(409);
    expect(fake.ops("hold")).toEqual([]);
    await unchanged(b.id, before);
  });

  it("the same price at another time, a cheaper ride and a pay-in-car ride hold nothing more, also when the first hold ran out", async () => {
    const b = await booked();
    await sim.db.updateTable("trips").set({ hold_expires_at: new Date(sim.clock.now.getTime() - HOUR) }).where("trip_id", "=", b.id).execute();
    expect((await change(b.id, (await quoteFor(PLACES.odenplan, inDays(3)))["quoteId"])).status).toBe(200);
    const cash = await booked("cash");
    expect((await change(cash.id, (await quoteFor(FAR, cash.at))["quoteId"])).status).toBe(200);
    expect(fake.ops("hold")).toEqual([]);
  });

  it("changed back to the short ride: the extra hold is given back", async () => {
    const b = await booked();
    expect((await change(b.id, (await quoteFor(FAR, b.at))["quoteId"])).status).toBe(200);
    expect((await change(b.id, (await quoteFor(PLACES.odenplan, b.at))["quoteId"])).status).toBe(200);
    expect((await extras(b.id)).map((x) => x.status)).toEqual(["to_release"]);
    await cardJobRun(sim.db, sim.clock.now);
    expect((await extras(b.id)).map((x) => x.status)).toEqual(["released"]);
    expect((await row(b.id)).card_state).toBe("held");
  });

  it("the new hold about a day before pickup is for the price of now, and the ended extra hold is closed", async () => {
    const at = inDays(6);
    const b = await booked("card", PLACES.odenplan, at);
    const q = await quoteFor(FAR, at);
    expect((await change(b.id, q["quoteId"])).status).toBe(200);
    fake.calls.length = 0;
    const later = new Date(new Date(at).getTime() - 20 * HOUR);
    await cardJobRun(sim.db, later);
    const full = plus20(q["total"]["amountMinor"] as number);
    expect(fake.ops("hold").map((h) => h["amountMinor"])).toEqual([full]);
    expect(Number((await row(b.id)).hold_amount_minor)).toBe(full);
    expect((await extras(b.id)).filter((x) => x.status === "held")).toEqual([]);
    fake.calls.length = 0;
    await cardJobRun(sim.db, new Date(later.getTime() + HOUR));
    expect(fake.ops("hold")).toEqual([]);
  });
});
