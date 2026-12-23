import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePeriods } from "../../src/admin/payouts.js";
import { newId } from "../../src/ids.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * L-COMPANY-PAY, release 1a (supervisor NO on #486; leading 2026-12-23 08:53): each new earnings entry is stamped with
 * the company of that moment and its payee (all money of a member's time is the company's; only the cash in his hand and
 * its debt are his own). Payouts are NOT split in 1a and payouts_weekly_once stays; the readers already understand a
 * split payout (release 1b's database). Old header follows.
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
const sent = (payoutId: string) => fake.ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId);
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

const DAY = 86_400_000;
type Kind = "trip" | "tip" | "adjustment" | "bonus" | "pickup_pay" | "paid_to_movera";
const add = async (d: Driver, kind: Kind, amountMinor: number, at: Date, opts: { cash?: number; tripId?: string; idAt?: number } = {}) => {
  // idAt: the finish writes the ride line, pickup pay and bonus in one moment; real ids are that moment + random letters.
  const id = newId("ern", opts.idAt ?? sim.clock.now.getTime() + ++n);
  await db().insertInto("earnings_entries").values({ entry_id: id, driver_id: d.id, trip_id: opts.tripId ?? null, kind, currency: "SEK", amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: opts.cash ?? null, payout_id: null, at }).execute();
  return id;
};
const stampOf = (id: string) => db().selectFrom("earnings_entries").select(["earned_fleet_id", "payee_fleet_id", "payee_stamped"]).where("entry_id", "=", id).executeTakeFirstOrThrow();
const company = () => ({ earned_fleet_id: fleetId, payee_fleet_id: fleetId, payee_stamped: true });
const own = (earned: string | null) => ({ earned_fleet_id: earned, payee_fleet_id: null, payee_stamped: true });
/** One booked ride for the tests that need a trip id (a rider books one at a time); entries are cleared between tests. */
let rideId: string | null = null;
const aRide = async () => (rideId ??= (await (await sim.rider(0)).book()).tripId);

beforeEach(async () => {
  await db().deleteFrom("earnings_entries").where("driver_id", "=", member.id).where("payout_id", "is", null).execute();
});

describe("release 1a: whose money (supervisor point 2: all money of a member's time is the company's)", () => {
  it("card ride, bonus and hand entry of a member: the company's; the owner's and a driver's without a company: own", async () => {
    const card = await add(member, "trip", 16000, later(-DAY));
    const bonus = await add(member, "bonus", 5000, later(-DAY));
    const hand = await add(member, "adjustment", 1000, later(-DAY));
    const boss1 = await add(boss, "trip", 16000, later(-DAY));
    await inCompany(member, null);
    const alone = await add(member, "trip", 16000, later(-DAY));
    expect([await stampOf(card), await stampOf(bonus), await stampOf(hand)]).toEqual([company(), company(), company()]);
    expect([await stampOf(boss1), await stampOf(alone)]).toEqual([own(null), own(null)]);
  });

  it("pay-in-car: the cash in his hand and its debt are his own; 200,00 in the car of which 150,00 from the wallet is the company's", async () => {
    const debt = await add(member, "trip", 17000, later(-DAY), { cash: 20000 }); // he holds 200, earns 170: owes 30
    const wallet = await add(member, "trip", 16000, later(-DAY), { cash: 5000 }); // 50 cash, Movera owes him 110 more
    const paid = await add(member, "paid_to_movera", 3000, later(-DAY));
    expect([await stampOf(debt), await stampOf(wallet), await stampOf(paid)]).toEqual([own(fleetId), company(), own(fleetId)]);
  });

  it("L on 868fb53a: a member's pay-in-car ride of 244,00 with 50,00 from the wallet: the cash part's debt is his own, the wallet part (50,00 less its fee) the company's", async () => {
    const id = newId("ern", sim.clock.now.getTime() + ++n);
    // Rider pays 244,00: 194,00 in cash in the car, 50,00 from the wallet. Fee 20 % = 48,80; he earns 195,20 and holds 194,00.
    await db().insertInto("earnings_entries").values({ entry_id: id, driver_id: member.id, trip_id: null, kind: "trip", currency: "SEK", amount_minor: 19520, gross_minor: 24400, commission_minor: 4880, cash_minor: 19400, payout_id: null, at: later(-DAY) }).execute();
    const row = await db().selectFrom("earnings_entries").select(["payee_fleet_id", "own_net_minor", "amount_minor", "cash_minor"]).where("entry_id", "=", id).executeTakeFirstOrThrow();
    // His own: the fee on the 194,00 cash (38,80) he owes Movera. The company's: 50,00 less its fee 10,00 = 40,00.
    expect([row.payee_fleet_id, Number(row.own_net_minor)]).toEqual([fleetId, -3880]);
    expect(Number(row.amount_minor) - Number(row.cash_minor) - Number(row.own_net_minor)).toBe(4000);
  });

  it("L-COMPANY-LATE-LINES + Q61 (a): after the leaving a refund on his own cash ride stays his own, a card tip is the company's", async () => {
    const tripId = await aRide();
    const ride = await add(member, "trip", 17000, later(-2 * DAY), { cash: 20000, tripId });
    await inCompany(member, null);
    const refund = await add(member, "adjustment", -2000, later(-DAY), { tripId });
    const tip = await add(member, "tip", 1500, later(-DAY), { tripId });
    // Contract 0.18.255: a correction takes the ride entry's stamp (his own cash ride: his own); a card tip is the company's.
    expect([await stampOf(ride), await stampOf(refund), await stampOf(tip)]).toEqual([own(fleetId), own(fleetId), company()]);
  });

  it("L on 2d011af4: Movera's bonus and pickup pay on a member's pay-in-car ride, booked while he is a member, are the company's (not a correction)", async () => {
    const tripId = await aRide();
    const ride = await add(member, "trip", 17000, later(-2 * DAY), { cash: 20000, tripId });
    const bonus = await add(member, "bonus", 5000, later(-DAY), { tripId });
    const pickup = await add(member, "pickup_pay", 1500, later(-DAY), { tripId });
    expect([await stampOf(ride), await stampOf(bonus), await stampOf(pickup)]).toEqual([own(fleetId), company(), company()]);
  });

  it("L on 84282215: the ride line, pickup pay and bonus in ONE moment with real ids: a refund taken back copies the ride's own line, every run", async () => {
    const tripId = await aRide();
    const moment = later(-2 * DAY);
    for (let run = 0; run < 16; run++) {
      await db().deleteFrom("earnings_entries").where("trip_id", "=", tripId).execute();
      const lines: Array<[Kind, number, { cash?: number }]> = [["trip", 17000, { cash: 20000 }], ["pickup_pay", 1500, {}], ["bonus", 5000, {}]];
      if (run % 2 === 1) lines.reverse(); // both orders of writing
      const ids: Record<string, string> = {};
      for (const [kind, amount, o] of lines) ids[kind] = await add(member, kind, amount, moment, { ...o, tripId, idAt: moment.getTime() });
      const refund = await add(member, "adjustment", -2000, later(-DAY), { tripId });
      expect([run, await stampOf(ids["trip"]!), await stampOf(ids["bonus"]!), await stampOf(refund)]).toEqual([run, own(fleetId), company(), own(fleetId)]);
    }
  });

  it("Q61 (a): a refund taken back on a company card ride stays the company's, also after the leaving", async () => {
    const tripId = await aRide();
    const ride = await add(member, "trip", 17000, later(-2 * DAY), { tripId });
    await inCompany(member, null);
    const refund = await add(member, "adjustment", -2000, later(-DAY), { tripId });
    expect([await stampOf(ride), await stampOf(refund)]).toEqual([company(), company()]);
  });

  it("a ride from before the stamp keeps today's way: its later lines stay unstamped", async () => {
    const tripId = await aRide();
    const old = await add(member, "trip", 4000, later(-2 * DAY), { tripId });
    await db().transaction().execute(async (trx) => {
      await sql`SET LOCAL session_replication_role = replica`.execute(trx);
      await trx.updateTable("earnings_entries").set({ earned_fleet_id: null, payee_fleet_id: null, payee_stamped: false }).where("entry_id", "=", old).execute();
    });
    const later1 = await add(member, "adjustment", -500, later(-DAY), { tripId });
    expect(await stampOf(later1)).toEqual({ earned_fleet_id: null, payee_fleet_id: null, payee_stamped: false });
  });
});

describe("release 1a: no split yet; the week waits as today", () => {
  it("the week of joining: as today (the weekly job cuts at the joining, #482), no payee split; the company part waits", async () => {
    await account(member);
    await inCompany(member, null);
    await add(member, "trip", 3000, later(-15 * DAY));
    await inCompany(member, fleetId, later(-15 * DAY + 3_600_000));
    await add(member, "trip", 7000, later(-15 * DAY + 7_200_000));
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const rows = await db().selectFrom("payouts").select(["payout_id", "amount_minor", "payee_fleet_id", "payee_split"]).where("driver_id", "=", member.id).where("status", "=", "pending").execute();
    expect(rows.map((r) => [Number(r.amount_minor), r.payee_fleet_id, r.payee_split]).sort()).toEqual([[3000, null, false], [7000, null, false]]);
    for (const m of [0, 1]) await cardJobRun(db(), later(m * MIN));
    expect(sent(rows.find((r) => Number(r.amount_minor) === 7000)!.payout_id)).toEqual([]);
  });

  it("the older server's insert on this database: ON CONFLICT names payouts_weekly_once, which stays", async () => {
    const insert = () => sql`INSERT INTO payouts (payout_id, driver_id, currency, amount_minor, lines, trip_count, source, period_start, period_end, created_at)
      VALUES (${newId("pyt", sim.clock.now.getTime() + ++n)}, ${member.id}, 'SEK', 100, '[]', 0, 'weekly', '2020-01-06T07:00:00Z', '2020-01-13T07:00:00Z', now())
      ON CONFLICT (driver_id, period_start, currency) WHERE source = 'weekly' DO NOTHING`.execute(db());
    await insert();
    await insert();
    const rows = await db().selectFrom("payouts").select("payout_id").where("driver_id", "=", member.id).where("period_start", "=", new Date("2020-01-06T07:00:00Z")).execute();
    expect(rows).toHaveLength(1);
    await db().deleteFrom("payouts").where("payout_id", "=", rows[0]!.payout_id).execute();
  });
});

describe("release 1a's code on release 1b's database (new index, old one gone, split payouts waiting)", () => {
  const toB = () => sql`CREATE UNIQUE INDEX IF NOT EXISTS payouts_weekly_once_payee ON payouts (driver_id, period_start, currency, (coalesce(payee_fleet_id, ''))) WHERE source = 'weekly'; DROP INDEX IF EXISTS payouts_weekly_once`.execute(db());
  const backToA = () => sql`UPDATE payouts SET source = 'manual' WHERE payee_split AND source = 'weekly'; CREATE UNIQUE INDEX IF NOT EXISTS payouts_weekly_once ON payouts (driver_id, period_start, currency) WHERE source = 'weekly'; DROP INDEX IF EXISTS payouts_weekly_once_payee`.execute(db());
  const splitPayout = async (payee: string | null, amountMinor: number, entryIds: string[]) => {
    const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
    await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: member.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "weekly", status: "pending", period_start: new Date("2026-01-05T07:00:00Z"), period_end: new Date("2026-01-12T07:00:00Z"), note: null, created_by: null, created_at: sim.clock.now, payee_fleet_id: payee, payee_split: true }).execute();
    await db().updateTable("earnings_entries").set({ payout_id: payoutId }).where("entry_id", "in", entryIds).execute();
    return payoutId;
  };

  it("the own split payout of a member is sent; the company's waits, Mark as paid 409 while he is a member; the weekly job still runs", async () => {
    await toB();
    try {
      await account(member);
      const ownId = await splitPayout(null, 1200, [await add(member, "trip", 1200, new Date("2026-01-06T10:00:00Z"), { cash: 5000 })]);
      const companyId = await splitPayout(fleetId, 7000, [await add(member, "trip", 7000, new Date("2026-01-06T11:00:00Z"))]);
      for (const m of [0, 1, 2]) await cardJobRun(db(), later(m * MIN));
      expect(sent(ownId)).toHaveLength(1);
      expect(sent(companyId)).toEqual([]);
      const mark = await admin.post(`/admin/payouts/${companyId}/paid`, { reason: "Paid the company by bank transfer" });
      expect([mark.status, mark.body["reason"]]).toEqual([409, REASON]);
      await add(member, "trip", 500, later(-15 * DAY));
      await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    } finally {
      await backToA();
    }
  });

  it("after the leaving (supervisor point 4: the payee decides, never the entries' time): own split payout sent, company split payout marked paid to the company", async () => {
    await toB();
    try {
      await account(member);
      const inStay = new Date(sim.clock.now.getTime() - DAY);
      const ownId = await splitPayout(null, 1200, [await add(member, "trip", 1200, inStay, { cash: 5000 })]);
      const companyId = await splitPayout(fleetId, 7000, [await add(member, "trip", 7000, inStay)]);
      expect((await member.post("/driver/fleet/leave", {})).status).toBe(200);
      expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: false, reason: "The rest is the driver's" })).status).toBe(200);
      for (const m of [0, 1, 2]) await cardJobRun(db(), later(m * MIN));
      expect(sent(ownId)).toHaveLength(1);
      expect(sent(companyId)).toEqual([]);
      const res = await admin.post(`/admin/payouts/${companyId}/paid`, { reason: "Paid the company by bank transfer" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const line = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.paid").where("target_id", "=", companyId).executeTakeFirstOrThrow();
      expect(line.detail).toMatchObject({ fleetId });
    } finally {
      await backToA();
    }
  });
});

describe("L-COMPANY-PAY-MIXED-CORRECTION (in 0230 before it runs): a correction on a member's mixed ride is stamped like the ride", () => {
  it("L's ride 244,00 (194,00 cash, 50,00 wallet), 40,00 taken back: the company's, with -31,80 his own (the cash share)", async () => {
    await account(member);
    const tripId = await aRide();
    await db().deleteFrom("earnings_entries").where("trip_id", "=", tripId).execute();
    await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: member.id, trip_id: tripId, kind: "trip", currency: "SEK", amount_minor: 19520, gross_minor: 24400, commission_minor: 4880, cash_minor: 19400, payout_id: null, at: later(-7_200_000) }).execute();
    const back = await add(member, "adjustment", -4000, later(-3_600_000), { tripId });
    const row = await db().selectFrom("earnings_entries").select(["payee_fleet_id", "earned_fleet_id", "own_net_minor", "payee_stamped"]).where("entry_id", "=", back).executeTakeFirstOrThrow();
    expect({ ...row, own_net_minor: Number(row.own_net_minor) }).toEqual({ payee_fleet_id: fleetId, earned_fleet_id: fleetId, own_net_minor: -3180, payee_stamped: true });
  });
  it("a correction on a card ride of a member stays wholly the company's; on his all-cash ride wholly his own", async () => {
    await account(member);
    const card = await aRide();
    await db().deleteFrom("earnings_entries").where("trip_id", "=", card).execute();
    await add(member, "trip", 16000, later(-7_200_000), { tripId: card });
    const back = await add(member, "adjustment", -4000, later(-3_600_000), { tripId: card });
    expect(await db().selectFrom("earnings_entries").select(["payee_fleet_id", "own_net_minor"]).where("entry_id", "=", back).executeTakeFirstOrThrow()).toEqual({ payee_fleet_id: fleetId, own_net_minor: null });
  });
});

describe("owner decision 312: a paid cleaning fee goes the way all his money goes (written today as a hand entry on the ride)", () => {
  it("a member's ride: the company; with no company: the driver; after the leaving: by the ride's own time (the company)", async () => {
    const tripId = await aRide();
    try {
      const ride = await add(member, "trip", 16000, later(-2 * DAY), { tripId });
      const fee = await add(member, "adjustment", 50000, later(-DAY), { tripId });
      expect([await stampOf(ride), await stampOf(fee)]).toEqual([company(), company()]);
      await inCompany(member, null); // he leaves: the fee of a ride made as a member stays the company's
      const late = await add(member, "adjustment", 30000, later(-MIN), { tripId });
      expect(await stampOf(late)).toEqual(company());
      await db().deleteFrom("earnings_entries").where("driver_id", "=", member.id).where("payout_id", "is", null).execute();
      const soloRide = await add(member, "trip", 16000, later(-2 * MIN), { tripId }); // no company at the ride
      const soloFee = await add(member, "adjustment", 50000, later(-MIN), { tripId });
      expect([await stampOf(soloRide), await stampOf(soloFee)]).toEqual([own(null), own(null)]);
    } finally {
      await inCompany(member, fleetId);
    }
  });
});
