import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { setBankNoticeSenders } from "../../src/payments/bankChange.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { parsePayoutSchedule, stripeSignatureHeader } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { enrolForCodes } from "./superCode.js";

/**
 * Fable step 2b (contract.json#payoutHold.bankChange.stripePayouts, v0.18.226): our pause stops Movera's transfers, but
 * money already in the driver's Stripe balance is paid out by Stripe on the account's schedule. So a real bank change
 * also sets that Connect account's payout schedule to MANUAL (outbox op in the event's transaction, sent after commit,
 * no transaction open while Stripe answers) and, when the pause ends or an admin releases it, back to the schedule it
 * had before (remembered, never assumed). A failing restore is retried by the card job and raises an admin alert; a
 * second change during the pause keeps the original schedule. Setting 0 and the manual hold never touch it.
 */
const fake = cardFake();
const CONNECT = "whsec_connect_sched_p1";
let sim: Sim;
let driver: Driver;
let owner: Admin;
let ownerCode: () => string;
const db = () => sim.database.db;
const HOUR = 3_600_000;
const later = (ms: number) => new Date(sim.clock.now.getTime() + ms);
const acct = () => `acct_ps_${driver.id}`;
let n = 0;

const bank = (id: string, fingerprint: string, last4: string) => ({ id, object: "bank_account", fingerprint, last4, bank_name: "SEB", currency: "sek", default_for_currency: true, status: "new" });
async function connectEvent(type: string, object: Record<string, unknown>) {
  const raw = JSON.stringify({ id: `evt_ps_${++n}`, type, livemode: false, account: acct(), data: { object } });
  return (await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe-connect", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, CONNECT, sim.clock.now) }, payload: raw })).statusCode;
}
async function onboarded() {
  await db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: acct(), status: "pending", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status: "pending", account_id: acct() })).execute();
  expect(await connectEvent("account.external_account.created", bank("ba_old", "fp_old", "1111"))).toBe(200);
  await db().updateTable("driver_payout_accounts").set({ status: "active" }).where("driver_id", "=", driver.id).execute();
}
const changeBank = (fp = "fp_new", last4 = "2222") => connectEvent("account.external_account.created", bank(`ba_${fp}_${++n}`, fp, last4));
const scheduleCalls = () => fake.ops("payout_schedule").map((c) => (c["schedule"] as { interval: string }).interval);
const alerts = () => db().selectFrom("card_alerts").select(["alert_key", "solved_at"]).where((eb) => eb.or([eb("alert_key", "like", "payout_schedule:%"), eb("alert_key", "like", "transfer_refused:payout_%")])).execute();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, env: { STRIPE_CONNECT_WEBHOOK_SECRET: CONNECT } });
  await bankPayoutsOnEverywhere(sim.database.db);
  driver = await sim.driver(0, PLACES.nearSergels);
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
  fake.schedules.clear();
  setCardStripe(fake.api);
  setBankNoticeSenders({});
  for (const t of ["bank_change_notices", "driver_bank_holds", "driver_bank_accounts", "bank_change_settings", "card_job_failures", "card_alerts"] as const) await db().deleteFrom(t).execute();
  await db().deleteFrom("card_ops").where("kind", "=", "payout_schedule").execute();
  await db().deleteFrom("driver_payout_accounts").where("driver_id", "=", driver.id).execute();
  await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "=", driver.id).execute();
});

describe("2b: Stripe's own payouts are held during a bank change pause", () => {
  it("a change sets the schedule to MANUAL once, after commit, with no transaction or row lock held while Stripe answers", async () => {
    await onboarded();
    fake.schedules.set(acct(), { interval: "weekly", delayDays: 4, weeklyAnchor: "monday" });
    let lockFree = false;
    fake.state.probe = async (op) => {
      if (op !== "payout_schedule") return;
      // The driver row and the op row can be locked by someone else at this moment: nothing of ours holds them.
      lockFree = await db().transaction().execute(async (trx) => {
        await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driver.id).forUpdate().noWait().execute();
        await trx.selectFrom("card_ops").select("op_key").where("kind", "=", "payout_schedule").forUpdate().noWait().execute();
        return true;
      });
    };
    expect(await changeBank()).toBe(200);
    fake.state.probe = null;
    expect(scheduleCalls()).toEqual(["manual"]);
    expect(lockFree).toBe(true);
    expect(fake.schedules.get(acct())).toEqual({ interval: "manual" });
    await cardJobRun(db(), sim.clock.now);
    expect(scheduleCalls()).toEqual(["manual"]);
    // The admin sees it.
    expect((await owner.get(`/admin/drivers/${driver.id}`)).body["stripePayouts"]).toEqual({ state: "manual" });
  });

  it("the pause ends (timer): the card job restores the ORIGINAL schedule once", async () => {
    await onboarded();
    fake.schedules.set(acct(), { interval: "weekly", delayDays: 4, weeklyAnchor: "monday" });
    await changeBank();
    await cardJobRun(db(), later(71 * HOUR));
    expect(scheduleCalls()).toEqual(["manual"]);
    await cardJobRun(db(), later(72 * HOUR + 1000));
    await cardJobRun(db(), later(73 * HOUR));
    expect(scheduleCalls()).toEqual(["manual", "weekly"]);
    expect(fake.schedules.get(acct())).toEqual({ interval: "weekly", delayDays: 4, weeklyAnchor: "monday" });
    expect((await owner.get(`/admin/drivers/${driver.id}`)).body["stripePayouts"]).toBeUndefined();
  });

  it("Release early restores at once (and the card job does not restore twice)", async () => {
    await onboarded();
    await changeBank();
    const res = await owner.post(`/admin/drivers/${driver.id}/bank-hold/release`, { reason: "driver called, own bank", recoveryCode: ownerCode() });
    expect(res.status, JSON.stringify(res.body)).toBe(204);
    expect(scheduleCalls()).toEqual(["manual", "daily"]);
    expect(fake.schedules.get(acct())).toEqual({ interval: "daily", delayDays: 2 });
    await cardJobRun(db(), later(80 * HOUR));
    expect(scheduleCalls()).toEqual(["manual", "daily"]);
  });

  it("a second change during the pause extends it, sends no second MANUAL and restores the ORIGINAL, not manual", async () => {
    await onboarded();
    fake.schedules.set(acct(), { interval: "monthly", delayDays: 3, monthlyAnchor: 15 });
    await changeBank("fp_a", "3333");
    sim.clock.now = later(48 * HOUR);
    await changeBank("fp_b", "4444");
    expect(scheduleCalls()).toEqual(["manual"]);
    // The first pause's end: the second still runs, nothing restored.
    await cardJobRun(db(), later(30 * HOUR));
    expect(scheduleCalls()).toEqual(["manual"]);
    await cardJobRun(db(), later(72 * HOUR + 1000));
    expect(scheduleCalls()).toEqual(["manual", "monthly"]);
    expect(fake.schedules.get(acct())).toEqual({ interval: "monthly", delayDays: 3, monthlyAnchor: 15 });
  });

  it("a restore Stripe refuses or cannot answer is retried (never dropped) and raises ONE admin alert; it goes through later", async () => {
    await onboarded();
    await changeBank();
    fake.state.scheduleRefusals = 1;
    fake.state.scheduleOutages = 3;
    let t = 72 * HOUR + 1000;
    for (let k = 0; k < 6; k++) {
      await cardJobRun(db(), later(t));
      t += 2 * HOUR;
    }
    expect(scheduleCalls().filter((x) => x === "daily").length).toBeGreaterThanOrEqual(5);
    expect(fake.schedules.get(acct())).toEqual({ interval: "daily", delayDays: 2 });
    const raised = await alerts();
    // One refusal alert (new key next time) and one alert after SCHEDULE_ALERT_AFTER failed tries; both closed once it went through.
    expect(raised.map((a) => a.alert_key.split(":")[0]).sort()).toEqual(["payout_schedule", "transfer_refused"]);
    expect(raised.every((a) => a.solved_at !== null)).toBe(true);
    // The refused key is never sent again: the retry after the refusal used a new one.
    const keys = fake.ops("payout_schedule").filter((c) => (c["schedule"] as { interval: string }).interval === "daily").map((c) => String(c["idempotencyKey"]));
    // The fake answers the 3 outages first (same key each time), then the refusal; the send after it uses a new key.
    expect(keys[0]).toMatch(/^payout_restore:/);
    expect(keys.slice(0, -1).every((k) => k === keys[0])).toBe(true);
    expect(keys.at(-1)).toBe(`${keys[0]}:r1`);
    expect((await owner.get(`/admin/drivers/${driver.id}`)).body["stripePayouts"]).toBeUndefined();
  });

  it("an account that was on manual payouts already is left manual (never guessed) with one alert", async () => {
    await onboarded();
    fake.schedules.set(acct(), { interval: "manual" });
    await changeBank();
    await cardJobRun(db(), later(72 * HOUR + 1000));
    await cardJobRun(db(), later(73 * HOUR));
    expect(scheduleCalls()).toEqual(["manual"]);
    expect(fake.schedules.get(acct())).toEqual({ interval: "manual" });
    expect((await alerts()).map((a) => [a.alert_key.split(":")[0], a.solved_at])).toEqual([["payout_schedule", null]]);
    expect((await owner.get(`/admin/drivers/${driver.id}`)).body["stripePayouts"]).toBeUndefined();
  });

  it("setting 0 and the admin's manual hold never touch Stripe's schedule", async () => {
    await onboarded();
    const admin = await sim.admin("super");
    expect((await admin.put("/admin/payments/bank-change-hold", { hours: 0, reason: "feature off", recoveryCode: (await enrolForCodes(sim, admin))() })).status).toBe(200);
    await changeBank();
    expect((await admin.post(`/admin/drivers/${driver.id}/payout-hold`, { held: true, reason: "check documents" })).status).toBe(200);
    await cardJobRun(db(), later(1000));
    expect(scheduleCalls()).toEqual([]);
  });
});

describe("2b fix (Fable F1 / F2): the original schedule is stored before manual is sent, and never guessed", () => {
  const pauseRow = () => db().selectFrom("card_ops").select(["op_key", "status", "payload", "lease_until"]).where("op_key", "like", `payout_pause:${acct()}:%`).executeTakeFirstOrThrow();

  it("F1: manual reached Stripe but its answer was lost → the retry keeps the ORIGINAL (no second read) and the end sets it back", async () => {
    await onboarded();
    fake.schedules.set(acct(), { interval: "weekly", delayDays: 4, weeklyAnchor: "monday" });
    fake.state.scheduleLostAnswers = 1;
    await changeBank();
    expect(fake.schedules.get(acct())).toEqual({ interval: "manual" });
    let row = await pauseRow();
    expect(row.status).toBe("pending");
    expect(row.payload).toMatchObject({ read: true, before: { interval: "weekly", delayDays: 4, weeklyAnchor: "monday" } });
    await cardJobRun(db(), later(5 * 60_000));
    row = await pauseRow();
    expect(row.status).toBe("done");
    expect(row.payload).toMatchObject({ before: { interval: "weekly", delayDays: 4, weeklyAnchor: "monday" } });
    expect(fake.ops("account_read").filter((c) => c["id"] === acct())).toHaveLength(1);
    await cardJobRun(db(), later(72 * HOUR + 1000));
    expect(scheduleCalls()).toEqual(["manual", "manual", "weekly"]);
    expect(fake.schedules.get(acct())).toEqual({ interval: "weekly", delayDays: 4, weeklyAnchor: "monday" });
  });

  it("F1: a run that stored the original and died after sending manual (lease ended) → the next run keeps the stored ORIGINAL", async () => {
    await onboarded();
    fake.schedules.set(acct(), { interval: "monthly", delayDays: 3, monthlyAnchor: 15 });
    // The webhook's own send fails before Stripe answers (an outage), so the op stays pending with its original stored.
    fake.state.scheduleOutages = 1;
    await changeBank();
    let row = await pauseRow();
    expect(row.payload).toMatchObject({ read: true, before: { interval: "monthly", delayDays: 3, monthlyAnchor: 15 } });
    // Another copy then sent manual and died before recording it (its lease is over): Stripe says manual now.
    fake.schedules.set(acct(), { interval: "manual" });
    await db().updateTable("card_ops").set({ lease_until: new Date(sim.clock.now.getTime() - 1000) }).where("op_key", "=", row.op_key).execute();
    await cardJobRun(db(), later(10 * 60_000));
    row = await pauseRow();
    expect(row.status).toBe("done");
    expect(row.payload).toMatchObject({ before: { interval: "monthly", delayDays: 3, monthlyAnchor: 15 } });
    await cardJobRun(db(), later(72 * HOUR + 1000));
    expect(fake.schedules.get(acct())).toEqual({ interval: "monthly", delayDays: 3, monthlyAnchor: 15 });
  });

  it("F2: a schedule Stripe gives in a shape we cannot set back exactly is UNKNOWN: left manual with one alert, nothing invented", async () => {
    await onboarded();
    fake.schedules.set(acct(), null);
    await changeBank();
    expect((await pauseRow()).payload).toMatchObject({ read: true, before: null });
    await cardJobRun(db(), later(72 * HOUR + 1000));
    expect(scheduleCalls()).toEqual(["manual"]);
    const raised = await alerts();
    expect(raised).toHaveLength(1);
    expect(raised[0]!.alert_key).toMatch(/^payout_schedule:payout_restore:/);
  });

  it("F2: parsePayoutSchedule defaults nothing", () => {
    expect(parsePayoutSchedule(undefined)).toBeNull();
    expect(parsePayoutSchedule({})).toBeNull();
    expect(parsePayoutSchedule({ delay_days: 2 })).toBeNull();
    expect(parsePayoutSchedule({ interval: "daily" })).toBeNull();
    expect(parsePayoutSchedule({ interval: "hourly", delay_days: 2 })).toBeNull();
    expect(parsePayoutSchedule({ interval: "weekly", delay_days: 2 })).toBeNull();
    expect(parsePayoutSchedule({ interval: "weekly", delay_days: 2, weekly_payout_days: ["monday", "friday"] })).toBeNull();
    expect(parsePayoutSchedule({ interval: "monthly", delay_days: 2, monthly_anchor: 40 })).toBeNull();
    expect(parsePayoutSchedule({ interval: "manual" })).toEqual({ interval: "manual" });
    expect(parsePayoutSchedule({ interval: "daily", delay_days: 2 })).toEqual({ interval: "daily", delayDays: 2 });
    expect(parsePayoutSchedule({ interval: "weekly", delay_days: 7, weekly_anchor: "friday" })).toEqual({ interval: "weekly", delayDays: 7, weeklyAnchor: "friday" });
    expect(parsePayoutSchedule({ interval: "monthly", delay_days: 3, monthly_anchor: 31 })).toEqual({ interval: "monthly", delayDays: 3, monthlyAnchor: 31 });
  });

  it("our own schedule change comes back as account.updated during the pause: nothing else moves (status, bank, hold, schedule ops)", async () => {
    await onboarded();
    fake.schedules.set(acct(), { interval: "weekly", delayDays: 4, weeklyAnchor: "monday" });
    await changeBank("fp_new", "2222");
    const holdsBefore = await db().selectFrom("driver_bank_holds").selectAll().where("driver_id", "=", driver.id).execute();
    const banksBefore = await db().selectFrom("driver_bank_accounts").selectAll().where("account_id", "=", acct()).orderBy("external_id").execute();
    const callsBefore = scheduleCalls();
    const status = await connectEvent("account.updated", {
      id: acct(), object: "account", payouts_enabled: true, charges_enabled: true, requirements: { disabled_reason: null },
      settings: { payouts: { schedule: { interval: "manual" } } },
      external_accounts: { object: "list", data: [bank("ba_someone_else", "fp_x", "9999")] },
    });
    expect(status).toBe(200);
    expect((await db().selectFrom("driver_payout_accounts").select("status").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).status).toBe("active");
    expect(await db().selectFrom("driver_bank_holds").selectAll().where("driver_id", "=", driver.id).execute()).toEqual(holdsBefore);
    expect(await db().selectFrom("driver_bank_accounts").selectAll().where("account_id", "=", acct()).orderBy("external_id").execute()).toEqual(banksBefore);
    expect(scheduleCalls()).toEqual(callsBefore);
    await cardJobRun(db(), later(72 * HOUR + 1000));
    expect(fake.schedules.get(acct())).toEqual({ interval: "weekly", delayDays: 4, weeklyAnchor: "monday" });
  });
});
