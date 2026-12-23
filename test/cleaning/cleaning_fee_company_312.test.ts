import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePeriods } from "../../src/admin/payouts.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { newKey, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { insertTrip } from "../support/seed.js";

/**
 * Owner decision 312 (2026-12-23): a company member's PAID cleaning fee goes to the COMPANY, the way all his money goes;
 * with no company it goes to the driver; Movera takes nothing. After he leaves the company, it goes by the RIDE's own
 * time, not by the time the customer paid.
 * "Goes to the company" is read as the company stop does it (src/payments/companyStop.ts): the payout that holds the fee
 * is never transferred to the driver. "Goes to the driver": it is transferred to him, the fee in its amount.
 * The third test needs H's company stamp (migration 0230, not on this branch): marked `it.fails` here; after the join with
 * H's 0230 it must pass, and then `it.fails` becomes `it`.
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

  // NEEDS H's 0230 (the company stamp; not on this branch). Red here: the entry is dated when the customer paid (after the
  // leaving), so it counts as his own money and is sent to him. After the join with 0230 this must pass: make it `it`.
  it.fails("ride in the company, he leaves, THEN the customer pays: by the ride's own time the fee is the company's, never sent to him", async () => {
    await inCompany(solo, fleetId);
    const tripId = await finishedTrip(solo);
    const claimId = await approved(solo, tripId, 30_000);
    // The driver without a company joins it here (the member keeps a waiting company payout from the first test, and a
    // leaving with money waiting would pause all of it): nothing of his waits when he leaves, only the fee is in question.
    expect((await solo.post("/driver/fleet/leave", {})).status).toBe(200);
    await pay(claimId);
    // Weeks later the weekly job closes the periods and the payout step runs.
    const jobAt = new Date(sim.clock.now.getTime() + 15 * DAY);
    await db().transaction().execute((trx) => closePeriods(trx, jobAt));
    await jobs(jobAt);
    const entry = await feeEntry(tripId);
    // Either in no payout yet or in a payout that waits for the company: never in one transferred to him.
    if (entry.payout_id !== null) expect(transfersOf(entry.payout_id), "the fee's payout was transferred to him").toHaveLength(0);
  });
});
