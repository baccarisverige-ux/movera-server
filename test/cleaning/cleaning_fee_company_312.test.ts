import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closePeriods } from "../../src/admin/payouts.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { bookAndAccept, drive, newKey, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { insertTrip } from "../support/seed.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * Owner decision 312 (2026-12-23): a company member's PAID cleaning fee goes to the COMPANY, the way all his money goes;
 * with no company it goes to the driver; Movera takes nothing. After he leaves the company, it goes by the RIDE's own
 * time, not by the time the customer paid.
 * "Goes to the company" is read as the company stop does it (src/payments/companyStop.ts): the payout that holds the fee
 * is never transferred to the driver. "Goes to the driver": it is transferred to him, the fee in its amount.
 * Case 3 runs on a real finished ride: its stamp (release 1a, 0230) is proven here; its payout needs release 1b (it.fails
 * until that join). The last test is L's known gap (a ride from before the stamp), it.fails for the release boss.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let boss: Driver;
let member: Driver;
let solo: Driver;
let admin: Admin;
let finance: Admin;
let fleetId: string;
const H = 3_600_000;
const DAY = 24 * H;
const db = () => sim.database.db;
const pm = () => `pm_card__${rider.id}`;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const LONG_AGO = new Date("2025-06-01T00:00:00Z");

const account = (d: Driver) =>
  db().insertInto("driver_payout_accounts").values({ driver_id: d.id, account_id: `acct_cf_${d.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status: "active" })).execute();
const inCompany = (d: Driver, id: string | null) => db().updateTable("drivers").set({ fleet_id: id, fleet_linked_at: id === null ? null : LONG_AGO }).where("driver_id", "=", d.id).execute();
const transfersOf = (payoutId: string) => fake.ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId);

/** A completed card ride of the rider, driven by `d`, ended an hour ago, in Z001 (SEK). */
async function finishedTrip(d: Driver): Promise<string> {
  await db().updateTable("trips").set({ status: "completed" }).where("rider_id", "=", rider.id).where("status", "not in", ["completed", "cancelled_by_rider", "cancelled_by_driver", "cancelled_by_admin", "cancelled_by_system", "no_show", "expired", "failed"]).execute();
  const tripId = await insertTrip(db(), rider.id, { status: "completed", driverId: d.id });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", payment_method_id: pm(), ended_at: new Date(sim.clock.now.getTime() - H) }).where("trip_id", "=", tripId).execute();
  return tripId;
}

/** A REAL finished ride of the rider with the driver `d` (book, accept, drive, complete): its ride line is written by the
 * finish, as in production. The rider's card is set on it after (the cleaning fee is paid by card). */
async function realRide(d: Driver): Promise<string> {
  await db().updateTable("trips").set({ status: "completed" }).where("rider_id", "=", rider.id).where("status", "not in", ["completed", "cancelled_by_rider", "cancelled_by_driver", "cancelled_by_admin", "cancelled_by_system", "no_show", "expired", "failed"]).execute();
  // Only `d` is free for the offer: the other drivers are offline for the booking, then back as they were.
  const others = [boss, member, solo].filter((o) => o.id !== d.id).map((o) => o.id);
  const before = await db().selectFrom("drivers").select(["driver_id", "online_status"]).where("driver_id", "in", others).execute();
  await db().updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "in", others).execute();
  await db().updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", d.id).execute();
  await d.moveTo(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, d);
  for (const b of before) await db().updateTable("drivers").set({ online_status: b.online_status }).where("driver_id", "=", b.driver_id).execute();
  await drive(d, tripId, "in_trip");
  await sim.advance(60);
  await d.moveTo(PLACES.medborgar);
  const done = await d.command(tripId, "complete", {});
  expect(done.body["status"], JSON.stringify(done.body)).toBe("completed");
  await db().updateTable("trips").set({ payment_method_id: pm() }).where("trip_id", "=", tripId).execute();
  return tripId;
}

/** The driver `d` asks a cleaning fee on `tripId` and support approves `amount`. */
async function approved(d: Driver, tripId: string, amount: number): Promise<string> {
  const form = new FormData();
  form.append("amountMinor", String(amount));
  form.append("words", "Vomit on the back seat");
  form.append("photos", new Blob([JPEG], { type: "image/jpeg" }), "seat.jpg");
  const res = await fetch(`${sim.base}/driver/trips/${tripId}/cleaning-claim`, { method: "POST", headers: { authorization: `Bearer ${d.token}`, "idempotency-key": newKey("clean") }, body: form });
  const body = (await res.json()) as Json;
  expect(res.status, JSON.stringify(body)).toBe(201);
  const claimId = body["claimId"] as string;
  expect((await finance.post(`/admin/cleaning-claims/${claimId}/approve`, { amountMinor: amount, note: "photos show it" })).status).toBe(200);
  return claimId;
}

/** The customer pays with her own tap; the claim is paid. */
async function pay(claimId: string): Promise<void> {
  const res = await rider.post(`/rider/cleaning-claims/${claimId}/pay`, {});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** The cleaning_fee entry of the trip: its payout (null = in none yet). */
const feeEntry = (tripId: string) => db().selectFrom("earnings_entries").select(["entry_id", "amount_minor", "payout_id", "at"]).where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).executeTakeFirstOrThrow();

/** The card and payout jobs, run a little after `at`. */
async function jobs(at: Date): Promise<void> {
  for (const m of [1, 2, 3]) {
    const t = new Date(at.getTime() + m * 60_000);
    await cardJobRun(db(), t);
    await transferRun(db(), t);
  }
}

/** A payout by hand over the last 30 days of the driver `d`. */
async function payoutByHand(d: Driver): Promise<string> {
  await sim.advance(1); // the fee is dated now; a payout covers the time before its end
  const res = await admin.post("/admin/payouts", { driverId: d.id, from: new Date(sim.clock.now.getTime() - 30 * DAY).toISOString(), to: sim.clock.now.toISOString(), approvalAware: true });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["payoutId"] as string;
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  boss = await sim.driver(0, PLACES.nearSergels);
  member = await sim.driver(1, PLACES.nearSergels);
  solo = await sim.driver(2, PLACES.nearSergels);
  admin = await sim.owner();
  finance = await sim.admin("finance");
  fleetId = (await db().selectFrom("fleets").select("fleet_id").where("owner_driver_id", "=", boss.id).executeTakeFirstOrThrow()).fleet_id;
  await db().insertInto("rider_cards").values({ payment_method_id: pm(), rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
  // Claims on, and charging on as after its release (an admin cannot publish chargeOn true yet: chargeNotReleased.ts).
  await sim.publish(admin, "pricing", "Z001", (d) => ({ ...d, fees: { ...(d["fees"] as Json), cleaningClaims: { on: true, chargeOn: false, askWithinHours: 24 } } }));
  await db().updateTable("config_live").set({ document: sql`jsonb_set(document, '{fees,cleaningClaims,chargeOn}', 'true')` }).where("doc", "=", "pricing").where("zone_id", "=", "Z001").execute();
  forgetLiveDocuments();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await account(member);
  await account(solo);
  await inCompany(solo, null);
  await inCompany(member, fleetId);
  // Each test starts clean, as company_payout_stop.test.ts does: a leaving with money still waiting would pause all of
  // it and hide the fee's own way. No payout holds or leaving lines (the audit is append only), earlier payouts closed,
  // earlier open entries out of the way, one weekly payout per week free again.
  await db().transaction().execute(async (trx) => {
    await sql`SET LOCAL session_replication_role = replica`.execute(trx);
    await trx.deleteFrom("admin_audit").where("action", "=", "payout.hold").where("target_id", "in", [member.id, solo.id]).execute();
  });
  await db().deleteFrom("card_alerts").execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "in", ["pending", "pending_approval"]).execute();
  await db().updateTable("payouts").set({ source: "manual" }).where("driver_id", "in", [member.id, solo.id]).where("source", "=", "weekly").execute();
  await db().updateTable("earnings_entries").set({ at: new Date(0), amount_minor: 0, cash_minor: 0 }).where("driver_id", "in", [member.id, solo.id]).where("payout_id", "is", null).execute();
  await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "in", [member.id, solo.id]).execute();
});

describe("owner decision 312: whose is a paid cleaning fee", () => {
  it("a company member: the payout that holds the fee goes to the company (never transferred to him)", async () => {
    const tripId = await finishedTrip(member);
    await pay(await approved(member, tripId, 30_000));
    const payoutId = await payoutByHand(member);
    expect((await feeEntry(tripId)).payout_id).toBe(payoutId);
    await jobs(sim.clock.now);
    expect(transfersOf(payoutId)).toHaveLength(0);
    const row = await db().selectFrom("payouts").select(["status"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
    expect(row.status).toBe("pending");
    const alert = await db().selectFrom("card_alerts").select("alert_key").where("driver_id", "=", member.id).where("alert_key", "like", "company_payout_stop:%").execute();
    expect(alert.length).toBeGreaterThan(0);
  });

  it("no company: the fee goes to the driver, in the payout transferred to him", async () => {
    const tripId = await finishedTrip(solo);
    await pay(await approved(solo, tripId, 30_000));
    const payoutId = await payoutByHand(solo);
    expect((await feeEntry(tripId)).payout_id).toBe(payoutId);
    await jobs(sim.clock.now);
    const sent = transfersOf(payoutId);
    expect(sent).toHaveLength(1);
    const row = await db().selectFrom("payouts").select(["amount_minor", "lines"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
    const lines = (typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines) as { code: string; amountMinor: number }[];
    expect(lines.filter((l) => l.code === "cleaning_fee")).toEqual([{ code: "cleaning_fee", amountMinor: 30_000 }]);
  });

  // Case 3 on a REAL finished ride (L on b5218a2d: a hand-made trip has no ride line, so the stamp has nothing to follow).
  // Release 1a (0230_payee_stamp, joined from main c357984c) stamps each new entry with its payee; a later line of a ride
  // takes the ride's company. So the fee paid after the leaving is stamped with the company of the ride's time.
  it("ride in the company, he leaves, THEN the customer pays: the fee is stamped with the ride's company (release 1a)", async () => {
    await inCompany(solo, fleetId); // the driver without a company joins it for this ride
    const tripId = await realRide(solo);
    const ride = await db().selectFrom("earnings_entries").select(["earned_fleet_id", "payee_stamped"]).where("trip_id", "=", tripId).where("kind", "=", "trip").executeTakeFirstOrThrow();
    expect(ride).toEqual({ earned_fleet_id: fleetId, payee_stamped: true });
    const claimId = await approved(solo, tripId, 30_000);
    expect((await solo.post("/driver/fleet/leave", {})).status).toBe(200);
    await pay(claimId);
    const fee = await db().selectFrom("earnings_entries").select(["earned_fleet_id", "payee_fleet_id", "payee_stamped", "amount_minor"]).where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).executeTakeFirstOrThrow();
    expect(fee).toEqual({ earned_fleet_id: fleetId, payee_fleet_id: fleetId, payee_stamped: true, amount_minor: "30000" });
  });

  // The payout of it: release 1b (the payee split of payouts) is not on this branch; L ran this case with 1b 3160d487.
  // With 1a alone the payout is not split, so the fee goes in his own payout after the leaving: it.fails here, it must
  // pass after the join with 1b, and then it.fails becomes it.
  it.fails("ride in the company, he leaves, THEN the customer pays: the fee is never transferred to him (NEEDS release 1b)", async () => {
    await inCompany(solo, fleetId); // the driver without a company joins it for this ride
    const tripId = await realRide(solo);
    const claimId = await approved(solo, tripId, 30_000);
    expect((await solo.post("/driver/fleet/leave", {})).status).toBe(200);
    await pay(claimId);
    const jobAt = new Date(sim.clock.now.getTime() + 15 * DAY);
    await db().transaction().execute((trx) => closePeriods(trx, jobAt));
    await jobs(jobAt);
    const entry = await feeEntry(tripId);
    if (entry.payout_id !== null) expect(transfersOf(entry.payout_id), "the fee's payout was transferred to him").toHaveLength(0);
  });

  // L's small real gap (a ledger line for the release boss): a ride finished BEFORE 0230 ran has no stamp, and its later
  // lines stay unstamped too (0230: "today's way"), so a cleaning fee paid on it after the leaving follows his membership
  // at the payment, not the ride's time. Red (it.fails) until the boss decides; the gap is in 0230's rule, not here.
  it.fails("KNOWN GAP: a ride from before the stamp, he leaves, then the customer pays: the fee should be the company's", async () => {
    await inCompany(solo, fleetId); // the driver without a company joins it for this ride
    const tripId = await realRide(solo);
    // As a ride finished before 0230 ran: its own line has no stamp.
    await db().updateTable("earnings_entries").set({ payee_stamped: false, earned_fleet_id: null, payee_fleet_id: null }).where("trip_id", "=", tripId).execute();
    const claimId = await approved(solo, tripId, 30_000);
    expect((await solo.post("/driver/fleet/leave", {})).status).toBe(200);
    await pay(claimId);
    const fee = await db().selectFrom("earnings_entries").select(["payee_fleet_id"]).where("trip_id", "=", tripId).where("kind", "=", "cleaning_fee" as never).executeTakeFirstOrThrow();
    expect(fee.payee_fleet_id, "the fee of a company ride from before the stamp went to the driver").toBe(fleetId);
  });
});
