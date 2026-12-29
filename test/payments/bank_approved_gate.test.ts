import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/ids.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { releaseHeldShares, transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankNotApproved } from "../bank/bankReviewHelp.js";

/**
 * Money leaves to a driver only while his bank is approved (src/drivers/bankApproved.ts). Here nobody's bank is (the driver
 * typed one that nobody approved: v0.18.343 driverBankDetails.approvedBank.stripeZone pays an active Connect account
 * without any typed bank, stripe_zone_bank.test.ts): the payout
 * waits as it is, also a company's (its owner's bank counts). A payout of 0 or less and a transfer Stripe has already made are
 * not stopped. With an approved bank: bank_approved_doors.test.ts. All against a fake Stripe.
 */
const fake = cardFake();
const atStripe = new Map<string, string>();
fake.card.findTransferByGroup = async (group: string) => (atStripe.has(group) ? { id: atStripe.get(group)! } : null);
let sim: Sim;
let driver: Driver;
let rider: Rider;
let owner: Admin;
let fleetId: string;
let n = 0;
const db = () => sim.database.db;

async function payout(amountMinor: number, more: Record<string, unknown> = {}): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: new Date(Date.UTC(2026, 0, 5, 0, 0, n)), period_end: new Date(Date.UTC(2026, 0, 12, 0, 0, n)), created_at: sim.clock.now, ...more }).execute();
  return payoutId;
}
const row = (id: string) => db().selectFrom("payouts").selectAll().where("payout_id", "=", id).executeTakeFirstOrThrow();
const paidRows = async (id: string) => (await db().selectFrom("admin_audit").select("action").where("action", "=", "payout.paid").where("target_id", "=", id).execute()).length;
const notices = async () => (await db().selectFrom("notifications").select("kind").where("subject_id", "=", driver.id).where("kind", "=", "payout_sent").execute()).length;
const claims = async (ref: string) => (await db().selectFrom("card_ops").select("op_key").where("ref_id", "=", ref).execute()).length;

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(db());
  driver = await sim.driver(0, PLACES.nearSergels);
  rider = await sim.rider(0);
  owner = await sim.owner();
  fleetId = (await db().selectFrom("fleets").select("fleet_id").limit(1).executeTakeFirstOrThrow()).fleet_id;
  await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null, zone_ids: ["Z001"] }).where("driver_id", "=", driver.id).execute();
  // v0.18.343 (driverBankDetails.approvedBank.stripeZone): the driver and the company's owner each typed a bank nobody approved.
  await bankNotApproved(db(), driver.id, sim.clock.now);
  const boss = (await db().selectFrom("fleets").select("owner_driver_id").where("fleet_id", "=", fleetId).executeTakeFirstOrThrow()).owner_driver_id;
  if (boss) await bankNotApproved(db(), boss, sim.clock.now);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await sim.advance(60);
  fake.reset();
  atStripe.clear();
  setCardStripe(fake.api);
  for (const t of ["card_job_failures", "card_alerts", "card_transfer_items", "driver_payout_accounts"] as const) await db().deleteFrom(t).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "=", "pending").execute();
});
const account = () => db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: `acct_gate_${driver.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();

describe("Mark as paid", () => {
  it("money to a driver whose bank is not approved: refused, nothing is written, he is told nothing", async () => {
    const id = await payout(5000);
    const [before, told] = [await row(id), await notices()];
    for (const body of [{}, { note: "By bank", reason: "Paid by bank transfer", confirmBankHold: true }]) {
      const res = await owner.post(`/admin/payouts/${id}/paid`, body);
      expect([res.status, res.body["code"], res.body["reason"]]).toEqual([409, "conflict", "bank_not_approved"]);
    }
    expect(await row(id)).toEqual(before);
    expect([await paidRows(id), await notices()]).toEqual([0, told]);
  });
  it("a payout of 0 is closed as before", async () => {
    const id = await payout(0);
    expect((await owner.post(`/admin/payouts/${id}/paid`, {})).status).toBe(200);
    expect((await row(id)).status).toBe("paid");
  });
  it("a payout below 0 is refused as payout_below_zero, whatever the bank (v0.18.343 payoutSummary.markPaidBelowZero)", async () => {
    const id = await payout(-5000);
    const res = await owner.post(`/admin/payouts/${id}/paid`, {});
    expect([res.status, res.body["reason"]]).toEqual([409, "payout_below_zero"]);
    expect((await row(id)).status).toBe("pending");
  });
  it("a company's payout: refused, too, while the bank of the company's owner is not approved", async () => {
    const id = await payout(7000, { source: "weekly", payee_fleet_id: fleetId, payee_split: true });
    const before = await row(id);
    const res = await owner.post(`/admin/payouts/${id}/paid`, { reason: "Paid the company by bank transfer" });
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "bank_not_approved"]);
    expect([await row(id), await paidRows(id)]).toEqual([before, 0]);
  });
});

describe("the card job", () => {
  it("no claim and no transfer: the payout stays as it is, with no alert", async () => {
    await account();
    const id = await payout(5000);
    const before = await row(id);
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    await cardJobRun(db(), sim.clock.now);
    expect(fake.ops("transfer")).toEqual([]);
    expect(await row(id)).toEqual(before);
    expect(await claims(id)).toBe(0);
    expect(await db().selectFrom("card_alerts").select("alert_key").where("solved_at", "is", null).execute()).toEqual([]);
  });
  it("a held share waits too", async () => {
    await account();
    const id = await payout(2000, { status: "paid", paid_at: sim.clock.now, paid_by: "stripe_connect" });
    const tripId = await insertTrip(db(), rider.id, { status: "completed", driverId: driver.id });
    await db().insertInto("card_transfer_items").values({ payout_id: id, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 700, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    expect(await releaseHeldShares(db(), fake.card, sim.clock.now)).toBe(0);
    expect(fake.ops("transfer")).toEqual([]);
    expect(await db().selectFrom("card_transfer_items").select("outcome").where("payout_id", "=", id).execute()).toEqual([{ outcome: null }]);
  });
  it("a transfer Stripe has already made is recorded once, not sent again; one it does not have is not sent", async () => {
    await account();
    const [made, lost] = [await payout(5000), await payout(6000)];
    for (const id of [made, lost]) {
      const plan = { payoutId: id, driverId: driver.id, zoneId: "Z001", currency: "SEK", accountId: `acct_gate_${driver.id}`, gross: 5000, netted: 0, amount: 5000, items: [] };
      await db().insertInto("card_ops").values({ op_key: `card_payout:${id}`, kind: "transfer", ref_id: id, status: "pending", stripe_id: null, result: null, payload: JSON.stringify(plan), created_at: sim.clock.now, done_at: null }).execute();
    }
    atStripe.set(`card_payout:${made}`, "tr_made_before");
    await transferRun(db(), sim.clock.now);
    expect(fake.ops("transfer")).toEqual([]);
    expect([(await row(made)).status, (await row(lost)).status]).toEqual(["paid", "pending"]);
    expect(await db().selectFrom("card_transfers").select("transfer_id").where("payout_id", "=", made).execute()).toEqual([{ transfer_id: "tr_made_before" }]);
  });
});
