import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { payoutPreview } from "../../src/admin/moneyApprovals.js";
import { closePeriods } from "../../src/admin/payouts.js";
import { newId } from "../../src/ids.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { releaseHeldShares, transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * Company money plan, step 1 (the safe stop; owner 2026-10-29 "We just send payout to owner fleet"): no card transfer, no
 * held share and no "Mark as paid" goes to a driver of a company who is not its owner. The payout waits (nothing is
 * lost) with one admin alert that says why, and goes on when they become the owner. The owner of a company, a one-person
 * company and a driver without a company are paid as before, and so is a payout whose period ended before they joined.
 */
const REASON = "payout_goes_to_company";
const fake = cardFake();
/** What "Stripe" holds per transfer group, and a transfer that is made while its answer is lost. */
const atStripe = new Map<string, string>();
const lookups: string[] = [];
let loseAnswers = 0;
const make = fake.card.transfer.bind(fake.card);
fake.card.transfer = async (i) => {
  const made = await make(i);
  if (i.transferGroup) atStripe.set(i.transferGroup, made.id);
  if (loseAnswers > 0) {
    loseAnswers--;
    throw new Error("answer lost");
  }
  return made;
};
fake.card.findTransferByGroup = async (group) => {
  lookups.push(group);
  const id = atStripe.get(group);
  return id ? { id } : null;
};

let sim: Sim;
let boss: Driver;
let member: Driver;
let admin: Admin;
let fleetId: string;
let n = 0;
const db = () => sim.database.db;
const MIN = 60_000;
const later = (ms: number) => new Date(sim.clock.now.getTime() + ms);
const account = (d: Driver, status: "pending" | "active" = "active") =>
  db().insertInto("driver_payout_accounts").values({ driver_id: d.id, account_id: `acct_cs_${d.id}`, status, created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status })).execute();
async function pendingPayout(d: Driver, amountMinor = 5000, currency = "SEK", on?: Date): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const day = on ?? new Date(Date.UTC(2026, 0, 1 + n));
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: d.id, zone_id: "Z001", currency, amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: day, period_end: new Date(day.getTime() + 86_400_000), created_at: sim.clock.now }).execute();
  return payoutId;
}
const sent = (payoutId: string) => fake.ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId);
const payout = (payoutId: string) => db().selectFrom("payouts").select(["status", "paid_by"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
const alerts = (d: Driver = member) => db().selectFrom("card_alerts").select(["alert_key", "title", "detail", "solved_at", "solved_by"]).where("driver_id", "=", d.id).where("alert_key", "like", "company_payout_stop:%").execute();
/** Joined before every payout of these tests, unless a test says when. */
const LONG_AGO = new Date("2025-06-01T00:00:00Z");
const inCompany = (d: Driver, id: string | null, joined: Date | null = LONG_AGO) => db().updateTable("drivers").set({ fleet_id: id, fleet_linked_at: id === null ? null : joined }).where("driver_id", "=", d.id).execute();
const companyOwner = (d: Driver) => db().updateTable("fleets").set({ owner_driver_id: d.id }).where("fleet_id", "=", fleetId).execute();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  boss = await sim.driver(0, PLACES.nearSergels);
  member = await sim.driver(1, PLACES.nearSergels);
  admin = await sim.owner();
  fleetId = (await db().selectFrom("fleets").select("fleet_id").where("owner_driver_id", "=", boss.id).executeTakeFirstOrThrow()).fleet_id;
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  // The leavings are read from the audit, which is append only, and every test starts at the same clock: forget the old ones.
  await db().transaction().execute(async (trx) => {
    await sql`SET LOCAL session_replication_role = replica`.execute(trx);
    await trx.deleteFrom("admin_audit").where("action", "=", "payout.hold").where("target_id", "=", member.id).execute();
  });
  fake.reset();
  setCardStripe(fake.api);
  atStripe.clear();
  lookups.length = 0;
  loseAnswers = 0;
  for (const t of ["card_job_failures", "driver_bank_holds", "card_alerts", "card_transfer_items", "driver_payout_accounts"] as const) await db().deleteFrom(t).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "in", ["pending", "pending_approval"]).execute();
  // One weekly payout per week: the ones earlier tests made at this clock must not stand in the way.
  await db().updateTable("payouts").set({ source: "manual" }).where("driver_id", "=", member.id).where("source", "=", "weekly").execute();
  await companyOwner(boss);
  for (const d of [boss, member]) await inCompany(d, fleetId);
  await db().deleteFrom("fleets").where("owner_driver_id", "=", member.id).execute();
  await db().updateTable("earnings_entries").set({ payout_id: null, at: new Date(0), amount_minor: 0, cash_minor: 0 }).where("driver_id", "=", member.id).where("payout_id", "is", null).execute();
  await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "in", [boss.id, member.id]).execute();
  await db().updateTable("drivers").set({ account_type: "driver", account_status: "active" }).where("driver_id", "=", member.id).execute();
});

describe("the weekly job", () => {
  it("a member's payout is made, never transferred, and waits with ONE alert that says why; the next runs add nothing", async () => {
    await account(member);
    await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: member.id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: 7000, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at: later(-15 * 86_400_000) }).execute();
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const rows = await db().selectFrom("payouts").select(["payout_id", "amount_minor"]).where("driver_id", "=", member.id).where("status", "=", "pending").execute();
    expect(rows.map((r) => Number(r.amount_minor))).toEqual([7000]);
    for (const at of [0, 1, 2]) await cardJobRun(db(), later(at * MIN));
    expect(fake.ops("transfer")).toEqual([]);
    expect(await payout(rows[0]!.payout_id)).toEqual({ status: "pending", paid_by: null });
    const open = await alerts();
    expect(open).toHaveLength(1);
    expect(open[0]!.solved_at).toBeNull();
    expect(`${open[0]!.title} ${open[0]!.detail}`).toMatch(/company/i);
  });

  it("the owner of the company, a one-person company and a driver without a company are paid as before, no alert", async () => {
    await account(boss);
    const a = await pendingPayout(boss);
    await transferRun(db(), sim.clock.now);
    expect(await payout(a)).toEqual({ status: "paid", paid_by: "stripe_connect" });
    // One-person company: the owner is its only driver. The other one drives without a company.
    await inCompany(member, null);
    await account(member);
    const [b, c] = [await pendingPayout(boss), await pendingPayout(member)];
    await transferRun(db(), later(MIN));
    expect([await payout(b), await payout(c)].map((p) => p.paid_by)).toEqual(["stripe_connect", "stripe_connect"]);
    expect([...(await alerts(boss)), ...(await alerts())]).toEqual([]);
  });

  it("a member's waiting money is not counted in the planned sum and takes no place in the run", async () => {
    await account(boss);
    await account(member);
    const waiting = await pendingPayout(member, 900_000_000_000);
    const paid = await pendingPayout(boss, 1000);
    const balance = fake.card.availableBalance;
    fake.card.availableBalance = async () => 1000;
    try {
      await transferRun(db(), sim.clock.now, 1);
    } finally {
      fake.card.availableBalance = balance;
    }
    expect([(await payout(paid)).status, (await payout(waiting)).status]).toEqual(["paid", "pending"]);
    expect(await db().selectFrom("card_alerts").select("alert_key").where("alert_key", "like", "low_balance:%").execute()).toEqual([]);
  });

  it("a member without a Stripe account: the waiting payout has the alert too", async () => {
    await pendingPayout(member);
    await transferRun(db(), sim.clock.now);
    expect(await alerts()).toHaveLength(1);
  });

  it("a member who becomes the owner: the waiting payout goes on, once, and the alert closes", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await transferRun(db(), sim.clock.now);
    expect((await payout(payoutId)).status).toBe("pending");
    await companyOwner(member);
    await transferRun(db(), later(MIN));
    await transferRun(db(), later(2 * MIN));
    expect(await payout(payoutId)).toEqual({ status: "paid", paid_by: "stripe_connect" });
    expect(sent(payoutId)).toHaveLength(1);
    expect((await alerts())[0]!.solved_at).not.toBeNull();
  });

  it("an alert the admin closed stays closed while the stop lasts; back in the company after a break it opens again", async () => {
    await pendingPayout(member);
    await transferRun(db(), sim.clock.now);
    const key = (await alerts())[0]!.alert_key;
    expect((await admin.post(`/admin/payments/card-alerts/${key}/close`, {})).status).toBe(200);
    await transferRun(db(), later(MIN));
    expect((await alerts())[0]!.solved_by).not.toBeNull();
    await db().updateTable("card_alerts").set({ solved_at: null, solved_by: null }).where("alert_key", "=", key).execute();
    await inCompany(member, null);
    await transferRun(db(), later(2 * MIN));
    expect((await alerts())[0]!.solved_at).not.toBeNull();
    await inCompany(member, fleetId);
    await transferRun(db(), later(3 * MIN));
    expect(await alerts()).toMatchObject([{ solved_at: null, solved_by: null }]);
  });
});

describe("the manual admin payout", () => {
  it("Mark as paid for a member is refused (409), also with a reason and confirmBankHold; nothing changes", async () => {
    const payoutId = await pendingPayout(member);
    for (const body of [{}, { reason: "Paid by bank", confirmBankHold: true }]) {
      const res = await admin.post(`/admin/payouts/${payoutId}/paid`, body);
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, REASON]);
    }
    expect(await payout(payoutId)).toEqual({ status: "pending", paid_by: null });
    await inCompany(member, null);
    expect((await admin.post(`/admin/payouts/${payoutId}/paid`, {})).status).toBe(200);
  });

  it("a member's payout of 0 (cash rides) sends nothing to the driver and is closed as before; below 0 only Driver paid Movera closes it", async () => {
    expect((await admin.post(`/admin/payouts/${await pendingPayout(member, 0)}/paid`, {})).status).toBe(200);
    // v0.18.343 (payoutSummary.markPaidBelowZero).
    const below = await admin.post(`/admin/payouts/${await pendingPayout(member, -3000)}/paid`, {});
    expect([below.status, below.body["reason"]]).toEqual([409, "payout_below_zero"]);
  });

  it("the company's owner is marked paid as before", async () => {
    const payoutId = await pendingPayout(boss);
    expect((await admin.post(`/admin/payouts/${payoutId}/paid`, {})).status).toBe(200);
  });

  it("Create payout by hand for a member makes the payout, and it waits", async () => {
    await account(member);
    await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: member.id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: 800, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at: later(-60 * MIN) }).execute();
    const made = await admin.post("/admin/payouts", { driverId: member.id, from: later(-120 * MIN).toISOString(), to: sim.clock.now.toISOString() });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    await transferRun(db(), sim.clock.now);
    expect((await payout(made.body["payoutId"])).status).toBe("pending");
    expect(fake.ops("transfer")).toEqual([]);
  });
});

describe("the retry", () => {
  it("a transfer Stripe refused before they joined is not tried again and not closed by hand; it goes on after they leave", async () => {
    await account(member);
    await inCompany(member, null);
    const payoutId = await pendingPayout(member);
    fake.state.transferRefusals = 1;
    await transferRun(db(), sim.clock.now);
    expect(sent(payoutId)).toHaveLength(1);
    await inCompany(member, fleetId);
    await transferRun(db(), later(10 * MIN));
    await transferRun(db(), later(20 * MIN));
    expect(sent(payoutId)).toHaveLength(1);
    const byHand = await admin.post(`/admin/payouts/${payoutId}/paid`, { reason: "Paid by bank transfer" });
    expect([byHand.status, byHand.body["reason"]]).toEqual([409, REASON]);
    await inCompany(member, null);
    await transferRun(db(), later(30 * MIN));
    expect((await payout(payoutId)).status).toBe("paid");
    expect(sent(payoutId).map((c) => c["idempotencyKey"])).toEqual([`card_payout:${payoutId}`, `card_payout:${payoutId}:r1`]);
  });

  it("a held share is not released to a member, it waits with the alert; it goes on after they leave", async () => {
    await account(member);
    const tripId = (await db().selectFrom("trips").select("trip_id").limit(1).executeTakeFirst())?.trip_id ?? (await (await sim.rider(0)).book()).tripId;
    await db().updateTable("trips").set({ card_available_on: null }).where("trip_id", "=", tripId).execute();
    const payoutId = await pendingPayout(member, 2400);
    await db().updateTable("payouts").set({ status: "paid" }).where("payout_id", "=", payoutId).execute();
    await db().insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: member.id, currency: "SEK", amount_minor: 2400, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    await cardJobRun(db(), sim.clock.now);
    expect(fake.ops("transfer")).toEqual([]);
    expect(await alerts()).toHaveLength(1);
    // Already on its way: Stripe made the release, the answer was lost, then they joined. It is recorded, not sent again.
    await inCompany(member, null);
    loseAnswers = 1;
    expect(await releaseHeldShares(db(), fake.card, later(MIN))).toBe(0);
    await inCompany(member, fleetId);
    expect(await releaseHeldShares(db(), fake.card, later(10 * MIN))).toBe(1);
    expect(sent(payoutId)).toHaveLength(1);
    expect(await db().selectFrom("card_transfer_items").select(["outcome", "release_transfer_id"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow()).toEqual({ outcome: "released", release_transfer_id: atStripe.get(`card_hold_release:${payoutId}:${tripId}`) });
  });
});

describe("a transfer already on its way", () => {
  it("Stripe made it, the answer was lost, then they joined: found at Stripe and recorded once, never sent again", async () => {
    await account(member);
    await inCompany(member, null);
    const payoutId = await pendingPayout(member);
    loseAnswers = 1;
    await transferRun(db(), sim.clock.now);
    expect((await payout(payoutId)).status).toBe("pending");
    await inCompany(member, fleetId);
    await transferRun(db(), later(10 * MIN));
    await transferRun(db(), later(20 * MIN));
    expect(await payout(payoutId)).toEqual({ status: "paid", paid_by: "stripe_connect" });
    expect(sent(payoutId)).toHaveLength(1);
    expect(await db().selectFrom("card_transfers").select("transfer_id").where("payout_id", "=", payoutId).execute()).toEqual([{ transfer_id: atStripe.get(`card_payout:${payoutId}`) }]);
  });

  it("claimed but never made at Stripe: it waits, Stripe is asked once, and it is sent once after they leave", async () => {
    await account(member);
    await inCompany(member, null);
    const payoutId = await pendingPayout(member);
    fake.state.transferOutages = 1;
    await transferRun(db(), sim.clock.now);
    await inCompany(member, fleetId);
    lookups.length = 0;
    for (const m of [10, 20, 30]) await transferRun(db(), later(m * MIN));
    expect(lookups).toEqual([`card_payout:${payoutId}`]);
    expect((await payout(payoutId)).status).toBe("pending");
    expect(await alerts()).toHaveLength(1);
    // Free again and sent with a lost answer, then back in the company: Stripe is asked again, so nothing is lost.
    await inCompany(member, null);
    loseAnswers = 1;
    await transferRun(db(), later(40 * MIN));
    await inCompany(member, fleetId);
    await transferRun(db(), later(60 * MIN));
    expect((await payout(payoutId)).status).toBe("paid");
    expect(atStripe.size).toBe(1);
  });

  it("a send that may still run (its lease is live) is left alone: no lookup, no record, no loss", async () => {
    await account(member);
    await inCompany(member, null);
    const payoutId = await pendingPayout(member);
    fake.state.transferOutages = 1;
    await transferRun(db(), sim.clock.now);
    await inCompany(member, fleetId);
    await db().updateTable("card_ops").set({ lease_until: later(15 * MIN) }).where("op_key", "=", `card_payout:${payoutId}`).execute();
    await transferRun(db(), later(10 * MIN));
    expect(lookups).toEqual([]);
    atStripe.set(`card_payout:${payoutId}`, "tr_late");
    await transferRun(db(), later(16 * MIN));
    expect(await payout(payoutId)).toEqual({ status: "paid", paid_by: "stripe_connect" });
  });
});

describe("money earned in the company, when the driver leaves (owner 2026-10-29: it is the company's)", () => {
  const hold = () => db().selectFrom("drivers").select(["fleet_id", "payout_hold_at", "payout_hold_reason", "payout_hold_by"]).where("driver_id", "=", member.id).executeTakeFirstOrThrow();
  const release = () => admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: false, reason: "The company agreed" });
  const earned = (amountMinor: number) => db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: member.id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at: later(-MIN) }).execute();
  const leave = async () => {
    const res = await member.post("/driver/fleet/leave", {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  it("leaves with a payout waiting: nothing is sent, the hold is set, the alert stays open; an admin releases it: the company's payout still waits (L-COMPANY-RELEASE-ALL)", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await transferRun(db(), sim.clock.now);
    await leave();
    expect(await hold()).toMatchObject({ fleet_id: null, payout_hold_reason: expect.stringMatching(/^left company .+ with money earned there$/), payout_hold_by: "system" });
    for (const m of [1, 2]) await cardJobRun(db(), later(m * MIN));
    expect(fake.ops("transfer")).toEqual([]);
    const open = await alerts();
    expect(open).toHaveLength(1);
    expect([open[0]!.solved_at, open[0]!.detail]).toEqual([null, expect.stringMatching(/left the company/)]);
    expect((await release()).status).toBe(200);
    for (const m of [3, 4]) await transferRun(db(), later(m * MIN));
    // Before L-COMPANY-RELEASE-ALL the release sent it to the driver; it is the company's money and keeps waiting.
    expect(await payout(payoutId)).toEqual({ status: "pending", paid_by: null });
    expect(sent(payoutId)).toEqual([]);
    // Supervisor NO on #482 (1): the alert stays open while the company's money waits, also after the release.
    for (const m of [5, 6]) await cardJobRun(db(), later(m * MIN));
    expect((await alerts())[0]!.solved_at).toBeNull();
  });

  it("L-COMPANY-RELEASE-ALL: after the leaving, a release sends only the driver's own money; the company's share stays waiting", async () => {
    await account(member);
    const company = await pendingPayout(member, 5000);
    const own = await pendingPayout(member, 3000, "SEK", new Date("2025-01-10T00:00:00Z")); // before the joining (LONG_AGO)
    await leave();
    expect((await release()).status).toBe(200);
    for (const m of [3, 4]) await transferRun(db(), later(m * MIN));
    expect(sent(own)).toHaveLength(1);
    expect(sent(company)).toEqual([]);
    expect((await payout(company)).status).toBe("pending");
    // Mark as paid for the company's share stays refused to the driver.
    const byHand = await admin.post(`/admin/payouts/${company}/paid`, {});
    expect(byHand.status).toBeGreaterThanOrEqual(400);
  });

  it("L-COMPANY-RELEASE-ALL: the joining time is not known: every payout before the leaving stays the company's after the release", async () => {
    await account(member);
    await inCompany(member, fleetId, null);
    const early = await pendingPayout(member, 3000, "SEK", new Date("2024-03-01T00:00:00Z"));
    await leave();
    expect((await release()).status).toBe(200);
    for (const m of [3, 4]) await transferRun(db(), later(m * MIN));
    expect(sent(early)).toEqual([]);
    expect((await payout(early)).status).toBe("pending");
  });

  it.each([["active"], ["none"]] as const)("supervisor NO on #482 (2), bank %s: after the release, Mark as paid for the company works: reason required, the company in the audit, no notice; then the alert closes", async (bank) => {
    if (bank === "active") await account(member);
    const payoutId = await pendingPayout(member);
    await leave();
    expect((await release()).status).toBe(200);
    const bare = await admin.post(`/admin/payouts/${payoutId}/paid`, {});
    expect([bare.status, bare.body["reason"], bare.body["details"]], JSON.stringify(bare.body)).toEqual([400, "reason_required", ["company"]]);
    const res = await admin.post(`/admin/payouts/${payoutId}/paid`, { reason: "Paid the company by bank transfer" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const line = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.paid").where("target_id", "=", payoutId).executeTakeFirstOrThrow();
    expect(line.detail).toMatchObject({ fleetId, reason: "Paid the company by bank transfer" });
    const told = await db().selectFrom("notifications").select("data").where("subject_id", "=", member.id).where("kind", "=", "payout_sent").execute();
    expect(told.filter((r) => JSON.stringify(r.data).includes(payoutId))).toEqual([]);
    for (const m of [1, 2]) await cardJobRun(db(), later(m * MIN));
    expect((await alerts())[0]!.solved_at, "nothing of the company waits any more").not.toBeNull();
  });

  it("supervisor NO on #482: the joining time unknown: after the release the money is still the company's and Mark as paid names it", async () => {
    await inCompany(member, fleetId, null);
    const payoutId = await pendingPayout(member, 3000, "SEK", new Date("2024-03-01T00:00:00Z"));
    await leave();
    expect((await release()).status).toBe(200);
    const res = await admin.post(`/admin/payouts/${payoutId}/paid`, { reason: "Paid the company by bank transfer" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const line = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.paid").where("target_id", "=", payoutId).executeTakeFirstOrThrow();
    expect(line.detail).toMatchObject({ fleetId });
  });

  it.each([
    ["the owner removes the driver", async () => (await boss.post(`/driver/fleet/drivers/${member.id}/remove`, {})).status],
    ["an admin removes the driver", async () => (await admin.post(`/admin/fleets/${fleetId}/drivers/${member.id}/remove`, {})).status],
  ])("%s: the same hold", async (_name, remove) => {
    await pendingPayout(member);
    expect(await remove()).toBeLessThan(300);
    expect((await hold()).payout_hold_at).not.toBeNull();
    expect(await alerts()).toMatchObject([{ solved_at: null }]);
  });

  it("starts a company of their own: the money of the old company does not follow", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    const version = (await member.get("/driver/profile")).body["version"];
    const res = await member.post("/driver/fleet/start-company", { expectedVersion: version, company: { name: "Own Taxi AB", orgNumber: "556036-0793", address: "Road 3" } });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    await transferRun(db(), sim.clock.now);
    expect((await payout(payoutId)).status).toBe("pending");
    expect((await hold()).payout_hold_at).not.toBeNull();
  });

  it("this week's money, not in a payout yet, is held too: no payout is made for the driver after they left", async () => {
    await account(member);
    await earned(6000);
    await leave();
    expect((await hold()).payout_hold_at).not.toBeNull();
    await db().transaction().execute((trx) => closePeriods(trx, later(10 * 24 * 60 * MIN)));
    expect(await db().selectFrom("payouts").select("payout_id").where("driver_id", "=", member.id).where("status", "=", "pending").execute()).toEqual([]);
  });

  it("a held ride share is held too", async () => {
    const tripId = (await db().selectFrom("trips").select("trip_id").limit(1).executeTakeFirst())?.trip_id ?? (await (await sim.rider(0)).book()).tripId;
    const payoutId = await pendingPayout(member, 2400);
    await db().updateTable("payouts").set({ status: "paid" }).where("payout_id", "=", payoutId).execute();
    await db().insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: member.id, currency: "SEK", amount_minor: 2400, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    await leave();
    expect((await hold()).payout_hold_at).not.toBeNull();
  });

  it("nothing waits, or they owe Movera: no hold and no alert", async () => {
    await pendingPayout(member, -3000);
    await earned(-500);
    await leave();
    expect((await hold()).payout_hold_at).toBeNull();
    expect(await alerts()).toEqual([]);
  });

  it("an admin's own hold keeps its reason, who and when; the company's is added after it", async () => {
    await pendingPayout(member);
    expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: true, reason: "Licence under review" })).status).toBe(200);
    const before = await hold();
    await leave();
    const after = await hold();
    expect(after).toMatchObject({ payout_hold_at: before.payout_hold_at, payout_hold_by: before.payout_hold_by });
    expect(after.payout_hold_reason).toMatch(/^Licence under review · left company .+ with money earned there$/);
    expect(await alerts()).toMatchObject([{ solved_at: null }]);
  });

  it("L-PAUSE-REASON-LONG: an admin's reason so long that both pass 300 characters: the admin's text is cut, the company's reason stays whole", async () => {
    await pendingPayout(member);
    const own = "Licence under review " + "x".repeat(270);
    const set = await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: true, reason: own });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    await leave();
    const reason = (await hold()).payout_hold_reason!;
    expect(reason.length).toBeLessThanOrEqual(300);
    expect(reason).toMatch(/^Licence under review x+… · left company .+ with money earned there$/);
  });

  it("left and back in the company: it waits as a member's again, also after the hold is released", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await leave();
    await inCompany(member, fleetId);
    expect((await release()).status).toBe(200);
    await transferRun(db(), later(MIN));
    expect((await payout(payoutId)).status).toBe("pending");
    // Supervisor NO on #482: the leaving's alert (same key) stays open while the company's money waits; either text is true.
    expect(await alerts()).toMatchObject([{ solved_at: null, detail: expect.stringMatching(/drives for the company|left the company/) }]);
  });

  it("a blocked company and an erased account keep the driver in the company: the money waits", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await db().updateTable("fleets").set({ status: "blocked" }).where("fleet_id", "=", fleetId).execute();
    await db().updateTable("drivers").set({ erased_at: sim.clock.now }).where("driver_id", "=", member.id).execute();
    await transferRun(db(), sim.clock.now);
    await db().updateTable("fleets").set({ status: "approved" }).where("fleet_id", "=", fleetId).execute();
    await db().updateTable("drivers").set({ erased_at: null }).where("driver_id", "=", member.id).execute();
    expect((await payout(payoutId)).status).toBe("pending");
  });
});

describe("a driver who left: the company is paid outside and the payout is closed by hand", () => {
  const WHY = "Paid the company by bank transfer";
  const paid = (payoutId: string, body: object = { reason: WHY }) => admin.post(`/admin/payouts/${payoutId}/paid`, body);
  const leave = async () => expect((await member.post("/driver/fleet/leave", {})).status).toBe(200);
  const release = async () => expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: false, reason: "The rest is the driver's" })).status).toBe(200);
  const notices = async (payoutId: string) => (await db().selectFrom("notifications").select("data").where("subject_id", "=", member.id).where("kind", "=", "payout_sent").execute()).filter((r) => JSON.stringify(r.data).includes(payoutId));
  const refused = async (payoutId: string, body: object, status: number, reason: string) => {
    const res = await paid(payoutId, body);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([status, reason]);
    expect((await payout(payoutId)).status).toBe("pending");
  };

  it.each(["active", "none"] as const)("bank %s: without a reason refused; with one it is paid, the driver gets no notice and the audit names the company; after the release only the other one is sent", async (bank) => {
    if (bank === "active") await account(member);
    const toCompany = await pendingPayout(member, 5000);
    // The driver's own money: before the joining (L-COMPANY-RELEASE-ALL: money of the stay is never released to the driver).
    const own = await pendingPayout(member, 3000, "SEK", new Date("2025-01-10T00:00:00Z"));
    await leave();
    await refused(toCompany, {}, 400, "reason_required");
    expect((await paid(toCompany, {})).body["details"]).toEqual(["company"]);
    const res = await paid(toCompany);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await payout(toCompany)).toMatchObject({ status: "paid", paid_by: admin.id });
    expect(await notices(toCompany)).toEqual([]);
    const company = (await db().selectFrom("fleets").select("name").where("fleet_id", "=", fleetId).executeTakeFirstOrThrow()).name;
    const line = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.paid").where("target_id", "=", toCompany).executeTakeFirstOrThrow();
    expect(line.detail).toMatchObject({ paidOutsideToCompany: company, fleetId, reason: WHY });
    if (bank === "none") return;
    await release();
    for (const m of [1, 2]) await cardJobRun(db(), later(m * MIN));
    expect(sent(toCompany)).toEqual([]);
    expect(sent(own)).toHaveLength(1);
    expect(await notices(own)).toHaveLength(1);
  });

  it("a claim that only waits is closed in the same step: never sent later", async () => {
    await account(member);
    await inCompany(member, null);
    const payoutId = await pendingPayout(member);
    fake.state.transferOutages = 1;
    await transferRun(db(), sim.clock.now);
    await inCompany(member, fleetId);
    await transferRun(db(), later(10 * MIN));
    await leave();
    expect((await paid(payoutId)).status).toBe(200);
    expect(await db().selectFrom("card_ops").select("status").where("op_key", "=", `card_payout:${payoutId}`).executeTakeFirstOrThrow()).toEqual({ status: "declined" });
    await release();
    for (const m of [20, 40]) await cardJobRun(db(), later(m * MIN));
    expect(atStripe.size).toBe(0);
  });

  it("claimed, the answer never came, and paused before Stripe was asked: Stripe is asked now; not there = closed", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await inCompany(member, null);
    fake.state.transferOutages = 1;
    await transferRun(db(), sim.clock.now);
    await inCompany(member, fleetId);
    await leave();
    lookups.length = 0;
    expect((await paid(payoutId)).status).toBe(200);
    expect(lookups).toEqual([`card_payout:${payoutId}`]);
  });

  it("the transfer was made (its answer was lost), or is recorded, or a send may still run: 409, nothing changes", async () => {
    await account(member);
    await inCompany(member, null);
    const lost = await pendingPayout(member);
    loseAnswers = 1;
    await transferRun(db(), sim.clock.now);
    await inCompany(member, fleetId);
    await leave();
    await refused(lost, { reason: WHY }, 409, "paid_by_card_transfer");
    const running = await pendingPayout(member);
    await db().insertInto("card_ops").values({ op_key: `card_payout:${running}`, kind: "transfer", ref_id: running, status: "pending", stripe_id: null, result: null, payload: null, lease_until: later(4 * MIN), created_at: sim.clock.now, done_at: null }).execute();
    lookups.length = 0;
    await refused(running, { reason: WHY }, 409, "paid_by_card_transfer");
    expect(lookups).toEqual([]);
    const recorded = await pendingPayout(member);
    await db().insertInto("card_transfers").values({ payout_id: recorded, driver_id: member.id, account_id: `acct_cs_${member.id}`, transfer_id: "tr_x", currency: "SEK", amount_minor: 5000, created_at: sim.clock.now }).execute();
    await refused(recorded, { reason: WHY }, 409, "paid_by_card_transfer");
  });

  it("still a member, paused by hand, or not paused: as before", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await refused(payoutId, { reason: WHY }, 409, REASON);
    await leave();
    await inCompany(member, fleetId);
    await refused(payoutId, { reason: WHY }, 409, REASON);
    await inCompany(member, null);
    await release();
    // Supervisor NO on #482 (2): after the release it is still the company's money: closed as paid to the company
    // (before: 409 paid_by_card_transfer, the company could not be paid any more).
    sim.clock.now = later(5 * MIN);
    expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: true, reason: "papers" })).status).toBe(200);
    expect((await paid(payoutId)).status).toBe(200);
    expect(await notices(payoutId)).toEqual([]);
  });
});

describe("a driver who left: Create payout stops at the moment of leaving, the rest stays the driver's (Fable 1)", () => {
  const WHY = "Paid the company by bank transfer";
  const HOUR = 60 * MIN;
  let before: Date;
  beforeEach(() => {
    before = sim.clock.now;
  });
  afterEach(() => {
    sim.clock.now = before; // the admin's sign-in of the other tests stays valid
  });
  const earn = async (amountMinor: number, at: Date, currency = "SEK") => {
    const entryId = newId("ern", sim.clock.now.getTime() + ++n);
    await db().insertInto("earnings_entries").values({ entry_id: entryId, driver_id: member.id, trip_id: null, kind: "bonus", currency, amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at }).execute();
    return entryId;
  };
  const payoutOf = async (entryId: string) => (await db().selectFrom("earnings_entries").select("payout_id").where("entry_id", "=", entryId).executeTakeFirstOrThrow()).payout_id;
  const row = (payoutId: string) => db().selectFrom("payouts").select(["amount_minor", "period_end", "status"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
  const leave = async () => expect((await member.post("/driver/fleet/leave", {})).status).toBe(200);
  const create = (from: Date, to: Date) => admin.post("/admin/payouts", { driverId: member.id, from: from.toISOString(), to: to.toISOString() });
  const paid = (payoutId: string) => admin.post(`/admin/payouts/${payoutId}/paid`, { reason: WHY });
  /** Company money an hour ago, leaves now, own money an hour later; the clock stands two hours after leaving. */
  const leftWithBoth = async () => {
    const [start, left] = [later(-2 * HOUR), sim.clock.now];
    const company = await earn(5000, later(-HOUR));
    await leave();
    sim.clock.now = later(2 * HOUR);
    const own = await earn(3000, later(-HOUR));
    return { start, left, company, own };
  };

  /** A second company, owned by the third driver (one company per owner: made once). */
  const otherName = "Movera Test B AB";
  const companyB = async () => {
    const [id, third] = [`${fleetId}_b`, await sim.driver(2, PLACES.nearSergels)];
    const first = await db().selectFrom("fleets").selectAll().where("fleet_id", "=", fleetId).executeTakeFirstOrThrow();
    await db().insertInto("fleets").values({ ...first, fleet_id: id, name: otherName, owner_driver_id: third.id, code: null, vat_registered_from: null }).onConflict((c) => c.column("fleet_id").doNothing()).execute();
    return id;
  };

  it("a range over the leaving ends at it; the later money stays in no payout; the audit keeps what was typed and used", async () => {
    const { start, left, company, own } = await leftWithBoth();
    const res = await create(start, sim.clock.now);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body["payoutId"] as string;
    expect(await row(id)).toMatchObject({ period_end: left });
    expect(Number((await row(id)).amount_minor)).toBe(5000);
    expect([await payoutOf(company), await payoutOf(own)]).toEqual([id, null]);
    const line = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.create").where("target_id", "=", id).executeTakeFirstOrThrow();
    expect(line.detail).toMatchObject({ from: start.toISOString(), to: sim.clock.now.toISOString(), usedTo: left.toISOString() });
  });

  it("a range from the leaving on: 409 nothing_for_company, nothing is made; the preview of a second approval has the same end", async () => {
    const { start, left, own } = await leftWithBoth();
    const res = await create(left, sim.clock.now);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "nothing_for_company"]);
    expect(await payoutOf(own)).toBeNull();
    // The preview decides about a second approval: it must not count the driver's own money.
    const seen = await db().transaction().execute((trx) => payoutPreview(trx, { driverId: member.id, from: start.toISOString(), to: sim.clock.now.toISOString() }, sim.clock.now));
    expect(seen).toEqual([{ amountMinor: 5000, currency: "SEK" }]);
  });

  it("the company is paid, the pause released: the payout step pays the later money to the driver", async () => {
    const { start, own } = await leftWithBoth();
    const id = (await create(start, sim.clock.now)).body["payoutId"] as string;
    expect((await paid(id)).status).toBe(200);
    expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: false, reason: "The rest is the driver's" })).status).toBe(200);
    sim.clock.now = later(15 * 86_400_000);
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const mine = await payoutOf(own);
    expect(mine).not.toBeNull();
    expect(mine).not.toBe(id);
    expect(Number((await row(mine!)).amount_minor)).toBe(3000);
  });

  it("a payout that reaches past the leaving is never closed as the company's: 409 holds_own_money", async () => {
    const { start } = await leftWithBoth();
    const mixed = await pendingPayout(member, 8000);
    await db().updateTable("payouts").set({ period_start: start, period_end: sim.clock.now }).where("payout_id", "=", mixed).execute();
    const res = await paid(mixed);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "holds_own_money"]);
    expect((await payout(mixed)).status).toBe("pending");
  });

  it("leaves A, joins B and leaves B while paused: each company's payout ends at its own leaving and names that company", async () => {
    const start = later(-2 * HOUR);
    const [a, atA] = [await earn(5000, later(-HOUR)), sim.clock.now];
    await leave();
    const other = await companyB();
    sim.clock.now = later(HOUR);
    await inCompany(member, other, sim.clock.now);
    const b = await earn(7000, later(10 * MIN));
    sim.clock.now = later(HOUR);
    const atB = sim.clock.now;
    await leave();
    sim.clock.now = later(HOUR);
    const one = (await create(start, sim.clock.now)).body["payoutId"] as string;
    const two = (await create(atA, sim.clock.now)).body["payoutId"] as string;
    expect([await row(one), await row(two)]).toMatchObject([{ period_end: atA }, { period_end: atB }]);
    expect([await payoutOf(a), await payoutOf(b)]).toEqual([one, two]);
    expect([(await paid(one)).status, (await paid(two)).status]).toEqual([200, 200]);
    const names = await db().selectFrom("admin_audit").select(["target_id", "detail"]).where("action", "=", "payout.paid").where("target_id", "in", [one, two]).execute();
    expect(names.find((r) => r.target_id === one)!.detail).toMatchObject({ fleetId });
    expect(names.find((r) => r.target_id === two)!.detail).toMatchObject({ fleetId: other, paidOutsideToCompany: otherName });
    const across = await pendingPayout(member, 12_000);
    await db().updateTable("payouts").set({ period_start: start, period_end: atB }).where("payout_id", "=", across).execute();
    expect((await paid(across)).body["reason"]).toBe("holds_own_money");
  });

  const DAY = 24 * HOUR;
  const releasePause = async () => expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: false, reason: "The rest is the driver's" })).status).toBe(200);
  const closeLater = async () => {
    sim.clock.now = later(15 * DAY);
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
  };
  const createdAudit = async (id: string) => (await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.create").where("target_id", "=", id).executeTakeFirstOrThrow()).detail as Record<string, unknown>;

  it("alone on Monday and Tuesday, joins on Wednesday, leaves on Friday: the company's payout starts at the joining, the own days are paid to the driver after the release", async () => {
    const [monday, joinedAt] = [later(-4 * DAY), later(-2 * DAY)];
    const alone = [await earn(2000, later(-4 * DAY + HOUR)), await earn(2500, later(-3 * DAY))];
    await inCompany(member, fleetId, joinedAt);
    const company = await earn(5000, later(-DAY));
    const left = sim.clock.now;
    await leave();
    sim.clock.now = later(2 * HOUR);
    // The second approval sees the same money.
    expect(await db().transaction().execute((trx) => payoutPreview(trx, { driverId: member.id, from: monday.toISOString(), to: sim.clock.now.toISOString() }, sim.clock.now))).toEqual([{ amountMinor: 5000, currency: "SEK" }]);
    const id = (await create(monday, sim.clock.now)).body["payoutId"] as string;
    expect(await payoutOf(company)).toBe(id);
    expect(await Promise.all(alone.map(payoutOf))).toEqual([null, null]);
    expect(await db().selectFrom("payouts").select(["period_start", "period_end"]).where("payout_id", "=", id).executeTakeFirstOrThrow()).toEqual({ period_start: joinedAt, period_end: left });
    expect(await createdAudit(id)).toMatchObject({ from: monday.toISOString(), usedFrom: joinedAt.toISOString(), usedTo: left.toISOString() });
    // Only own days: nothing for the company.
    const own = await create(monday, joinedAt);
    expect([own.status, own.body["reason"]]).toEqual([409, "nothing_for_company"]);
    expect((await paid(id)).status).toBe(200);
    await releasePause();
    await closeLater();
    const mine = await Promise.all(alone.map(payoutOf));
    expect(mine.every((p) => p !== null && p !== id)).toBe(true);
    expect((await Promise.all([...new Set(mine)].map((p) => row(p!)))).reduce((sum, p) => sum + Number(p.amount_minor), 0)).toBe(4500);
  });

  it("a payout that starts before the joining is never closed as the company's; one from the joining on is", async () => {
    await inCompany(member, fleetId, later(-DAY));
    const [mixed, whole] = [await pendingPayout(member, 8000), await pendingPayout(member, 4000)];
    await db().updateTable("payouts").set({ period_start: later(-2 * DAY), period_end: later(-HOUR) }).where("payout_id", "=", mixed).execute();
    await db().updateTable("payouts").set({ period_start: later(-DAY), period_end: later(-HOUR) }).where("payout_id", "=", whole).execute();
    await leave();
    const res = await paid(mixed);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "holds_own_money"]);
    expect((await payout(mixed)).status).toBe("pending");
    expect((await paid(whole)).status).toBe(200);
  });

  it.each(["another company", "the same company again"])("leaves A, drives alone, joins %s and leaves it while paused: each stay is its own payout, the days alone are the driver's", async (second) => {
    const start = later(-2 * HOUR);
    const [a, atA] = [await earn(5000, later(-HOUR)), sim.clock.now];
    await leave();
    const other = second === "another company" ? await companyB() : fleetId;
    sim.clock.now = later(2 * HOUR);
    const alone = await earn(3000, later(-HOUR));
    const joinedB = sim.clock.now;
    await inCompany(member, other, joinedB);
    sim.clock.now = later(2 * HOUR);
    const b = await earn(7000, later(-HOUR));
    const atB = sim.clock.now;
    await leave();
    sim.clock.now = later(HOUR);
    const one = (await create(start, sim.clock.now)).body["payoutId"] as string;
    const two = (await create(atA, sim.clock.now)).body["payoutId"] as string;
    expect([await payoutOf(a), await payoutOf(alone), await payoutOf(b)]).toEqual([one, null, two]);
    expect(await createdAudit(one)).toMatchObject({ usedTo: atA.toISOString() });
    expect(await createdAudit(two)).toMatchObject({ usedFrom: joinedB.toISOString(), usedTo: atB.toISOString() });
    expect([(await paid(one)).status, (await paid(two)).status]).toEqual([200, 200]);
    const line = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.paid").where("target_id", "=", two).executeTakeFirstOrThrow();
    expect(line.detail).toMatchObject({ fleetId: other });
    await releasePause();
    await closeLater();
    const mine = await payoutOf(alone);
    expect(mine).not.toBeNull();
    expect(Number((await row(mine!)).amount_minor)).toBe(3000);
  });

  it("no joining time is known: the start stays as typed, and the alert tells the admin to check it", async () => {
    await inCompany(member, fleetId, null);
    const start = later(-2 * DAY);
    const company = await earn(5000, later(-DAY));
    await leave();
    sim.clock.now = later(HOUR);
    const { name } = await db().selectFrom("fleets").select("name").where("fleet_id", "=", fleetId).executeTakeFirstOrThrow();
    const text = (await alerts())[0]!.detail!;
    expect(text).toContain("The joining time is not known: check the start date yourself.");
    expect(text.length - name.length + 120).toBeLessThanOrEqual(500);
    const id = (await create(start, sim.clock.now)).body["payoutId"] as string;
    expect(await payoutOf(company)).toBe(id);
    expect(await createdAudit(id)).not.toHaveProperty("usedFrom");
    expect((await paid(id)).status).toBe(200);
  });
});

describe("money from before joining is the driver's own", () => {
  const DAY = 86_400_000;
  const period = async (payoutId: string) => (await db().selectFrom("payouts").select(["period_start", "period_end"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow());
  const joined = (at: Date | null) => inCompany(member, fleetId, at);
  const hold = async () => (await db().selectFrom("drivers").select("payout_hold_at").where("driver_id", "=", member.id).executeTakeFirstOrThrow()).payout_hold_at;
  const leave = async () => expect((await member.post("/driver/fleet/leave", {})).status).toBe(200);

  it.each([["the moment the period ended", 0], ["a day after it", DAY]])("joined %s: transferred once while a member, no alert", async (_name, after) => {
    await account(member);
    const own = await pendingPayout(member);
    await joined(new Date((await period(own)).period_end.getTime() + after));
    for (const m of [0, 1]) await transferRun(db(), later(m * MIN));
    expect(await payout(own)).toEqual({ status: "paid", paid_by: "stripe_connect" });
    expect(sent(own)).toHaveLength(1);
    expect(await alerts()).toEqual([]);
  });

  it("Mark as paid by hand works for it, and is refused for the payout of the joining week", async () => {
    const own = await pendingPayout(member);
    const mixed = await pendingPayout(member);
    await joined(new Date((await period(mixed)).period_start.getTime() + 60 * MIN));
    expect((await admin.post(`/admin/payouts/${own}/paid`, {})).status).toBe(200);
    const res = await admin.post(`/admin/payouts/${mixed}/paid`, {});
    expect([res.status, res.body["reason"]]).toEqual([409, REASON]);
  });

  it("the payout of the joining week waits, the one before it goes on, in the same run; only the own one is planned", async () => {
    await account(member);
    const own = await pendingPayout(member, 1000);
    const mixed = await pendingPayout(member, 900_000_000_000);
    await joined(new Date((await period(mixed)).period_end.getTime() - 1));
    const balance = fake.card.availableBalance;
    fake.card.availableBalance = async () => 1000;
    try {
      await transferRun(db(), sim.clock.now);
    } finally {
      fake.card.availableBalance = balance;
    }
    expect([(await payout(own)).status, (await payout(mixed)).status]).toEqual(["paid", "pending"]);
    expect(await alerts()).toMatchObject([{ solved_at: null }]);
  });

  it.each([["the payout was from before joining: released", true], ["from after joining: waits", false]])("a held share, %s", async (_name, own) => {
    await account(member);
    const tripId = (await db().selectFrom("trips").select("trip_id").limit(1).executeTakeFirst())?.trip_id ?? (await (await sim.rider(0)).book()).tripId;
    await db().updateTable("trips").set({ card_available_on: null }).where("trip_id", "=", tripId).execute();
    const payoutId = await pendingPayout(member, 2400);
    await db().updateTable("payouts").set({ status: "paid" }).where("payout_id", "=", payoutId).execute();
    await db().insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: member.id, currency: "SEK", amount_minor: 2400, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    const { period_start, period_end } = await period(payoutId);
    await joined(own ? period_end : period_start);
    await cardJobRun(db(), sim.clock.now);
    expect(sent(payoutId)).toHaveLength(own ? 1 : 0);
    expect(await alerts()).toHaveLength(own ? 0 : 1);
    await leave();
    expect((await hold()) === null).toBe(own);
  });

  it("leaves with only a payout from before joining: no hold, and it is sent", async () => {
    await account(member);
    const own = await pendingPayout(member);
    await joined((await period(own)).period_end);
    await leave();
    expect(await hold()).toBeNull();
    expect(await alerts()).toEqual([]);
    await transferRun(db(), sim.clock.now);
    expect((await payout(own)).status).toBe("paid");
  });

  it("joined and left in the same week: this week's money waits", async () => {
    await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: member.id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: 900, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at: later(-MIN) }).execute();
    await joined(later(-60 * MIN));
    await leave();
    expect(await hold()).not.toBeNull();
  });

  it("no joining time is known: everything waits", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await joined(null);
    await transferRun(db(), sim.clock.now);
    expect((await payout(payoutId)).status).toBe("pending");
    expect(await alerts()).toHaveLength(1);
    expect((await admin.post(`/admin/payouts/${payoutId}/paid`, {})).status).toBe(409);
    await leave();
    expect(await hold()).not.toBeNull();
  });

  it("left with company money, then joined again: the alert of the leaving stays open while the pause is on; it says what a release does", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await leave();
    await joined(sim.clock.now);
    for (const m of [1, 2]) await transferRun(db(), later(m * MIN));
    expect((await payout(payoutId)).status).toBe("pending");
    const open = await alerts();
    expect(open).toMatchObject([{ solved_at: null }]);
    // Supervisor NO on #482 (3): the true sentence: a release sends only the driver's own money; a mixed payout waits whole.
    expect(open[0]!.detail).not.toContain("ALL of it");
    expect(open[0]!.detail).toContain("A release sends only the driver's own money");
    expect(open[0]!.detail).toContain("waits as a whole");
    expect(open[0]!.detail).not.toContain("joining time");
    // The whole text fits the 500 of an alert, also with the longest company name it shows.
    const { name } = await db().selectFrom("fleets").select("name").where("fleet_id", "=", fleetId).executeTakeFirstOrThrow();
    expect(open[0]!.detail).toContain(name);
    expect(open[0]!.detail!.length - name.length + 120).toBeLessThanOrEqual(500);
  });
});

describe("the bank", () => {
  it("a member cannot open a payout account, nor get a link to one that exists (409); nothing is made at Stripe", async () => {
    for (const setup of [async () => undefined, () => account(member, "pending"), () => account(member)]) {
      await setup();
      const res = await member.post("/driver/payout-account/onboarding-link", {});
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, REASON]);
    }
    expect([...fake.ops("account"), ...fake.ops("link")]).toEqual([]);
    expect((await boss.post("/driver/payout-account/onboarding-link", {})).status).toBe(200);
    await inCompany(member, null);
    expect((await member.post("/driver/payout-account/onboarding-link", {})).status).toBe(200);
  });

  it("a member with an account opened before: it stays, the waiting money is shown and no payout date is promised", async () => {
    await account(member);
    await pendingPayout(member, 4200);
    const view = (await member.get("/driver/payout-account")).body;
    expect(view).toMatchObject({ status: "active", nextPayoutAt: null });
    expect(view["heldBalance"].amountMinor).toBeGreaterThanOrEqual(4200);
  });

  it("GET /driver/payouts promises a member no next payout date, on the page or on a payout; the owner gets it", async () => {
    await pendingPayout(member);
    await pendingPayout(boss);
    const mine = (await member.get("/driver/payouts")).body;
    expect(["nextPayoutAt", "nextPayoutLocal", "nextPayoutTimeZone"].filter((k) => k in mine)).toEqual([]);
    expect(mine["items"][0]["payoutDueLocal"]).toBeUndefined();
    const start = encodeURIComponent(mine["items"][0]["periodStart"]);
    expect((await member.get(`/driver/payouts/week?periodStart=${start}`)).body["payoutDueLocal"]).toBeUndefined();
    expect((await boss.get("/driver/payouts")).body["nextPayoutAt"]).toEqual(expect.any(String));
  });

  it("paused payouts: no made-up next date, and payoutPause says why (left_company or admin), never the admin's words", async () => {
    await account(member);
    const view = async () => (await member.get("/driver/payout-account")).body;
    const hold = (held: boolean, reason: string) => admin.post(`/admin/drivers/${member.id}/payout-hold`, { held, reason });
    // Not in a company, not paused: a real date and no field.
    await inCompany(member, null);
    expect(await view()).toMatchObject({ nextPayoutAt: expect.any(String) });
    expect(await view()).not.toHaveProperty("payoutPause");
    expect((await view())["nextPayoutAt"]).toBe((await member.get("/driver/payouts")).body["nextPayoutAt"]);
    // Paused by hand.
    expect((await hold(true, "asked for papers, secret words")).status).toBeLessThan(300);
    expect(await view()).toMatchObject({ status: "active", nextPayoutAt: null, payoutPause: { reason: "admin" } });
    expect(JSON.stringify(await view())).not.toContain("secret words");
    // Paused by hand, and then the driver leaves a company with money there: the company is the reason.
    await inCompany(member, fleetId);
    await pendingPayout(member, 4200);
    expect((await member.post("/driver/fleet/leave", {})).status).toBe(200);
    expect(await view()).toMatchObject({ nextPayoutAt: null, payoutPause: { reason: "left_company" } });
    // Released: a date again, no field. A later pause by hand is not the company's.
    expect((await hold(false, "decided")).status).toBeLessThan(300);
    expect(await view()).toMatchObject({ nextPayoutAt: expect.any(String) });
    expect(await view()).not.toHaveProperty("payoutPause");
    sim.clock.now = later(5 * MIN);
    expect((await hold(true, "another thing")).status).toBeLessThan(300);
    expect((await view())["payoutPause"]).toEqual({ reason: "admin" });
  });

  it("paused with an active bank: heldBalance shows the waiting sum; 0 again after the release", async () => {
    await inCompany(member, null);
    await account(member);
    await pendingPayout(member, 4200);
    const held = async () => (await member.get("/driver/payout-account")).body["heldBalance"]["amountMinor"] as number;
    expect(await held()).toBe(0);
    expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: true, reason: "papers" })).status).toBeLessThan(300);
    expect(await held()).toBeGreaterThanOrEqual(4200);
    expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: false, reason: "done" })).status).toBeLessThan(300);
    expect(await held()).toBe(0);
  });

  it("a member: the profile says payoutTo fleet, there is no date and no payoutPause", async () => {
    await account(member);
    expect((await member.get("/driver/profile")).body).toMatchObject({ payoutTo: "fleet" });
    const view = (await member.get("/driver/payout-account")).body;
    expect(view).toMatchObject({ nextPayoutAt: null });
    expect(view).not.toHaveProperty("payoutPause");
  });

  it("a bank change pause that ends does not end the company stop", async () => {
    await account(member);
    const payoutId = await pendingPayout(member);
    await db().insertInto("driver_bank_holds").values({ driver_id: member.id, since: sim.clock.now, until: later(60 * MIN), event_id: `evt_cs_${++n}`, currency: "SEK", new_last4: "2222" }).execute();
    await transferRun(db(), sim.clock.now);
    await transferRun(db(), later(120 * MIN));
    expect(fake.ops("transfer")).toEqual([]);
    expect((await payout(payoutId)).status).toBe("pending");
    const res = await admin.post(`/admin/payouts/${payoutId}/paid`, { confirmBankHold: true });
    expect([res.status, res.body["reason"]]).toEqual([409, REASON]);
    expect(await alerts()).toHaveLength(1);
  });
});

describe("second supervisor NO on #482: decided by the payout's own earnings, with the real weekly job", () => {
  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  const leave = async () => expect((await member.post("/driver/fleet/leave", {})).status).toBe(200);
  const release = async () => expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: false, reason: "The rest is the driver's" })).status).toBe(200);
  const earn = async (amountMinor: number, at: Date) => {
    const id = newId("ern", sim.clock.now.getTime() + ++n);
    await db().insertInto("earnings_entries").values({ entry_id: id, driver_id: member.id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at }).execute();
    return id;
  };
  /** The moment the weekly job and the card jobs run: weeks later; the server clock itself moves at most 2 hours. */
  let jobAt = new Date(0);
  const weekly = () => db().transaction().execute((trx) => closePeriods(trx, jobAt));
  const waiting = () => db().selectFrom("payouts").select(["payout_id", "amount_minor", "source"]).where("driver_id", "=", member.id).where("status", "=", "pending").orderBy("created_at").execute();
  const amounts = async () => (await waiting()).map((p) => Number(p.amount_minor));
  const create = async (from: Date, to: Date) => {
    const res = await admin.post("/admin/payouts", { driverId: member.id, from: from.toISOString(), to: to.toISOString() });
    return { ...res, status: res.status === 201 ? 200 : res.status };
  };
  const markCompany = async (payoutId: string) => admin.post(`/admin/payouts/${payoutId}/paid`, { reason: "Paid the company by bank transfer" });
  const jobs = async (from: number) => {
    for (const m of [from, from + 1, from + 2]) {
      const at = new Date(Math.max(jobAt.getTime(), sim.clock.now.getTime()) + m * MIN);
      await cardJobRun(db(), at);
      await transferRun(db(), at);
    }
  };
  const leavingAlert = async () => (await alerts()).find((a) => /left the company/.test(a.detail ?? ""));
  let left: Date;

  beforeEach(async () => {
    await db().deleteFrom("earnings_entries").where("driver_id", "=", member.id).where("payout_id", "is", null).execute();
    await account(member);
    left = sim.clock.now;
    jobAt = new Date(0);
  });

  it("(1) after the leaving the weekly payout holds only his own 12,00 kr: it is sent", async () => {
    await earn(7000, new Date(left.getTime() - HOUR));
    await leave();
    const made = await create(new Date(left.getTime() - DAY), left);
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect((await markCompany(made.body["payoutId"] as string)).status).toBe(200);
    await release();
    await earn(1200, new Date(left.getTime() + HOUR));
    jobAt = new Date(left.getTime() + 15 * DAY);
    await weekly();
    const [own] = await waiting();
    expect(Number(own!.amount_minor)).toBe(1200);
    await jobs(0);
    expect(sent(own!.payout_id)).toHaveLength(1);
  });

  it("(2) leaves midweek, released at once: the alert stays open while this week's company money is in no payout; the week's payout is all the company's and can be marked", async () => {
    await earn(7000, new Date(left.getTime() - HOUR));
    await leave();
    await release();
    await jobs(0);
    expect((await leavingAlert())?.solved_at, "open while the company's earnings wait").toBeNull();
    jobAt = new Date(left.getTime() + 15 * DAY);
    await weekly();
    const [week] = await waiting();
    expect(Number(week!.amount_minor)).toBe(7000);
    await jobs(0);
    expect(sent(week!.payout_id)).toEqual([]);
    expect((await leavingAlert())?.solved_at).toBeNull();
    const res = await markCompany(week!.payout_id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await jobs(5);
    expect((await leavingAlert())?.solved_at, "nothing of the company waits").not.toBeNull();
  });

  it("(3) a held share of the company stay keeps the alert open after the release", async () => {
    await earn(2400, new Date(left.getTime() - HOUR));
    const made = await create(new Date(left.getTime() - DAY), left);
    const payoutId = made.body["payoutId"] as string;
    await db().updateTable("payouts").set({ status: "paid" }).where("payout_id", "=", payoutId).execute();
    const tripId = (await db().selectFrom("trips").select("trip_id").limit(1).executeTakeFirst())?.trip_id ?? (await (await sim.rider(0)).book()).tripId;
    await db().insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: member.id, currency: "SEK", amount_minor: 2400, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    await leave();
    await release();
    await jobs(0);
    expect((await leavingAlert())?.solved_at).toBeNull();
  });

  it("(4) after the release Create payout is still cut to the company time: 70,00 kr, not 82,00 kr", async () => {
    await earn(7000, new Date(left.getTime() - HOUR));
    await leave();
    await release();
    await earn(1200, new Date(left.getTime() + HOUR));
    sim.clock.now = new Date(left.getTime() + 2 * HOUR);
    const made = await create(new Date(left.getTime() - DAY), sim.clock.now);
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(await amounts()).toEqual([7000]);
    expect((await markCompany(made.body["payoutId"] as string)).status).toBe(200);
  });

  it("the full way: leaves midweek, released at once, Create payout for the company, marked; the week closes; his own money is sent", async () => {
    await earn(7000, new Date(left.getTime() - HOUR));
    await leave();
    await release();
    await earn(1200, new Date(left.getTime() + HOUR));
    sim.clock.now = new Date(left.getTime() + 2 * HOUR);
    const made = await create(new Date(left.getTime() - 7 * DAY), sim.clock.now);
    expect((await markCompany(made.body["payoutId"] as string)).status).toBe(200);
    jobAt = new Date(left.getTime() + 15 * DAY);
    await weekly();
    const [own] = await waiting();
    expect(Number(own!.amount_minor)).toBe(1200);
    await jobs(0);
    expect(sent(own!.payout_id)).toHaveLength(1);
    expect((await leavingAlert())?.solved_at).not.toBeNull();
  });

  it("a payout made before this fix with company AND own money waits as a whole; Mark as paid refuses it", async () => {
    const a = await earn(7000, new Date(left.getTime() - HOUR));
    await leave();
    await release();
    const b = await earn(1200, new Date(left.getTime() + HOUR));
    const both = await pendingPayout(member, 8200);
    await db().updateTable("earnings_entries").set({ payout_id: both }).where("entry_id", "in", [a, b]).execute();
    await jobs(0);
    expect(sent(both)).toEqual([]);
    const res = await markCompany(both);
    expect([res.status, res.body["reason"]]).toEqual([409, "holds_own_money"]);
    expect((await leavingAlert())?.solved_at).toBeNull();
  });

  it("L NO on 591a3784: the admin does nothing that week: the weekly job closes TWO payouts, the company's (70,00) and his own (12,00), cut at the leaving; his own is sent", async () => {
    await earn(7000, new Date(left.getTime() - HOUR));
    await leave();
    await release();
    await earn(1200, new Date(left.getTime() + HOUR));
    jobAt = new Date(left.getTime() + 15 * DAY);
    await weekly();
    const rows = await waiting();
    expect(rows.map((p) => Number(p.amount_minor)).sort((a, b) => a - b)).toEqual([1200, 7000]);
    await jobs(0);
    const own = rows.find((p) => Number(p.amount_minor) === 1200)!;
    const company = rows.find((p) => Number(p.amount_minor) === 7000)!;
    expect(sent(own.payout_id)).toHaveLength(1);
    expect(sent(company.payout_id)).toEqual([]);
    expect((await markCompany(company.payout_id)).status).toBe(200);
  });

  it("L test gap on 54f998a5: a joining in mid-week cuts the week: his own money before the joining is sent, the company's after it waits", async () => {
    await inCompany(member, null);
    await earn(3000, new Date(left.getTime() - 3 * HOUR));
    await inCompany(member, fleetId, new Date(left.getTime() - 2 * HOUR));
    await earn(7000, new Date(left.getTime() - HOUR));
    jobAt = new Date(left.getTime() + 15 * DAY);
    await weekly();
    const rows = await waiting();
    expect(rows.map((p) => Number(p.amount_minor)).sort((a, b) => a - b)).toEqual([3000, 7000]);
    await jobs(0);
    expect(sent(rows.find((p) => Number(p.amount_minor) === 3000)!.payout_id)).toHaveLength(1);
    expect(sent(rows.find((p) => Number(p.amount_minor) === 7000)!.payout_id)).toEqual([]);
  });
});
