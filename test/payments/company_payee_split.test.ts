import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { payoutPreview } from "../../src/admin/moneyApprovals.js";
import { closePeriods } from "../../src/admin/payouts.js";
import { newId } from "../../src/ids.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { releaseHeldShares, transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * L-COMPANY-PAY + L-COMPANY-MIXED-WEEK, release 1 (L 05:41: the payee stamp and the split, sending OFF). Each new earnings
 * entry is stamped with its payee at the moment it is written; the payout job splits own and company money by stamp, so
 * the week of joining or leaving is cut at that moment. A company payout is never sent (no switch yet); the driver's own
 * payout goes as any other. Old unstamped entries keep today's way. Old header follows.
 *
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
async function pendingPayout(d: Driver, amountMinor = 5000, currency = "SEK"): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const day = new Date(Date.UTC(2026, 0, 1 + n));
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

const entry = async (d: Driver, amountMinor: number, at: Date, tripId: string | null = null) => {
  const id = newId("ern", sim.clock.now.getTime() + ++n);
  await db().insertInto("earnings_entries").values({ entry_id: id, driver_id: d.id, trip_id: tripId, kind: tripId ? "adjustment" : "bonus", currency: "SEK", amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at }).execute();
  return id;
};
const stampOf = (id: string) => db().selectFrom("earnings_entries").select(["payee_fleet_id", "payee_stamped"]).where("entry_id", "=", id).executeTakeFirstOrThrow();
const memberPayouts = () => db().selectFrom("payouts").select(["payout_id", "amount_minor", "payee_fleet_id", "payee_split"]).where("driver_id", "=", member.id).where("status", "=", "pending").orderBy("amount_minor").execute();
const DAY = 86_400_000;
/** One booked ride for the tests that need a trip id (a rider books one at a time); entries are cleared between tests. */
let rideId: string | null = null;
const aRide = async () => (rideId ??= (await (await sim.rider(0)).book()).tripId);

// This file's own entries of earlier tests are not part of a later test's week: removed (the stop file only zeroes them).
beforeEach(async () => {
  await db().deleteFrom("earnings_entries").where("driver_id", "=", member.id).where("payout_id", "is", null).execute();
});

describe("release 1: the payee stamp", () => {
  it("a member's new entry is the company's; the owner's and a driver's without a company are their own", async () => {
    const a = await entry(member, 100, later(-DAY));
    const b = await entry(boss, 100, later(-DAY));
    await inCompany(member, null);
    const c = await entry(member, 100, later(-DAY));
    expect([await stampOf(a), await stampOf(b), await stampOf(c)]).toEqual([
      { payee_fleet_id: fleetId, payee_stamped: true },
      { payee_fleet_id: null, payee_stamped: true },
      { payee_fleet_id: null, payee_stamped: true },
    ]);
  });

  it("0.18.254 companyPay: a pay-in-car ride and a payment to Movera stay the member's own (his debt stays his, Q40)", async () => {
    const cashId = newId("ern", sim.clock.now.getTime() + ++n);
    await db().insertInto("earnings_entries").values({ entry_id: cashId, driver_id: member.id, trip_id: null, kind: "trip", currency: "SEK", amount_minor: 17000, gross_minor: 20000, commission_minor: 3000, cash_minor: 20000, payout_id: null, at: later(-DAY) }).execute();
    const paidId = newId("ern", sim.clock.now.getTime() + ++n);
    await db().insertInto("earnings_entries").values({ entry_id: paidId, driver_id: member.id, trip_id: null, kind: "paid_to_movera", currency: "SEK", amount_minor: 3000, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at: later(-DAY) }).execute();
    expect([await stampOf(cashId), await stampOf(paidId)]).toEqual([{ payee_fleet_id: null, payee_stamped: true }, { payee_fleet_id: null, payee_stamped: true }]);
  });

  it("L-COMPANY-LATE-LINES: a refund and a tip that come after the leaving take the stamp of the ride's entry", async () => {
    const tripId = await aRide();
    const ride = newId("ern", sim.clock.now.getTime() + ++n);
    await db().insertInto("earnings_entries").values({ entry_id: ride, driver_id: member.id, trip_id: tripId, kind: "trip", currency: "SEK", amount_minor: 16000, gross_minor: 20000, commission_minor: 4000, cash_minor: null, payout_id: null, at: later(-2 * DAY) }).execute();
    await inCompany(member, null);
    const late = [] as string[];
    for (const [kind, amount] of [["adjustment", -2000], ["tip", 1500]] as const) {
      const id = newId("ern", sim.clock.now.getTime() + ++n);
      await db().insertInto("earnings_entries").values({ entry_id: id, driver_id: member.id, trip_id: tripId, kind, currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at: later(-DAY) }).execute();
      late.push(id);
    }
    expect([await stampOf(ride), ...(await Promise.all(late.map(stampOf)))]).toEqual(Array(3).fill({ payee_fleet_id: fleetId, payee_stamped: true }));
  });

  it("a later correction of a ride follows that ride's payee, also after the leaving", async () => {
    const tripId = await aRide();
    await entry(member, 4000, later(-2 * DAY), tripId);
    await inCompany(member, null);
    const fix = await entry(member, -500, later(-DAY), tripId);
    expect(await stampOf(fix)).toEqual({ payee_fleet_id: fleetId, payee_stamped: true });
  });
});

describe("release 1: the split (L-COMPANY-MIXED-WEEK), sending off", () => {
  it("the week of joining: the own part and the company part are two payouts; only the own one is sent", async () => {
    await account(member);
    await inCompany(member, null);
    await entry(member, 3000, later(-15 * DAY));
    await inCompany(member, fleetId, later(-15 * DAY + 3_600_000));
    await entry(member, 7000, later(-15 * DAY + 7_200_000));
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const rows = await memberPayouts();
    expect(rows.map((r) => [Number(r.amount_minor), r.payee_fleet_id, r.payee_split])).toEqual([[3000, null, true], [7000, fleetId, true]]);
    for (const m of [0, 1, 2]) await cardJobRun(db(), later(m * MIN));
    expect(sent(rows[0]!.payout_id)).toHaveLength(1);
    expect(sent(rows[1]!.payout_id)).toEqual([]);
    expect((await payout(rows[1]!.payout_id)).status).toBe("pending");
    // Mark as paid of the company payout stays as today while the driver is a member: refused.
    const mark = await admin.post(`/admin/payouts/${rows[1]!.payout_id}/paid`, { reason: "Paid the company by bank transfer" });
    expect([mark.status, mark.body["reason"]], JSON.stringify(mark.body)).toEqual([409, REASON]);
  });

  it("old entries without a stamp keep today's way: one payout, not split, it waits", async () => {
    await account(member);
    const old = await entry(member, 2000, later(-15 * DAY));
    await db().transaction(). execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx);
      await trx.updateTable("earnings_entries").set({ payee_fleet_id: null, payee_stamped: false }).where("entry_id", "=", old).execute();
    });
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const rows = await memberPayouts();
    expect(rows.map((r) => [Number(r.amount_minor), r.payee_fleet_id, r.payee_split])).toEqual([[2000, null, false]]);
    for (const m of [0, 1]) await cardJobRun(db(), later(m * MIN));
    expect(sent(rows[0]!.payout_id)).toEqual([]);
  });

  it("after the leaving, the company's split payout is still the company's: never sent; Mark as paid needs a reason, names the company, tells the driver nothing", async () => {
    await account(member);
    await entry(member, 6000, later(-15 * DAY));
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const [company] = await memberPayouts();
    expect(company!.payee_fleet_id).toBe(fleetId);
    await inCompany(member, null);
    for (const m of [0, 1]) await cardJobRun(db(), later(m * MIN));
    expect(sent(company!.payout_id)).toEqual([]);
    const bare = await admin.post(`/admin/payouts/${company!.payout_id}/paid`, {});
    expect([bare.status, bare.body["reason"]], JSON.stringify(bare.body)).toEqual([400, "reason_required"]);
    const res = await admin.post(`/admin/payouts/${company!.payout_id}/paid`, { reason: "Paid the company by bank transfer" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const line = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.paid").where("target_id", "=", company!.payout_id).executeTakeFirstOrThrow();
    expect(line.detail).toMatchObject({ fleetId, reason: "Paid the company by bank transfer" });
    const told = await db().selectFrom("notifications").select("data").where("subject_id", "=", member.id).where("kind", "=", "payout_sent").execute();
    expect(told.filter((r) => JSON.stringify(r.data).includes(company!.payout_id))).toEqual([]);
  });

  it("L on 0e266820: the debt stays his: a later payment to Movera settles only his own payout; the company's stays 70,00", async () => {
    const at = later(-15 * DAY);
    const add = async (kind: "trip" | "paid_to_movera", amount: number, cash: number | null, when: Date) => {
      const id = newId("ern", sim.clock.now.getTime() + ++n);
      await db().insertInto("earnings_entries").values({ entry_id: id, driver_id: member.id, trip_id: null, kind, currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: cash, payout_id: null, at: when }).execute();
      return id;
    };
    await add("trip", 17000, 20000, at); // pay-in-car: he holds 200, earns 170: owes Movera 30 (his own)
    await add("trip", 7000, null, new Date(at.getTime() + 60_000)); // card ride: the company's 70
    const paid = await add("paid_to_movera", 3000, null, later(-DAY)); // he pays Movera 30 after that week
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const rows = await db().selectFrom("payouts").select(["payout_id", "amount_minor", "payee_fleet_id"]).where("driver_id", "=", member.id).where("period_end", "<=", later(-7 * DAY)).where("status", "=", "pending").execute();
    const company = rows.find((r) => r.payee_fleet_id === fleetId)!;
    const own = rows.find((r) => r.payee_fleet_id === null)!;
    expect([Number(company.amount_minor), Number(own.amount_minor)]).toEqual([7000, 0]);
    const link = await db().selectFrom("earnings_entries").select("payout_id").where("entry_id", "=", paid).executeTakeFirstOrThrow();
    expect(link.payout_id).toBe(own.payout_id);
  });

  it("L on 8045e78c: a company payout BELOW zero never takes his later payment to Movera", async () => {
    const at = later(-15 * DAY);
    const add = async (kind: "trip" | "adjustment" | "paid_to_movera", amount: number, when: Date) => {
      const id = newId("ern", sim.clock.now.getTime() + ++n);
      await db().insertInto("earnings_entries").values({ entry_id: id, driver_id: member.id, trip_id: null, kind, currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: null, payout_id: null, at: when }).execute();
      return id;
    };
    await add("trip", 2000, at); // card ride: the company's 20
    await add("adjustment", -7000, new Date(at.getTime() + 60_000)); // taken back: the company's week is -50
    const paid = await add("paid_to_movera", 3000, later(-DAY)); // his own payment to Movera, later
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const company = await db().selectFrom("payouts").select(["payout_id", "amount_minor"]).where("driver_id", "=", member.id).where("payee_fleet_id", "=", fleetId).where("status", "=", "pending").executeTakeFirstOrThrow();
    expect(Number(company.amount_minor)).toBe(-5000);
    const link = await db().selectFrom("earnings_entries").select("payout_id").where("entry_id", "=", paid).executeTakeFirstOrThrow();
    expect(link.payout_id).not.toBe(company.payout_id);
  });
});
