import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { lockPayoutDriver } from "../../src/admin/payouts.js";
import { newId } from "../../src/ids.js";
import { BANK_NOTICE_TRIES, sendBankNotices, setBankNoticeSenders } from "../../src/payments/bankChange.js";
import { releaseHeldShares, transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { stripeSignatureHeader } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { enrolForCodes } from "./superCode.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * Fable fix plan step 12, owner Q4 2026-12-16 (contract.json#payoutHold.bankChange, v0.18.226): a real change of the
 * default bank of a driver's Stripe Connect account pauses all his payouts for 72 h (admin setting); separate from the
 * manual hold; transfers and held-share releases skip a driver with EITHER hold (also a payout made pending before);
 * the driver is told by app, SMS and verified e-mail (retried by the card job, 3 tries); admin Release early; Mark as
 * paid by hand needs confirmBankHold; the erase removes the bank fingerprints.
 */
const fake = cardFake();
const CONNECT = "whsec_connect_bank_p1";
let sim: Sim;
let driver: Driver;
let other: Driver;
let owner: Admin;
/** v0.18.301: shorter, off and Release early need the Super admin's fresh code. */
let ownerCode: () => string;
const db = () => sim.database.db;
const HOUR = 3_600_000;
const later = (ms: number) => new Date(sim.clock.now.getTime() + ms);
const acct = (d: Driver = driver) => `acct_bc_${d.id}`;
let n = 0;
const smsSent: Array<{ phone: string; text: string }> = [];
const mailSent: Array<{ to: string; subject: string; text: string }> = [];
const fail = { sms: false, mail: false };

const bank = (id: string, fingerprint: string | null, last4: string, isDefault = true, extra: Record<string, unknown> = {}) => ({ id, object: "bank_account", fingerprint, last4, bank_name: "SEB", currency: "sek", default_for_currency: isDefault, status: "new", ...extra });
async function connectEvent(type: string, object: Record<string, unknown>, account = acct(), id = `evt_bc_${++n}`) {
  const raw = JSON.stringify({ id, type, livemode: false, account, data: { object } });
  const res = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe-connect", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, CONNECT, sim.clock.now) }, payload: raw });
  return { status: res.statusCode, id };
}
const holds = (d: Driver = driver) => db().selectFrom("driver_bank_holds").selectAll().where("driver_id", "=", d.id).orderBy("hold_id").execute();
const notices = (d: Driver = driver) => db().selectFrom("bank_change_notices").select(["channel", "status", "tries", "to_address", "text"]).where("driver_id", "=", d.id).orderBy("notice_id").execute();
async function account(status: "pending" | "active", d: Driver = driver) {
  await db().insertInto("driver_payout_accounts").values({ driver_id: d.id, account_id: acct(d), status, created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status, account_id: acct(d) })).execute();
}
async function pendingPayout(amountMinor: number, d: Driver = driver): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const day = new Date(Date.UTC(2026, 9, 1 + (n % 20)));
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: d.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: day, period_end: new Date(day.getTime() + 86_400_000), created_at: sim.clock.now } as never).execute();
  return payoutId;
}
const transfersOf = (payoutId: string) => fake.ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId);
const status = async (payoutId: string) => (await db().selectFrom("payouts").select("status").where("payout_id", "=", payoutId).executeTakeFirstOrThrow()).status;
/** A baseline bank (account pending), then the account active: the setup of an onboarded driver. */
async function onboarded(d: Driver = driver) {
  await account("pending", d);
  expect((await connectEvent("account.external_account.created", bank(`ba_old_${d.id}`, "fp_old", "1111"), acct(d))).status).toBe(200);
  await account("active", d);
}
const changeBank = (d: Driver = driver, fp = "fp_new", last4 = "2222") => connectEvent("account.external_account.created", bank(`ba_new_${d.id}_${++n}`, fp, last4), acct(d));

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, env: { STRIPE_CONNECT_WEBHOOK_SECRET: CONNECT } });
  await bankPayoutsOnEverywhere(sim.database.db);
  driver = await sim.driver(0, PLACES.nearSergels);
  other = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  ownerCode = await enrolForCodes(sim, owner);
});
afterAll(async () => {
  setCardStripe(null);
  setBankNoticeSenders({});
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  smsSent.length = 0;
  mailSent.length = 0;
  fail.sms = fail.mail = false;
  setBankNoticeSenders({
    sms: { name: "fake", async send(m) { smsSent.push({ phone: m.phone, text: m.text }); if (fail.sms) throw new Error("sms down"); return "ref"; } },
    email: { name: "fake", async send(m) { mailSent.push(m); return { accepted: !fail.mail }; } },
  });
  for (const t of ["bank_change_notices", "driver_bank_holds", "driver_bank_accounts", "bank_change_settings", "card_job_failures"] as const) await db().deleteFrom(t).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "=", "pending").execute();
  await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null, email: "[REDACTED]-driver@movera.test", email_verified_at: sim.clock.now }).where("driver_id", "in", [driver.id, other.id]).execute();
  await db().deleteFrom("driver_payout_accounts").where("driver_id", "in", [driver.id, other.id]).execute();
});

describe("bank change: what is a change", () => {
  it("first bank on a PENDING account = baseline (no pause); the same fingerprint re-added later = no pause", async () => {
    await onboarded();
    expect(await holds()).toEqual([]);
    expect((await connectEvent("account.external_account.created", bank("ba_again", "fp_old", "1111"))).status).toBe(200);
    expect((await connectEvent("account.external_account.updated", bank("ba_again", "fp_old", "1111", true, { status: "verified" }))).status).toBe(200);
    expect(await holds()).toEqual([]);
  });

  it("account.updated turning the account active stores its default bank as the baseline (no pause)", async () => {
    await account("pending");
    const res = await connectEvent("account.updated", { id: acct(), object: "account", payouts_enabled: true, requirements: {}, external_accounts: { data: [bank("ba_base", "fp_base", "3333")] } });
    expect(res.status).toBe(200);
    expect(await holds()).toEqual([]);
    expect((await changeBank(driver, "fp_base", "3333")).status).toBe(200);
    expect(await holds()).toEqual([]);
  });

  it("a NEW fingerprint as default on an active account = a 72 h pause, notices in app + SMS + verified e-mail, last 4 only, local time", async () => {
    await onboarded();
    const ev = await changeBank();
    expect(ev.status).toBe(200);
    const [h] = await holds();
    expect(h).toMatchObject({ old_last4: "1111", new_last4: "2222", event_id: ev.id, released_at: null });
    expect(h!.until.getTime() - h!.since.getTime()).toBe(72 * HOUR);
    // Stockholm (CET) on 2026-10-30: 10:00Z + 72 h = 11:00 local.
    expect(smsSent).toHaveLength(1);
    expect(smsSent[0]!.text).toContain("2222");
    expect(smsSent[0]!.text).toContain("2026-10-30 kl. 11:00 (svensk tid)");
    expect(smsSent[0]!.text).not.toContain("1111");
    expect(mailSent).toHaveLength(1);
    expect((await notices()).map((x) => [x.channel, x.status, x.tries])).toEqual([["sms", "sent", 1], ["email", "sent", 1]]);
    const bell = await db().selectFrom("notifications").select(["kind", "body"]).where("subject_id", "=", driver.id).where("kind", "=", "bank_changed").execute();
    expect(bell).toHaveLength(1);
    // The same event again: one hold, one set of notices.
    const raw = JSON.stringify({ id: ev.id, type: "account.external_account.created", livemode: false, account: acct(), data: { object: bank("ba_x", "fp_new", "2222") } });
    await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe-connect", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, CONNECT, sim.clock.now) }, payload: raw });
    expect(await holds()).toHaveLength(1);
    expect(await notices()).toHaveLength(2);
  });

  it("ACTIVE account and no stored bank = a pause (old last 4 unknown); a non-default new bank = no pause; no verified e-mail = SMS only", async () => {
    await account("active");
    await db().updateTable("drivers").set({ email_verified_at: null }).where("driver_id", "=", driver.id).execute();
    await connectEvent("account.external_account.created", bank("ba_side", "fp_side", "4444", false));
    expect(await holds()).toEqual([]);
    await changeBank(driver, "fp_first", "5555");
    expect((await holds()).map((h) => [h.old_last4, h.new_last4])).toEqual([[null, "5555"]]);
    expect((await notices()).map((x) => x.channel)).toEqual(["sms"]);
  });

  it("setting 0 = off: a change makes no pause and no notice", async () => {
    await onboarded();
    const put = await owner.put("/admin/payments/bank-change-hold", { hours: 0, reason: "test off", recoveryCode: ownerCode() });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    await changeBank();
    expect(await holds()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it("a write error fails the event (not marked seen); Stripe's re-send makes the pause", async () => {
    await onboarded();
    await db().schema.alterTable("driver_bank_holds").renameTo("driver_bank_holds_gone").execute();
    let id = "";
    try {
      const res = await changeBank();
      id = res.id;
      expect(res.status).toBe(500);
    } finally {
      await db().schema.alterTable("driver_bank_holds_gone").renameTo("driver_bank_holds").execute();
    }
    expect(await db().selectFrom("stripe_events").select("event_id").where("event_id", "=", id).execute()).toEqual([]);
    expect((await connectEvent("account.external_account.created", bank("ba_resend", "fp_resend", "6666"), acct(), id)).status).toBe(200);
    expect(await holds()).toHaveLength(1);
  });
});

describe("bank change: no money leaves while a hold runs (both kinds)", () => {
  it("MANUAL hold: a payout made pending BEFORE the hold is not transferred while held; it is after release", async () => {
    await account("active");
    const payoutId = await pendingPayout(5000);
    const held = await owner.post(`/admin/drivers/${driver.id}/payout-hold`, { held: true, reason: "check documents" });
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    await transferRun(db(), sim.clock.now);
    expect(transfersOf(payoutId)).toEqual([]);
    expect(await status(payoutId)).toBe("pending");
    expect((await owner.post(`/admin/drivers/${driver.id}/payout-hold`, { held: false, reason: "documents ok" })).status).toBe(200);
    await transferRun(db(), sim.clock.now);
    expect(transfersOf(payoutId)).toHaveLength(1);
    expect(await status(payoutId)).toBe("paid");
  });

  it("BANK hold: not transferred while it runs, transferred after 72 h; the payout step lock refuses him meanwhile", async () => {
    await onboarded();
    const payoutId = await pendingPayout(4000);
    await changeBank();
    await transferRun(db(), sim.clock.now);
    expect(transfersOf(payoutId)).toEqual([]);
    expect(await db().transaction().execute((trx) => lockPayoutDriver(trx, driver.id, sim.clock.now))).toBe(false);
    await transferRun(db(), later(72 * HOUR + 1000));
    expect(transfersOf(payoutId)).toHaveLength(1);
    expect(await db().transaction().execute((trx) => lockPayoutDriver(trx, driver.id, later(72 * HOUR + 1000)))).toBe(true);
  });

  it("held shares are not released to a driver with a manual or a bank hold; released after", async () => {
    await onboarded();
    const rider = await sim.rider(0);
    const tripId = (await rider.book()).tripId;
    await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_available_on: null }).where("trip_id", "=", tripId).execute();
    const payoutId = `po_bc_rel_${++n}`;
    await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 2400, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "paid", period_start: new Date("2026-09-01T00:00:00Z"), period_end: new Date("2026-09-02T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await db().insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 2400, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    await db().updateTable("drivers").set({ payout_hold_at: sim.clock.now, payout_hold_reason: "manual", payout_hold_by: owner.id }).where("driver_id", "=", driver.id).execute();
    expect(await releaseHeldShares(db(), fake.card, sim.clock.now)).toBe(0);
    await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "=", driver.id).execute();
    await changeBank();
    expect(await releaseHeldShares(db(), fake.card, sim.clock.now)).toBe(0);
    expect(transfersOf(payoutId)).toEqual([]);
    expect(await releaseHeldShares(db(), fake.card, later(72 * HOUR + 1000))).toBe(1);
  });

  it("the timer never ends a MANUAL hold: bank hold over, manual hold still holds the transfer", async () => {
    await onboarded();
    const payoutId = await pendingPayout(3000);
    await changeBank();
    await db().updateTable("drivers").set({ payout_hold_at: sim.clock.now, payout_hold_reason: "manual", payout_hold_by: owner.id }).where("driver_id", "=", driver.id).execute();
    await transferRun(db(), later(73 * HOUR));
    expect(transfersOf(payoutId)).toEqual([]);
    expect((await db().selectFrom("drivers").select("payout_hold_at").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).payout_hold_at).not.toBeNull();
  });
});

describe("bank change: admin and driver views, release early, mark paid by hand", () => {
  it("driver GET payout-account carries bankHold; admin driver view carries bankHold (apart from payoutHold) with notice states", async () => {
    await onboarded();
    await changeBank();
    const mine = await driver.get("/driver/payout-account");
    expect(mine.body["bankHold"]).toEqual({ until: "2026-10-30T10:00:00.000Z", newLast4: "2222" });
    const seen = await owner.get(`/admin/drivers/${driver.id}`);
    expect(seen.body["bankHold"]).toMatchObject({ newLast4: "2222", oldLast4: "1111", bankName: "SEB", notices: [{ channel: "app", status: "sent" }, { channel: "sms", status: "sent" }, { channel: "email", status: "sent" }] });
    expect(seen.body["payoutHold"]).toBeUndefined();
    // Another driver: nothing.
    expect((await other.get("/driver/payout-account")).body["bankHold"]).toBeUndefined();
  });

  it("Release early: reason required, audited, pays at the next run; 409 bank_hold_not_found when none runs; the manual hold untouched", async () => {
    await onboarded();
    const payoutId = await pendingPayout(2000);
    await changeBank();
    expect((await owner.post(`/admin/drivers/${driver.id}/bank-hold/release`, {})).status).toBe(400);
    const ok = await owner.post(`/admin/drivers/${driver.id}/bank-hold/release`, { reason: "driver called, own bank", recoveryCode: ownerCode() });
    expect(ok.status, JSON.stringify(ok.body)).toBe(204);
    const audit = await db().selectFrom("admin_audit").select(["action", "detail"]).where("action", "=", "payout.bank_hold_release").where("target_id", "=", driver.id).execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toMatchObject({ reason: "driver called, own bank" });
    await transferRun(db(), sim.clock.now);
    expect(transfersOf(payoutId)).toHaveLength(1);
    const again = await owner.post(`/admin/drivers/${driver.id}/bank-hold/release`, { reason: "again please", recoveryCode: ownerCode() });
    expect([again.status, again.body["reason"]]).toEqual([409, "bank_hold_not_found"]);
  });

  it("Mark as paid by hand during a bank hold: 409 bank_hold_active without confirmBankHold; with it paid and audited", async () => {
    await account("active");
    await db().deleteFrom("driver_payout_accounts").where("driver_id", "=", driver.id).execute();
    // A cash-only payout (no active Connect account), so it can be marked paid by hand.
    await account("pending");
    await connectEvent("account.external_account.created", bank("ba_o", "fp_o", "1111"));
    await db().updateTable("driver_payout_accounts").set({ status: "active" }).where("driver_id", "=", driver.id).execute();
    await changeBank();
    await db().deleteFrom("driver_payout_accounts").where("driver_id", "=", driver.id).execute();
    const payoutId = await pendingPayout(1500);
    const refused = await owner.post(`/admin/payouts/${payoutId}/paid`, { note: "cash" });
    expect([refused.status, refused.body["reason"]]).toEqual([409, "bank_hold_active"]);
    expect(refused.body["details"]).toEqual(expect.arrayContaining(["newLast4:2222", "oldLast4:1111"]));
    expect(await status(payoutId)).toBe("pending");
    const paid = await owner.post(`/admin/payouts/${payoutId}/paid`, { note: "cash", confirmBankHold: true });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    const audit = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.paid").where("target_id", "=", payoutId).executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({ bankHoldActive: true });
  });

  it("the setting: defaults 72, bounds, reason, audit; a change does not move a running pause", async () => {
    await onboarded();
    await changeBank();
    const until = (await holds())[0]!.until.getTime();
    expect((await owner.get("/admin/payments/bank-change-hold")).body).toMatchObject({ hours: 72 });
    expect((await owner.put("/admin/payments/bank-change-hold", { hours: 169, reason: "too long" })).status).toBe(400);
    expect((await owner.put("/admin/payments/bank-change-hold", { hours: 24 })).status).toBe(400);
    expect((await owner.put("/admin/payments/bank-change-hold", { hours: 24, reason: "shorter", recoveryCode: ownerCode() })).status).toBe(200);
    expect((await holds())[0]!.until.getTime()).toBe(until);
    expect((await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.bank_hold_setting").orderBy("audit_id", "desc").executeTakeFirstOrThrow()).detail).toMatchObject({ before: { hours: 72 }, after: { hours: 24 } });
  });
});

describe("bank change: notices retried, erase", () => {
  it("a failed SMS is tried again by the card job, 3 tries in all, then left failed; a later success marks it sent", async () => {
    await onboarded();
    fail.sms = true;
    await changeBank();
    expect((await notices()).find((x) => x.channel === "sms")).toMatchObject({ status: "failed", tries: 1 });
    await sendBankNotices(db(), sim.clock.now);
    await sendBankNotices(db(), sim.clock.now);
    await sendBankNotices(db(), sim.clock.now);
    expect((await notices()).find((x) => x.channel === "sms")).toMatchObject({ status: "failed", tries: BANK_NOTICE_TRIES });
    expect(smsSent).toHaveLength(BANK_NOTICE_TRIES);
    // A second change; the SMS works on its 2nd try.
    await changeBank(driver, "fp_third", "7777");
    fail.sms = false;
    await sendBankNotices(db(), sim.clock.now);
    expect((await notices()).filter((x) => x.channel === "sms").map((x) => [x.status, x.tries])).toEqual([["failed", 3], ["sent", 2]]);
  });

  it("the driver's erase removes his bank fingerprints and blanks the notices' addresses and texts", async () => {
    await onboarded(other);
    await changeBank(other);
    expect(await db().selectFrom("driver_bank_accounts").select("fingerprint").where("driver_id", "=", other.id).execute()).not.toEqual([]);
    await db().deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    await db().insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: sim.clock.now, published_by: null }).execute();
    await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("driver_id", "=", other.id).where("ended_at", "is", null).execute();
    await db().updateTable("drivers").set({ deletion_requested_at: new Date(sim.clock.now.getTime() - 40 * 24 * HOUR), country: "SE" }).where("driver_id", "=", other.id).execute();
    await eraseDueAccounts(db(), sim.clock.now);
    expect((await db().selectFrom("drivers").select("erased_at").where("driver_id", "=", other.id).executeTakeFirstOrThrow()).erased_at).not.toBeNull();
    expect(await db().selectFrom("driver_bank_accounts").selectAll().where("driver_id", "=", other.id).execute()).toEqual([]);
    expect((await notices(other)).every((x) => x.to_address === "" && x.text === "")).toBe(true);
  });
});
