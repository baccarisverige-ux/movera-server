import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * The payment audit of 2026-12-22 (Rules proofs payment-audit: report.md findings 1, 6, 7, 10; Fable 1's answer): the card
 * faults at the edges, whole rides over the HTTP API with the Stripe fake.
 */
const fake = cardFake();
const DAY = 86_400_000;
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let pm: string;
const db = () => sim.database.db;
const row = (tripId: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const live = () => fake.holds.filter((h) => h.status === "requires_capture");

/** Every ride before is over and the wallet is empty, so each test stands alone. */
async function clean() {
  for (const t of await db().selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute())
    await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
  await cardSweep(db(), sim.clock.now);
  await db().deleteFrom("rider_wallets").where("rider_id", "=", rider.id).execute();
  fake.reset();
}
async function book(body: Json = {}): Promise<{ tripId: string; price: number; res: { status: number; body: Json } }> {
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm, ...body });
  return { tripId: res.body["tripId"] as string, price: quote["total"]["amountMinor"] as number, res };
}
/** Booked by card and taken by the driver. */
async function accepted(): Promise<{ tripId: string; price: number }> {
  await driver.moveTo(PLACES.nearSergels);
  const { tripId, price, res } = await book();
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await sim.tick();
  const offer = await driver.offerFor(tripId);
  expect((await driver.accept(offer!)).status).toBe(200);
  return { tripId, price };
}
/** The card job as in production, once an hour for `days`. */
async function job(days: number) {
  const start = sim.clock.now.getTime();
  for (let h = 0; h <= days * 24; h++) await cardSweep(db(), new Date(start + h * 3_600_000));
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  pm = `pm_card__${rider.id}`;
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
});
beforeEach(clean);
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});

describe("finding 1: a hold is never placed again while the ride has no driver", () => {
  it("no driver takes a live ride: one hold in 14 days, no new one", async () => {
    const { tripId, res } = await book();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await job(14);
    expect((await row(tripId)).driver_id, "setup: nobody took it").toBeNull();
    expect(fake.ops("hold")).toHaveLength(1);
  });

  it("a driver has the ride: its hold is still renewed before it ends", async () => {
    const { tripId } = await accepted();
    const first = (await row(tripId)).payment_intent_id;
    await job(6);
    expect(fake.ops("hold").length).toBeGreaterThan(1);
    expect((await row(tripId)).payment_intent_id).not.toBe(first);
    expect(live(), "and only the new one is held").toHaveLength(1);
  });

  it("the driver gives the ride back and nobody else takes it: no new hold; taken again: renewed", async () => {
    const { tripId } = await accepted();
    await db().updateTable("trips").set({ driver_id: null, status: "searching" }).where("trip_id", "=", tripId).execute();
    await job(6);
    expect(fake.ops("hold")).toHaveLength(1);
    await db().updateTable("trips").set({ driver_id: driver.id, status: "accepted" }).where("trip_id", "=", tripId).execute();
    await job(5); // the old hold is still the ride's: a day before its end it is placed again
    expect(fake.ops("hold")).toHaveLength(2);
  });

  it("a booked later ride without a driver keeps its one new hold a day before the pickup", async () => {
    const { tripId } = await book();
    // Booked six days ahead; its first hold ends before the pickup.
    const pickup = new Date(sim.clock.now.getTime() + 6 * DAY);
    await db().updateTable("trips").set({ kind: "scheduled", status: "requested", scheduled_at: pickup, hold_expires_at: new Date(sim.clock.now.getTime() + 5 * DAY) }).where("trip_id", "=", tripId).execute();
    await job(4);
    expect(fake.ops("hold"), "not earlier").toHaveLength(1);
    await job(6);
    expect(fake.ops("hold"), "one new hold, not more").toHaveLength(2);
    expect((await row(tripId)).driver_id).toBeNull();
  });
});
