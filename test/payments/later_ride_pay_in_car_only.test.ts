import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable 1, 2026-12-22: cards and wallets are not opened for a ride booked for later until the repairs of its hold are
 * live (src/payments/cardZone.ts laterRideRefuses). Refused with payment_method_not_available, nothing stored, nothing held.
 * Since contract 0.18.278 the server starts OPEN (later_ride_cards_open.test.ts); here it is closed, as if it is closed again.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const HOUR = 3_600_000;
const METHODS = ["card", "apple_pay", "google_pay"] as const;
type Method = (typeof METHODS)[number];
const PMS: Record<Method, () => string> = { card: () => `pm_card__${rider.id}`, apple_pay: () => "pm_apple_once", google_pay: () => "pm_google_once" };
const pay = (method: Method): Json => ({ paymentMethod: method, paymentMethodId: PMS[method](), ...(method === "card" ? {} : { walletAgreement: { version: 1, accepted: true } }) });
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const tripCount = async () => Number((await sim.db.selectFrom("trips").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n);
const agreements = async () => (await sim.db.selectFrom("wallet_agreements").select("wallet_type").where("rider_id", "=", rider.id).execute()).length;

async function ask(kind: "live" | "scheduled", payment: Json) {
  const at = new Date(sim.clock.now.getTime() + 72 * HOUR).toISOString();
  const later = kind === "scheduled" ? { scheduledAt: at } : {};
  const quotes = await rider.quote({ categoryIds: ["economy"], kind, ...later });
  expect(quotes.status, JSON.stringify(quotes.body)).toBe(201);
  const quoteId = quotes.body["quotes"][0].quoteId as string;
  const body = (p: Json) => ({ quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind, ...later, ...p });
  return { quoteId, body, res: await rider.post("/trips", body(payment)) };
}
async function booked(kind: "live" | "scheduled", payment: Json): Promise<string> {
  const { res } = await ask(kind, payment);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["tripId"] as string;
}
const change = async (id: string, payment: Json) => rider.send("PATCH", `/trips/${id}`, { expectedVersion: (await rider.trip(id))["version"], ...payment });
/** A later ride booked by card before the guard: today's booking leaves exactly this row, so a live one is turned into it. */
async function oldCardRide(): Promise<string> {
  const id = await booked("live", pay("card"));
  await sim.db.updateTable("trips").set({ kind: "scheduled", status: "requested", scheduled_at: new Date(sim.clock.now.getTime() + 10 * 24 * HOUR) }).where("trip_id", "=", id).execute();
  fake.calls.length = 0;
  return id;
}

beforeAll(async () => {
  setLaterRideCards(false);
  sim = await Sim.start({ stripe: fake.api, now: new Date("2026-12-22T08:00:00Z") });
  rider = await sim.rider(0);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: PMS.card(), consent: true })).status).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: "released" }).where("ended_at", "is", null).execute();
  await sim.db.deleteFrom("wallet_agreements").execute();
});

describe("booking a ride for later", () => {
  it.each(METHODS)("%s: 400 payment_method_not_available, nothing stored, nothing held; the same price then books with pay in the car", async (method) => {
    const before = await tripCount();
    const { quoteId, body, res } = await ask("scheduled", pay(method));
    expect([res.status, res.body["reason"], res.body["message"]]).toEqual([400, "payment_method_not_available", "This payment method cannot be used. Choose another one."]);
    expect(await tripCount()).toBe(before);
    expect(await agreements()).toBe(0);
    expect(fake.ops("hold")).toEqual([]);
    expect((await sim.db.selectFrom("quotes").select("used_at").where("quote_id", "=", quoteId).executeTakeFirstOrThrow()).used_at).toBeNull();
    const cash = await rider.post("/trips", body({ paymentMethod: "cash" }));
    expect([cash.status, cash.body["paymentMethod"], cash.body["kind"]]).toEqual([201, "cash", "scheduled"]);
  });

  it("card with a shown hold that is too low: the same answer, not card_hold_changed", async () => {
    const { res } = await ask("scheduled", { ...pay("card"), cardHoldShown: { amountMinor: 1, currency: "SEK" } });
    expect([res.status, res.body["reason"]]).toEqual([400, "payment_method_not_available"]);
  });

  it.each(METHODS)("a ride now with %s is unchanged: booked and held", async (method) => {
    const id = await booked("live", pay(method));
    expect(await row(id)).toMatchObject({ payment_method: method, card_state: "held" });
    expect(fake.ops("hold")).toHaveLength(1);
  });
});

describe("changing how a booked ride is paid", () => {
  it.each(METHODS)("a later ride with pay in the car to %s: refused, nothing held, the ride as it was", async (method) => {
    const id = await booked("scheduled", { paymentMethod: "cash" });
    const before = await row(id);
    const res = await change(id, pay(method));
    expect([res.status, res.body["reason"]]).toEqual([400, "payment_method_not_available"]);
    expect(fake.ops("hold")).toEqual([]);
    expect(await agreements()).toBe(0);
    expect(await row(id)).toEqual(before);
  });

  it("a ride now from pay in the car to card is unchanged", async () => {
    const id = await booked("live", { paymentMethod: "cash" });
    const res = await change(id, pay("card"));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await row(id)).toMatchObject({ payment_method: "card", card_state: "held" });
  });
});

describe("a later ride already booked with a card keeps its rules", () => {
  it("the same card again when its hold ends before pickup: a new hold", async () => {
    const id = await oldCardRide();
    const res = await change(id, pay("card"));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(fake.ops("hold")).toHaveLength(1);
  });
  it("from card to Google Pay: allowed as before; to pay in the car: payment_method_locked in the last 2 hours, allowed before (owner 2026-12-24 22:50 UTC, contract 0.18.277)", async () => {
    const id = await oldCardRide();
    const res = await change(id, pay("google_pay"));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await row(id)).toMatchObject({ payment_method: "google_pay", card_state: "held" });
    const at = (await row(id)).scheduled_at!;
    await sim.db.updateTable("trips").set({ scheduled_at: new Date(sim.clock.now.getTime() + 2 * HOUR) }).where("trip_id", "=", id).execute();
    expect((await change(id, { paymentMethod: "cash" })).body["reason"]).toBe("payment_method_locked");
    await sim.db.updateTable("trips").set({ scheduled_at: at }).where("trip_id", "=", id).execute();
    expect((await change(id, { paymentMethod: "cash" })).status).toBe(200);
  });
  it("its hold is renewed about a day before pickup", async () => {
    const id = await oldCardRide();
    const saved = sim.clock.now;
    sim.clock.now = new Date((await row(id)).scheduled_at!.getTime() - 20 * HOUR);
    try {
      expect((await cardSweep(sim.db, sim.clock.now)).renewed).toBe(1);
      expect((await row(id)).hold_expires_at!.getTime()).toBeGreaterThan((await row(id)).scheduled_at!.getTime());
    } finally {
      sim.clock.now = saved;
    }
  });
});
