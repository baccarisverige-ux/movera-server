import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { NO_HOLD_CHARGE_MS } from "../../src/payments/cardPays.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * The admin's card box (cardPayment on the trip read and the receipt): a card ride always has one, also when nothing was
 * ever held; "Held on the card" counts the extra holds; a card debt paid later is paid.
 */
let sim: Sim;
let rider: Rider;
let owner: Admin;
let tripId: string;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const set = (values: Json) => sim.db.updateTable("trips").set(values as never).where("trip_id", "=", tripId).execute();
const ago = (ms: number) => new Date(sim.clock.now.getTime() - ms);
const box = async () => {
  const trip = await owner.get(`/admin/trips/${tripId}`);
  expect(trip.status, JSON.stringify(trip.body)).toBe(200);
  const receipt = await owner.get(`/admin/trips/${tripId}/receipt`);
  if (receipt.status === 200) expect(receipt.body["cardPayment"]).toEqual(trip.body["cardPayment"]);
  return trip.body["cardPayment"] as Json | undefined;
};
let n = 0;
const extra = (status: string, amount: number) =>
  sim.db.insertInto("trip_card_holds").values({ payment_intent_id: `pi_x${++n}`, trip_id: tripId, change_id: `chg_${n}`, amount_minor: amount, hold_expires_at: ago(-86400_000), status, created_at: sim.clock.now } as never).execute();
const debt = (values: Json) =>
  sim.db.insertInto("rider_card_debts").values({ debt_id: `dbt_${++n}`, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 5000, payment_method_id: null, retries: 0, created_at: sim.clock.now, ...values } as never).execute();

beforeAll(async () => {
  sim = await Sim.start({});
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await sql`UPDATE schema_migrations SET applied_at = ${ago(30 * 86400_000)} WHERE name = '0221_no_hold_charge_from.sql'`.execute(sim.db);
});
afterAll(() => sim.stop());
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  tripId = (await rider.book()).tripId;
  await set({ payment_method: "card" });
});
const ended = (msAgo: number, more: Json = {}) => set({ status: "completed", payment_status: "captured", ended_at: ago(msAgo), ...more });

describe("a card ride without a hold has its own state", () => {
  it("while the ride goes on", async () => {
    expect(await box()).toMatchObject({ state: "no_hold", hold: null, captured: null, debt: null });
  });
  it("after the ride, before the card job has charged it", async () => {
    await ended(60_000);
    expect(await box()).toMatchObject({ state: "no_hold" });
  });
  it("ended too long ago: it is never charged any more", async () => {
    await ended(NO_HOLD_CHARGE_MS + 60_000);
    expect(await box()).toMatchObject({ state: "never_charged", captured: null });
  });
  it("Movera credit paid all of it: no hold, never 'hold released'", async () => {
    await ended(60_000, { card_state: "released", card_captured_minor: 0 });
    expect(await box()).toMatchObject({ state: "no_hold" });
  });
  it("only an extra hold (the price was raised above the credit): held, with that sum", async () => {
    await extra("held", 7000);
    expect(await box()).toMatchObject({ state: "held", hold: sek(7000) });
  });
  it("charged after the ride: paid by card", async () => {
    await ended(60_000, { card_state: "captured", card_captured_minor: 12000 });
    expect(await box()).toMatchObject({ state: "captured", hold: null, captured: sek(12000) });
  });
  it("cancelled with nothing to pay, or paid in the car: no box, as before", async () => {
    await set({ status: "cancelled_by_rider", ended_at: ago(1000) });
    expect(await box()).toBeUndefined();
    await set({ payment_method: "cash" });
    expect(await box()).toBeUndefined();
  });
});

describe("the hold counts every hold on the card", () => {
  beforeEach(() => set({ card_state: "held", payment_intent_id: `pi_main_${++n}`, hold_amount_minor: 20000, hold_expires_at: ago(-86400_000) }));
  it("the first one and the extra ones still on the card; not one given back", async () => {
    await extra("held", 3000);
    await extra("to_release", 500);
    await extra("released", 900);
    expect(await box()).toMatchObject({ state: "held", hold: sek(23500) });
  });
  it("after the ride: the first one and the extra ones that were used", async () => {
    await extra("captured", 3000);
    await extra("to_release", 500);
    await ended(1000, { card_state: "captured", card_captured_minor: 22000 });
    expect(await box()).toMatchObject({ state: "captured", hold: sek(23000), captured: sek(22000) });
  });
});

describe("a card debt paid later", () => {
  beforeEach(() => ended(1000, { card_state: "debt", payment_intent_id: `pi_main_${++n}`, hold_amount_minor: 15000, card_captured_minor: 15000 }));
  it("open: a debt, as before", async () => {
    await debt({ status: "open" });
    expect(await box()).toMatchObject({ state: "debt", captured: sek(15000), debt: { amount: sek(5000), status: "open" } });
  });
  it("paid by card: the ride is paid, and the sum counts the later charge", async () => {
    await debt({ status: "paid", paid_by: "retry", paid_intent_id: "pi_later", paid_at: sim.clock.now });
    expect(await box()).toMatchObject({ state: "captured", captured: sek(20000), debt: { amount: sek(5000), status: "paid" } });
  });
  it("paid with Movera credit: the ride is paid, and the card sum does not count it", async () => {
    await debt({ status: "paid", paid_by: "credit", paid_at: sim.clock.now });
    expect(await box()).toMatchObject({ state: "captured", captured: sek(15000), debt: { status: "paid" } });
  });
  it("the card paid nothing and credit paid the debt: never 'paid by card'", async () => {
    await set({ card_captured_minor: 0 });
    await debt({ status: "paid", paid_by: "credit", paid_at: sim.clock.now });
    expect(await box()).toMatchObject({ state: "debt", captured: sek(0), debt: { status: "paid" } });
  });
});
