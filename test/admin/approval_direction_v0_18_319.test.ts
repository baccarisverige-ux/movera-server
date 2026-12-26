import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The app first (approvals.ts, imported first, meets an older import cycle through guard.ts).
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { driverTotalOf } from "../../src/trips/projection.js";

/**
 * Contract v0.18.319 (contract.json#adminApproval.moneyDirection): a request that waits for a second admin says whether
 * the driver gets the money or loses it: moneyDirection added | taken. The amount stays without a sign.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let finance: Admin;
let rider: Rider;
let driver: Driver;
let trip: string;
const db = () => sim.database.db;
const SEK = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
type Json = Record<string, unknown>;
type Answer = { status: number; body: Json };

async function completedTrip() {
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await drive(driver, tripId, "in_trip");
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  expect((await driver.command(tripId, "complete", {})).body.status).toBe("completed");
  return tripId;
}
const riderVersion = async () => (await db().selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version;
const tripVersion = async (tripId: string) => Number((await owner.trip(tripId))["version"]);
const rows = async (status = "pending_approval", reader = finance) => (await reader.get(`/admin/approvals?status=${status}&limit=50`)).body["items"] as Json[];
/** Sends one request over the maximum and gives its row in the approver's list. */
async function waiting(sent: Promise<Answer>, reader = finance): Promise<Json> {
  const answer = await sent;
  expect(answer.status, JSON.stringify(answer.body)).toBe(202);
  const row = (await rows("pending_approval", reader)).find((r) => r["approvalId"] === answer.body["approvalId"]);
  expect(row).toBeDefined();
  return row!;
}
const adjustment = (minor: number) => owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "correction", amount: SEK(minor), reason: "last week", approvalAware: true });
const driverPay = async (minor: number) => owner.post(`/admin/trips/${trip}/driver-pay`, { expectedVersion: await tripVersion(trip), change: SEK(minor), reason: "last week", approvalAware: true });

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  finance = await sim.admin("finance");
  await sim.admin("super");
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: 100 }), updated_at: sim.clock.now }).execute();
  trip = await completedTrip();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("contract v0.18.319: the direction of a waiting money request", () => {
  it("add or take money: added / taken, the amount without a sign", async () => {
    expect(await waiting(adjustment(500))).toMatchObject({ action: "money.payout_adjustment", amount: SEK(500), moneyDirection: "added" });
    expect(await waiting(adjustment(-500))).toMatchObject({ action: "money.payout_adjustment", amount: SEK(500), moneyDirection: "taken" });
  });

  it("driver pay change: up is added, down is taken", async () => {
    expect(await waiting(driverPay(500))).toMatchObject({ action: "money.driver_pay", amount: SEK(500), moneyDirection: "added" });
    expect(await waiting(driverPay(-500))).toMatchObject({ action: "money.driver_pay", amount: SEK(500), moneyDirection: "taken" });
  });

  it("trip change of the driver's pay: against his pay when it was sent", async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver);
    const pay = driverTotalOf(await db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow());
    const send = async (total: number) => owner.tripCommand(tripId, "adjust", { expectedVersion: await tripVersion(tripId), driverPay: SEK(total), reason: "last week", approvalAware: true });
    const up = await waiting(send(pay + 500));
    expect(up).toMatchObject({ action: "trip.adjust", amount: SEK(500), moneyDirection: "added" });
    const down = await waiting(send(pay - 500));
    expect(down).toMatchObject({ action: "trip.adjust", amount: SEK(500), moneyDirection: "taken" });
    // The pay moved after the second one was sent: it is refused, so what the approver read is what would have happened.
    expect((await finance.post(`/admin/approvals/${String(up["approvalId"])}/approve`, {})).status).toBe(200);
    expect((await finance.post(`/admin/approvals/${String(down["approvalId"])}/approve`, {})).status).toBe(409);
    expect(driverTotalOf(await db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow())).toBe(pay + 500);
    expect((await owner.tripCommand(tripId, "cancel", { expectedVersion: await tripVersion(tripId), reasonCode: "admin_operational", note: "test clean up" })).status).toBe(200);
  });

  it("the money moves the way the row said, and the decided request says it too", async () => {
    const sum = async () => Number((await db().selectFrom("earnings_entries").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("amount_minor"), eb.val("0")).as("n")).where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).n);
    for (const [minor, way] of [[700, "added"], [-700, "taken"]] as const) {
      const row = await waiting(adjustment(minor));
      const before = await sum();
      const done = await finance.post(`/admin/approvals/${String(row["approvalId"])}/approve`, {});
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect((await sum()) - before).toBe(minor);
      expect((await rows("approved")).find((r) => r["approvalId"] === row["approvalId"])).toMatchObject({ amount: SEK(700), moneyDirection: way });
    }
  });

  it("other money requests never carry it", async () => {
    const credit = await waiting((async () => owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: await riderVersion(), amount: SEK(500), reason: "goodwill", approvalAware: true }))());
    expect(credit).toMatchObject({ action: "money.wallet_credit", amount: SEK(500) });
    expect(credit).not.toHaveProperty("moneyDirection");
    const bonus = await waiting((async () => owner.tripCommand(trip, "driver-bonus", { expectedVersion: await tripVersion(trip), amount: SEK(500), approvalAware: true }))(), owner); // v0.18.320: finance may not decide a bonus, so it is not in his list
    expect(bonus).not.toHaveProperty("moneyDirection");
  });

  it("a kept request that does not tell it: the field is left out, never guessed", async () => {
    const keep = async (action: string, payload: Json) => {
      const row = await waiting(action === "money.payout_adjustment" ? adjustment(500) : driverPay(500));
      await db().updateTable("approvals").set({ action, payload: JSON.stringify(payload) }).where("approval_id", "=", String(row["approvalId"])).execute();
      const read = (await rows()).find((r) => r["approvalId"] === row["approvalId"])!;
      expect(read).toMatchObject({ action, amount: SEK(500) });
      return read;
    };
    for (const [action, payload] of [
      ["money.payout_adjustment", {}], ["money.payout_adjustment", { amount: { amountMinor: "500", currency: "SEK" } }], ["money.payout_adjustment", { amount: SEK(0) }],
      ["money.driver_pay", {}], ["trip.adjust", { driverPay: SEK(500) }], ["trip.adjust", { before: SEK(500), after: SEK(500) }],
    ] as [string, Json][]) expect(await keep(action, payload), `${action} ${JSON.stringify(payload)}`).not.toHaveProperty("moneyDirection");
  });
});
