import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePeriods } from "../../src/admin/payouts.js";
import { NET_PER_DRIVER } from "../../src/admin/driversOwing.js";
import { netByDriver } from "../../src/drivers/owes.js";
import { olderOwes } from "../../src/payments/connect.js";
import { companyStopAlerts } from "../../src/payments/companyStop.js";
import { newId } from "../../src/ids.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { bookAndAccept, drive, PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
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

describe("release 1b: the week of joining is split", () => {
  it("the week of joining: cut at the joining (#482); the company part is a split payout of the company and waits", async () => {
    await account(member);
    await inCompany(member, null);
    await add(member, "trip", 3000, later(-15 * DAY));
    await inCompany(member, fleetId, later(-15 * DAY + 3_600_000));
    await add(member, "trip", 7000, later(-15 * DAY + 7_200_000));
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const rows = await db().selectFrom("payouts").select(["payout_id", "amount_minor", "payee_fleet_id", "payee_split"]).where("driver_id", "=", member.id).where("status", "=", "pending").execute();
    expect(rows.map((r) => [Number(r.amount_minor), r.payee_fleet_id, r.payee_split]).sort()).toEqual([[3000, null, true], [7000, fleetId, true]]);
    for (const m of [0, 1]) await cardJobRun(db(), later(m * MIN));
    expect(sent(rows.find((r) => Number(r.amount_minor) === 7000)!.payout_id)).toEqual([]);
    expect(sent(rows.find((r) => Number(r.amount_minor) === 3000)!.payout_id)).toHaveLength(1);
  });

  it("on the 1b database the insert names no index (1a and 1b code): one payout per payee and period, a second of the same payee is ignored", async () => {
    const insert = (payee: string | null) => sql`INSERT INTO payouts (payout_id, driver_id, currency, amount_minor, lines, trip_count, source, period_start, period_end, created_at, payee_fleet_id, payee_split)
      VALUES (${newId("pyt", sim.clock.now.getTime() + ++n)}, ${member.id}, 'SEK', 100, '[]', 0, 'weekly', '2020-01-06T07:00:00Z', '2020-01-13T07:00:00Z', now(), ${payee}, true)
      ON CONFLICT DO NOTHING`.execute(db());
    for (const payee of [null, fleetId, null, fleetId]) await insert(payee);
    const rows = await db().selectFrom("payouts").select(["payout_id", "payee_fleet_id"]).where("driver_id", "=", member.id).where("period_start", "=", new Date("2020-01-06T07:00:00Z")).execute();
    expect(rows.map((r) => r.payee_fleet_id).sort()).toEqual([fleetId, null].sort());
    await db().updateTable("payouts").set({ source: "manual" }).where("payout_id", "in", rows.map((r) => r.payout_id)).execute();
  });
});

describe("release 1b: split payouts waiting (the payee decides)", () => {
  const splitPayout = async (payee: string | null, amountMinor: number, entryIds: string[]) => {
    const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
    await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: member.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "weekly", status: "pending", period_start: new Date("2026-01-05T07:00:00Z"), period_end: new Date("2026-01-12T07:00:00Z"), note: null, created_by: null, created_at: sim.clock.now, payee_fleet_id: payee, payee_split: true }).execute();
    await db().updateTable("earnings_entries").set({ payout_id: payoutId }).where("entry_id", "in", entryIds).execute();
    return payoutId;
  };

  it("the own split payout of a member is sent; the company's waits, Mark as paid 409 while he is a member; the weekly job still runs", async () => {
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
  });

  it("after the leaving (supervisor point 4: the payee decides, never the entries' time): own split payout sent, company split payout marked paid to the company", async () => {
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
  });
});

describe("release 1b: one weekly payout per payee (0232; split on)", () => {
  it("a member's week: the company's card ride and wallet part in the company's payout, his cash debt in his own, one period", async () => {
    await account(member);
    await db().updateTable("payouts").set({ source: "manual" }).where("driver_id", "=", member.id).execute(); // earlier tests' weeks
    const at = later(-15 * DAY + 7_200_000);
    const card = await add(member, "trip", 16000, at);
    const mixedId = newId("ern", sim.clock.now.getTime() + ++n);
    await db().insertInto("earnings_entries").values({ entry_id: mixedId, driver_id: member.id, trip_id: null, kind: "trip", currency: "SEK", amount_minor: 19520, gross_minor: 24400, commission_minor: 4880, cash_minor: 19400, payout_id: null, at }).execute();
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const rows = await db().selectFrom("payouts").select(["payout_id", "amount_minor", "payee_fleet_id", "payee_split", "period_start"]).where("driver_id", "=", member.id).where("source", "=", "weekly").execute();
    expect(rows.map((r) => [r.payee_fleet_id, r.payee_split, Number(r.amount_minor)]).sort()).toEqual([[fleetId, true, 20000], [null, true, -3880]].sort());
    expect(new Set(rows.map((r) => r.period_start!.getTime())).size).toBe(1);
    // Every entry belongs to exactly one payout; the money of the ride is whole (own + company = its net 120).
    const unlinked = await db().selectFrom("earnings_entries").select("entry_id").where("driver_id", "=", member.id).where("payout_id", "is", null).where("at", ">", new Date(0)).execute();
    expect(unlinked).toEqual([]);
    const linked = await db().selectFrom("earnings_entries").select(["payout_id", "amount_minor", "cash_minor"]).where("payout_id", "in", rows.map((r) => r.payout_id)).execute();
    expect(linked.reduce((s, e) => s + Number(e.amount_minor) - Number(e.cash_minor ?? 0), 0)).toBe(16000 + 120);
    expect((await stampOf(card)).payee_fleet_id).toBe(fleetId);
  });
});

describe("release 1b, supervisor point 3: the company's money and debt are never the driver's own", () => {
  const payout = async (payee: string | null, amountMinor: number, periodStart: Date) => {
    const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
    await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: member.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 0, source: "manual", status: "pending", period_start: periodStart, period_end: new Date(periodStart.getTime() + 7 * DAY), created_at: sim.clock.now, payee_fleet_id: payee, payee_split: true }).execute();
    return payoutId;
  };
  const net = async () => (await netByDriver(db(), [member.id], "SEK")).get(member.id) ?? 0;
  const owingRow = async () => (await sql<{ net: string }>`SELECT net FROM (${NET_PER_DRIVER}) n WHERE n.driver_id = ${member.id} AND n.currency = 'SEK'`.execute(db())).rows.map((r) => Number(r.net));

  it("his debt is only his own: a company card ride does not pay it, a company payout below 0 is not his", async () => {
    await account(member);
    await add(member, "trip", 17000, later(-DAY), { cash: 20000 }); // his own: he owes 30,00
    await add(member, "trip", 16000, later(-DAY)); // the company's card ride: Movera owes the company 160,00
    await payout(fleetId, -5000, later(-30 * DAY)); // the company's refunds came out below 0
    expect(await net()).toBe(-3000);
    expect(await owingRow()).toEqual([-3000]);
    // An older company payout below 0 is never taken from his own payout (it is carried to the company's).
    expect(await olderOwes(db(), member.id, "SEK", later(0))).toBe(0);
    await payout(null, -1200, later(-30 * DAY)); // his own older rest below 0 still counts
    expect(await olderOwes(db(), member.id, "SEK", later(0))).toBe(1200);
    await db().updateTable("payouts").set({ status: "paid" }).where("driver_id", "=", member.id).where("status", "=", "pending").execute();
  });

  it("the mixed ride: only his own share (the fee on his cash) is his debt; the wallet part is the company's", async () => {
    await account(member);
    const mixedId = newId("ern", sim.clock.now.getTime() + ++n);
    await db().insertInto("earnings_entries").values({ entry_id: mixedId, driver_id: member.id, trip_id: null, kind: "trip", currency: "SEK", amount_minor: 19520, gross_minor: 24400, commission_minor: 4880, cash_minor: 19400, payout_id: null, at: later(-DAY) }).execute();
    expect(await net()).toBe(-3880);
    expect(await owingRow()).toEqual([-3880]);
  });
});

describe("release 1b, supervisor point 5: company money never waits without an open alert", () => {
  const openAlerts = async () => (await db().selectFrom("card_alerts").select(["alert_key", "title"]).where("driver_id", "=", member.id).where("solved_at", "is", null).execute()).map((a) => a.alert_key);
  const companyWaits = async () => {
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    for (const m of [0, 1]) await cardJobRun(db(), later(m * MIN));
    await companyStopAlerts(db(), later(2 * MIN));
  };

  it("(a) he leaves with the company's money (70,00) and a bigger cash debt of his own (100,00): an alert is open while it waits", async () => {
    await account(member);
    await add(member, "trip", 7000, later(-15 * DAY + 3_600_000)); // the company's card ride
    await add(member, "trip", 10000, later(-15 * DAY + 7_200_000), { cash: 20000 }); // his own: he owes 100,00
    expect((await member.post("/driver/fleet/leave", {})).status).toBe(200);
    // The leaving pauses his payouts (the company's money waits), although his own debt is bigger than it.
    expect((await db().selectFrom("drivers").select("payout_hold_at").where("driver_id", "=", member.id).executeTakeFirstOrThrow()).payout_hold_at).not.toBeNull();
    await companyWaits();
    expect(await openAlerts()).toEqual([`company_payout_stop:${member.id}:${fleetId}`]);
    // After the release his own goes; the company's split payout waits, and the alert stays open while it does.
    expect((await admin.post(`/admin/drivers/${member.id}/payout-hold`, { held: false, reason: "His own debt is his; the company's money waits" })).status).toBe(200);
    await companyWaits();
    const company = await db().selectFrom("payouts").select(["payout_id", "amount_minor"]).where("driver_id", "=", member.id).where("payee_fleet_id", "=", fleetId).where("status", "=", "pending").execute();
    expect(company.map((p) => Number(p.amount_minor))).toEqual([7000]);
    expect(sent(company[0]!.payout_id)).toEqual([]);
    expect(await openAlerts()).toEqual([`company_payout_stop:${member.id}:${fleetId}`]);
  });

  it("(b) a card tip on a company ride after he left with nothing waiting: the tip is the company's and an alert opens", async () => {
    await account(member);
    const tripId = await aRide();
    await add(member, "trip", 17000, later(-20 * DAY), { cash: 20000, tripId }); // his own cash ride, nothing for the company
    expect((await member.post("/driver/fleet/leave", {})).status).toBe(200);
    expect(await openAlerts()).toEqual([]);
    const tip = await add(member, "tip", 1500, later(-15 * DAY + 3_600_000), { tripId });
    expect((await stampOf(tip)).payee_fleet_id).toBe(fleetId);
    await companyWaits();
    expect(await openAlerts()).toEqual([`company_payout_stop:${member.id}:${fleetId}`]);
  });

  it("(c) a member becomes the owner: the company's money waiting with him is now his as owner and is sent; no alert", async () => {
    await account(member);
    const ride = await add(member, "trip", 7000, later(-15 * DAY + 3_600_000)); // stamped for the company while a member
    await companyOwner(member);
    await companyWaits();
    const { payout_id } = await db().selectFrom("earnings_entries").select("payout_id").where("entry_id", "=", ride).executeTakeFirstOrThrow();
    const payout = await db().selectFrom("payouts").select(["payout_id", "payee_fleet_id"]).where("payout_id", "=", payout_id!).executeTakeFirstOrThrow();
    expect(payout.payee_fleet_id).toBe(fleetId);
    expect(sent(payout.payout_id)).toHaveLength(1);
    expect(await openAlerts()).toEqual([]);
  });
});

describe("release 1b, supervisor point 7: the views send Payout.payee and memberLines; the week call gives his own", () => {
  it("member: both payouts of the week with their payee (no memberLines for him); the week call his own; the admin sees the company's memberLines", async () => {
    await account(member);
    // Earlier tests' payouts of this driver are moved out of this week (the week call reads by period start).
    await db().updateTable("payouts").set({ source: "manual", period_start: new Date("2020-01-06T07:00:00Z"), period_end: new Date("2020-01-13T07:00:00Z") }).where("driver_id", "=", member.id).execute();
    await add(member, "trip", 16000, later(-15 * DAY + 3_600_000)); // the company's card ride
    await add(member, "trip", 17000, later(-15 * DAY + 7_200_000), { cash: 20000 }); // his own: owes 30,00
    await db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));
    const rows = await db().selectFrom("payouts").select(["payout_id", "payee_fleet_id", "period_start"]).where("driver_id", "=", member.id).where("source", "=", "weekly").execute();
    expect(rows).toHaveLength(2);
    const companyId = rows.find((r) => r.payee_fleet_id !== null)!.payout_id;
    const ownId = rows.find((r) => r.payee_fleet_id === null)!.payout_id;
    const fleetName = (await db().selectFrom("fleets").select("name").where("fleet_id", "=", fleetId).executeTakeFirstOrThrow()).name;
    type View = { payoutId: string; payee?: { kind: string; name: string; fleetId?: string }; memberLines?: unknown };
    const mine = (await member.get("/driver/payouts")).body["items"] as View[];
    const own = mine.find((p) => p["payoutId"] === ownId)!;
    const theirs = mine.find((p) => p["payoutId"] === companyId)!;
    expect(own["payee"]).toMatchObject({ kind: "driver" });
    expect(typeof own["payee"]?.["name"]).toBe("string");
    expect(theirs["payee"]).toEqual({ kind: "company", fleetId, name: fleetName });
    expect([own["memberLines"], theirs["memberLines"]]).toEqual([undefined, undefined]);
    const week = await member.get(`/driver/payouts/week?periodStart=${encodeURIComponent(rows[0]!.period_start!.toISOString())}`);
    expect([week.status, week.body["payoutId"], week.body["payee"]?.["kind"]]).toEqual([200, ownId, "driver"]);
    // v0.18.263 driverPayoutDetails.weekReadPayee: payee picks one of the two; none of that kind: 404; another value: 400.
    const weekOf = (payee: string) => member.get(`/driver/payouts/week?periodStart=${encodeURIComponent(rows[0]!.period_start!.toISOString())}&payee=${payee}`);
    const [d, c, bad] = [await weekOf("driver"), await weekOf("company"), await weekOf("fleet")];
    expect([d.status, d.body["payoutId"], c.status, c.body["payoutId"], c.body["payee"]?.["kind"], c.body["memberLines"]]).toEqual([200, ownId, 200, companyId, "company", undefined]);
    expect([bad.status, bad.body["code"]]).toEqual([400, "invalid_request"]);
    await db().updateTable("payouts").set({ period_start: new Date("2020-01-06T07:00:00Z") }).where("payout_id", "=", companyId).execute();
    const none = await weekOf("company");
    expect([none.status, none.body["reason"]]).toEqual([404, "payout_not_found"]);
    const seen = await admin.get(`/admin/payouts?driverId=${member.id}`);
    const company = (seen.body["items"] as View[]).find((p) => p["payoutId"] === companyId)!;
    expect(company["payee"]).toEqual({ kind: "company", fleetId, name: fleetName });
    expect(company["memberLines"]).toEqual([{ driverId: member.id, driverName: expect.any(String), amount: { amountMinor: 16000, currency: "SEK" }, tripCount: 1 }]);
    expect((seen.body["items"] as View[]).find((p) => p["payoutId"] === ownId)!["memberLines"]).toBeUndefined();
  });
});

describe("L NO on e9002b8f (1): a correction on a mixed ride is split like the ride, the same before and after closing", () => {
  // L's ride: 244,00, of which 194,00 cash and 50,00 from the wallet; fee 48,80; then 40,00 taken back from the driver.
  const mixedRide = async (tripId: string, at: Date) => {
    const id = newId("ern", sim.clock.now.getTime() + ++n);
    await db().insertInto("earnings_entries").values({ entry_id: id, driver_id: member.id, trip_id: tripId, kind: "trip", currency: "SEK", amount_minor: 19520, gross_minor: 24400, commission_minor: 4880, cash_minor: 19400, payout_id: null, at }).execute();
    return id;
  };
  // Own part of the take-back = 40,00 x 194/244 (the ride's cash share) = 31,80; the company's = 8,20.
  const parts = async (tripId: string) => {
    const rows = await db().selectFrom("earnings_entries").select(["kind", "amount_minor", "cash_minor", "payee_fleet_id", "own_net_minor"]).where("trip_id", "=", tripId).execute();
    let own = 0;
    let company = 0;
    for (const r of rows) {
      const net = Number(r.amount_minor) - (r.kind === "trip" ? Number(r.cash_minor ?? 0) : 0);
      if (r.payee_fleet_id === null) own += net;
      else {
        const o = r.own_net_minor === null ? 0 : Number(r.own_net_minor);
        own += o;
        company += net - o;
      }
    }
    return { own, company };
  };
  const close = () => db().transaction().execute((trx) => closePeriods(trx, sim.clock.now));

  it("taken back BEFORE closing: own -38,80 - 31,80 = -70,60, company 40,00 - 8,20 = 31,80", async () => {
    await account(member);
    await db().updateTable("payouts").set({ source: "manual", period_start: new Date("2020-01-06T07:00:00Z"), period_end: new Date("2020-01-13T07:00:00Z") }).where("driver_id", "=", member.id).execute();
    const tripId = await aRide();
    await db().deleteFrom("earnings_entries").where("trip_id", "=", tripId).execute();
    await mixedRide(tripId, later(-15 * DAY + 3_600_000));
    await add(member, "adjustment", -4000, later(-15 * DAY + 7_200_000), { tripId });
    expect(await parts(tripId)).toEqual({ own: -7060, company: 3180 });
    await close();
    expect(await parts(tripId)).toEqual({ own: -7060, company: 3180 });
  });

  it("taken back AFTER closing: the same split", async () => {
    await account(member);
    await db().updateTable("payouts").set({ source: "manual", period_start: new Date("2020-01-06T07:00:00Z"), period_end: new Date("2020-01-13T07:00:00Z") }).where("driver_id", "=", member.id).execute();
    const tripId = await aRide();
    await db().deleteFrom("earnings_entries").where("trip_id", "=", tripId).execute();
    await mixedRide(tripId, later(-15 * DAY + 3_600_000));
    await close();
    expect(await parts(tripId)).toEqual({ own: -3880, company: 4000 });
    await add(member, "adjustment", -4000, later(-DAY), { tripId });
    expect(await parts(tripId)).toEqual({ own: -7060, company: 3180 });
  });
});

describe("L NO on e9002b8f: a member's REAL ride, then the real weekly closing", () => {
  it("the app's ride end stamps every line for the company (the member's ride), and the closing puts each in the payout of its payee", async () => {
    await account(member);
    await db().updateTable("payouts").set({ source: "manual", period_start: new Date("2020-01-06T07:00:00Z"), period_end: new Date("2020-01-13T07:00:00Z") }).where("driver_id", "=", member.id).execute();
    const rider = await sim.rider(2);
    // Only the member is online for this ride (the boss is the company's owner and would get the offer too).
    const bossProfile = (await boss.get("/driver/profile")).body;
    await boss.post("/driver/availability", { expectedVersion: bossProfile["version"], onlineStatus: "offline" });
    // An earlier test's leaving may have taken his company car: he picks an approved car of the company again.
    if ((await db().selectFrom("drivers").select("vehicle_id").where("driver_id", "=", member.id).executeTakeFirstOrThrow()).vehicle_id === null) {
      const car = await db().selectFrom("vehicles").select("vehicle_id").where("fleet_id", "=", fleetId).where("status", "=", "approved").executeTakeFirstOrThrow();
      await db().updateTable("vehicles").set({ driver_id: member.id }).where("vehicle_id", "=", car.vehicle_id).execute();
      await db().updateTable("drivers").set({ vehicle_id: car.vehicle_id }).where("driver_id", "=", member.id).execute();
    }
    await member.goOnline(PLACES.nearSergels);
    const { tripId } = await bookAndAccept(sim, rider, member);
    await drive(member, tripId, "in_trip");
    const done = await member.command(tripId, "complete");
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const lines = await db().selectFrom("earnings_entries").select(["entry_id", "kind", "payee_fleet_id", "earned_fleet_id", "payee_stamped", "own_net_minor", "cash_minor"]).where("trip_id", "=", tripId).execute();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.payee_stamped && l.earned_fleet_id === fleetId)).toBe(true);
    const tripLine = lines.find((l) => l.kind === "trip")!;
    const method = (await db().selectFrom("trips").select("payment_method").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).payment_method;
    // A card ride of a member: the company's; a pay-in-car ride: his own (all in his hand) or split (with a wallet part).
    if (method !== "cash") expect(tripLine.payee_fleet_id).toBe(fleetId);
    // The real closing, a week on: every line is in a payout whose payee is the line's own.
    await db().transaction().execute((trx) => closePeriods(trx, new Date(sim.clock.now.getTime() + 15 * DAY)));
    const placed = await db().selectFrom("earnings_entries as e").innerJoin("payouts as p", "p.payout_id", "e.payout_id").select(["e.entry_id", "e.payee_fleet_id", "p.payee_fleet_id as payout_payee", "p.payee_split"]).where("e.trip_id", "=", tripId).execute();
    expect(placed.length).toBeGreaterThanOrEqual(lines.length);
    expect(placed.every((l) => l.payee_split && l.payee_fleet_id === l.payout_payee)).toBe(true);
  });
});

describe("L NO on e9002b8f (2): a company payout below 0 raises an alert", () => {
  it("the company's split payout of -50,00 (its refunds) waits with an open alert; settled, the alert closes", async () => {
    await account(member);
    const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
    await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: member.id, zone_id: "Z001", currency: "SEK", amount_minor: -5000, lines: JSON.stringify([]), trip_count: 0, source: "manual", status: "pending", period_start: later(-15 * DAY), period_end: later(-8 * DAY), created_at: sim.clock.now, payee_fleet_id: fleetId, payee_split: true }).execute();
    await companyStopAlerts(db(), later(MIN));
    const open = await db().selectFrom("card_alerts").select(["alert_key", "detail"]).where("driver_id", "=", member.id).where("solved_at", "is", null).execute();
    expect(open.map((a) => a.alert_key)).toEqual([`company_payout_stop:${member.id}:${fleetId}`]);
    expect(open[0]!.detail).toContain("below 0");
    await db().updateTable("payouts").set({ status: "paid" }).where("payout_id", "=", payoutId).execute();
    await companyStopAlerts(db(), later(2 * MIN));
    expect(await db().selectFrom("card_alerts").select("alert_key").where("driver_id", "=", member.id).where("solved_at", "is", null).execute()).toEqual([]);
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
