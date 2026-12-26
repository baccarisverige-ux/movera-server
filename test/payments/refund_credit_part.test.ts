import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Payment audit finding 9. Owner 2026-12-15: "A refund of a ride paid with credit goes back to credit." The part of a
 * refund that was paid with Movera credit goes back to her credit at once, with no other choice; real money goes back first.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const walletNow = async () => Number((await sim.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).where("currency", "=", "SEK").executeTakeFirst())?.balance_minor ?? 0);

/** An ended, paid ride: `money` in the car or on the card, `credit` from her Movera credit. */
async function paidRide(method: "cash" | "card", money: number, credit: number): Promise<string> {
  const id = (await rider.book()).tripId;
  const ended = { status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: money + credit, wallet_applied_minor: credit };
  if (method === "cash") {
    await sim.db.updateTable("trips").set({ ...ended, payment_method: "cash", cash_collected_minor: money }).where("trip_id", "=", id).execute();
    return id;
  }
  const pm = `pm_card__${rider.id}`;
  const pi = money > 0 ? (await fake.card.hold({ amountMinor: money, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: id }, idempotencyKey: `t:${id}` })).id : null;
  await sim.db.updateTable("trips").set({ ...ended, payment_method: "card", payment_method_id: pm, ...(pi ? { payment_intent_id: pi, hold_amount_minor: money, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), card_state: "held" } : {}) }).where("trip_id", "=", id).execute();
  await cardSweep(sim.db, sim.clock.now);
  return id;
}
async function refund(id: string, amountMinor: number): Promise<Json> {
  const res = await owner.post(`/admin/trips/${id}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: (await owner.trip(id))["version"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
/** What the rider sees: [amount, where it went, her choices], sorted by where. */
async function seen(id: string) {
  const items = ((await rider.get("/rider/refunds")).body["items"] as Json[]).filter((r) => r["tripId"] === id);
  return items.map((r) => [r["amount"]["amountMinor"], r["destination"], r["choices"] ?? null]).sort((a, b) => String(a).localeCompare(String(b)));
}
const CHOICES = ["wallet", "swish", "bank"];

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
});

describe("9: the part paid with Movera credit goes back as Movera credit", () => {
  it.each(["cash", "card"] as const)("credit paid the whole ride (%s): 100 back = 100 credit at once; Swish or bank is refused, nothing to pay by hand", async (method) => {
    const id = await paidRide(method, 0, 10_000);
    const before = await walletNow();
    const made = await refund(id, 10_000);
    expect(made).toMatchObject({ destination: "wallet", amount: sek(10_000) });
    expect(await walletNow()).toBe(before + 10_000);
    expect(await seen(id)).toEqual([[10_000, "wallet", null]]);
    const swish = await rider.post(`/rider/refunds/${String(made["refundId"])}/destination`, { method: "swish", swish: { phone: "+46701740645" } });
    expect([swish.status, swish.body["reason"]]).toEqual([409, "destination_chosen"]);
    expect(((await owner.get("/admin/refunds/payouts?status=pending")).body["items"] as Json[]).filter((r) => r["tripId"] === id)).toEqual([]);
    expect(await walletNow(), "credited once").toBe(before + 10_000);
  });

  it("60 in the car and 40 credit, all back: 60 is hers to choose, 40 is credit at once", async () => {
    const id = await paidRide("cash", 6_000, 4_000);
    const before = await walletNow();
    await refund(id, 10_000);
    expect(await seen(id)).toEqual([[4_000, "wallet", null], [6_000, null, CHOICES]]);
    expect(await walletNow()).toBe(before + 4_000);
  });

  it("the same ride in three parts (30, 50, 20): real money first, never more than 60 of it", async () => {
    const id = await paidRide("cash", 6_000, 4_000);
    const before = await walletNow();
    await refund(id, 3_000);
    expect(await walletNow()).toBe(before);
    await refund(id, 5_000);
    expect(await walletNow()).toBe(before + 2_000);
    await refund(id, 2_000);
    expect(await walletNow()).toBe(before + 4_000);
    const rows = await seen(id);
    expect(rows.filter((r) => r[1] === null).reduce((s, r) => s + (r[0] as number), 0)).toBe(6_000);
  });

  it("150 on the card and 50 credit, all back: 150 to the card, 50 credit at once", async () => {
    const id = await paidRide("card", 15_000, 5_000);
    const before = await walletNow();
    await refund(id, 20_000);
    expect(await seen(id)).toEqual([[15_000, "card", null], [5_000, "wallet", null]]);
    expect(await walletNow()).toBe(before + 5_000);
  });

  /** A card ride whose credit covered the price at booking; the price rose, and the card job has not taken the card part yet. */
  async function cardPartToCome(owes: number, credit: number): Promise<string> {
    await cardSweep(sim.db, sim.clock.now); // what the tests before left to send
    const id = (await rider.book()).tripId;
    await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", payment_method: "card", payment_method_id: `pm_card__${rider.id}`, fare_minor: owes + credit, wallet_applied_minor: credit }).where("trip_id", "=", id).execute();
    fake.reset();
    return id;
  }
  const deployedAt = (days: number) => sql`UPDATE schema_migrations SET applied_at = ${new Date(sim.clock.now.getTime() + days * 86_400_000)} WHERE name = '0221_no_hold_charge_from.sql'`.execute(sim.db);

  it("credit covered the price at booking and the card part is still to come, all refunded: the card part is cut first, the credit part is credit again, together the refund", async () => {
    await deployedAt(-30);
    const id = await cardPartToCome(2_000, 10_000);
    const before = await walletNow();
    await refund(id, 12_000);
    expect(await seen(id)).toEqual([[10_000, "wallet", null], [2_000, "card", null]]);
    expect(await walletNow()).toBe(before + 10_000);
    await cardSweep(sim.db, sim.clock.now);
    expect([fake.totalPaid(), fake.refunds.length], "the card is never charged").toEqual([0, 0]);
    expect(await sim.db.selectFrom("rider_card_debts").select("debt_id").where("trip_id", "=", id).execute()).toEqual([]);
  });

  it("the same, in two parts: first all of the card part and some credit, then the rest of the credit", async () => {
    await deployedAt(-30);
    const id = await cardPartToCome(2_000, 10_000);
    const before = await walletNow();
    await refund(id, 5_000);
    expect(await walletNow()).toBe(before + 3_000);
    await refund(id, 7_000);
    expect(await walletNow()).toBe(before + 10_000);
    expect((await seen(id)).filter((r) => r[1] === null)).toEqual([]);
  });

  it("the card was never charged and never will be: one row, back on her credit, nothing to choose; an old waiting refund of it: only credit", async () => {
    await deployedAt(+1);
    const id = await cardPartToCome(2_000, 10_000);
    const before = await walletNow();
    await refund(id, 10_000);
    expect(await seen(id)).toEqual([[10_000, "wallet", null]]);
    expect(await walletNow()).toBe(before + 10_000);
    const old = await cardPartToCome(2_000, 10_000);
    await sim.db.insertInto("refunds").values({ refund_id: `rfd_old_${old}`, trip_id: old, rider_id: rider.id, currency: "SEK", amount_minor: 4_000, reason: "old", status: "done", created_by: "adm_test", created_at: sim.clock.now } as never).execute();
    expect(await seen(old)).toEqual([[4_000, null, ["wallet"]]]);
    // The same when the card part was written off (under Stripe's smallest charge): it never came in either.
    await deployedAt(-30);
    const small = await cardPartToCome(200, 10_000);
    await sim.db.updateTable("trips").set({ card_state: "debt" }).where("trip_id", "=", small).execute();
    await sim.db.insertInto("rider_card_debts").values({ debt_id: `cdb_${small}`, rider_id: rider.id, trip_id: small, currency: "SEK", amount_minor: 200, payment_method_id: null, retries: 0, next_retry_at: null, status: "written_off", created_at: sim.clock.now, paid_at: null }).execute();
    await sim.db.insertInto("refunds").values({ refund_id: `rfd_old_${small}`, trip_id: small, rider_id: rider.id, currency: "SEK", amount_minor: 4_000, reason: "old", status: "done", created_by: "adm_test", created_at: sim.clock.now } as never).execute();
    expect(await seen(small)).toEqual([[4_000, null, ["wallet"]]]);
  });

  it("a refund made before this rule and still waiting, on a ride paid only with credit: only credit can be chosen", async () => {
    const waiting = async (id: string) => {
      await sim.db.insertInto("refunds").values({ refund_id: `rfd_old_${id}`, trip_id: id, rider_id: rider.id, currency: "SEK", amount_minor: 4_000, reason: "old", status: "done", created_by: "adm_test", created_at: sim.clock.now } as never).execute();
      return `/rider/refunds/rfd_old_${id}/destination`;
    };
    const swish = { method: "swish", swish: { phone: "+46701740645" } };
    const id = await paidRide("cash", 0, 10_000);
    const path = await waiting(id);
    expect(await seen(id)).toEqual([[4_000, null, ["wallet"]]]);
    const no = await rider.post(path, swish);
    expect([no.status, no.body["reason"]]).toEqual([400, "method_not_available"]);
    const before = await walletNow();
    expect((await rider.post(path, { method: "wallet" })).status).toBe(200);
    expect(await walletNow()).toBe(before + 4_000);
    // A mixed ride's old refund keeps her choice.
    const mixed = await paidRide("cash", 6_000, 4_000);
    const other = await waiting(mixed);
    expect(await seen(mixed)).toEqual([[4_000, null, CHOICES]]);
    expect((await rider.post(other, swish)).status).toBe(200);
  });

  it("stays: a ride with no credit in it: hers to choose (in the car) or back to the card", async () => {
    const cash = await paidRide("cash", 10_000, 0);
    await refund(cash, 4_000);
    expect(await seen(cash)).toEqual([[4_000, null, CHOICES]]);
    const card = await paidRide("card", 10_000, 0);
    await refund(card, 4_000);
    expect(await seen(card)).toEqual([[4_000, "card", null]]);
  });
});

describe("L-REFUND-SAME-METHOD H1: a card debt paid by the wallet goes back to the wallet", () => {
  it("card ride, the card refused (debt 100), the wallet pays the debt, the admin refunds 100: wallet at once, never Swish or bank", async () => {
    await sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("rider_id", "=", rider.id).execute();
    await cardSweep(sim.db, sim.clock.now);
    await sql`UPDATE schema_migrations SET applied_at = ${new Date(sim.clock.now.getTime() - 30 * 86_400_000)} WHERE name = '0221_no_hold_charge_from.sql'`.execute(sim.db);
    const id = (await rider.book()).tripId;
    await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", payment_method: "card", payment_method_id: `pm_card__${rider.id}`, fare_minor: 10_000, wallet_applied_minor: 0 }).where("trip_id", "=", id).execute();
    fake.reset();
    fake.state.declineCharge = true;
    await cardSweep(sim.db, sim.clock.now);
    fake.state.declineCharge = false;
    const debt = await sim.db.selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
    expect([Number(debt.amount_minor), debt.status], "setup: the card was refused, debt 100").toEqual([10_000, "open"]);
    await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, sek(10_000), null, sim.clock.now, "adjustment"));
    const paid = await sim.db.selectFrom("rider_card_debts").select(["status", "paid_by"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
    expect([paid.status, paid.paid_by, await walletNow()], "setup: the wallet paid the debt").toEqual(["paid", "credit", 0]);
    await refund(id, 10_000);
    expect(await seen(id)).toEqual([[10_000, "wallet", null]]);
    expect(await walletNow()).toBe(10_000);
  });

  it("the cap: the wallet paid only 40 of the 100 debt; all refunded: never more than 40 back as credit", async () => {
    await sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("rider_id", "=", rider.id).execute();
    await cardSweep(sim.db, sim.clock.now);
    const id = (await rider.book()).tripId;
    await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", payment_method: "card", payment_method_id: `pm_card__${rider.id}`, fare_minor: 10_000, wallet_applied_minor: 0 }).where("trip_id", "=", id).execute();
    fake.reset();
    fake.state.declineCharge = true;
    await cardSweep(sim.db, sim.clock.now);
    fake.state.declineCharge = false;
    await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, sek(4_000), null, sim.clock.now, "adjustment"));
    const debt = await sim.db.selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
    expect([Number(debt.amount_minor), debt.status, await walletNow()], "setup: 40 paid by the wallet, 60 still owed").toEqual([6_000, "open", 0]);
    await refund(id, 10_000);
    const credit = (await seen(id)).filter((r) => r[1] === "wallet").reduce((sum, r) => sum + (r[0] as number), 0);
    expect(credit).toBe(4_000);
    expect(await walletNow()).toBe(4_000);
  });
});

describe("L-REFUND-SAME-METHOD H4 (contract 0.18.258 RiderRefund.paymentMethod): the card row names the ride's method", () => {
  it.each(["card", "apple_pay"] as const)("a %s ride refunded to the card: paymentMethod is the ride's method; the credit row has none", async (method) => {
    const id = await paidRide("card", 15_000, 5_000);
    if (method !== "card") await sim.db.updateTable("trips").set({ payment_method: method }).where("trip_id", "=", id).execute();
    await refund(id, 20_000);
    const items = ((await rider.get("/rider/refunds")).body["items"] as Json[]).filter((r) => r["tripId"] === id);
    expect(items.map((r) => [r["destination"], r["paymentMethod"] ?? null]).sort()).toEqual([["card", method], ["wallet", null]]);
  });
});
