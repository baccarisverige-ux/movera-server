import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
// The app first (approvals.ts, imported first, meets an older import cycle through guard.ts).
import { fakeOsrm, PLACES, Sim, bookAndAccept, drive, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { decideApproval } from "../../src/admin/approvals.js";
import { sendApprovedFeeRefunds } from "../../src/admin/secondApproval.js";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";
import type { StripeApi } from "../../src/payments/stripe.js";

/**
 * Contract v0.18.362 `stripeFees.refund`: the admin's refund of a fee's card payment gives back the payment that
 * was named, and no other one. Without a name the choice is still the one of before (step A).
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let finance: Admin;
let second: Admin;
let rider: Rider;
let otherRider: Rider;
let driver: Driver;
let trip: string;
let otherTrip: string;
const PASSWORD = "a long e2e test password";
/** A named payment of this fee whose money is on its way back or given back already. */
const CHANGED = ["version_mismatch", "fee_payment_changed", "The rider changed since you last saw them."];
const answer = (r: { status: number; body: Record<string, unknown> }) => [r.status, r.body["code"], r.body["reason"], r.body["message"]];
const NO_PAYMENT = ["invalid_transition", "no_stripe_payment", "No card payment of this fee to refund."];
const sent: Array<{ pi: string; key: string; amount?: number }> = [];
const stripe = {
  refund: async (i: { paymentIntentId: string; idempotencyKey: string; amountMinor?: number }) => {
    sent.push({ pi: i.paymentIntentId, key: i.idempotencyKey, ...(i.amountMinor === undefined ? {} : { amount: i.amountMinor }) });
    return { id: `re_${i.paymentIntentId}` };
  },
} as unknown as StripeApi;
const db = () => sim.database.db;
const later = (s: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000));
const sentTo = () => sent.map((s) => s.pi);

async function completedTrip(of: Rider): Promise<string> {
  const { tripId } = await bookAndAccept(sim, of, driver);
  await drive(driver, tripId, "in_trip");
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  expect((await driver.command(tripId, "complete", {})).body.status).toBe("completed");
  return tripId;
}
async function setting(on: boolean, sek = 15000) {
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: on, max_minor: JSON.stringify({ SEK: sek, EUR: 18000 }), updated_at: sim.clock.now }).execute();
}

type Pay = { id: string; amount?: number; status?: string; over?: number; refundId?: string; purpose?: string; of?: string; trip?: string };
let n = 0;
/** The fee of `trip`, paid, with these card payments (oldest first). Answers their real ids (unique per test). */
async function fee(rows: Pay[]): Promise<Record<string, string>> {
  n += 1;
  await db().deleteFrom("stripe_payments").execute();
  await db().deleteFrom("rider_fees").execute();
  await db().deleteFrom("card_ops").where("kind", "=", "approved_fee_refund").execute();
  await db().updateTable("approvals").set({ status: "rejected" }).where("status", "=", "pending_approval").execute();
  for (const [t, r] of [[trip, rider], [otherTrip, otherRider]] as const) {
    await db().insertInto("rider_fees").values({ trip_id: t, rider_id: r.id, kind: "cancel", currency: "SEK", amount_minor: 10000, status: "paid", created_at: sim.clock.now }).execute();
  }
  const ids: Record<string, string> = {};
  for (const [i, r] of rows.entries()) {
    const id = (ids[r.id] = `pi_${r.id}_${n}`);
    const status = r.status ?? "succeeded";
    await db().insertInto("stripe_payments").values({
      payment_intent_id: id, purpose: r.purpose ?? "rider_fee", subject_id: r.of ?? rider.id, ref_id: r.trip ?? trip, currency: "SEK", amount_minor: r.amount ?? 10000, status, client_secret: null,
      refund_id: r.refundId ?? null, created_at: new Date(sim.clock.now.getTime() + i * 1000), paid_at: sim.clock.now, refunded_at: status === "refunded" ? sim.clock.now : null,
      ...(r.over === undefined ? {} : { paid_twice: true, overpaid_minor: r.over }),
    } as never).execute();
  }
  return ids;
}
const twice = (real: Partial<Pay> = {}, over: Partial<Pay> = {}) => fee([{ id: "real", ...real }, { id: "twice", over: over.amount ?? 10000, ...over }]);
const press = (by: Admin, body: Record<string, unknown> = {}, key?: string) => by.post(`/admin/riders/${rider.id}/fees/${trip}/stripe-refund`, { reason: "paid twice", approvalAware: true, ...body }, key);
const statusOf = async (id: string) => (await db().selectFrom("stripe_payments").select("status").where("payment_intent_id", "=", id).executeTakeFirstOrThrow()).status;
const pending = async () => (await db().selectFrom("card_ops").select("op_key").where("kind", "=", "approved_fee_refund").where("status", "=", "pending").execute()).length;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe } as never);
  await sim.owner();
  finance = await sim.admin("finance");
  second = await sim.admin("finance");
  rider = await sim.rider(0);
  otherRider = await sim.rider(1);
  driver = await sim.driver(0, PLACES.nearSergels);
  trip = await completedTrip(rider);
  await driver.moveTo(PLACES.nearSergels);
  otherTrip = await completedTrip(otherRider);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  sent.length = 0;
  await db().updateTable("admins").set({ active: true }).execute();
  await setting(false);
});

describe("T1, T2, T3: the named payment, and no other one", () => {
  it("T1 names the one paid twice: that one goes back; the same request again with a new key is refused, nothing sent", async () => {
    const { real, twice: over } = await twice();
    const first = await press(finance, { paymentIntentId: over });
    expect([first.status, first.body["paymentIntentId"], first.body["status"]]).toEqual([200, over, "refund_pending"]);
    expect(answer(await press(finance, { paymentIntentId: over }))).toEqual([409, ...CHANGED]);
    expect(sentTo()).toEqual([over]);
    expect(await statusOf(real!)).toBe("succeeded");
  });

  it("T2 names the other one while one paid twice is there too: the named one goes back, the one paid twice is untouched", async () => {
    const { real, twice: over } = await twice();
    const r = await press(finance, { paymentIntentId: real });
    expect([r.status, r.body["paymentIntentId"]]).toEqual([200, real]);
    expect(sentTo()).toEqual([real]);
    expect(await statusOf(over!)).toBe("succeeded");
  });

  const wrong: Array<[string, Pay | null]> = [
    ["a payment of another fee of another rider", { id: "x", trip: "OTHER", of: "OTHER" }],
    ["a payment of this rider on another trip", { id: "x", trip: "OTHER" }],
    ["a payment on this trip of another rider", { id: "x", of: "OTHER" }],
    ["a driver's payment to Movera", { id: "x", purpose: "driver_invoice" }],
    ["an unknown id", null],
    ...["requires_payment", "processing", "failed", "canceled"].map((status): [string, Pay] => [`a payment that is ${status}`, { id: "x", status }]),
  ];
  for (const [what, row] of wrong) it(`T3 names ${what}: refused, nothing sent`, async () => {
    const ids = await fee([{ id: "real" }, ...(row ? [{ ...row, ...(row.trip ? { trip: otherTrip } : {}), ...(row.of ? { of: otherRider.id } : {}) }] : [])]);
    expect(answer(await press(finance, { paymentIntentId: ids["x"] ?? "pi_nobody_knows" }))).toEqual([409, ...NO_PAYMENT]);
    expect(sent).toEqual([]);
    expect(await statusOf(ids["real"]!)).toBe("succeeded");
  });
  for (const status of ["refund_pending", "refunded"]) it(`T3 names a payment of this fee that is ${status}: it changed meanwhile, refused, nothing sent`, async () => {
    const ids = await fee([{ id: "real" }, { id: "x", status }]);
    expect(answer(await press(finance, { paymentIntentId: ids["x"] }))).toEqual([409, ...CHANGED]);
    expect(sent).toEqual([]);
    expect(await statusOf(ids["real"]!)).toBe("succeeded");
  });
});

describe("T4: no payment named (an older admin page)", () => {
  it("one paid payment: as before, the whole answer", async () => {
    const { real } = await fee([{ id: "real" }, { id: "a", status: "failed" }, { id: "b", status: "canceled" }, { id: "c", status: "processing" }]);
    const r = await press(finance);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ tripId: trip, paymentIntentId: real, amount: { amountMinor: 10000, currency: "SEK" }, status: "refund_pending", createdAt: expect.any(String), paidAt: expect.any(String) });
    expect(sent).toEqual([{ pi: real, key: `refund:${real}:10000` }]);
    const again = await press(finance);
    expect([again.status, again.body["code"], again.body["reason"], again.body["message"]]).toEqual([409, "invalid_transition", "no_stripe_payment", "No card payment of this fee to refund."]);
  });

  it("without a name: the paid-twice one first, then the oldest, as before", async () => {
    const { real, twice: over } = await twice();
    const first = await press(finance);
    expect([first.status, first.body["paymentIntentId"]]).toEqual([200, over]);
    const second = await press(finance);
    expect([second.status, second.body["paymentIntentId"]]).toEqual([200, real]);
    expect(answer(await press(finance))).toEqual([409, ...NO_PAYMENT]);
    expect(sentTo()).toEqual([over, real]);
  });

  it("all of them given back already: nothing to refund, as before", async () => {
    await twice({ status: "refunded" }, { status: "refund_pending" });
    const r = await press(finance);
    expect([r.status, r.body["reason"]]).toEqual([409, "no_stripe_payment"]);
    expect(sent).toEqual([]);
  });
});

describe("T5: a refund that waits for a second admin", () => {
  const ask = async (paymentIntentId: string | undefined) => {
    const asked = await press(finance, paymentIntentId === undefined ? {} : { paymentIntentId });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    return String(asked.body["approvalId"]);
  };
  const approve = (id: string) => second.post(`/admin/approvals/${id}/approve`, {});

  it("T5 the payment asked for is given back another way before the yes: the other payment stays, nothing is sent, the request ends as rejected", async () => {
    const { real, twice: over } = await twice({ amount: 20000 }, { amount: 20000 });
    await setting(true);
    const id = await ask(over);
    await db().updateTable("stripe_payments").set({ status: "refunded" }).where("payment_intent_id", "=", over!).execute();
    const r = await approve(id);
    expect(sentTo()).toEqual([]);
    expect(await statusOf(real!)).toBe("succeeded");
    expect([r.status, r.body["status"], r.body["decisionNote"]]).toEqual([200, "rejected", "refund_changed: payment"]);
    expect(await pending()).toBe(0);
  });

  it("T5 the yes sends the payment asked for and its amount, never the first of the list", async () => {
    const { real, twice: over } = await twice({ amount: 30000 }, { amount: 20000 });
    await setting(true);
    const id = await ask(real);
    const item = ((await second.get("/admin/approvals")).body["items"] as Array<Record<string, unknown>>).find((a) => a["approvalId"] === id);
    expect(item?.["amount"]).toEqual({ amountMinor: 30000, currency: "SEK" });
    const r = await approve(id);
    expect([r.status, r.body["status"]]).toEqual([200, "approved"]);
    expect(sent).toEqual([{ pi: real, key: `refund:${real}:30000` }]);
    expect(await statusOf(over!)).toBe("succeeded");
  });

  it("T5 given back another way between the yes and the card job: closed, the other payment stays", async () => {
    const { real, twice: over } = await twice({ amount: 20000 }, { amount: 20000 });
    await setting(true);
    const id = await ask(over);
    const who = { actor: "admin" as const, subjectId: second.id, sessionId: "s", zones: ["*"], role: "finance", perms: ["approval.decide", "finance.edit"] };
    await db().transaction().execute((trx) => decideApproval(trx, who, id, "approve", undefined, sim.clock.now));
    await db().updateTable("stripe_payments").set({ status: "refunded" }).where("payment_intent_id", "=", over!).execute();
    expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(0);
    expect(sentTo()).toEqual([]);
    expect(await statusOf(real!)).toBe("succeeded");
    expect(await pending()).toBe(0);
  });

  it("T5 what goes back of the payment changed while it waited: never another amount than the one asked", async () => {
    const { real } = await fee([{ id: "real", amount: 40000, over: 20000 }]);
    await setting(true);
    const id = await ask(real);
    // A waive of the fee meanwhile: the whole payment is to give back now (src/admin/trips.ts flagCardPaymentsForRefund).
    await db().updateTable("stripe_payments").set({ overpaid_minor: 40000 }).where("payment_intent_id", "=", real!).execute();
    const r = await approve(id);
    expect(sent).toEqual([]);
    expect([r.status, r.body["status"], r.body["decisionNote"]]).toEqual([200, "rejected", "refund_changed: amount"]);
  });

  it("T5 the amount changed between the yes and the card job: closed, nothing sent, one alert", async () => {
    const { real } = await fee([{ id: "real", amount: 40000, over: 20000 }]);
    await setting(true);
    const id = await ask(real);
    const who = { actor: "admin" as const, subjectId: second.id, sessionId: "s", zones: ["*"], role: "finance", perms: ["approval.decide", "finance.edit"] };
    await db().transaction().execute((trx) => decideApproval(trx, who, id, "approve", undefined, sim.clock.now));
    await db().updateTable("stripe_payments").set({ overpaid_minor: 40000 }).where("payment_intent_id", "=", real!).execute();
    await db().deleteFrom("card_alerts").where("alert_key", "like", "approved_fee_refund_not_sent:%").execute();
    expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(0);
    expect(sent).toEqual([]);
    expect(await pending()).toBe(0);
    expect((await db().selectFrom("card_alerts").select("detail").where("alert_key", "like", "approved_fee_refund_not_sent:%").execute()).map((a) => a.detail)).toEqual([expect.stringContaining("refund_changed")]);
  });

  it("T5 asked without a name while two are paid: it keeps the one picked then, never the next one at the yes", async () => {
    const { real, twice: over } = await twice({ amount: 20000 }, { amount: 20000 });
    await setting(true);
    const id = await ask(undefined);
    await db().updateTable("stripe_payments").set({ status: "refunded" }).where("payment_intent_id", "=", over!).execute();
    const r = await approve(id);
    expect(sentTo()).toEqual([]);
    expect(await statusOf(real!)).toBe("succeeded");
    expect([r.status, r.body["status"], r.body["decisionNote"]]).toEqual([200, "rejected", "refund_changed: payment"]);
  });

  /** As a request (or its approved refund) looks when it was filed before 0.18.362: no payment and no amount in it. */
  const oldShape = async () => {
    await sql`update approvals set payload = (payload::jsonb - 'paymentIntentId' - 'amountMinor') where status = 'pending_approval'`.execute(db());
    await sql`update card_ops set payload = (payload::jsonb - 'paymentIntentId' - 'amountMinor') where kind = 'approved_fee_refund' and status = 'pending'`.execute(db());
  };
  const decide = (id: string) => db().transaction().execute((trx) => decideApproval(trx, { actor: "admin" as const, subjectId: second.id, sessionId: "s", zones: ["*"], role: "finance", perms: ["approval.decide", "finance.edit"] }, id, "approve", undefined, sim.clock.now));

  for (const gone of [true, false]) it(`T5 a request of before this version, two ever paid${gone ? ", one given back since" : ""}: ends as rejected, nothing is sent`, async () => {
    const { real, twice: over } = await twice({ amount: 20000 }, { amount: 20000 });
    await setting(true);
    const id = await ask(undefined);
    await oldShape();
    if (gone) await db().updateTable("stripe_payments").set({ status: "refunded" }).where("payment_intent_id", "=", over!).execute();
    const r = await approve(id);
    expect(sentTo()).toEqual([]);
    expect(await statusOf(real!)).toBe("succeeded");
    expect([r.status, r.body["status"], r.body["decisionNote"]]).toEqual([200, "rejected", "refund_changed: payment"]);
    expect(await pending()).toBe(0);
  });

  it("T5 a request approved before this version, two ever paid: closed by the card job, nothing sent, one alert", async () => {
    const { real, twice: over } = await twice({ amount: 20000 }, { amount: 20000 });
    await setting(true);
    await decide(await ask(undefined));
    await oldShape();
    await db().updateTable("stripe_payments").set({ status: "refunded" }).where("payment_intent_id", "=", over!).execute();
    await db().deleteFrom("card_alerts").where("alert_key", "like", "approved_fee_refund_not_sent:%").execute();
    expect(await pending()).toBe(1);
    expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(0);
    expect(sentTo()).toEqual([]);
    expect(await statusOf(real!)).toBe("succeeded");
    expect(await pending()).toBe(0);
    expect((await db().selectFrom("card_alerts").select("detail").where("alert_key", "like", "approved_fee_refund_not_sent:%").execute()).map((a) => a.detail)).toEqual([expect.stringContaining("refund_changed")]);
  });

  for (const approvedBefore of [true, false]) it(`a request ${approvedBefore ? "approved" : "filed"} before this version, one ever paid: sent as before`, async () => {
    const { real } = await fee([{ id: "real", amount: 20000 }]);
    await setting(true);
    const id = await ask(undefined);
    if (approvedBefore) await decide(id);
    await oldShape();
    if (approvedBefore) expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(1);
    else expect((await approve(id)).body["status"]).toBe("approved");
    expect(sentTo()).toEqual([real]);
  });

  for (const approvedBefore of [false, true]) it(`T5 a request ${approvedBefore ? "approved" : "filed"} before this version, one payment, another amount of it would go back now: never another amount than the one asked`, async () => {
    const { real } = await fee([{ id: "real", amount: 40000, over: 20000 }]);
    await setting(true);
    const id = await ask(undefined);
    const item = ((await second.get("/admin/approvals")).body["items"] as Array<Record<string, unknown>>).find((a) => a["approvalId"] === id);
    expect(item?.["amount"]).toEqual({ amountMinor: 20000, currency: "SEK" });
    if (approvedBefore) await decide(id);
    await oldShape();
    await db().updateTable("stripe_payments").set({ overpaid_minor: 40000 }).where("payment_intent_id", "=", real!).execute();
    await db().deleteFrom("card_alerts").where("alert_key", "like", "approved_fee_refund_not_sent:%").execute();
    if (approvedBefore) await sendApprovedFeeRefunds(db(), sim.clock.now);
    else {
      const r = await approve(id);
      expect(sent).toEqual([]);
      expect([r.status, r.body["status"], r.body["decisionNote"]]).toEqual([200, "rejected", "refund_changed: amount"]);
    }
    expect(sent).toEqual([]);
    expect(await statusOf(real!)).toBe("succeeded");
    expect(await pending()).toBe(0);
    const alerts = (await db().selectFrom("card_alerts").select("detail").where("alert_key", "like", "approved_fee_refund_not_sent:%").execute()).map((a) => a.detail);
    expect(alerts).toEqual(approvedBefore ? [expect.stringContaining("refund_changed")] : []);
  });

  for (const what of ["its row has no amount", "it does not name its row"] as const) for (const approvedBefore of [false, true]) it(`T5 a request ${approvedBefore ? "approved" : "filed"} before this version, one payment, ${what}: nobody can say what was asked, so nothing is sent`, async () => {
    const { real } = await fee([{ id: "real", amount: 20000 }]);
    await setting(true);
    const id = await ask(undefined);
    if (approvedBefore) await decide(id);
    await oldShape();
    if (what === "its row has no amount") await db().updateTable("approvals").set({ amount_minor: null }).where("approval_id", "=", id).execute();
    else {
      await sql`update approvals set payload = payload::jsonb - 'approvalId' where approval_id = ${id}`.execute(db());
      await sql`update card_ops set payload = payload::jsonb - 'approvalId' where kind = 'approved_fee_refund' and status = 'pending'`.execute(db());
    }
    await db().deleteFrom("card_alerts").where("alert_key", "like", "approved_fee_refund_not_sent:%").execute();
    const notSent = async () => (await db().selectFrom("admin_audit").select("detail").where("action", "=", "rider.fee_stripe_refund.approved_not_sent").execute()).length;
    const before = await notSent();
    if (approvedBefore) {
      expect(await pending()).toBe(1);
      expect(await sendApprovedFeeRefunds(db(), sim.clock.now)).toBe(0);
    } else {
      const r = await approve(id);
      expect([r.status, r.body["status"], r.body["decisionNote"]]).toEqual([200, "rejected", "refund_changed: amount"]);
    }
    expect(sent).toEqual([]);
    expect(await statusOf(real!)).toBe("succeeded");
    expect(await pending()).toBe(0);
    expect((await notSent()) - before).toBe(approvedBefore ? 1 : 0);
    const alerts = (await db().selectFrom("card_alerts").select("detail").where("alert_key", "like", "approved_fee_refund_not_sent:%").execute()).map((a) => a.detail);
    expect(alerts).toEqual(approvedBefore ? [expect.stringContaining("refund_changed")] : []);
  });

  it("a request without a name for the one payment of a fee names it from then on", async () => {
    const { real } = await fee([{ id: "real", amount: 20000 }]);
    await setting(true);
    const id = await ask(undefined);
    // A second payment of the same fee arrives while it waits, flagged paid twice.
    await db().insertInto("stripe_payments").values({ payment_intent_id: `pi_late_${n}`, purpose: "rider_fee", subject_id: rider.id, ref_id: trip, currency: "SEK", amount_minor: 20000, status: "succeeded", client_secret: null, refund_id: null, created_at: sim.clock.now, paid_at: sim.clock.now, refunded_at: null, paid_twice: true, overpaid_minor: 20000 } as never).execute();
    expect((await approve(id)).body["status"]).toBe("approved");
    expect(sentTo()).toEqual([real]);
  });
});

describe("T6: the limit counts the named payment's amount", () => {
  it("the named one is under the limit, the one paid twice over it: runs at once", async () => {
    const { real } = await twice({ amount: 10000 }, { amount: 20000 });
    await setting(true);
    const r = await press(finance, { paymentIntentId: real });
    expect([r.status, r.body["paymentIntentId"]]).toEqual([200, real]);
    expect(sentTo()).toEqual([real]);
  });

  it("the named one is over the limit, the one paid twice under it: waits, with the named amount", async () => {
    const { real } = await twice({ amount: 20000 }, { amount: 10000 });
    await setting(true);
    const r = await press(finance, { paymentIntentId: real });
    expect([r.status, r.body["status"]]).toEqual([202, "pending_approval"]);
    expect(sent).toEqual([]);
    const row = await db().selectFrom("approvals").select(["amount_minor", "payload"]).where("approval_id", "=", String(r.body["approvalId"])).executeTakeFirstOrThrow();
    expect(Number(row.amount_minor)).toBe(20000);
    expect(row.payload).toMatchObject({ paymentIntentId: real, amountMinor: 20000 });
  });

  it("the only admin with the own code: the named one goes back, and the next press in that row is refused without a code asked", async () => {
    const { real, twice: over } = await twice({ amount: 20000 }, { amount: 20000 });
    const solo = await sim.admin("super");
    const secret = String((await solo.post("/admin/auth/totp/enrol", { password: PASSWORD })).body["secret"]);
    const code = () => totpCode(base32Decode(secret), totpStep(sim.clock.now));
    expect((await solo.post("/admin/auth/totp/enrol/confirm", { code: code() })).status).toBe(200);
    await db().updateTable("admins").set({ active: false }).where("admin_id", "!=", solo.id).execute();
    await setting(true);
    later(31);
    expect((await press(solo, { paymentIntentId: over })).body["reason"]).toBe("second_factor_required");
    const own = await press(solo, { paymentIntentId: over, secondFactor: { totpCode: code() } });
    expect([own.status, own.body["paymentIntentId"]]).toEqual([200, over]);
    later(31);
    const again = await press(solo, { paymentIntentId: over });
    expect(answer(again)).toEqual([409, ...CHANGED]);
    expect(sentTo()).toEqual([over]);
    expect(await statusOf(real!)).toBe("succeeded");
  });
});

describe("T7: twice at once", () => {
  it("the same key twice: one refund, the stored answer", async () => {
    const { twice: over } = await twice();
    const key = `fee-refund-same-key-${n}`;
    const a = await press(finance, { paymentIntentId: over }, key);
    const b = await press(finance, { paymentIntentId: over }, key);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.body).toEqual(a.body);
    expect(sentTo()).toEqual([over]);
  });

  it("two admins, the same instant, the same payment, 20 rounds: one refund each round, the other one refused", async () => {
    for (let i = 0; i < 20; i += 1) {
      sent.length = 0;
      const { real, twice: over } = await twice();
      const both = await Promise.all([press(finance, { paymentIntentId: over }), press(second, { paymentIntentId: over })]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(both.find((r) => r.status === 409)!.body["reason"]).toBe("fee_payment_changed");
      expect(sentTo()).toEqual([over]);
      expect(await statusOf(real!)).toBe("succeeded");
    }
  }, 60_000);

  for (const named of [true, false]) it(`${named ? "named" : "not named"}: what goes back of the payment changes while the press waits for its turn: refused, nothing sent`, async () => {
    const { real } = await fee([{ id: "real", amount: 40000, over: 20000 }]);
    let asked!: ReturnType<typeof press>;
    // Another change of this rider holds the lock; the press has chosen (200.00) and waits for it.
    await db().transaction().execute(async (trx) => {
      await trx.selectFrom("riders").select("rider_id").where("rider_id", "=", rider.id).forUpdate().execute();
      await trx.updateTable("stripe_payments").set({ overpaid_minor: 40000 }).where("payment_intent_id", "=", real!).execute();
      asked = press(finance, named ? { paymentIntentId: real } : {});
      await expect.poll(async () => (await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(db())).rows[0]!.n, { timeout: 5000, interval: 20 }).toBeGreaterThan(0);
    });
    expect(answer(await asked)).toEqual([409, ...CHANGED]);
    expect(sent).toEqual([]);
    expect(await statusOf(real!)).toBe("succeeded");
  });

  it("two admins name the two different payments: both go back, each once", async () => {
    const { real, twice: over } = await twice();
    const both = await Promise.all([press(finance, { paymentIntentId: over }), press(second, { paymentIntentId: real })]);
    expect(both.map((r) => [r.status, r.body["paymentIntentId"]])).toEqual([[200, over], [200, real]]);
    expect(sentTo().sort()).toEqual([over, real].sort());
  });
});

describe("T8: a refund that failed late", () => {
  for (const named of [true, false]) it(`${named ? "named" : "not named"}: a NEW refund with a new key, as before`, async () => {
    const { real } = await fee([{ id: "real", refundId: "re_old" }]);
    const r = await press(finance, named ? { paymentIntentId: real } : {});
    expect([r.status, r.body["paymentIntentId"], r.body["status"]]).toEqual([200, real, "refund_pending"]);
    expect(sent).toEqual([{ pi: real, key: `refund:${real}:10000:after:re_old` }]);
  });
});
