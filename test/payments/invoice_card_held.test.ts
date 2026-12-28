import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { writeSellerSnapshot } from "../../src/finance/invoices.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * L-INVOICE-FIRST-MINUTE: an invoice is made once and never changed, so it is not made while the card job still has to
 * charge the ride (it would have no payment line for ever). Asked then: 409 receipt_not_ready; after the charge: the invoice.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const db = () => sim.database.db;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const DAY = 86_400_000;
const deployed = (daysAgo: number) => sql`UPDATE schema_migrations SET applied_at = ${new Date(sim.clock.now.getTime() - daysAgo * DAY)} WHERE name = '0221_no_hold_charge_from.sql'`.execute(db());

/** An ended card ride with its seller snapshot: price, what is held on the card, her credit part. */
async function ended(fare: number, hold: number, wallet = 0, set: Json = {}): Promise<string> {
  const tripId = (await rider.book()).tripId;
  const pm = `pm_card__${rider.id}`;
  const pi = hold > 0 ? (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id : null;
  await db().updateTable("trips").set({ status: "completed", driver_id: driver.id, boarded_at: new Date(sim.clock.now.getTime() - 600_000), ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, fare_lines: JSON.stringify([{ code: "base", amount: sek(fare) }]), wallet_applied_minor: wallet, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: pi ? hold : null, hold_expires_at: pi ? new Date(sim.clock.now.getTime() + 3 * DAY) : null, card_state: pi ? "held" : null, ...set } as never).where("trip_id", "=", tripId).execute();
  const row = await db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  await db().transaction().execute((trx) => writeSellerSnapshot(trx, row, sim.clock.now));
  return tripId;
}
const invoice = (id: string) => rider.get(`/trips/${id}/invoice`);
const status = async (id: string) => (await owner.get(`/admin/trips/${id}/invoice/status`)).body;
const made = async (id: string) => (await db().selectFrom("ride_invoices").select("number").where("trip_id", "=", id).execute()).length;
const lastNumber = async () => (await db().selectFrom("seller_invoice_sequences").select("last_number").executeTakeFirst())?.last_number ?? 0;
/** Every way to ask says "not yet"; no invoice is made and no number is used. */
async function notYet(id: string) {
  const before = await lastNumber();
  for (const ask of [() => invoice(id), () => rider.get(`/trips/${id}/invoice.pdf`), () => owner.get(`/admin/trips/${id}/invoice`), () => owner.get(`/admin/trips/${id}/invoice.pdf`)]) {
    const res = await ask();
    expect([res.status, (res.body as Json)["code"], (res.body as Json)["reason"]]).toEqual([409, "invalid_transition", "receipt_not_ready"]);
  }
  expect(await status(id)).toEqual({ exists: false, creditNotes: 0, invoiceable: false, reason: "receipt_not_ready" });
  expect([await made(id), await lastNumber()]).toEqual([0, before]);
}
async function payment(id: string): Promise<Json> {
  const res = await invoice(id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body["invoice"] as Json)["payment"] as Json;
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  const fleet = await db().selectFrom("fleets").select(["fleet_id", "version"]).executeTakeFirstOrThrow();
  await db().updateTable("fleets").set({ org_number: "556036-0793" }).where("fleet_id", "=", fleet.fleet_id).execute();
  const seller = await owner.send("PUT", `/admin/fleets/${fleet.fleet_id}/seller-details`, { expectedVersion: fleet.version, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01", reason: "Registration certificate" });
  expect(seller.status, JSON.stringify(seller.body)).toBe(200);
  const { country: _c, version, updatedAt: _u, ...values } = (await owner.get("/admin/invoice-settings/SE")).body as Json;
  const saved = await owner.send("PUT", "/admin/invoice-settings/SE", { ...values, lineRules: { base: { rule: "country_rate" } }, vatRatePct: 6, expectedVersion: version, reason: "Accountant's answer" });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await cardSweep(db(), sim.clock.now);
  fake.reset();
  setCardStripe(fake.api);
  await deployed(30);
});

describe("an invoice asked for before the card is charged", () => {
  it("the card is still held: not yet; charged: the invoice says what the card paid", async () => {
    const id = await ended(10_000, 12_000, 4_000);
    await notYet(id);
    await cardSweep(db(), sim.clock.now);
    expect((await status(id))["invoiceable"]).toBe(true);
    expect(await payment(id)).toMatchObject({ method: "card", balanceMinor: 4_000, inCarMinor: 0, cardPaidMinor: 6_000, cardOpenMinor: 0, asOf: sim.clock.now.toISOString() });
  });

  it("the bank refuses the charge: the invoice comes after it and says what is not paid", async () => {
    const id = await ended(10_000, 12_000, 0, { hold_expires_at: new Date(sim.clock.now.getTime() - 1_000) });
    // Gone means gone at Stripe too (a hold still good there is taken: leading session 2026-12-23).
    const gone = (await db().selectFrom("trips").select("payment_intent_id").where("trip_id", "=", id).executeTakeFirstOrThrow()).payment_intent_id;
    fake.holds.find((h) => h.id === gone)!.status = "canceled";
    await notYet(id);
    fake.state.declineCharge = true;
    await cardSweep(db(), sim.clock.now);
    expect(await payment(id)).toMatchObject({ cardPaidMinor: 0, cardOpenMinor: 10_000 });
  });

  it("nothing was held (her credit covered the booking), the card job still charges the rest: not yet, then the invoice", async () => {
    const id = await ended(10_000, 0, 7_000);
    await notYet(id);
    await cardSweep(db(), sim.clock.now);
    expect(await payment(id)).toMatchObject({ balanceMinor: 7_000, cardPaidMinor: 3_000, cardOpenMinor: 0 });
  });

  it("the card has nothing to pay (credit paid it all, or it was refunded before the charge): the invoice at once", async () => {
    expect(await payment(await ended(10_000, 0, 10_000))).toMatchObject({ balanceMinor: 10_000, cardPaidMinor: 0, cardOpenMinor: 0 });
    expect((await payment(await ended(10_000, 12_000, 0, { refunded_minor: 10_000 })))["cardPaidMinor"]).toBe(0);
  });

  it("an old ride the card job never charges (it ended before that rule): the invoice as before, no waiting for ever", async () => {
    await deployed(-1);
    expect((await invoice(await ended(10_000, 0, 7_000))).status).toBe(200);
  });
});
