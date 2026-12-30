import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/ids.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Driver, type Json } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankApproved, bankNotApproved } from "./bankReviewHelp.js";

/** contract.json#bankPayouts.waitingSum (v0.18.332): what waits for the switch or for the driver's bank, never the running week. */
const DAY = 86_400_000;
const fake = cardFake();
let sim: Sim;
let driver: Driver;
let boss: Driver;
let n = 0;
const db = () => sim.database.db;
const ago = (ms: number) => new Date(sim.clock.now.getTime() - ms);
const zone = async (on: boolean) => {
  await db().deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
  await db().insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 800 + ++n, document: JSON.stringify({ zoneId: "Z001", bankDetails: { mode: "stripe" }, bankPayouts: { on } }), published_at: sim.clock.now, published_by: null }).execute();
};
const account = async () => (await driver.get("/driver/payout-account")).body;
const held = async () => (await account())["heldBalance"] as Json;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const week = async (amountMinor: number, weeksAgo: number, more: Json = {}) => {
  await db().insertInto("payouts").values({ payout_id: newId("pyt", sim.clock.now.getTime() + ++n), driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: "[]", trip_count: 1, source: "manual", status: "pending", period_start: ago((7 * weeksAgo + 2) * DAY), period_end: ago((7 * weeksAgo - 5) * DAY), created_at: sim.clock.now, ...more } as never).execute();
};

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, env: { BANK_DETAILS_KEYS: randomBytes(32).toString("base64"), BANK_DETAILS_HASH_KEY: randomBytes(32).toString("base64") } });
  setCardStripe(fake.api);
  driver = await sim.driver(0, null);
  boss = await sim.driver(1, null);
  await db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: "acct_held", status: "active", created_at: ago(60 * DAY), updated_at: ago(60 * DAY) }).execute();
});
beforeEach(async () => {
  await db().deleteFrom("driver_bank_reviews").execute();
  await db().deleteFrom("driver_bank_details").execute();
  await db().deleteFrom("earnings_entries").execute();
  await db().deleteFrom("payouts").execute();
  await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "=", driver.id).execute();
  // The running week: in no payout yet.
  await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: driver.id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: 900, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at: sim.clock.now } as never).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});

describe("heldBalance of an active account that is not paused", () => {
  it.each([
    ["not approved", "off", 5000],
    ["not approved", "on", 5000],
    ["approved", "off", 5000],
    ["approved", "on", 0],
  ])("bank %s, bank payouts %s: %i, without the running week", async (bank, payouts, waits) => {
    await week(5000, 1);
    await zone(payouts === "on");
    if (bank === "approved") await bankApproved(db(), driver.id, sim.clock.now);
    // v0.18.343 (driverBankDetails.approvedBank.stripeZone): a typed bank not approved yet keeps the card job waiting.
    else await bankNotApproved(db(), driver.id, sim.clock.now);
    expect(await held()).toEqual(sek(waits));
  });
  it.each([["off"], ["on"]])("bank not approved, bank payouts %s: after what the driver owes from an earlier week, taken once", async (payouts) => {
    await week(-1200, 3);
    await week(1000, 2);
    await week(5000, 1);
    await zone(payouts === "on");
    // v0.18.343 (driverBankDetails.approvedBank.stripeZone): a typed bank not approved yet keeps the card job waiting.
    await bankNotApproved(db(), driver.id, sim.clock.now);
    expect(await held()).toEqual(sek(4800));
  });
  it("bank payouts on: a week that is paid to a company the driver left does not wait for the driver's bank", async () => {
    const fleetId = newId("flt", sim.clock.now.getTime());
    await db().insertInto("fleets").values({ fleet_id: fleetId, name: "Test Taxi AB", owner_driver_id: boss.id, org_number: "000000-0000", address: "Gatan 1", country: "SE", city_id: "stockholm", zone_id: "Z001", status: "approved", created_at: sim.clock.now, updated_at: sim.clock.now } as never).execute();
    await week(3000, 2, { payee_split: true, payee_fleet_id: fleetId });
    await week(5000, 1);
    await zone(true);
    // v0.18.343 (driverBankDetails.approvedBank.stripeZone): a typed bank not approved yet keeps the card job waiting.
    await bankNotApproved(db(), driver.id, sim.clock.now);
    expect(await held()).toEqual(sek(5000));
  });
});

describe("as before", () => {
  it.each([["off"], ["on"]])("payouts paused by an admin, bank payouts %s: the whole waiting sum", async (payouts) => {
    await week(5000, 1);
    await zone(payouts === "on");
    await db().updateTable("drivers").set({ payout_hold_at: sim.clock.now, payout_hold_reason: "check", payout_hold_by: "test" }).where("driver_id", "=", driver.id).execute();
    const view = await account();
    expect(view["payoutPause"]).toEqual({ reason: "admin" });
    expect(view["heldBalance"]).toEqual(sek(5900));
  });
});
