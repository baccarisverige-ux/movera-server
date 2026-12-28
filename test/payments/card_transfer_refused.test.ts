import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/ids.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { CARD_JOB_LOCK, withRunLock } from "../../src/payments/cardOps.js";
import { releaseHeldShares, transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * Fable security H1 (2026-12-15): a driver transfer Stripe refused once (HTTP 400) was recorded as final: the payout
 * stayed pending for ever, no alert, and "Mark as paid" was blocked (409 paid_by_card_transfer) by the claimed op.
 * Now a refused transfer is not final: one alert, the card job's back-off, and the next try sends a NEW idempotency key
 * (Stripe keeps a refusal on its key); the claim stays, so no second transfer is planned beside it. An admin may close a
 * refused transfer with "Mark as paid" and a required reason.
 */
const fake = cardFake();
let sim: Sim;
let driver: Driver;
let owner: Admin;
const AFTER_BACKOFF = 10 * 60_000;
const later = (ms: number) => new Date(sim.clock.now.getTime() + ms);
const db = () => sim.database.db;
const payoutRow = (payoutId: string) => db().selectFrom("payouts").select(["status", "paid_by"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow();
const transfersOf = (payoutId: string) => fake.ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId);
const alertsOf = (key: string) => db().selectFrom("card_alerts").select(["alert_key", "driver_id"]).where("alert_key", "like", `%${key}%`).execute();
const alertSolved = async (key: string) => (await db().selectFrom("card_alerts").select("solved_at").where("alert_key", "=", `transfer_refused:${key}`).executeTakeFirstOrThrow()).solved_at !== null;
const opOf = (key: string) => db().selectFrom("card_ops").select(["status", "refusals"]).where("op_key", "=", key).executeTakeFirstOrThrow();
let n = 0;

async function pendingPayout(amountMinor: number): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const day = new Date(Date.UTC(2026, 9, 1 + n));
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: day, period_end: new Date(day.getTime() + 86_400_000), created_at: sim.clock.now } as never).execute();
  return payoutId;
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await db().deleteFrom("card_job_failures").execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "=", "pending").execute();
  await db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: `acct_h1_${driver.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status: "active", account_id: `acct_h1_${driver.id}` })).execute();
});

describe("H1 a refused driver transfer is not stuck for ever", () => {
  it("weekly transfer refused once (400): one alert, the payout stays pending; after the back-off ONE transfer with a new key, paid once", async () => {
    const payoutId = await pendingPayout(4000);
    fake.state.transferRefusals = 1;
    await transferRun(db(), sim.clock.now);
    expect(await payoutRow(payoutId)).toEqual({ status: "pending", paid_by: null });
    expect(await alertsOf(`card_payout:${payoutId}`)).toEqual([{ alert_key: `transfer_refused:card_payout:${payoutId}`, driver_id: driver.id }]);
    // Waiting on the back-off: nothing is sent again at once.
    await transferRun(db(), sim.clock.now);
    expect(transfersOf(payoutId)).toHaveLength(1);
    await transferRun(db(), later(AFTER_BACKOFF));
    const keys = transfersOf(payoutId).map((c) => c["idempotencyKey"]);
    expect(keys).toEqual([`card_payout:${payoutId}`, `card_payout:${payoutId}:r1`]);
    expect(await payoutRow(payoutId)).toEqual({ status: "paid", paid_by: "stripe_connect" });
    expect(await db().selectFrom("card_transfers").select(["transfer_id"]).where("payout_id", "=", payoutId).execute()).toHaveLength(1);
    // Never again, and still one alert.
    await transferRun(db(), later(2 * AFTER_BACKOFF));
    expect(transfersOf(payoutId)).toHaveLength(2);
    expect(await alertsOf(`card_payout:${payoutId}`)).toHaveLength(1);
  });

  it("a held share's release refused once (400): one alert, still held; after the back-off it is sent with a new key", async () => {
    const tripId = (await db().selectFrom("trips").select("trip_id").limit(1).executeTakeFirst())?.trip_id ?? (await (await sim.rider(0)).book()).tripId;
    const payoutId = `po_h1rel_${++n}`;
    await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 2400, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "paid", period_start: new Date("2026-09-01T00:00:00Z"), period_end: new Date("2026-09-02T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await db().updateTable("trips").set({ card_available_on: null }).where("trip_id", "=", tripId).execute();
    await db().insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 2400, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    const key = `card_hold_release:${payoutId}:${tripId}`;
    fake.state.transferRefusals = 1;
    expect(await releaseHeldShares(db(), fake.card, sim.clock.now)).toBe(0);
    expect(await alertsOf(key)).toEqual([{ alert_key: `transfer_refused:${key}`, driver_id: driver.id }]);
    expect(await releaseHeldShares(db(), fake.card, later(AFTER_BACKOFF))).toBe(1);
    expect(transfersOf(payoutId).map((c) => c["idempotencyKey"])).toEqual([key, `${key}:r1`]);
    expect(await db().selectFrom("card_transfer_items").select(["outcome"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow()).toEqual({ outcome: "released" });
  });

  it("a refused transfer can be closed by the admin: Mark as paid needs a reason, then nothing is sent any more", async () => {
    const payoutId = await pendingPayout(5000);
    fake.state.transferRefusals = 99;
    await transferRun(db(), sim.clock.now);
    expect(await payoutRow(payoutId)).toEqual({ status: "pending", paid_by: null });
    const noReason = await owner.post(`/admin/payouts/${payoutId}/paid`, {});
    expect(noReason.status).toBe(400);
    expect(noReason.body["reason"]).toBe("reason_required");
    const closed = await owner.post(`/admin/payouts/${payoutId}/paid`, { reason: "Paid by bank transfer, Stripe refused the account" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(await payoutRow(payoutId)).toMatchObject({ status: "paid" });
    const audit = await db().selectFrom("admin_audit").select(["action", "detail"]).where("target_id", "=", payoutId).where("action", "=", "payout.paid").executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({ reason: "Paid by bank transfer, Stripe refused the account", closedTransfer: `card_payout:${payoutId}` });
    const sent = transfersOf(payoutId).length;
    fake.state.transferRefusals = 0;
    await transferRun(db(), later(AFTER_BACKOFF));
    expect(transfersOf(payoutId)).toHaveLength(sent);
  });

  it("a payout Stripe Connect pays and that was NOT refused is still never marked paid by hand (409, even with a reason)", async () => {
    const payoutId = await pendingPayout(1200);
    const res = await owner.post(`/admin/payouts/${payoutId}/paid`, { reason: "trying to pay twice" });
    expect(res.status).toBe(409);
    expect(res.body["reason"]).toBe("paid_by_card_transfer");
  });
});

describe("H1 Fable re-check", () => {
  it("the transfer_refused alert is closed (solved) when the retry sends the transfer", async () => {
    const payoutId = await pendingPayout(4100);
    fake.state.transferRefusals = 1;
    await transferRun(db(), sim.clock.now);
    expect(await alertSolved(`card_payout:${payoutId}`)).toBe(false);
    await transferRun(db(), later(AFTER_BACKOFF));
    expect(await payoutRow(payoutId)).toMatchObject({ status: "paid" });
    expect(await alertSolved(`card_payout:${payoutId}`)).toBe(true);
  });

  it("the transfer_refused alert is closed when the admin closes the transfer with Mark as paid", async () => {
    const payoutId = await pendingPayout(4200);
    fake.state.transferRefusals = 99;
    await transferRun(db(), sim.clock.now);
    expect(await alertSolved(`card_payout:${payoutId}`)).toBe(false);
    expect((await owner.post(`/admin/payouts/${payoutId}/paid`, { reason: "Paid by bank transfer by hand" })).status).toBe(200);
    expect(await alertSolved(`card_payout:${payoutId}`)).toBe(true);
  });

  it("refused twice: the tries send card_payout:X, then :r1, then :r2 (paid once)", async () => {
    const payoutId = await pendingPayout(4300);
    fake.state.transferRefusals = 2;
    await transferRun(db(), sim.clock.now);
    await transferRun(db(), later(AFTER_BACKOFF));
    expect(await payoutRow(payoutId)).toEqual({ status: "pending", paid_by: null });
    await transferRun(db(), later(6 * AFTER_BACKOFF));
    const key = `card_payout:${payoutId}`;
    expect(transfersOf(payoutId).map((c) => c["idempotencyKey"])).toEqual([key, `${key}:r1`, `${key}:r2`]);
    expect(await payoutRow(payoutId)).toEqual({ status: "paid", paid_by: "stripe_connect" });
    expect(await alertsOf(key)).toHaveLength(1);
  });

  it("refused, then the :r1 try times out (outage): the rerun sends :r1 again, never :r2", async () => {
    const payoutId = await pendingPayout(4400);
    fake.state.transferRefusals = 1;
    await transferRun(db(), sim.clock.now);
    fake.state.transferOutages = 1;
    await transferRun(db(), later(AFTER_BACKOFF));
    const key = `card_payout:${payoutId}`;
    expect(await opOf(key)).toEqual({ status: "pending", refusals: 1 });
    await transferRun(db(), later(6 * AFTER_BACKOFF));
    expect(transfersOf(payoutId).map((c) => c["idempotencyKey"])).toEqual([key, `${key}:r1`, `${key}:r1`]);
    expect(await payoutRow(payoutId)).toEqual({ status: "paid", paid_by: "stripe_connect" });
  });

  it("Mark as paid of a refused transfer while the card job runs (its lock held elsewhere) is 409 card_job_running and closes nothing; after it, it succeeds", async () => {
    const payoutId = await pendingPayout(4500);
    fake.state.transferRefusals = 99;
    await transferRun(db(), sim.clock.now);
    const key = `card_payout:${payoutId}`;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const job = withRunLock(db(), CARD_JOB_LOCK, async () => { entered(); await held; });
    await inside;
    try {
      const busy = await owner.post(`/admin/payouts/${payoutId}/paid`, { reason: "Paid by bank transfer by hand" });
      expect(busy.status).toBe(409);
      expect(busy.body["reason"]).toBe("card_job_running");
      expect(await opOf(key)).toMatchObject({ status: "pending" });
      expect(await payoutRow(payoutId)).toEqual({ status: "pending", paid_by: null });
    } finally {
      release();
      await job;
    }
    const ok = await owner.post(`/admin/payouts/${payoutId}/paid`, { reason: "Paid by bank transfer by hand" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await opOf(key)).toMatchObject({ status: "declined" });
  });
});

describe("a refused transfer is closed by hand only after Stripe was asked", () => {
  const BY_HAND = { reason: "Paid by bank transfer by hand" };
  const byHand = (payoutId: string, body: object = BY_HAND) => owner.post(`/admin/payouts/${payoutId}/paid`, body);
  const resultOf = async (payoutId: string) => (await db().selectFrom("card_ops").select("result").where("op_key", "=", `card_payout:${payoutId}`).executeTakeFirstOrThrow()).result;
  const asked: string[] = [];
  const { transfer, findTransferByGroup } = fake.card;
  /** The transfers "Stripe" holds, by their group (the claim's key). */
  const atStripe = new Map<string, string>();
  beforeEach(() => {
    asked.length = 0;
    atStripe.clear();
    fake.card.findTransferByGroup = async (group) => {
      asked.push(group);
      const id = atStripe.get(group);
      return id ? { id } : null;
    };
  });
  afterEach(() => {
    fake.card.transfer = transfer;
    fake.card.findTransferByGroup = findTransferByGroup;
  });
  async function refusedPayout(amountMinor: number): Promise<string> {
    const payoutId = await pendingPayout(amountMinor);
    fake.state.transferRefusals = 1;
    await transferRun(db(), sim.clock.now);
    expect(await opOf(`card_payout:${payoutId}`)).toEqual({ status: "pending", refusals: 1 });
    return payoutId;
  }

  it("Stripe has a transfer for it: 409 with and without a reason, and the card job records that one", async () => {
    const payoutId = await refusedPayout(4600);
    const key = `card_payout:${payoutId}`;
    fake.card.transfer = async (i) => {
      atStripe.set(i.transferGroup!, (await transfer(i)).id);
      throw new Error("the answer was lost");
    };
    await transferRun(db(), later(AFTER_BACKOFF));
    fake.card.transfer = transfer;
    expect(atStripe.size).toBe(1);
    const res = await byHand(payoutId);
    expect([res.status, res.body["reason"]]).toEqual([409, "paid_by_card_transfer"]);
    expect((await byHand(payoutId, {})).status).toBe(409);
    expect(await payoutRow(payoutId)).toEqual({ status: "pending", paid_by: null });
    expect(await alertSolved(key)).toBe(true);
    const sends = transfersOf(payoutId).length;
    await transferRun(db(), later(10 * AFTER_BACKOFF));
    expect(await payoutRow(payoutId)).toEqual({ status: "paid", paid_by: "stripe_connect" });
    expect(transfersOf(payoutId)).toHaveLength(sends);
  });

  it("Stripe does not answer: 409 and nothing changes, also when it answered an earlier click; when it answers again the payout is closed", async () => {
    const payoutId = await refusedPayout(4700);
    const key = `card_payout:${payoutId}`;
    expect((await byHand(payoutId, {})).body["reason"]).toBe("reason_required");
    const answers = fake.card.findTransferByGroup;
    fake.card.findTransferByGroup = async () => { throw new Error("no answer"); };
    const res = await byHand(payoutId);
    expect([res.status, res.body["reason"]]).toEqual([409, "paid_by_card_transfer"]);
    expect([await opOf(key), await resultOf(payoutId), await alertSolved(key)]).toEqual([{ status: "pending", refusals: 1 }, null, false]);
    expect(await payoutRow(payoutId)).toEqual({ status: "pending", paid_by: null });
    fake.card.findTransferByGroup = answers;
    expect((await byHand(payoutId)).status).toBe(200);
    expect((await byHand(payoutId)).status).toBe(409);
    expect(asked).toEqual([key, key]);
  });

  it("no card provider to ask: refused, never closed blind", async () => {
    const payoutId = await refusedPayout(4800);
    setCardStripe(null);
    expect((await byHand(payoutId)).status).toBe(409);
    expect(await opOf(`card_payout:${payoutId}`)).toEqual({ status: "pending", refusals: 1 });
  });

  it("while Stripe is asked the card job sends nothing", async () => {
    const payoutId = await refusedPayout(4900);
    const answers = fake.card.findTransferByGroup;
    const sends = transfersOf(payoutId).length;
    fake.card.findTransferByGroup = async (group) => {
      await cardJobRun(db(), later(AFTER_BACKOFF));
      return answers(group);
    };
    expect((await byHand(payoutId)).status).toBe(200);
    await transferRun(db(), later(10 * AFTER_BACKOFF));
    expect(transfersOf(payoutId)).toHaveLength(sends);
  });
});
