import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// The app first (approvals.ts, imported first, meets an older import cycle through guard.ts).
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { decideApproval } from "../../src/admin/approvals.js";
import { approvalSettings, sendApprovedFeeRefunds, setApprovalRobotEmail, setApprovalStripe } from "../../src/admin/secondApproval.js";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";
import type { StripeApi } from "../../src/payments/stripe.js";

/**
 * P1 step 4 Part A (fix plan 13b; owner Q5 + P1 4a "START ON"; contract v0.18.226 adminApproval): admin refunds over the
 * maximum per currency wait for a SECOND admin, or a single admin approves his own with a fresh two-step code. The
 * test template turns the switch OFF (test/support/globalSetup.ts); each test here sets it. Fares in this sim are about
 * 217 kr, so the tests use a small SEK maximum (Fable's "1 500 + 1 500 kr over 2 000 kr" scaled to 100 + 100 kr over 150 kr).
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let finance: Admin;
let rider: Rider;
let driver: Driver;
const PASSWORD = "a long e2e test password";
const db = () => sim.database.db;
const later = (s: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000));
const codeOf = (secret: string) => totpCode(base32Decode(secret), totpStep(sim.clock.now));
async function setting(on: boolean, maxMinor: Record<string, number>) {
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: on, max_minor: JSON.stringify(maxMinor), updated_at: sim.clock.now }).execute();
}
async function completeAtDropoff(d: Driver, tripId: string) {
  await drive(d, tripId, "in_trip");
  await sim.advance(60);
  await d.moveTo(PLACES.medborgar);
  return d.command(tripId, "complete", {});
}
async function completedTrip() {
  const { tripId } = await bookAndAccept(sim, rider, driver);
  expect((await completeAtDropoff(driver, tripId)).body.status).toBe("completed");
  return tripId;
}
const refund = async (by: Admin, tripId: string, amountMinor: number, extra: Record<string, unknown> = {}) =>
  by.tripCommand(tripId, "refund", { expectedVersion: (await by.trip(tripId)).version, amount: { amountMinor, currency: "SEK" }, reason: "detour", approvalAware: true, ...extra });
const refundsOf = async (tripId: string) => (await db().selectFrom("refunds").select("amount_minor").where("trip_id", "=", tripId).execute()).map((r) => Number(r.amount_minor));
async function enrol(admin: Admin): Promise<string> {
  const start = await admin.post("/admin/auth/totp/enrol", { password: PASSWORD });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const secret = String(start.body["secret"]);
  expect((await admin.post("/admin/auth/totp/enrol/confirm", { code: codeOf(secret) })).status).toBe(200);
  later(31);
  return secret;
}
/** Only `keep` stays an active approver (the others are made inactive for the single-admin case). */
async function onlyActive(keep: string[]) {
  await db().updateTable("admins").set({ active: false }).where("admin_id", "not in", keep).execute();
}
const allActive = () => db().updateTable("admins").set({ active: true }).execute();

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
  await allActive();
  await db().deleteFrom("admin_sign_in_failures").execute();
});

describe("defaults and the setting", () => {
  it("no settings row (production) = ON, 2 000 kr SEK / 180 EUR", async () => {
    await db().deleteFrom("admin_approval_settings").execute();
    expect(await approvalSettings(db())).toEqual({ on: true, maxMinor: { SEK: 200000, EUR: 18000, TND: 600000 } });
    const view = await finance.get("/admin/payments/second-approval");
    expect(view.body).toMatchObject({ on: true, maxMinor: { SEK: 200000, EUR: 18000, TND: 600000 }, defaults: { on: true, maxMinor: { SEK: 200000, EUR: 18000, TND: 600000 } } });
  });

  it("PUT: super only; needs a reason and his fresh second factor (not enrolled = 403, no back door); audited before / after; wrong codes count", async () => {
    const superB = await sim.admin("super");
    expect((await finance.put("/admin/payments/second-approval", { on: false, maxMinor: {}, reason: "x y z", totpCode: "123456" })).body["reason"]).toBe("missing_permission");
    expect((await superB.put("/admin/payments/second-approval", { on: false, maxMinor: { SEK: 200000 }, reason: "test it", totpCode: "123456" })).body["reason"]).toBe("totp_not_enrolled");
    const secret = await enrol(superB);
    expect((await superB.put("/admin/payments/second-approval", { on: false, maxMinor: { SEK: 200000 }, totpCode: codeOf(secret) })).body["reason"]).toBe("reason_required");
    const wrong = await superB.put("/admin/payments/second-approval", { on: false, maxMinor: { SEK: 200000 }, reason: "test it", totpCode: codeOf(secret) === "000000" ? "111111" : "000000" });
    expect([wrong.status, wrong.body["reason"]]).toEqual([403, "invalid_totp_code"]);
    expect(await db().selectFrom("admin_sign_in_failures").selectAll().where("email", "=", superB.login).execute()).toHaveLength(1);
    const ok = await superB.put("/admin/payments/second-approval", { on: true, maxMinor: { SEK: 500000, EUR: 18000, TND: 600000 }, reason: "raise for tests", totpCode: codeOf(secret) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ on: true, maxMinor: { SEK: 500000, EUR: 18000, TND: 600000 }, updatedBy: superB.id });
    const line = await db().selectFrom("admin_audit").select("detail").where("action", "=", "approval.settings_update").orderBy("at", "desc").executeTakeFirstOrThrow();
    expect(line.detail).toMatchObject({ after: { on: true, maxMinor: { SEK: 500000 } }, reason: "raise for tests" });
  });
});

describe("refunds over the maximum wait for a second admin", () => {
  it("A1: 100 kr then 100 kr on one trip over a 150 kr maximum → the second waits (202), no money moved; the other admin approves it once", async () => {
    await setting(true, { SEK: 15000, EUR: 18000 });
    const tripId = await completedTrip();
    expect((await refund(owner, tripId, 10000)).status).toBe(201);
    const second = await refund(owner, tripId, 10000);
    expect(second.status, JSON.stringify(second.body)).toBe(202);
    expect(second.body).toMatchObject({ status: "pending_approval", approvalId: expect.any(String) });
    expect(await refundsOf(tripId)).toEqual([10000]);
    const id = String(second.body["approvalId"]);
    expect((await owner.post(`/admin/approvals/${id}/approve`, {})).body["reason"]).toBe("own_request");
    const listed = await finance.get("/admin/approvals?status=pending_approval");
    expect(listed.body["items"]).toEqual(expect.arrayContaining([expect.objectContaining({ approvalId: id, amount: { amountMinor: 10000, currency: "SEK" } })]));
    expect((await finance.post(`/admin/approvals/${id}/approve`, {})).status).toBe(200);
    expect((await refundsOf(tripId)).sort()).toEqual([10000, 10000]);
    expect((await finance.post(`/admin/approvals/${id}/approve`, {})).status).toBe(409);
    expect((await refundsOf(tripId)).length).toBe(2);
  });

  it("A2: a currency with NO maximum is held at every amount while ON (fail closed)", async () => {
    await setting(true, { EUR: 18000 });
    const tripId = await completedTrip();
    expect((await refund(owner, tripId, 100)).status).toBe(202);
    expect(await refundsOf(tripId)).toEqual([]);
  });

  it("switch OFF: every refund runs at once (as before)", async () => {
    await setting(false, { SEK: 100 });
    const tripId = await completedTrip();
    expect((await refund(owner, tripId, 10000)).status).toBe(201);
  });

  it("the requester sees a rejected request with the reason and the amount", async () => {
    await setting(true, { SEK: 100 });
    const tripId = await completedTrip();
    const asked = await refund(owner, tripId, 5000);
    const id = String(asked.body["approvalId"]);
    expect((await finance.post(`/admin/approvals/${id}/reject`, { note: "not agreed with the rider" })).status).toBe(200);
    const mine = await owner.get("/admin/approvals?status=rejected");
    expect(mine.body["items"]).toEqual(expect.arrayContaining([expect.objectContaining({ approvalId: id, status: "rejected", decisionNote: "not agreed with the rider", amount: { amountMinor: 5000, currency: "SEK" } })]));
    expect(await refundsOf(tripId)).toEqual([]);
  });

  it("refund paid by hand over the maximum waits too", async () => {
    await setting(false, { SEK: 100 });
    const tripId = await completedTrip();
    expect((await refund(owner, tripId, 5000)).status).toBe(201);
    const r = await db().selectFrom("refunds").select("refund_id").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    await db().updateTable("refunds").set({ payout_status: "pending", destination: "swish" }).where("refund_id", "=", r.refund_id).execute();
    await setting(true, { SEK: 100 });
    const paid = await owner.post(`/admin/refunds/${r.refund_id}/paid`, { note: "swish sent", approvalAware: true });
    expect(paid.status, JSON.stringify(paid.body)).toBe(202);
    expect((await db().selectFrom("refunds").select("payout_status").where("refund_id", "=", r.refund_id).executeTakeFirstOrThrow()).payout_status).toBe("pending");
    expect((await finance.post(`/admin/approvals/${String(paid.body["approvalId"])}/approve`, {})).status).toBe(200);
    expect((await db().selectFrom("refunds").select("payout_status").where("refund_id", "=", r.refund_id).executeTakeFirstOrThrow()).payout_status).toBe("paid");
  });
});

describe("A4: an approved fee refund goes to Stripe exactly once, through the outbox", () => {
  it("approve (the server dies before the card job) → the job later = ONE Stripe refund; again = none", async () => {
    await setting(true, { SEK: 100 });
    const refunds: string[] = [];
    const stripe = { refund: async (i: { paymentIntentId: string }) => (refunds.push(i.paymentIntentId), { id: `re_${i.paymentIntentId}` }) } as unknown as StripeApi;
    setApprovalStripe(stripe);
    const tripId = await completedTrip();
    await db().insertInto("rider_fees").values({ trip_id: tripId, rider_id: rider.id, kind: "cancel", currency: "SEK", amount_minor: 6000, status: "paid", created_at: sim.clock.now }).execute();
    await db().insertInto("stripe_payments").values({ payment_intent_id: `pi_a4_${tripId}`, purpose: "rider_fee", subject_id: rider.id, ref_id: tripId, currency: "SEK", amount_minor: 6000, status: "succeeded", client_secret: null, refund_id: null, created_at: sim.clock.now, paid_at: sim.clock.now, refunded_at: null }).execute();
    const asked = await owner.post(`/admin/riders/${rider.id}/fees/${tripId}/stripe-refund`, { reason: "fee was wrong", approvalAware: true });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    expect(refunds).toEqual([]);
    // The approval commits, and the server dies before anything is sent (no post-commit send here).
    const financeWho = { actor: "admin" as const, subjectId: finance.id, sessionId: "s", zones: ["*"], role: "finance", perms: ["approval.decide", "finance.edit"] };
    await db().transaction().execute((trx) => decideApproval(trx, financeWho, String(asked.body["approvalId"]), "approve", undefined, sim.clock.now));
    expect(refunds).toEqual([]);
    expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(1);
    expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(0);
    expect(refunds).toEqual([`pi_a4_${tripId}`]);
    expect((await db().selectFrom("stripe_payments").select("status").where("payment_intent_id", "=", `pi_a4_${tripId}`).executeTakeFirstOrThrow()).status).toBe("refund_pending");
  });
});

describe("S1: an approved fee refund with nothing left to send is closed loudly", () => {
  it("approved, then refunded elsewhere → no Stripe call, op closed, ONE audit line approved_not_sent + ONE card alert; again = nothing new", async () => {
    await setting(true, { SEK: 100 });
    const refunds: string[] = [];
    setApprovalStripe({ refund: async (i: { paymentIntentId: string }) => (refunds.push(i.paymentIntentId), { id: `re_${i.paymentIntentId}` }) } as unknown as StripeApi);
    const tripId = await completedTrip();
    await db().insertInto("rider_fees").values({ trip_id: tripId, rider_id: rider.id, kind: "cancel", currency: "SEK", amount_minor: 6000, status: "paid", created_at: sim.clock.now }).execute();
    await db().insertInto("stripe_payments").values({ payment_intent_id: `pi_s1_${tripId}`, purpose: "rider_fee", subject_id: rider.id, ref_id: tripId, currency: "SEK", amount_minor: 6000, status: "succeeded", client_secret: null, refund_id: null, created_at: sim.clock.now, paid_at: sim.clock.now, refunded_at: null }).execute();
    const asked = await owner.post(`/admin/riders/${rider.id}/fees/${tripId}/stripe-refund`, { reason: "fee was wrong", approvalAware: true });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const financeWho = { actor: "admin" as const, subjectId: finance.id, sessionId: "s", zones: ["*"], role: "finance", perms: ["approval.decide", "finance.edit"] };
    await db().transaction().execute((trx) => decideApproval(trx, financeWho, String(asked.body["approvalId"]), "approve", undefined, sim.clock.now));
    // Refunded some other way before the card job runs: nothing is left.
    await db().updateTable("stripe_payments").set({ status: "refunded" }).where("payment_intent_id", "=", `pi_s1_${tripId}`).execute();
    expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(0);
    expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(0);
    expect(refunds).toEqual([]);
    const lines = await db().selectFrom("admin_audit").select(["detail"]).where("action", "=", "rider.fee_stripe_refund.approved_not_sent").where("target_id", "=", rider.id).execute();
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines[0]!.detail)).toContain("no_stripe_payment");
    expect(await db().selectFrom("card_alerts").select("title").where("trip_id", "=", tripId).where("alert_key", "like", "approved_fee_refund_not_sent:%").execute()).toEqual([{ title: "An approved fee refund was not sent" }]);
    expect((await db().selectFrom("card_ops").select("status").where("kind", "=", "approved_fee_refund").where("ref_id", "=", rider.id).execute()).map((o) => o.status).filter((st) => st === "pending")).toEqual([]);
  });
});

describe("A6: admin_audit is append-only in the database", () => {
  it("UPDATE, DELETE and TRUNCATE are refused; INSERT works", async () => {
    await expect(db().updateTable("admin_audit").set({ action: "changed" }).execute()).rejects.toThrow(/append-only/);
    await expect(db().deleteFrom("admin_audit").execute()).rejects.toThrow(/append-only/);
    await expect(db().executeQuery({ sql: "TRUNCATE admin_audit", parameters: [], query: { kind: "RawNode" } } as never)).rejects.toThrow(/append-only/);
    await db().insertInto("admin_audit").values({ admin_id: null, action: "test.insert", target_type: "test", target_id: "1", zone_id: null, detail: "{}", at: sim.clock.now }).execute();
  });
});

// Last: it makes the other admins inactive (their sessions end).
describe("A3: a single admin approves his own with a fresh two-step code", () => {
  it("no other approver: not enrolled → 403 with plain words; no code → 403 second_factor_required; wrong → 403 + counted; right → 201, audited self_approved_2fa; the robot never counts", async () => {
    await setting(true, { SEK: 100 });
    const solo = await sim.admin("super");
    setApprovalRobotEmail(finance.login);
    await onlyActive([solo.id, finance.id]);
    const tripId = await completedTrip();
    const notEnrolled = await refund(solo, tripId, 5000);
    expect([notEnrolled.status, notEnrolled.body["reason"], notEnrolled.body["message"]]).toEqual([403, "totp_not_enrolled", "Set up two-step sign-in to approve amounts over the limit."]);
    const secret = await enrol(solo);
    expect((await refund(solo, tripId, 5000)).body["reason"]).toBe("second_factor_required");
    const wrong = await refund(solo, tripId, 5000, { secondFactor: { totpCode: codeOf(secret) === "000000" ? "111111" : "000000" } });
    expect([wrong.status, wrong.body["reason"]]).toEqual([403, "invalid_totp_code"]);
    expect(await db().selectFrom("admin_sign_in_failures").selectAll().where("email", "=", solo.login).execute()).toHaveLength(1);
    const ok = await refund(solo, tripId, 5000, { secondFactor: { totpCode: codeOf(secret) } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(await refundsOf(tripId)).toEqual([5000]);
    expect(await db().selectFrom("admin_audit").select("action").where("action", "=", "trip.refund.self_approved_2fa").where("admin_id", "=", solo.id).execute()).toHaveLength(1);
    setApprovalRobotEmail(undefined);
    // With another approver active the same request waits instead (a code is not enough then).
    later(31);
    expect((await refund(solo, tripId, 5000, { secondFactor: { totpCode: codeOf(secret) } })).status).toBe(202);
  });
});

describe("Fable step 7 (i): the audit never stores the requester's zones / role / permissions", () => {
  it("the audit lines of a direct run, a filed request and a self-approval (Part B wallet credit) carry no _requester / perms", async () => {
    await setting(true, { SEK: 1000 });
    const other = await sim.rider(2);
    await db().updateTable("riders").set({ last_seen_zone_id: "Z001" }).where("rider_id", "=", other.id).execute(); // a known place (no trip needed)
    const credit = async (by: Admin, amountMinor: number, extra: Record<string, unknown> = {}) => {
      const v = (await db().selectFrom("riders").select("version").where("rider_id", "=", other.id).executeTakeFirstOrThrow()).version;
      return by.post(`/admin/riders/${other.id}/wallet-credit`, { expectedVersion: v, amount: { amountMinor, currency: "SEK" }, reason: "goodwill", approvalAware: true, ...extra });
    };
    await allActive();
    const direct = await credit(owner, 300);
    expect(direct.status, JSON.stringify(direct.body)).toBe(200); // direct
    expect((await credit(owner, 2000)).status).toBe(202); // filed (another approver is active)
    const solo = await sim.admin("super");
    const secret = await enrol(solo);
    await onlyActive([solo.id]);
    try {
      const self = await credit(solo, 2000, { secondFactor: { totpCode: codeOf(secret) } });
      expect(self.status, JSON.stringify(self.body)).toBe(200);
    } finally {
      await allActive();
    }
    const lines = await db().selectFrom("admin_audit").select(["action", "detail"]).where("target_id", "=", other.id).where("action", "like", "money.wallet_credit%").execute();
    expect(lines.map((l) => l.action).sort()).toEqual(["money.wallet_credit", "money.wallet_credit.requested", "money.wallet_credit.self_approved_2fa"]);
    for (const l of lines) expect(JSON.stringify(l.detail), l.action).not.toMatch(/_requester|"perms"|"zones"/);
    // The approval payload keeps it (the handler needs who asked when a second admin approves).
    const filed = await db().selectFrom("approvals").select("payload").where("target_id", "=", other.id).executeTakeFirstOrThrow();
    expect(JSON.stringify(filed.payload)).toMatch(/_requester/);
  });
});
