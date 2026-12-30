import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/ids.js";
import { transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { stripeSignatureHeader } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Owner 2026-12-29 ("we need to fix that", Sweden and France): (A) in a zone with bank payouts on whose drivers give
 * their bank on Stripe's form (mode stripe), the bank Stripe confirmed on the driver's active Connect account counts:
 * the card job pays without a typed bank (which cannot be typed there). A zone whose drivers type their bank is as
 * before. (B) GET /driver/payout-account turning the account active stores its bank as the baseline, so the next event
 * about the same bank starts no 72 h pause. The real bank check is used here (no mock).
 */
const fake = cardFake();
const CONNECT = "whsec_connect_stripe_zone";
let sim: Sim;
let driver: Driver;
const db = () => sim.database.db;
const acct = () => `acct_sz_${driver.id}`;
let n = 0;
const bank = (id: string, fingerprint: string, last4: string, extra: Record<string, unknown> = {}) => ({ id, object: "bank_account", fingerprint, last4, bank_name: "SEB", currency: "sek", default_for_currency: true, status: "new", ...extra });
async function connectEvent(type: string, object: Record<string, unknown>) {
  const raw = JSON.stringify({ id: `evt_sz_${++n}`, type, livemode: false, account: acct(), data: { object } });
  const res = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe-connect", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, CONNECT, sim.clock.now) }, payload: raw });
  return res.statusCode;
}
async function account(status: "pending" | "active") {
  await db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: acct(), status, created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status, account_id: acct() })).execute();
}
async function pendingPayout(amountMinor: number): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const day = new Date(Date.UTC(2026, 9, 1 + (n % 20)));
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: day, period_end: new Date(day.getTime() + 86_400_000), created_at: sim.clock.now } as never).execute();
  return payoutId;
}
const transfersOf = (payoutId: string) => fake.ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId);
const holds = () => db().selectFrom("driver_bank_holds").selectAll().where("driver_id", "=", driver.id).execute();
/** The zone's drivers type their bank (bankDetails.mode typed) or give it on Stripe's form (no mode: stripe); bank payouts stay on. */
const typedZone = (on: boolean) => on
  ? sql`UPDATE config_live SET document = document || '{"bankDetails":{"mode":"typed"}}'::jsonb WHERE doc = 'driver_app_config' AND zone_id = 'Z001'`.execute(db())
  : sql`UPDATE config_live SET document = document - 'bankDetails' WHERE doc = 'driver_app_config' AND zone_id = 'Z001'`.execute(db());

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, env: { STRIPE_CONNECT_WEBHOOK_SECRET: CONNECT } });
  await bankPayoutsOnEverywhere(sim.database.db);
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  for (const t of ["driver_bank_holds", "driver_bank_accounts", "bank_change_settings"] as const) await db().deleteFrom(t).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "=", "pending").execute();
  await db().deleteFrom("driver_payout_accounts").where("driver_id", "=", driver.id).execute();
  await typedZone(false);
});

describe("(A) a Stripe zone pays to the bank Stripe confirmed", () => {
  it("an active Connect account in a stripe zone is paid by the card job, with no typed bank", async () => {
    await account("active");
    const payoutId = await pendingPayout(10_000);
    await transferRun(db(), sim.clock.now);
    expect(transfersOf(payoutId).map((t) => t["amountMinor"])).toEqual([10_000]);
  });

  it("a pending Connect account is not paid", async () => {
    await account("pending");
    const payoutId = await pendingPayout(10_000);
    await transferRun(db(), sim.clock.now);
    expect(transfersOf(payoutId)).toEqual([]);
  });

  it("a zone whose drivers type their bank: as before, the card job sends nothing", async () => {
    await typedZone(true);
    await account("active");
    const payoutId = await pendingPayout(10_000);
    await transferRun(db(), sim.clock.now);
    expect(transfersOf(payoutId)).toEqual([]);
  });
});

describe("(B) the first bank, when the app's read turns the account active", () => {
  it("is stored as the baseline: the same bank's next event starts no pause", async () => {
    await account("pending");
    fake.state.payoutsEnabled = true;
    fake.state.externalAccounts = [bank("ba_first", "fp_first", "4444")];
    const res = await driver.get("/driver/payout-account");
    expect([res.status, res.body["status"]], JSON.stringify(res.body)).toEqual([200, "active"]);
    expect(await connectEvent("account.external_account.updated", bank("ba_first", "fp_first", "4444", { status: "verified" }))).toBe(200);
    expect(await holds()).toEqual([]);
  });
});
