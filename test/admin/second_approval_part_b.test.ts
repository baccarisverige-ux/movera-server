import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// The app first (approvals.ts, imported first, meets an older import cycle through guard.ts).
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { moneyGate, otherApprovers, setApprovalRobotEmail } from "../../src/admin/secondApproval.js";
import { makePayouts } from "../../src/admin/payouts.js";
import { CURRENCIES } from "../../src/rules/money.js";
import { driverTotalOf } from "../../src/trips/projection.js";

/**
 * P1 step 4 Part B (owner 2026-12-17 Q-A 600 TND / Q-B1 / Q-B2; contract v0.18.226 adminApproval.partB): the second
 * approver on the other money actions, and Fable ruling 9: held (202) only for a panel that sends approvalAware; an older
 * panel over the limit gets 409 admin_update_required and nothing is filed. Under the limit everything runs as before.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let finance: Admin;
let second: Admin;
let rider: Rider;
let driver: Driver;
const db = () => sim.database.db;
const SEK = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
type Json = Record<string, unknown>;

async function setting(on: boolean, maxMinor: Record<string, number>) {
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: on, max_minor: JSON.stringify(maxMinor), updated_at: sim.clock.now }).execute();
}
async function completedTrip() {
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await drive(driver, tripId, "in_trip");
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  expect((await driver.command(tripId, "complete", {})).body.status).toBe("completed");
  return tripId;
}
const approvals = async (action?: string) => (await db().selectFrom("approvals").select(["approval_id", "action", "status"]).execute()).filter((a) => !action || a.action === action);
const riderVersion = async () => (await db().selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version;
const tripVersion = async (tripId: string) => Number((await owner.trip(tripId))["version"]);
const walletSum = async () => Number((await db().selectFrom("wallet_entries").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("amount_minor"), eb.val("0")).as("n")).where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).n);
async function noShowTrip(): Promise<string> {
  const tripId = await completedTrip();
  await db().updateTable("trips").set({ status: "no_show" }).where("trip_id", "=", tripId).execute();
  await db().insertInto("rider_fees").values({ trip_id: tripId, rider_id: rider.id, kind: "no_show", currency: "SEK", amount_minor: 5000, status: "owed", created_at: sim.clock.now }).execute();
  return tripId;
}

/** Each counted route: how to send it with (aware) and without (an older panel) approvalAware. */
type Route = { name: string; action: string; send: (aware: boolean) => Promise<{ status: number; body: Json }> };
async function routes(): Promise<Route[]> {
  const a = await completedTrip();
  const b = await completedTrip();
  const r = await completedTrip();
  const ns = await noShowTrip();
  const c = (await bookAndAccept(sim, rider, driver)).tripId; // trip.adjust changes the pay before the paid end (made last: it stays open)
  const flag = (aware: boolean) => (aware ? { approvalAware: true } : {});
  return [
    { name: "wallet credit", action: "money.wallet_credit", send: async (aware) => owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: await riderVersion(), amount: SEK(500), reason: "goodwill", ...flag(aware) }) },
    { name: "driver pay", action: "money.driver_pay", send: async (aware) => owner.post(`/admin/trips/${a}/driver-pay`, { expectedVersion: await tripVersion(a), change: SEK(500), reason: "long wait", ...flag(aware) }) },
    { name: "driver bonus", action: "money.driver_bonus", send: async (aware) => owner.tripCommand(b, "driver-bonus", { expectedVersion: await tripVersion(b), amount: SEK(500), ...flag(aware) }) },
    { name: "trip refund (Part A)", action: "trip.refund", send: async (aware) => owner.tripCommand(r, "refund", { expectedVersion: await tripVersion(r), amount: SEK(500), reason: "detour", reasonCode: "goodwill", ...flag(aware) }) },
    { name: "reverse no-show", action: "money.reverse_no_show", send: async (aware) => owner.tripCommand(ns, "reverse-no-show", { expectedVersion: await tripVersion(ns), reason: "rider was there", ...flag(aware) }) },
    { name: "payout adjustment", action: "money.payout_adjustment", send: async (aware) => owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "bonus", amount: SEK(500), reason: "weekend", ...flag(aware) }) },
    { name: "payout by hand", action: "money.payout_create", send: async (aware) => owner.post("/admin/payouts", { driverId: driver.id, from: new Date(sim.clock.now.getTime() - 3 * 86_400_000).toISOString(), to: sim.clock.now.toISOString(), ...flag(aware) }) },
    { name: "trip adjust (driver pay)", action: "trip.adjust", send: async (aware) => {
      const row = await db().selectFrom("trips").selectAll().where("trip_id", "=", c).executeTakeFirstOrThrow();
      return owner.tripCommand(c, "adjust", { expectedVersion: row.version, driverPay: SEK(driverTotalOf(row) + 500), reason: "fix", ...flag(aware) });
    } },
  ];
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  finance = await sim.admin("finance");
  second = await sim.admin("super"); // a second admin who may decide trips.intervene actions (driver bonus, no-show reversal)
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  setApprovalRobotEmail(undefined);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await db().updateTable("admins").set({ active: true }).execute();
  // An open trip (the trip.adjust case) is cancelled through the admin, so its driver is free again.
  for (const t of await db().selectFrom("trips").select(["trip_id", "version"]).where("ended_at", "is", null).execute()) { const res = await owner.tripCommand(t.trip_id, "cancel", { expectedVersion: t.version, reasonCode: "admin_operational", note: "test cleanup" }); if (res.status >= 300) console.log("CLEANUP", res.status, JSON.stringify(res.body).slice(0, 300)); }
});

describe("anti-splitting and exactly once", () => {
  it("wallet credit: 6 kr then 6 kr to one rider within 24 h over a 10 kr maximum → the second waits; the approval credits it once", async () => {
    await setting(true, { SEK: 1000 });
    await completedTrip();
    const start = await walletSum();
    expect((await owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: await riderVersion(), amount: SEK(600), reason: "one", approvalAware: true })).status).toBe(200);
    const second = await owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: await riderVersion(), amount: SEK(600), reason: "two", approvalAware: true });
    expect(second.status, JSON.stringify(second.body)).toBe(202);
    expect(await walletSum()).toBe(start + 600);
    const approvalId = String(second.body["approvalId"]);
    expect((await finance.post(`/admin/approvals/${approvalId}/approve`, {})).status).toBe(200);
    expect(await walletSum()).toBe(start + 1200);
    expect((await finance.post(`/admin/approvals/${approvalId}/approve`, {})).status).toBe(409);
    expect(await walletSum()).toBe(start + 1200);
  });

  it("per trip: a driver pay change of 6 kr, then −6 kr on the same trip over 10 kr (|change| both ways) → the second waits", async () => {
    await setting(true, { SEK: 1000 });
    const tripId = await completedTrip();
    expect((await owner.post(`/admin/trips/${tripId}/driver-pay`, { expectedVersion: await tripVersion(tripId), change: SEK(600), reason: "wait", approvalAware: true })).status).toBe(200);
    const second = await owner.post(`/admin/trips/${tripId}/driver-pay`, { expectedVersion: await tripVersion(tripId), change: SEK(-600), reason: "undo", approvalAware: true });
    expect(second.status, JSON.stringify(second.body)).toBe(202);
  });

  it("payout adjustments to one driver add up in 24 h, both signs (|amount|)", async () => {
    await setting(true, { SEK: 1000 });
    expect((await owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "correction", amount: SEK(-600), reason: "fix one", approvalAware: true })).status).toBe(201);
    expect((await owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "bonus", amount: SEK(600), reason: "fix two", approvalAware: true })).status).toBe(202);
  });
});

/** Fable fact 1: a direct run (decision "run") writes the audit line doneAndWaiting counts: its action, target and gateMinor / gateCurrency. */
const directLine = async (action: string, targetId: string) =>
  (await db().selectFrom("admin_audit").select(["detail"]).where("action", "=", action).where("target_id", "=", targetId).orderBy("at", "desc").execute()).map((r) => r.detail as Json).find((d) => d["direct"] === true);

describe("anti-splitting: two under-the-limit actions on one target add up (Fable fact 1)", () => {
  it("driver bonus: 6 kr then 6 kr on one trip over a 10 kr maximum → the second waits", async () => {
    await setting(true, { SEK: 1000 });
    const tripId = await completedTrip();
    expect((await owner.tripCommand(tripId, "driver-bonus", { expectedVersion: await tripVersion(tripId), amount: SEK(600), approvalAware: true })).status).toBe(200);
    expect(await directLine("money.driver_bonus", tripId)).toMatchObject({ gateMinor: 600, gateCurrency: "SEK" });
    const second = await owner.tripCommand(tripId, "driver-bonus", { expectedVersion: await tripVersion(tripId), amount: SEK(600), approvalAware: true });
    expect(second.status, JSON.stringify(second.body)).toBe(202);
  });

  it("driver pay family: trip.adjust +6 kr then driver-pay +6 kr on the same trip over 10 kr → the second waits", async () => {
    await setting(true, { SEK: 1000 });
    const tripId = (await bookAndAccept(sim, rider, driver)).tripId;
    const row = await db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const adjusted = await owner.tripCommand(tripId, "adjust", { expectedVersion: row.version, driverPay: SEK(driverTotalOf(row) + 600), reason: "fix", approvalAware: true });
    expect(adjusted.status, JSON.stringify(adjusted.body)).toBe(200);
    expect(await directLine("trip.adjust", tripId)).toMatchObject({ gateMinor: 600, gateCurrency: "SEK" });
    const second = await owner.post(`/admin/trips/${tripId}/driver-pay`, { expectedVersion: await tripVersion(tripId), change: SEK(600), reason: "wait", approvalAware: true });
    expect(second.status, JSON.stringify(second.body)).toBe(202);
  });

  it("payout by hand: two payouts to one driver in 24 h add up; the second alone is within the maximum but waits", async () => {
    await setting(false, {}); // OFF: the first still runs directly and is counted
    await completedTrip();
    const t0 = new Date(sim.clock.now.getTime() - 3600_000).toISOString();
    const t1 = sim.clock.now.toISOString();
    const first = await owner.post("/admin/payouts", { driverId: driver.id, from: t0, to: t1, approvalAware: true });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const line = await directLine("money.payout_create", driver.id);
    expect(line).toMatchObject({ gateCurrency: "SEK" });
    const a = Number(line!["gateMinor"]);
    expect(a).toBeGreaterThan(0);
    await sim.advance(5);
    await completedTrip();
    await setting(true, { SEK: a + 1 });
    const second = await owner.post("/admin/payouts", { driverId: driver.id, from: t1, to: sim.clock.now.toISOString(), approvalAware: true });
    expect(second.status, JSON.stringify(second.body)).toBe(202);
    const held = await db().selectFrom("approvals").select(["amount_minor"]).where("approval_id", "=", String(second.body["approvalId"])).executeTakeFirstOrThrow();
    expect(Number(held.amount_minor)).toBeLessThanOrEqual(a); // alone it would have run
  });

  it("wallet credit and payout adjustment direct runs write the counted line too", async () => {
    await setting(true, { SEK: 100_000 });
    expect((await owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: await riderVersion(), amount: SEK(300), reason: "goodwill", approvalAware: true })).status).toBe(200);
    expect(await directLine("money.wallet_credit", rider.id)).toMatchObject({ gateMinor: 300, gateCurrency: "SEK" });
    expect((await owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "bonus", amount: SEK(-300), reason: "fix", approvalAware: true })).status).toBe(201);
    expect(await directLine("money.payout_adjustment", driver.id)).toMatchObject({ gateMinor: 300, gateCurrency: "SEK" });
  });
});

describe("ruling 9: approvalAware", () => {
  it("over the limit: an older panel (no flag) → 409 admin_update_required, nothing filed or moved; the new panel → 202", async () => {
    await setting(true, { SEK: 100 });
    for (const route of await routes()) {
      await sim.advance(2);
      const before = (await approvals(route.action)).length;
      const old = await route.send(false);
      expect([old.status, old.body["reason"]], route.name).toEqual([409, "admin_update_required"]);
      expect(old.body["message"]).toBe("This amount needs a second admin. Reload the admin panel to send it for approval.");
      expect((await approvals(route.action)).length, route.name).toBe(before);
      const held = await route.send(true);
      expect([held.status, held.body["status"]], `${route.name} ${JSON.stringify(held.body)}`).toEqual([202, "pending_approval"]);
      expect((await approvals(route.action)).length, route.name).toBe(before + 1);
    }
  });

  it("under the limit: both an older panel and the new one run at once", async () => {
    await setting(true, { SEK: 100_000_000 });
    for (const route of await routes()) {
      const old = await route.send(false);
      expect(old.status, `${route.name} ${JSON.stringify(old.body)}`).toBeLessThan(300);
      expect(old.status, route.name).not.toBe(202);
    }
  });
});

describe("payouts: the numbers asked are the numbers approved", () => {
  it("a payout by hand whose amount changed before approval is REJECTED payout_changed (nothing created)", async () => {
    await setting(true, { SEK: 100 });
    await completedTrip();
    const from = new Date(sim.clock.now.getTime() - 3600_000).toISOString();
    const asked = await owner.post("/admin/payouts", { driverId: driver.id, from, to: sim.clock.now.toISOString(), approvalAware: true });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    // An entry inside the asked period (its end is not part of it).
    const entry = await db().selectFrom("earnings_entries").select("entry_id").where("driver_id", "=", driver.id).where("payout_id", "is", null).where("at", ">=", new Date(from)).where("at", "<", sim.clock.now).orderBy("at", "desc").executeTakeFirstOrThrow();
    await db().updateTable("earnings_entries").set({ amount_minor: 1 }).where("entry_id", "=", entry.entry_id).execute();
    const payoutsBefore = (await db().selectFrom("payouts").select("payout_id").where("driver_id", "=", driver.id).execute()).length;
    const decided = await finance.post(`/admin/approvals/${String(asked.body["approvalId"])}/approve`, {});
    expect([decided.status, decided.body["status"]]).toEqual([200, "rejected"]);
    expect(String(decided.body["decisionNote"])).toMatch(/^payout_changed/);
    expect((await db().selectFrom("payouts").select("payout_id").where("driver_id", "=", driver.id).execute()).length).toBe(payoutsBefore);
  });

  it("the weekly run: one approval for the run (zone null: only all-zones admins count); a run that changed is REJECTED run_changed", async () => {
    await setting(true, { SEK: 100 });
    await completedTrip();
    const periodEnd = new Date(sim.clock.now.getTime() + 1000);
    await db().transaction().execute((trx) => makePayouts(trx, { driverId: driver.id, from: new Date(periodEnd.getTime() - 7 * 86_400_000), to: periodEnd, source: "weekly", by: null, waitForApproval: true }, periodEnd));
    const rows = await db().selectFrom("payouts").select(["payout_id", "amount_minor", "currency"]).where("status", "=", "pending_approval").where("period_end", "=", periodEnd).execute();
    const total = [{ amountMinor: rows.reduce((s, p) => s + Number(p.amount_minor), 0), currency: "SEK" }];
    const asked = await owner.post("/admin/payouts/runs/approve", { country: "SE", periodEnd: periodEnd.toISOString(), reason: "weekly", expectedCount: rows.length, expectedTotal: total, approvalAware: true });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const row = await db().selectFrom("approvals").select(["zone_id", "amount_minor"]).where("approval_id", "=", String(asked.body["approvalId"])).executeTakeFirstOrThrow();
    expect(row.zone_id).toBeNull();
    // Fable ruling 7: the queue row carries the run's count and total per currency.
    const queue = await finance.get("/admin/approvals?status=pending_approval");
    const listed = (queue.body["items"] as { approvalId: string; run?: unknown }[]).find((i) => i.approvalId === String(asked.body["approvalId"]));
    expect(listed?.run).toEqual({ count: rows.length, total });
    // Fable fact 2: the requester's zones / role / permissions stay in the stored payload only; the list never returns them.
    expect(Object.keys(listed!).sort()).toEqual(["action", "amount", "approvalId", "country", "expiresAt", "periodEnd", "periodStart", "reason", "requestedAt", "requestedBy", "run", "status", "targetId", "targetType"]);
    expect(JSON.stringify(queue.body)).not.toMatch(/_requester|"perms"|"zones"|gateMinor/);
    await db().updateTable("payouts").set({ amount_minor: Number(rows[0]!.amount_minor) + 1 }).where("payout_id", "=", rows[0]!.payout_id).execute();
    const decided = await finance.post(`/admin/approvals/${String(asked.body["approvalId"])}/approve`, {});
    expect([decided.status, decided.body["status"]]).toEqual([200, "rejected"]);
    expect(String(decided.body["decisionNote"])).toMatch(/^run_changed/);
    expect((await db().selectFrom("payouts").select("status").where("payout_id", "=", rows[0]!.payout_id).executeTakeFirstOrThrow()).status).toBe("pending_approval");
  });

  it("zone null counts only all-zones approvers", async () => {
    const before = await otherApprovers(db(), owner.id, "finance.edit", null);
    await db().updateTable("admins").set({ zone_ids: ["Z001"] }).where("admin_id", "=", finance.id).execute();
    expect(await otherApprovers(db(), owner.id, "finance.edit", null)).toBe(before - 1);
    expect(await otherApprovers(db(), owner.id, "finance.edit", "Z001")).toBeGreaterThanOrEqual(1);
    await db().updateTable("admins").set({ zone_ids: null }).where("admin_id", "=", finance.id).execute();
  });
});

describe("TND and the debt-cut refund", () => {
  it("TND: 3 decimals (currencyInfo), default 600 TND = 600 000; 599.999 runs, 600.001 is held", async () => {
    expect(CURRENCIES.TND.exponent).toBe(3);
    expect(600 * 10 ** CURRENCIES.TND.exponent).toBe(600_000);
    await db().deleteFrom("admin_approval_settings").execute();
    const who = { actor: "admin" as const, subjectId: owner.id, sessionId: "s", zones: ["*"], role: "super" };
    const gate = (totalMinor: number) => db().transaction().execute((trx) => moneyGate(trx, who, "finance.edit", null, { amountMinor: totalMinor, totalMinor, currency: "TND", aware: true }, sim.clock.now));
    expect(await gate(599_999)).toBe("run");
    expect(await gate(600_001)).toBe("file");
  });

  it("a refund that is all 'debt cut' still meets the gate (the whole refund amount): 202, the card debt untouched", async () => {
    await setting(true, { SEK: 100 });
    const tripId = await completedTrip();
    await db().updateTable("trips").set({ payment_method: "card", payment_intent_id: `pi_dc_${tripId}`, card_state: "debt" }).where("trip_id", "=", tripId).execute();
    await db().insertInto("rider_card_debts").values({ debt_id: `cdb_dc_${tripId}`, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 5000, payment_method_id: null, retries: 0, next_retry_at: null, status: "open", created_at: sim.clock.now, paid_at: null }).execute();
    const asked = await owner.tripCommand(tripId, "refund", { expectedVersion: await tripVersion(tripId), amount: SEK(3000), reason: "wrong", reasonCode: "goodwill", approvalAware: true });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    expect((await db().selectFrom("rider_card_debts").select(["amount_minor", "status"]).where("debt_id", "=", `cdb_dc_${tripId}`).executeTakeFirstOrThrow())).toEqual({ amount_minor: "5000", status: "open" });
  });
});

/**
 * M24 / R14 (contract v0.18.298 adminApproval.partB.bonusInside): a driver bonus given INSIDE assign, radar group, cancel or
 * reassign goes through the same gate and the same per-trip count as the Driver bonus button. The action never waits: it
 * runs at once without the bonus, and the bonus waits alone.
 */
describe("a driver bonus inside assign, radar group, cancel and reassign (M24, R14)", () => {
  const LIMIT = { SEK: 10_000 };
  const tripRow = (tripId: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  const bonusEntries = async (tripId: string) => (await db().selectFrom("earnings_entries").select(["driver_id", "amount_minor"]).where("trip_id", "=", tripId).where("kind", "=", "bonus").execute()).map((e) => [e.driver_id, Number(e.amount_minor)]);
  const waiting = (tripId: string) => db().selectFrom("approvals").select(["approval_id", "action", "status", "amount_minor", "currency", "zone_id"]).where("target_id", "=", tripId).execute();
  const openOffers = (tripId: string) => db().selectFrom("offers").select(["driver_id", "kind"]).where("trip_id", "=", tripId).where("status", "=", "open").execute();
  type Inside = "assign" | "radar-group" | "cancel" | "reassign";
  /** A trip the action can run on: searching for the sends, taken by the driver for cancel / reassign. */
  const tripFor = async (path: Inside) => (path === "assign" || path === "radar-group" ? (await rider.book()).tripId : (await bookAndAccept(sim, rider, driver)).tripId);
  const target = (path: Inside): Json => (path === "assign" ? { driverId: driver.id } : path === "radar-group" ? { driverIds: [driver.id] } : { reasonCode: "admin_operational", note: "test" });
  const send = async (path: Inside, tripId: string, bonus: number | null, more: Json = {}) => owner.tripCommand(tripId, path, { expectedVersion: await tripVersion(tripId), ...target(path), ...(bonus === null ? {} : { driverBonus: SEK(bonus) }), ...more });
  const DONE: Record<Inside, string> = { assign: "offered", "radar-group": "offered", cancel: "cancelled_by_admin", reassign: "searching" };
  const ALL: Inside[] = ["assign", "radar-group", "cancel", "reassign"];

  it.each(ALL)("%s with 150 kr over a 100 kr maximum: the action runs at once without the bonus; the bonus waits alone", async (path) => {
    await setting(true, LIMIT);
    const tripId = await tripFor(path);
    const res = await send(path, tripId, 15_000, { approvalAware: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = await tripRow(tripId);
    expect(row.status).toBe(DONE[path]);
    expect(Number(row.driver_bonus_minor)).toBe(0);
    expect(Number(row.lost_driver_paid_minor)).toBe(0);
    expect(await bonusEntries(tripId)).toEqual([]);
    if (path === "assign" || path === "radar-group") expect((await openOffers(tripId)).map((o) => o.driver_id)).toEqual([driver.id]);
    const filed = await waiting(tripId);
    expect(filed).toEqual([{ approval_id: expect.any(String), action: "money.driver_bonus", status: "pending_approval", amount_minor: "15000", currency: "SEK", zone_id: row.zone_id }]);
    // The normal answer of the action, and what waits.
    expect(res.body["bonusApproval"]).toMatchObject({ status: "pending_approval", approvalId: filed[0]!.approval_id, action: "money.driver_bonus", targetId: tripId });
    const projection = path === "radar-group" ? (res.body["projection"] as Json) : res.body;
    expect(projection["status"]).toBe(DONE[path]);
    expect(projection).not.toHaveProperty("driverBonus");
  });

  it.each(["assign", "radar-group"] as const)("%s: the approval puts the bonus on the trip once, on the kind it was for, and sends no new offer", async (path) => {
    await setting(true, LIMIT);
    const tripId = await tripFor(path);
    const id = String(((await send(path, tripId, 15_000, { approvalAware: true })).body["bonusApproval"] as Json)["approvalId"]);
    const before = await openOffers(tripId);
    const approved = await second.post(`/admin/approvals/${id}/approve`, {});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const row = await tripRow(tripId);
    expect(Number(row.driver_bonus_minor)).toBe(15_000);
    expect(await openOffers(tripId)).toEqual(before);
    expect((await driver.offerFor(tripId))?.["driverBonus"]).toEqual(SEK(15_000));
    expect((await second.post(`/admin/approvals/${id}/approve`, {})).status).toBe(409);
    expect(Number((await tripRow(tripId)).driver_bonus_minor)).toBe(15_000);
  });

  it("Priority chosen with a bonus that waits, waits with it: the same on the Driver bonus button and inside assign / radar group", async () => {
    await setting(true, LIMIT);
    const badge = async (tripId: string) => (await tripRow(tripId)).priority;
    for (const path of ["driver-bonus", "assign", "radar-group"] as const) {
      const tripId = await tripFor("assign");
      const res = path === "driver-bonus"
        ? await owner.tripCommand(tripId, path, { expectedVersion: await tripVersion(tripId), amount: SEK(15_000), priority: true, approvalAware: true })
        : await send(path, tripId, 15_000, { priority: true, approvalAware: true });
      expect(await badge(tripId), path).toBe(false);
      if (path !== "driver-bonus") expect((await driver.offerFor(tripId))?.["priority"] ?? false, path).toBe(false);
      const id = String(path === "driver-bonus" ? res.body["approvalId"] : (res.body["bonusApproval"] as Json)["approvalId"]);
      const approved = await second.post(`/admin/approvals/${id}/approve`, {});
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect(await badge(tripId), path).toBe(true);
      await owner.tripCommand(tripId, "cancel", { expectedVersion: await tripVersion(tripId), reasonCode: "admin_operational", note: "next" });
    }
    // Priority without a bonus is no money: it goes on the trip at once, as before.
    const alone = await tripFor("assign");
    expect((await send("assign", alone, null, { priority: true })).status).toBe(200);
    expect(await badge(alone)).toBe(true);
  });

  it("assign: the approval of a waiting bonus never sends the trip to another driver when the offer is gone", async () => {
    await setting(true, LIMIT);
    const tripId = await tripFor("assign");
    const id = String(((await send("assign", tripId, 15_000, { approvalAware: true })).body["bonusApproval"] as Json)["approvalId"]);
    await db().updateTable("offers").set({ status: "expired" }).where("trip_id", "=", tripId).execute();
    expect((await second.post(`/admin/approvals/${id}/approve`, {})).status).toBe(200);
    expect(await openOffers(tripId)).toEqual([]);
    expect(Number((await tripRow(tripId)).driver_bonus_minor)).toBe(15_000);
  });

  it.each(["cancel", "reassign"] as const)("%s: the approval pays the driver who LOST the trip, once", async (path) => {
    await setting(true, LIMIT);
    const tripId = await tripFor(path);
    const id = String(((await send(path, tripId, 15_000, { approvalAware: true })).body["bonusApproval"] as Json)["approvalId"]);
    const approved = await second.post(`/admin/approvals/${id}/approve`, {});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(await bonusEntries(tripId)).toEqual([[driver.id, 15_000]]);
    const row = await tripRow(tripId);
    expect(Number(row.lost_driver_paid_minor)).toBe(15_000);
    expect(Number(row.driver_bonus_minor)).toBe(0); // never the next driver's
    expect((await second.post(`/admin/approvals/${id}/approve`, {})).status).toBe(409);
    expect(await bonusEntries(tripId)).toHaveLength(1);
  });

  it.each(["cancel", "no-show"] as const)("a bonus that waited beside assign is refused once the ride ended without a paid trip (%s): nobody is paid", async (end) => {
    await setting(true, LIMIT);
    const tripId = await tripFor("assign");
    const id = String(((await send("assign", tripId, 15_000, { approvalAware: true })).body["bonusApproval"] as Json)["approvalId"]);
    expect((await driver.accept((await driver.offerFor(tripId))!)).status).toBe(200);
    if (end === "no-show") await drive(driver, tripId, "arrived");
    const ended = await owner.tripCommand(tripId, end, { expectedVersion: await tripVersion(tripId), note: "test", ...(end === "cancel" ? { reasonCode: "admin_operational" } : { waiveFee: true }) });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    const res = await second.post(`/admin/approvals/${id}/approve`, {});
    expect([res.status, res.body["reason"]]).toEqual([409, "trip_over"]);
    const row = await tripRow(tripId);
    expect([Number(row.driver_bonus_minor), Number(row.lost_driver_paid_minor)]).toEqual([0, 0]);
    expect(await bonusEntries(tripId)).toEqual([]);
  });

  it("the same per-trip count: 60 kr inside assign, then 60 kr on the Driver bonus button over 100 kr waits; and the other way round", async () => {
    await setting(true, LIMIT);
    const one = await tripFor("assign");
    expect((await send("assign", one, 6000, { approvalAware: true })).body).not.toHaveProperty("bonusApproval");
    expect(Number((await tripRow(one)).driver_bonus_minor)).toBe(6000);
    expect((await owner.tripCommand(one, "driver-bonus", { expectedVersion: await tripVersion(one), amount: SEK(6000), approvalAware: true })).status).toBe(202);
    await owner.tripCommand(one, "cancel", { expectedVersion: await tripVersion(one), reasonCode: "admin_operational", note: "next" });

    const two = await tripFor("cancel");
    expect((await owner.tripCommand(two, "driver-bonus", { expectedVersion: await tripVersion(two), amount: SEK(6000), approvalAware: true })).status).toBe(200);
    const cancelled = await send("cancel", two, 6000, { approvalAware: true });
    expect(cancelled.body["bonusApproval"]).toMatchObject({ status: "pending_approval" });
    expect(await bonusEntries(two)).toEqual([]);
  });

  it.each(ALL)("%s from an older panel (no approvalAware) over the maximum: 409 admin_update_required, nothing moves; without the bonus it runs", async (path) => {
    await setting(true, LIMIT);
    const tripId = await tripFor(path);
    const before = await tripRow(tripId);
    const res = await send(path, tripId, 15_000);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body["reason"]).toBe("admin_update_required");
    expect(await tripRow(tripId)).toEqual(before);
    expect(await waiting(tripId)).toEqual([]);
    expect((await send(path, tripId, null)).status).toBe(200);
    expect((await tripRow(tripId)).status).toBe(DONE[path]);
  });

  it.each(ALL)("%s within the maximum runs with the bonus at once, for an older panel too, with one counted line", async (path) => {
    await setting(true, LIMIT);
    const tripId = await tripFor(path);
    const res = await send(path, tripId, 6000);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).not.toHaveProperty("bonusApproval");
    expect(await waiting(tripId)).toEqual([]);
    const row = await tripRow(tripId);
    if (path === "cancel" || path === "reassign") expect(await bonusEntries(tripId)).toEqual([[driver.id, 6000]]);
    else expect(Number(row.driver_bonus_minor)).toBe(6000);
    expect(await directLine("money.driver_bonus", tripId)).toMatchObject({ gateMinor: 6000, gateCurrency: "SEK", inside: path });
  });

  it("the bonus rules are checked before anything waits: over the trip's bonus limit = 400, nothing filed, nothing moved", async () => {
    await setting(true, LIMIT);
    const tripId = await tripFor("assign");
    const res = await send("assign", tripId, 25_000, { approvalAware: true });
    expect([res.status, res.body["reason"]]).toEqual([400, "bonus_over_limit"]);
    expect(await waiting(tripId)).toEqual([]);
    expect((await tripRow(tripId)).status).toBe("searching");
  });

  it("no other admin can approve: the same answers as the Driver bonus button (403), nothing moves", async () => {
    await setting(true, LIMIT);
    const tripId = await tripFor("cancel");
    await db().updateTable("admins").set({ active: false }).where("admin_id", "!=", owner.id).execute();
    const button = await owner.tripCommand(tripId, "driver-bonus", { expectedVersion: await tripVersion(tripId), amount: SEK(15_000), approvalAware: true });
    const inside = await send("cancel", tripId, 15_000, { approvalAware: true });
    expect([inside.status, inside.body["reason"]]).toEqual([button.status, button.body["reason"]]);
    expect(inside.status).toBe(403);
    expect((await tripRow(tripId)).status).toBe("accepted");
    expect(await bonusEntries(tripId)).toEqual([]);
  });

  it("the switch OFF: every bonus runs at once as before", async () => {
    await setting(false, LIMIT);
    const tripId = await tripFor("cancel");
    expect((await send("cancel", tripId, 15_000)).status).toBe(200);
    expect(await bonusEntries(tripId)).toEqual([[driver.id, 15_000]]);
  });
});
