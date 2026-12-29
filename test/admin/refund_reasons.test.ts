import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// The app first (approvals.ts, imported first, meets an older import cycle through guard.ts).
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { setApprovalRobotEmail } from "../../src/admin/secondApproval.js";
import { handleCardEvent } from "../../src/payments/cardEvents.js";

/**
 * P1 step 5 (owner Q8 2026-12-16; contract v0.18.226 finish.refund.reasons): the admin picks why a trip refund is made.
 * driver_fault takes the driver's share from the NEXT payout (paid or not, nothing reopened); movera_fault / goodwill:
 * Movera pays. An older panel (fromDriver, no reasonCode) still works. Card disputes: open = 409 trip_disputed; a lost
 * dispute's money is off the room; a won one changes nothing. The second approver (step 4) is OFF unless a test sets it.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let finance: Admin;
let rider: Rider;
let driver: Driver;
const db = () => sim.database.db;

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
const refund = async (by: Admin, tripId: string, amountMinor: number, extra: Record<string, unknown> = {}) =>
  by.tripCommand(tripId, "refund", { expectedVersion: (await by.trip(tripId)).version, amount: { amountMinor, currency: "SEK" }, reason: "detour", approvalAware: true, ...extra });
const takeBacks = async (tripId: string) =>
  (await db().selectFrom("earnings_entries").select(["amount_minor", "payout_id"]).where("trip_id", "=", tripId).where("kind", "=", "adjustment").execute()).map((e) => ({ amount: Number(e.amount_minor), payoutId: e.payout_id }));
const refundRows = async (tripId: string) =>
  (await db().selectFrom("refunds").select(["reason_code", "from_driver", "driver_share_minor"]).where("trip_id", "=", tripId).execute()).map((r) => ({ code: r.reason_code, fromDriver: r.from_driver, share: Number(r.driver_share_minor) }));
const auditOf = async (tripId: string) => (await db().selectFrom("admin_audit").select(["action", "detail"]).where("target_id", "=", tripId).where("action", "like", "trip.refund%").execute()).map((a) => ({ action: a.action, detail: a.detail as Record<string, unknown> }));
async function dispute(tripId: string, status: string, amountMinor: number, closed: boolean) {
  await db().insertInto("card_disputes").values({ dispute_id: `dp_${status}_${tripId}_${amountMinor}`, trip_id: tripId, payment_intent_id: `pi_${tripId}`, currency: "SEK", amount_minor: amountMinor, reason: "fraudulent", status, evidence: JSON.stringify({}), created_at: sim.clock.now, closed_at: closed ? sim.clock.now : null }).execute();
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  finance = await sim.admin("finance");
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  setApprovalRobotEmail(undefined);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await setting(false, { SEK: 200000 });
});

describe("the reason decides who carries the money", () => {
  it("driver_fault: the share is taken (adjustment − share, row, view, notice); movera_fault / goodwill: never", async () => {
    const tripId = await completedTrip();
    const made = await refund(owner, tripId, 5000, { reasonCode: "driver_fault" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body["reasonCode"]).toBe("driver_fault");
    const share = (made.body["driverShare"] as { amountMinor: number }).amountMinor;
    expect(share).toBeGreaterThan(0);
    expect(await takeBacks(tripId)).toEqual([{ amount: -share, payoutId: null }]);
    expect(await refundRows(tripId)).toEqual([{ code: "driver_fault", fromDriver: true, share }]);
    expect(await db().selectFrom("notifications").select("kind").where("kind", "=", "driver_refund_taken").where("trip_id", "=", tripId).execute()).toHaveLength(1);
    for (const code of ["movera_fault", "goodwill"]) {
      const other = await completedTrip();
      const r = await refund(owner, other, 5000, { reasonCode: code });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect([r.body["reasonCode"], r.body["driverShare"]]).toEqual([code, { amountMinor: 0, currency: "SEK" }]);
      expect(await takeBacks(other)).toEqual([]);
      expect(await refundRows(other)).toEqual([{ code, fromDriver: false, share: 0 }]);
    }
  });

  it("reasonCode and fromDriver that do not match = 400 reason_conflict, nothing written", async () => {
    const tripId = await completedTrip();
    for (const [reasonCode, fromDriver] of [["goodwill", true], ["movera_fault", true], ["driver_fault", false]] as const) {
      const r = await refund(owner, tripId, 5000, { reasonCode, fromDriver });
      expect([r.status, r.body["reason"]]).toEqual([400, "reason_conflict"]);
    }
    expect(await refundRows(tripId)).toEqual([]);
    expect((await refund(owner, tripId, 1000, { reasonCode: "driver_fault", fromDriver: true })).status).toBe(201);
  });

  it("an older panel: fromDriver true = driver_fault (derived_from_fromDriver); no fromDriver = no code (not_given); never 400", async () => {
    const a = await completedTrip();
    expect((await refund(owner, a, 5000, { fromDriver: true })).status).toBe(201);
    expect((await refundRows(a))[0]).toMatchObject({ code: "driver_fault", fromDriver: true });
    expect((await auditOf(a)).find((x) => x.action === "trip.refund")!.detail).toMatchObject({ reasonCode: "driver_fault", reasonSource: "derived_from_fromDriver" });
    const b = await completedTrip();
    const r = await refund(owner, b, 5000);
    expect(r.status).toBe(201);
    expect(r.body["reasonCode"]).toBeUndefined();
    expect(await refundRows(b)).toEqual([{ code: null, fromDriver: false, share: 0 }]);
    expect((await auditOf(b)).find((x) => x.action === "trip.refund")!.detail).toMatchObject({ reasonSource: "not_given" });
  });

  it("late: the trip is already in a PAID payout → the take-back is dated now, in no payout; the paid payout is not reopened", async () => {
    const tripId = await completedTrip();
    await sim.advance(120);
    const from = new Date(sim.clock.now.getTime() - 24 * 3600 * 1000).toISOString();
    const made = await owner.post("/admin/payouts", { driverId: driver.id, from, to: sim.clock.now.toISOString() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const payoutId = String(made.body["payoutId"]);
    const before = await db().selectFrom("payouts").select(["amount_minor", "status"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
    // v0.18.343 (payoutSummary.markPaidBelowZero): a cash week below 0 is closed by Driver paid Movera, not Mark as paid.
    const owed = { amountMinor: -Number(before.amount_minor), currency: "SEK" };
    expect(owed.amountMinor).toBeGreaterThan(0);
    expect((await owner.post(`/admin/payouts/${payoutId}/paid`, {})).body["reason"]).toBe("payout_below_zero");
    const settled = await owner.post(`/admin/drivers/${driver.id}/paid-movera`, { expectedOwed: owed, amount: owed, reason: "Swish" });
    expect(settled.status, JSON.stringify(settled.body)).toBe(200);
    expect((await db().selectFrom("payouts").select("status").where("payout_id", "=", payoutId).executeTakeFirstOrThrow()).status).toBe("paid");
    await sim.advance(60);
    expect((await refund(owner, tripId, 5000, { reasonCode: "driver_fault" })).status).toBe(201);
    const [back] = await takeBacks(tripId);
    expect(back!.amount).toBeLessThan(0);
    expect(back!.payoutId).toBeNull();
    expect(await db().selectFrom("payouts").select(["amount_minor", "status"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow()).toEqual({ amount_minor: before.amount_minor, status: "paid" });
  });

  it("R4: driver_fault with no share left on the trip → the refund runs, the take-back is 0 (never below)", async () => {
    const tripId = await completedTrip();
    const t = await db().selectFrom("trips").select(["driver_earnings_minor", "pickup_pay_minor", "driver_bonus_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const all = Number(t.driver_earnings_minor ?? 0) + Number(t.pickup_pay_minor ?? 0) + Number(t.driver_bonus_minor ?? 0);
    await db().updateTable("trips").set({ driver_adjustments_minor: -all }).where("trip_id", "=", tripId).execute();
    const r = await refund(owner, tripId, 5000, { reasonCode: "driver_fault" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body["driverShare"]).toEqual({ amountMinor: 0, currency: "SEK" });
    expect(await takeBacks(tripId)).toEqual([]);
    expect((await auditOf(tripId)).find((x) => x.action === "trip.refund")!.detail).toMatchObject({ reasonCode: "driver_fault" });
  });
});

describe("step 4 still applies: the pick is in the request and the approver cannot change it", () => {
  it("over the maximum → 202 with the reason; approved → the share is taken only then", async () => {
    await setting(true, { SEK: 100 });
    const tripId = await completedTrip();
    const asked = await refund(owner, tripId, 5000, { reasonCode: "driver_fault" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    expect(await takeBacks(tripId)).toEqual([]);
    const approval = await db().selectFrom("approvals").select("payload").where("approval_id", "=", String(asked.body["approvalId"])).executeTakeFirstOrThrow();
    expect(approval.payload).toMatchObject({ reasonCode: "driver_fault", reasonSource: "picked" });
    // The approver's body takes only a note: a reasonCode sent with it is dropped, the requester's pick stands.
    const ok = await finance.post(`/admin/approvals/${String(asked.body["approvalId"])}/approve`, { note: "fine", reasonCode: "goodwill" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await refundRows(tripId)).toMatchObject([{ code: "driver_fault", fromDriver: true }]);
    expect((await takeBacks(tripId))[0]!.amount).toBeLessThan(0);
  });
});

describe("card disputes on the trip's payment", () => {
  it("open → 409 trip_disputed; lost (partial) → the room is smaller; lost (full) → nothing left; won → full room", async () => {
    const open = await completedTrip();
    await dispute(open, "needs_response", 5000, false);
    const refused = await refund(owner, open, 1000, { reasonCode: "goodwill" });
    expect([refused.status, refused.body["reason"], refused.body["message"]]).toEqual([409, "trip_disputed", "The bank is handling a dispute for this ride. Refund after it is decided."]);
    expect(await refundRows(open)).toEqual([]);

    const partial = await completedTrip();
    const fare = Number((await db().selectFrom("trips").select("fare_minor").where("trip_id", "=", partial).executeTakeFirstOrThrow()).fare_minor);
    await dispute(partial, "lost", 5000, true);
    expect((await refund(owner, partial, fare - 5000 + 1, { reasonCode: "goodwill" })).body["reason"]).toBe("refund_too_large");
    expect((await refund(owner, partial, fare - 5000, { reasonCode: "goodwill" })).status).toBe(201);

    const full = await completedTrip();
    const fullFare = Number((await db().selectFrom("trips").select("fare_minor").where("trip_id", "=", full).executeTakeFirstOrThrow()).fare_minor);
    await dispute(full, "lost", fullFare, true);
    expect((await refund(owner, full, 1, { reasonCode: "driver_fault" })).body["reason"]).toBe("refund_too_large");
    expect(await takeBacks(full)).toEqual([]);

    const won = await completedTrip();
    const wonFare = Number((await db().selectFrom("trips").select("fare_minor").where("trip_id", "=", won).executeTakeFirstOrThrow()).fare_minor);
    await dispute(won, "won", wonFare, true);
    expect((await refund(owner, won, wonFare, { reasonCode: "goodwill" })).status).toBe(201);
  });
});

describe("R3: the driver sees which part of 'Changed by Movera' is a rider refund", () => {
  it("driver and admin views carry driverRefundTaken (= the share); the rider view and the rider stream never; totals are the same", async () => {
    const tripId = await completedTrip();
    const riderEvents = await rider.events(tripId);
    const before = await driver.trip(tripId);
    expect(before["driverRefundTaken"]).toBeUndefined();
    const made = await refund(owner, tripId, 5000, { reasonCode: "driver_fault" });
    const share = (made.body["driverShare"] as { amountMinor: number }).amountMinor;
    const seen = await driver.trip(tripId);
    expect(seen["driverRefundTaken"]).toEqual({ amountMinor: share, currency: "SEK" });
    expect((await owner.trip(tripId))["driverRefundTaken"]).toEqual({ amountMinor: share, currency: "SEK" });
    // It only explains part of the change: the driver's one number and the change line are what they were without it.
    expect(seen["driverAdjustments"]).toEqual({ amountMinor: -share, currency: "SEK" });
    expect((seen["driverTotal"] as { amountMinor: number }).amountMinor).toBe((before["driverTotal"] as { amountMinor: number }).amountMinor - share);
    expect((await rider.trip(tripId))["driverRefundTaken"]).toBeUndefined();
    await riderEvents.waitFor((e) => e.data["projection"]?.["paymentStatus"] === "partially_refunded");
    expect(riderEvents.events.some((e) => JSON.stringify(e.data).includes("driverRefundTaken"))).toBe(false);
    // Goodwill on another trip: no field.
    const other = await completedTrip();
    await refund(owner, other, 5000, { reasonCode: "goodwill" });
    expect((await driver.trip(other))["driverRefundTaken"]).toBeUndefined();
  });
});

describe("A': the driver's payout week shows the take-back as its own line; every stored number stays the same", () => {
  it("a week with rides + a driver_fault refund + an admin adjustment + a goodwill refund (share 0): one 'correction' line, Rides up by the same amount, totals equal", async () => {
    await db().updateTable("drivers").set({ language: "sv" }).where("driver_id", "=", driver.id).execute();
    await sim.advance(3600);
    const start = new Date(sim.clock.now.getTime() - 1000);
    const a = await completedTrip();
    const b = await completedTrip();
    const fault = await refund(owner, a, 5000, { reasonCode: "driver_fault" });
    const share = (fault.body["driverShare"] as { amountMinor: number }).amountMinor;
    expect(share).toBeGreaterThan(0);
    expect((await refund(owner, b, 5000, { reasonCode: "goodwill" })).status).toBe(201);
    expect((await owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "bonus", amount: { amountMinor: 2000, currency: "SEK" }, reason: "Helgbonus" })).status).toBe(201);
    await sim.advance(60);
    const made = await owner.post("/admin/payouts", { driverId: driver.id, from: start.toISOString(), to: sim.clock.now.toISOString() });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const payoutId = String(made.body["payoutId"]);
    const stored = async () => db().selectFrom("payouts").select(["amount_minor", "trip_count", "lines"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
    const storedBefore = await stored();
    type View = { payoutId: string; amount: unknown; tripCount?: unknown; breakdown: Record<string, { amountMinor: number } | undefined>; adjustments: Array<Record<string, unknown>> };
    const adminView = async () => ((await owner.get(`/admin/payouts?driverId=${driver.id}&limit=50`)).body["items"] as Array<View>).find((p) => p.payoutId === payoutId)!;
    const driverView = async () => ((await driver.send("GET", "/driver/payouts?limit=10")).body["items"] as Array<View>).find((p) => p.payoutId === payoutId)!;
    const nowAdmin = await adminView();
    const nowDriver = await driverView();
    const lineOf = (v: View) => v.adjustments.filter((x) => String(x["adjustmentId"]).startsWith("rft_"));
    expect(lineOf(nowDriver).map((x) => [x["type"], x["label"], x["amount"], x["tripId"]])).toEqual([["correction", "Återbetalning till resenären (din del)", { amountMinor: -share, currency: "SEK" }, a]]);
    expect(lineOf(nowAdmin).map((x) => [x["type"], x["label"]])).toEqual([["correction", "Rider refund (your part)"]]);
    // The goodwill refund (share 0) has no line; the admin bonus is still there.
    expect(nowDriver.adjustments.filter((x) => x["tripId"] === b)).toEqual([]);
    expect(nowDriver.adjustments.some((x) => x["label"] === "Helgbonus")).toBe(true);
    // Today's behaviour (an older refund without the entry id) for comparison: the take-back hidden in Rides.
    await db().updateTable("refunds").set({ driver_entry_id: null }).where("trip_id", "=", a).execute();
    const oldDriver = await driverView();
    expect(lineOf(oldDriver)).toEqual([]);
    const m = (v: View, k: string) => Number((v.breakdown[k] ?? { amountMinor: 0 }).amountMinor);
    expect(m(nowDriver, "rides")).toBe(m(oldDriver, "rides") + share);
    expect(m(nowDriver, "ridesAndTips")).toBe(m(oldDriver, "ridesAndTips") + share);
    expect(m(nowDriver, "other")).toBe(m(oldDriver, "other") - share);
    expect(m(nowDriver, "rides") + m(nowDriver, "other")).toBe(m(oldDriver, "rides") + m(oldDriver, "other"));
    expect(nowDriver["amount"]).toEqual(oldDriver["amount"]);
    expect(nowDriver["tripCount"] ?? null).toEqual(oldDriver["tripCount"] ?? null);
    expect(await stored()).toEqual(storedBefore);
  });
});

describe("F1: an open INQUIRY (warning_*) is not a dispute; the driver's share is taken once in total", () => {
  it("inquiry open → the refund runs (audit inquiryOpen); a formal under_review dispute → 409", async () => {
    const t = await completedTrip();
    await dispute(t, "warning_needs_response", 5000, false);
    const r = await refund(owner, t, 1000, { reasonCode: "goodwill" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await auditOf(t)).find((x) => x.action === "trip.refund")!.detail).toMatchObject({ inquiryOpen: true });
    const u = await completedTrip();
    await dispute(u, "under_review", 5000, false);
    expect((await refund(owner, u, 1000, { reasonCode: "goodwill" })).body["reason"]).toBe("trip_disputed");
    const w = await completedTrip();
    await dispute(w, "warning_closed", 5000, true);
    expect((await refund(owner, w, 1000, { reasonCode: "goodwill" })).status).toBe(201);
  });

  it("driver_fault on a ride paid in the car and with Movera credit: two rows, the share taken once (also in two parts), the reason shown to him once", async () => {
    const mixed = async () => {
      const id = await completedTrip();
      const t = await db().selectFrom("trips").select(["fare_minor", "driver_earnings_minor"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
      await db().updateTable("trips").set({ wallet_applied_minor: 4_000, cash_collected_minor: Number(t.fare_minor) - 4_000 }).where("trip_id", "=", id).execute();
      return { id, fare: Number(t.fare_minor), whole: Number(t.driver_earnings_minor) };
    };
    const a = await mixed();
    expect((await refund(owner, a.id, a.fare, { reasonCode: "driver_fault" })).status).toBe(201);
    expect((await refundRows(a.id)).map((r) => [r.fromDriver, r.share]).sort((x, y) => Number(x[1]) - Number(y[1]))).toEqual([[true, 0], [true, a.whole]]);
    expect(await takeBacks(a.id)).toEqual([{ amount: -a.whole, payoutId: null }]);
    expect((await driver.get(`/driver/trips/${a.id}/details`)).body["summary"]["driverAdjustments"]).toMatchObject({ reasons: ["detour"] });
    expect(await db().selectFrom("notifications").select("kind").where("kind", "=", "driver_refund_taken").where("trip_id", "=", a.id).execute()).toHaveLength(1);
    const b = await mixed();
    for (const part of [b.fare - 2_001, 2_001]) expect((await refund(owner, b.id, part, { reasonCode: "driver_fault" })).status).toBe(201);
    expect((await takeBacks(b.id)).reduce((sum, e) => sum + e.amount, 0)).toBe(-b.whole);
  });

  it("inquiry open → full refund driver_fault → the bank escalates and the dispute is LOST for the same money → the trip share is taken once", async () => {
    const t = await completedTrip();
    const intent = `pi_f1_${t}`;
    await db().updateTable("trips").set({ payment_intent_id: intent }).where("trip_id", "=", t).execute();
    const row = await db().selectFrom("trips").select(["fare_minor", "driver_earnings_minor"]).where("trip_id", "=", t).executeTakeFirstOrThrow();
    const fare = Number(row.fare_minor);
    const earnings = Number(row.driver_earnings_minor);
    await db().insertInto("card_disputes").values({ dispute_id: `dp_f1_${t}`, trip_id: t, payment_intent_id: intent, currency: "SEK", amount_minor: fare, reason: "fraudulent", status: "warning_needs_response", evidence: JSON.stringify({}), created_at: sim.clock.now, closed_at: null }).execute();
    const made = await refund(owner, t, fare, { reasonCode: "driver_fault" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const share = (made.body["driverShare"] as { amountMinor: number }).amountMinor;
    expect(share).toBe(earnings);
    await db().transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.closed", data: { object: { id: `dp_f1_${t}`, amount: fare, currency: "sek", reason: "fraudulent", payment_intent: intent, status: "lost" } } } as never, sim.clock.now));
    const taken = (await takeBacks(t)).reduce((sum, e) => sum + e.amount, 0);
    expect(taken).toBe(-share);
    expect(Number((await db().selectFrom("card_disputes").select("clawed_back_minor").where("dispute_id", "=", `dp_f1_${t}`).executeTakeFirstOrThrow()).clawed_back_minor)).toBe(0);
  });
});
