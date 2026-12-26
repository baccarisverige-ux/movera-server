import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/ids.js";
import { transferRun } from "../../src/payments/connect.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * M22: the balance check before a transfer run compares Stripe's balance with what the run would really send (the plans
 * themselves), never with every pending payout in full. M23: a held driver, or a card debt that may not be tried, never
 * keeps the place of one that may.
 */
const fake = cardFake();
let sim: Sim;
let a: Driver;
let b: Driver;
let rider: Rider;
let owner: Admin;
let n = 0;
let balance: Record<string, number> = {};
const H = 3_600_000;
const db = () => sim.database.db;
fake.card.availableBalance = async (currency: string) => balance[currency] ?? 1_000_000_000;

/** A pending payout of week `week` (a higher week is newer); below 0 = what the driver still owes from that week. */
async function payout(d: Driver, amountMinor: number, week: number, currency = "SEK"): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const start = new Date(Date.UTC(2026, 0, 5 + 7 * week, 0, 0, n));
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: d.id, zone_id: "Z001", currency, amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: start, period_end: new Date(start.getTime() + 7 * 24 * H), created_at: sim.clock.now }).execute();
  return payoutId;
}
/** A card ride of the payout; `settled` false = its money is not in Stripe's balance yet, so its share is held out. */
async function ride(d: Driver, payoutId: string, amountMinor: number, settled: boolean): Promise<void> {
  const tripId = await insertTrip(db(), rider.id, { status: "completed", driverId: d.id });
  await db().updateTable("trips").set({ payment_method: "card", card_available_on: new Date(sim.clock.now.getTime() + (settled ? -1 : 48) * H) }).where("trip_id", "=", tripId).execute();
  await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: d.id, trip_id: tripId, kind: "trip", currency: "SEK", amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: payoutId, at: sim.clock.now }).execute();
}
const hold = (d: Driver) => db().updateTable("drivers").set({ payout_hold_at: sim.clock.now, payout_hold_reason: "test" }).where("driver_id", "=", d.id).execute();
const bankPause = (d: Driver) => db().insertInto("driver_bank_holds").values({ driver_id: d.id, since: sim.clock.now, until: new Date(sim.clock.now.getTime() + 72 * H), event_id: `evt_fair_${++n}`, currency: "SEK", new_last4: "1234" } as never).execute();
const free = async () => {
  await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null }).execute();
  await db().deleteFrom("driver_bank_holds").execute();
};
const amounts = () => fake.ops("transfer").map((c) => c["amountMinor"] as number).sort((x, y) => x - y);
const lowAlerts = async () => (await db().selectFrom("card_alerts").select("detail").where("alert_key", "like", "low_balance:%").execute()).map((x) => x.detail);

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  a = await sim.driver(0, PLACES.nearSergels);
  b = await sim.driver(1, PLACES.nearSergels);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en" }).where("rider_id", "=", rider.id).execute();
  // Two drivers without a company, so each is paid on their own account.
  await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null }).where("driver_id", "in", [a.id, b.id]).execute();
  for (const d of [a, b]) await db().insertInto("driver_payout_accounts").values({ driver_id: d.id, account_id: `acct_fair_${d.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await sim.advance(60);
  fake.reset();
  setCardStripe(fake.api);
  balance = {};
  await free();
  for (const t of ["card_job_failures", "card_alerts", "card_transfer_items", "rider_card_debt_tries", "rider_card_debts"] as const) await db().deleteFrom(t).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "in", ["pending", "pending_approval"]).execute();
});

describe("M22: the balance check counts what the run would really send", () => {
  it("a part held out is not counted: 1,000 + 100 go out of a balance of 1,100", async () => {
    await ride(a, await payout(a, 1000, 1), 1000, true);
    const second = await payout(b, 1000, 1);
    await ride(b, second, 100, true);
    await ride(b, second, 900, false);
    balance = { SEK: 1100 };
    expect(await transferRun(db(), sim.clock.now)).toBe(2);
    expect(amounts()).toEqual([100, 1000]);
    expect(await lowAlerts()).toEqual([]);
  });

  it("a balance one below what would be sent: nothing goes out in that currency, and one alert (never a half run)", async () => {
    await ride(a, await payout(a, 1000, 1), 1000, true);
    const second = await payout(b, 1000, 1);
    await ride(b, second, 100, true);
    await ride(b, second, 900, false);
    balance = { SEK: 1099 };
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    expect(amounts()).toEqual([]);
    expect(await lowAlerts()).toEqual(["SEK: available 1099, planned 1100"]);
    // The money is there at the next run: both go, the same amounts.
    balance = { SEK: 1100 };
    expect(await transferRun(db(), sim.clock.now)).toBe(2);
    expect(amounts()).toEqual([100, 1000]);
  });

  it("a held driver and one with a bank change pause are not counted", async () => {
    for (const stop of [hold, bankPause]) {
      fake.reset();
      await free();
      await payout(a, 5000, 1);
      const mine = await payout(b, 1000, 1);
      await stop(a);
      balance = { SEK: 1000 };
      expect(await transferRun(db(), sim.clock.now)).toBe(1);
      expect(fake.ops("transfer").map((c) => (c["metadata"] as Record<string, string>)["payoutId"])).toEqual([mine]);
      await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "=", "pending").execute();
    }
    expect(await lowAlerts()).toEqual([]);
  });

  it("an older debt of 600 is taken off once, not once per payout: 400 + 1,000 go out", async () => {
    await payout(a, -600, 1);
    await payout(a, 1000, 2);
    await payout(a, 1000, 3);
    balance = { SEK: 1399 };
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    expect(await lowAlerts()).toEqual(["SEK: available 1399, planned 1400"]);
    balance = { SEK: 1400 };
    expect(await transferRun(db(), sim.clock.now)).toBe(2);
    expect(amounts()).toEqual([400, 1000]);
  });

  it("a short currency waits and takes no place from another currency", async () => {
    await payout(a, 5000, 1);
    await payout(b, 700, 2, "EUR");
    balance = { SEK: 10, EUR: 700 };
    expect(await transferRun(db(), sim.clock.now, 1)).toBe(1);
    expect(fake.ops("transfer").map((c) => [c["currency"], c["amountMinor"]])).toEqual([["EUR", 700]]);
    expect(await lowAlerts()).toEqual(["SEK: available 10, planned 5000"]);
  });
});

describe("M23: a driver who may not be paid keeps no place in the transfer run", () => {
  it("one held or paused driver with the older payout and one free driver, limit 1: the free one is paid, whoever is held", async () => {
    // Both ways round, so the result never depends on which driver the database happens to give first.
    for (const stop of [hold, bankPause]) {
      for (const [stopped, paid] of [[a, b], [b, a]] as const) {
        fake.reset();
        await free();
        await payout(stopped, 500, 1);
        const mine = await payout(paid, 700, 2);
        await stop(stopped);
        expect(await transferRun(db(), sim.clock.now, 1)).toBe(1);
        expect(fake.ops("transfer").map((c) => (c["metadata"] as Record<string, string>)["payoutId"])).toEqual([mine]);
        await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "=", "pending").execute();
      }
    }
  });

  it("the oldest pending payout goes first", async () => {
    for (const [first, second] of [[a, b], [b, a]] as const) {
      fake.reset();
      await payout(second, 700, 2);
      const old = await payout(first, 500, 1);
      expect(await transferRun(db(), sim.clock.now, 1)).toBe(1);
      expect(fake.ops("transfer").map((c) => (c["metadata"] as Record<string, string>)["payoutId"])).toEqual([old]);
      await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "=", "pending").execute();
    }
  });
});

describe("M23: a card debt that may not be tried keeps no place in the daily tries", () => {
  /** A card debt made `ageH` hours ago; `used` = tries already used (8 = none left; such an open debt is never tried again). */
  async function debt(ageH: number, used = 0): Promise<string> {
    const tripId = await insertTrip(db(), rider.id, { status: "completed" });
    await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", card_state: "debt" }).where("trip_id", "=", tripId).execute();
    const id = `cdb_fair_${++n}`;
    await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: `pm_card__${rider.id}`, retries: used, next_retry_at: null, status: "open", created_at: new Date(sim.clock.now.getTime() - ageH * H), paid_at: null, paid_by: null }).execute();
    return id;
  }
  const tried = () => fake.ops("charge").map((c) => (c["metadata"] as Record<string, string>)["debtId"]);
  const at = (h: number) => new Date(sim.clock.now.getTime() + h * H);
  beforeEach(async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
    Object.assign(fake.state, { declineCharge: true, chargeDeclineCode: "insufficient_funds" });
  });

  it("two older debts that may not be tried and one that may, limit 2: one try", async () => {
    const stuck = [await debt(100, 8), await debt(90, 8)];
    const good = await debt(30);
    await cardSweep(db(), at(0), 2);
    expect(tried()).toEqual([good]);
    // Nothing was written on the two others: their last try is what it was (none).
    const rows = await db().selectFrom("rider_card_debts").select(["debt_id", "last_try_at", "status"]).where("debt_id", "in", stuck).execute();
    expect(rows.map((r) => [r.last_try_at, r.status])).toEqual([[null, "open"], [null, "open"]]);
  });

  it("no debt is tried more often or sooner than its rule: once a day each, and at most `limit` a run", async () => {
    for (let i = 0; i < 3; i++) await debt(100 + i, 8);
    const good = [await debt(60), await debt(50), await debt(40)];
    const early = await debt(20);
    await cardSweep(db(), at(0), 2);
    expect(tried()).toEqual([good[0], good[1]]);
    await cardSweep(db(), at(0.1), 2);
    expect(tried()).toEqual(good);
    for (const h of [0.2, 1, 3.9]) await cardSweep(db(), at(h), 2);
    expect(tried()).toEqual(good);
    // 24 h after it was made, not sooner.
    await cardSweep(db(), at(4), 2);
    expect(tried()).toEqual([...good, early]);
    for (const h of [10, 23.9]) await cardSweep(db(), at(h), 2);
    expect(tried()).toEqual([...good, early]);
    await cardSweep(db(), at(24.2), 50);
    expect(tried().slice(4)).toEqual(good);
  });

  it("more than a page of old debts of the very same moment that may not be tried: the run ends and the one behind them is tried", async () => {
    const first = await debt(100, 8);
    // Rows only for the list's length: their rides are not made (one connection, foreign keys not checked).
    await db().transaction().execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx);
      await sql`INSERT INTO rider_card_debts (debt_id, rider_id, trip_id, currency, amount_minor, payment_method_id, retries, status, created_at)
        SELECT debt_id || '_' || i, rider_id, trip_id || '_' || i, currency, amount_minor, payment_method_id, retries, status, created_at + interval '0.4 milliseconds'
        FROM rider_card_debts, generate_series(1, 450) i WHERE debt_id = ${first}`.execute(trx);
    });
    const good = await debt(30);
    await cardSweep(db(), at(0), 2);
    expect(tried()).toEqual([good]);
  });

  it("Stripe does not answer: still at most `limit` charges a run", async () => {
    for (let i = 0; i < 5; i++) await debt(60 - i);
    fake.state.chargeOutages = 100;
    await cardSweep(db(), at(0), 2);
    expect(tried()).toHaveLength(2);
  });
});
