import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CARD_JOB_LOCK, withRunLock } from "../../src/payments/cardOps.js";
import { driverPayouts, driverPayoutWeek } from "../../src/admin/payouts.js";
import { newId } from "../../src/ids.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { driverPayoutAccount, releaseHeldShares, transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * contract.json#bankPayouts (v0.18.271, v0.18.300): while the live DriverAppConfig.bankPayouts.on of a payout's zone is not
 * true, the card job makes no new transfer for it: it stays pending as it is, with no alert, outside the balance check. A
 * transfer that may already be at Stripe is still recorded. On: exactly as before. All against a fake Stripe.
 */
const fake = cardFake();
const atStripe = new Map<string, string>();
let loseAnswers = 0;
let sim: Sim;
let a: Driver;
let b: Driver;
let rider: Rider;
let owner: Admin;
let n = 0;
let balance = 1_000_000_000;
const MIN = 60_000;
const H = 60 * MIN;
const db = () => sim.database.db;
const later = (ms: number) => new Date(sim.clock.now.getTime() + ms);
const send = fake.card.transfer.bind(fake.card);
fake.card.transfer = async (i) => {
  const made = await send(i);
  if (!atStripe.has(i.transferGroup!)) atStripe.set(i.transferGroup!, made.id);
  if (loseAnswers > 0) {
    loseAnswers--;
    throw new Error("stripe answer lost");
  }
  return made;
};
fake.card.findTransferByGroup = async (group: string) => (atStripe.has(group) ? { id: atStripe.get(group)! } : null);
fake.card.availableBalance = async () => balance;

/** The zone's live and saved values; undefined = the document has none. */
async function zone(zoneId: string, live: boolean | undefined, saved: boolean | undefined = live) {
  const doc = (on: boolean | undefined) => JSON.stringify({ zoneId, ...(on === undefined ? {} : { bankPayouts: { on } }) });
  await db().deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", zoneId).execute();
  await db().deleteFrom("config_drafts").where("doc", "=", "driver_app_config").where("zone_id", "=", zoneId).execute();
  await db().insertInto("config_live").values({ doc: "driver_app_config", zone_id: zoneId, version: 90 + ++n, document: doc(live), published_at: sim.clock.now, published_by: null }).execute();
  await db().insertInto("config_drafts").values({ doc: "driver_app_config", zone_id: zoneId, version: 90 + n, document: doc(saved), updated_at: sim.clock.now, updated_by: null }).execute();
}
async function payout(d: Driver, amountMinor: number, zoneId: string | null = "Z001"): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const start = new Date(Date.UTC(2026, 0, 5, 0, 0, n));
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: d.id, zone_id: zoneId, currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: start, period_end: new Date(start.getTime() + 7 * 24 * H), created_at: sim.clock.now }).execute();
  return payoutId;
}
const row = (id: string) => db().selectFrom("payouts").selectAll().where("payout_id", "=", id).executeTakeFirstOrThrow();
const sentFor = () => fake.ops("transfer").map((c) => (c["metadata"] as Record<string, string>)["payoutId"]).sort();
const alerts = async () => (await db().selectFrom("card_alerts").select("alert_key").where("solved_at", "is", null).execute()).map((x) => x.alert_key);

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  a = await sim.driver(0, PLACES.nearSergels);
  b = await sim.driver(1, PLACES.nearSergels);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null, zone_ids: ["Z001"] }).where("driver_id", "in", [a.id, b.id]).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await sim.advance(60);
  fake.reset();
  atStripe.clear();
  loseAnswers = 0;
  balance = 1_000_000_000;
  setCardStripe(fake.api);
  for (const t of ["card_job_failures", "card_alerts", "card_transfer_items", "driver_payout_accounts"] as const) await db().deleteFrom(t).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "in", ["pending", "pending_approval"]).execute();
  for (const d of [a, b]) await db().insertInto("driver_payout_accounts").values({ driver_id: d.id, account_id: `acct_switch_${d.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
  await zone("Z001", undefined);
  await zone("Z002", undefined);
});

describe("off: nothing new is sent", () => {
  it.each([[undefined, undefined], [false, false], [undefined, true], [false, true]])("live %s, saved %s: the payout stays as it is, no transfer, no claim, no alert", async (live, saved) => {
    await zone("Z001", live, saved);
    const id = await payout(a, 5000);
    const before = await row(id);
    balance = 0;
    await cardJobRun(db(), sim.clock.now);
    await cardJobRun(db(), later(10 * MIN));
    expect(fake.ops("transfer")).toEqual([]);
    expect(await row(id)).toEqual(before);
    expect(await db().selectFrom("card_ops").select("op_key").where("ref_id", "=", id).execute()).toEqual([]);
    expect(await alerts()).toEqual([]);
  });

  it("the country's Standard turns no zone on: a zone without its own document is off", async () => {
    await zone("standard-SE", true);
    await db().deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
    const id = await payout(a, 5000);
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    expect((await row(id)).status).toBe("pending");
    await zone("standard-SE", undefined);
  });

  it("the driver's payout of a zone that is on is sent, the one of a zone that is off waits; the balance check counts only the first", async () => {
    await zone("Z001", true);
    const on = await payout(a, 1000, "Z001");
    const off = await payout(a, 9000, "Z002");
    const other = await payout(b, 7000, "Z002");
    balance = 1000;
    expect(await transferRun(db(), sim.clock.now)).toBe(1);
    expect(sentFor()).toEqual([on]);
    expect([(await row(on)).status, (await row(off)).status, (await row(other)).status]).toEqual(["paid", "pending", "pending"]);
    expect(await alerts()).toEqual([]);
  });

  it("drivers of a zone that is off take no place of the run", async () => {
    await zone("Z002", true);
    await payout(a, 1000, "Z001");
    const mine = await payout(b, 1000, "Z002");
    expect(await transferRun(db(), sim.clock.now, 1)).toBe(1);
    expect(sentFor()).toEqual([mine]);
  });

  it("a held share of a payout already sent waits too, and is sent when the zone is on again", async () => {
    const id = await payout(a, 2000);
    await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "stripe_connect" }).where("payout_id", "=", id).execute();
    const tripId = await insertTrip(db(), rider.id, { status: "completed", driverId: a.id });
    await db().insertInto("card_transfer_items").values({ payout_id: id, trip_id: tripId, driver_id: a.id, currency: "SEK", amount_minor: 700, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    expect(await releaseHeldShares(db(), fake.card, sim.clock.now)).toBe(0);
    expect(fake.ops("transfer")).toEqual([]);
    await zone("Z001", true);
    expect(await releaseHeldShares(db(), fake.card, sim.clock.now)).toBe(1);
    expect(fake.ops("transfer").map((c) => c["amountMinor"])).toEqual([700]);
  });
});

describe("on: as before", () => {
  it("every waiting payout of the zone goes out once at the next run", async () => {
    const ids = [await payout(a, 1000), await payout(a, 2000), await payout(b, 3000)].sort();
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    await zone("Z001", true);
    expect(await transferRun(db(), later(MIN))).toBe(3);
    expect(await transferRun(db(), later(2 * MIN))).toBe(0);
    expect(sentFor()).toEqual(ids);
  });

  it("a balance below what the zones that are on need still raises the alert and sends nothing", async () => {
    await zone("Z001", true);
    await payout(a, 5000);
    balance = 4999;
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    expect(fake.ops("transfer")).toEqual([]);
    expect(await alerts()).toHaveLength(1);
  });
});

describe("a transfer already on its way when the zone goes off", () => {
  it("Stripe made it and the answer was lost: found and recorded once, never sent again", async () => {
    await zone("Z001", true);
    const id = await payout(a, 5000);
    loseAnswers = 1;
    await transferRun(db(), sim.clock.now);
    expect((await row(id)).status).toBe("pending");
    await zone("Z001", false);
    await transferRun(db(), later(10 * MIN));
    await transferRun(db(), later(20 * MIN));
    expect((await row(id)).status).toBe("paid");
    expect(sentFor()).toEqual([id]);
    expect(await db().selectFrom("card_transfers").select("transfer_id").where("payout_id", "=", id).execute()).toEqual([{ transfer_id: atStripe.get(`card_payout:${id}`) }]);
  });

  it("Stripe never made it: it waits while the zone is off and is sent once when it is on again", async () => {
    await zone("Z001", true);
    const id = await payout(a, 5000);
    fake.state.transferOutages = 1;
    await transferRun(db(), sim.clock.now);
    await zone("Z001", false);
    await transferRun(db(), later(10 * MIN));
    await transferRun(db(), later(20 * MIN));
    expect((await row(id)).status).toBe("pending");
    expect(atStripe.size).toBe(0);
    await zone("Z001", true);
    await transferRun(db(), later(30 * MIN));
    expect((await row(id)).status).toBe("paid");
    expect(atStripe.size).toBe(1);
  });
});

describe("the driver's payout day", () => {
  const days = async (d: Driver) => {
    const page = (await driverPayouts(db(), d.id, { limit: 20 }, sim.clock.now)) as Record<string, unknown>;
    const items = page["items"] as Array<Record<string, unknown>>;
    return { page: ["nextPayoutAt", "nextPayoutLocal", "nextPayoutTimeZone"].filter((k) => k in page), due: Object.fromEntries(items.filter((i) => i["status"] === "pending").map((i) => [i["payoutId"], "payoutDueLocal" in i])) };
  };
  const ALL = ["nextPayoutAt", "nextPayoutLocal", "nextPayoutTimeZone"];

  it("active payout account and the zone off: no day anywhere; on: the day as before", async () => {
    const id = await payout(a, 5000);
    const week = async () => "payoutDueLocal" in (await driverPayoutWeek(db(), a.id, { periodStart: (await row(id)).period_start.toISOString() }, sim.clock.now));
    expect(await days(a)).toEqual({ page: [], due: { [id]: false } });
    expect(await week()).toBe(false);
    const off = await driverPayoutAccount(db(), a.id, sim.clock.now);
    expect(off.nextPayoutAt).toBeNull();
    await zone("Z001", true);
    expect(await days(a)).toEqual({ page: ALL, due: { [id]: true } });
    expect(await week()).toBe(true);
    const on = await driverPayoutAccount(db(), a.id, sim.clock.now);
    expect(on.nextPayoutAt).not.toBeNull();
    // contract.json#bankPayouts.waitingSum: off, heldBalance is the waiting sum; no pause reason and nothing else changes.
    expect([off.heldBalance, on.heldBalance]).toEqual([{ amountMinor: 5000, currency: "SEK" }, { amountMinor: 0, currency: "SEK" }]);
    expect({ ...off, nextPayoutAt: null, heldBalance: null }).toEqual({ ...on, nextPayoutAt: null, heldBalance: null });
  });

  it("each unpaid payout by its own zone", async () => {
    await zone("Z001", true);
    const on = await payout(a, 1000, "Z001");
    const off = await payout(a, 1000, "Z002");
    expect(await days(a)).toEqual({ page: ALL, due: { [on]: true, [off]: false } });
  });

  it.each(["pending", null] as const)("a driver whose payout account is %s is paid by hand and keeps the day", async (status) => {
    if (status === null) await db().deleteFrom("driver_payout_accounts").where("driver_id", "=", a.id).execute();
    else await db().updateTable("driver_payout_accounts").set({ status }).where("driver_id", "=", a.id).execute();
    const id = await payout(a, 5000);
    expect(await days(a)).toEqual({ page: ALL, due: { [id]: true } });
  });
});

/**
 * The owner: "In admin can be manual or automatic". Automatic = the zone is on, the card job sends. Manual = "Mark as paid",
 * also for a driver with an active payout account while the zone is off. One payout never goes out both ways.
 */
describe("by hand or automatic, never both", () => {
  const byHand = (id: string) => owner.post(`/admin/payouts/${id}/paid`, {});
  const refusal = async (id: string) => {
    const res = await byHand(id);
    return [res.status, res.body["reason"]];
  };

  it("zone off: Mark as paid works for a driver with an active payout account, once", async () => {
    const id = await payout(a, 5000);
    const res = await byHand(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const paid = await row(id);
    expect([paid.status, paid.paid_by === "stripe_connect"]).toEqual(["paid", false]);
    expect((await refusal(id))[0]).toBe(409);
    expect(fake.ops("transfer")).toEqual([]);
  });
  it("marked as paid by hand, then the zone goes on: no transfer for it, ever", async () => {
    const id = await payout(a, 5000);
    expect((await byHand(id)).status).toBe(200);
    await zone("Z001", true);
    await cardJobRun(db(), sim.clock.now);
    await cardJobRun(db(), later(10 * MIN));
    expect(fake.ops("transfer")).toEqual([]);
    expect(await db().selectFrom("card_transfers").select("payout_id").where("payout_id", "=", id).execute()).toEqual([]);
  });
  it("zone on: Mark as paid stays refused, the card job pays it", async () => {
    await zone("Z001", true);
    const id = await payout(a, 5000);
    expect(await refusal(id)).toEqual([409, "paid_by_card_transfer"]);
    await transferRun(db(), sim.clock.now);
    expect(sentFor()).toEqual([id]);
  });
  it("already sent, then the zone goes off: Mark as paid is refused", async () => {
    await zone("Z001", true);
    const id = await payout(a, 5000);
    await transferRun(db(), sim.clock.now);
    await zone("Z001", false);
    expect((await refusal(id))[0]).toBe(409);
    expect(sentFor()).toEqual([id]);
  });
  /** The zone is on, the card job claims the payout and Stripe does not answer ("made" = Stripe made the transfer), then the zone goes off. */
  const claimed = async (how: "made" | "never made") => {
    await zone("Z001", true);
    const id = await payout(a, 5000);
    if (how === "made") loseAnswers = 1;
    else fake.state.transferOutages = 1;
    await transferRun(db(), sim.clock.now);
    await zone("Z001", false);
    await sim.advance(10 * 60);
    return id;
  };
  const withReason = (id: string) => owner.post(`/admin/payouts/${id}/paid`, { reason: "paid by bank transfer" });
  const answer = (res: { status: number; body: Record<string, unknown> }) => [res.status, res.body["reason"], res.body["details"]];
  const claimOf = (id: string) => db().selectFrom("card_ops").select(["status", "result"]).where("op_key", "=", `card_payout:${id}`).executeTakeFirstOrThrow();

  it.each([false, true])("claimed and made at Stripe, then the zone goes off (the job looked at it: %s): refused, also with a reason", async (looked) => {
    const id = await claimed("made");
    if (looked) await transferRun(db(), sim.clock.now);
    expect((await withReason(id)).status).toBe(409);
    await transferRun(db(), later(10 * MIN));
    expect((await row(id)).paid_by).toBe("stripe_connect");
    expect(atStripe.size).toBe(1);
  });
  it.each([false, true])("claimed but Stripe does not have it, zone off (the job looked at it: %s): by hand with a written reason, once, and never sent after", async (looked) => {
    const id = await claimed("never made");
    if (looked) await transferRun(db(), sim.clock.now);
    expect(answer(await byHand(id))).toEqual([400, "reason_required", ["not_sent"]]);
    expect((await row(id)).status).toBe("pending");
    const res = await withReason(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await withReason(id)).status).toBe(409);
    expect((await claimOf(id)).status).toBe("declined");
    const { detail } = await db().selectFrom("admin_audit").select("detail").where("action", "=", "payout.paid").where("target_id", "=", id).executeTakeFirstOrThrow();
    expect(detail).toMatchObject({ reason: "paid by bank transfer", closedTransfer: `card_payout:${id}` });
    await zone("Z001", true);
    await cardJobRun(db(), later(20 * MIN));
    await cardJobRun(db(), later(9 * H));
    expect(atStripe.size).toBe(0);
    const paid = await row(id);
    expect([paid.status, paid.paid_by === "stripe_connect"]).toEqual(["paid", false]);
  });
  it("the same payout while the driver's payouts are paused by an admin: Stripe is asked at the click, so it can be paid", async () => {
    const id = await claimed("never made");
    await db().updateTable("drivers").set({ payout_hold_at: sim.clock.now, payout_hold_reason: "check", payout_hold_by: "test" }).where("driver_id", "=", a.id).execute();
    const res = await withReason(id);
    await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null }).where("driver_id", "=", a.id).execute();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
  it("Stripe does not answer the question: refused, nothing changes", async () => {
    const id = await claimed("never made");
    const find = fake.card.findTransferByGroup;
    fake.card.findTransferByGroup = async () => { throw new Error("stripe is down"); };
    try {
      expect(answer(await withReason(id)).slice(0, 2)).toEqual([409, "paid_by_card_transfer"]);
    } finally {
      fake.card.findTransferByGroup = find;
    }
    expect(await claimOf(id)).toEqual({ status: "pending", result: null });
  });
  it("the card job runs at the click: refused, and Stripe is not asked beside it", async () => {
    const id = await claimed("never made");
    let res: { status: number; body: Record<string, unknown> } | undefined;
    await withRunLock(db(), CARD_JOB_LOCK, async () => {
      res = await withReason(id);
    });
    expect(answer(res!).slice(0, 2)).toEqual([409, "card_job_running"]);
    expect(await claimOf(id)).toEqual({ status: "pending", result: null });
    expect((await withReason(id)).status).toBe(200);
  });
  it("while Stripe is asked the card job cannot send it: with the zone on again meanwhile, exactly one pays", async () => {
    const id = await claimed("never made");
    const find = fake.card.findTransferByGroup;
    fake.card.findTransferByGroup = async (group) => {
      const found = await find(group);
      await zone("Z001", true);
      loseAnswers = 1;
      await cardJobRun(db(), later(1 * MIN));
      await zone("Z001", false);
      return found;
    };
    let status: number;
    try {
      status = (await withReason(id)).status;
    } finally {
      fake.card.findTransferByGroup = find;
      loseAnswers = 0;
    }
    expect([status, atStripe.size]).toEqual([200, 0]);
  });
  it("the zone goes on again before the click: refused, the card job pays it", async () => {
    const id = await claimed("never made");
    await transferRun(db(), sim.clock.now);
    await zone("Z001", true);
    expect(answer(await withReason(id)).slice(0, 2)).toEqual([409, "paid_by_card_transfer"]);
    await transferRun(db(), later(10 * MIN));
    expect([(await row(id)).paid_by, atStripe.size]).toEqual(["stripe_connect", 1]);
  });
  it.each([0, 1, 2, 3, 4, 5])("such a payout paid by hand while the zone goes on and the card job runs, at the same moment (%s): exactly one pays", async (turn) => {
    const id = await claimed("never made");
    await transferRun(db(), sim.clock.now);
    const steps = [() => withReason(id), () => zone("Z001", true).then(() => transferRun(db(), sim.clock.now)), () => transferRun(db(), sim.clock.now)];
    const [hand] = turn % 2 === 0 ? await Promise.all(steps.map((run) => run())) : (await Promise.all(steps.reverse().map((run) => run()))).reverse();
    await transferRun(db(), later(10 * MIN));
    await transferRun(db(), later(9 * H));
    const manual = (hand as { status: number }).status === 200;
    expect(atStripe.size).toBe(manual ? 0 : 1);
    const done = await row(id);
    expect([done.status, done.paid_by === "stripe_connect"]).toEqual(["paid", !manual]);
  });
  it.each([0, 1, 2, 3, 4, 5])("Mark as paid while the zone goes on and the card job runs, at the same moment (%s): exactly one pays", async (turn) => {
    const id = await payout(a, 5000);
    const steps = [() => byHand(id), () => zone("Z001", true).then(() => transferRun(db(), sim.clock.now)), () => transferRun(db(), sim.clock.now)];
    const [hand] = turn % 2 === 0 ? await Promise.all(steps.map((run) => run())) : (await Promise.all(steps.reverse().map((run) => run()))).reverse();
    await transferRun(db(), later(10 * MIN));
    const manual = (hand as { status: number }).status === 200;
    expect(sentFor()).toEqual(manual ? [] : [id]);
    expect(atStripe.size).toBe(manual ? 0 : 1);
    expect((await row(id)).status).toBe("paid");
  });
  it("two Mark as paid calls at the same moment: one works", async () => {
    const id = await payout(a, 5000);
    const both = await Promise.all([byHand(id), byHand(id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

/** The owner, 25 Dec 2026. */
describe("a payout without a zone follows the zone the driver is in now", () => {
  const moveTo = (zoneIds: string[]) => db().updateTable("drivers").set({ zone_ids: zoneIds }).where("driver_id", "=", a.id).execute();
  afterEach(() => moveTo(["Z001"]));

  it("the driver's zone is on: sent; the driver moved to a zone that is off before the run: it waits", async () => {
    await zone("Z001", true);
    const id = await payout(a, 5000, null);
    await moveTo(["Z002", "Z001"]);
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    await moveTo(["Z001", "Z002"]);
    expect(await transferRun(db(), later(10 * MIN))).toBe(1);
    expect(sentFor()).toEqual([id]);
  });
  it("a payout with a zone keeps its own, wherever the driver is now", async () => {
    await zone("Z002", true);
    await payout(a, 5000, "Z001");
    await moveTo(["Z002"]);
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
  });
  it("by hand: refused while the driver's zone is on, allowed while it is off", async () => {
    const id = await payout(a, 5000, null);
    await zone("Z001", true);
    expect((await owner.post(`/admin/payouts/${id}/paid`, {})).body["reason"]).toBe("paid_by_card_transfer");
    await zone("Z001", false);
    expect((await owner.post(`/admin/payouts/${id}/paid`, {})).status).toBe(200);
  });
  it("its day is shown only while the driver's zone is on", async () => {
    await payout(a, 5000, null);
    const due = async () => ((await driverPayouts(db(), a.id, { limit: 1 }, sim.clock.now)).items as object[]).map((i) => "payoutDueLocal" in i);
    expect(await due()).toEqual([false]);
    await zone("Z001", true);
    expect(await due()).toEqual([true]);
  });
  it("a driver with no zone at all: it waits, with every zone on, and staff see it in the payouts list", async () => {
    await zone("Z001", true);
    await zone("Z002", true);
    const id = await payout(a, 5000, null);
    await moveTo([]);
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
    const list = await owner.get(`/admin/payouts?status=pending&driverId=${a.id}`);
    expect((list.body["items"] as { payoutId: string; status: string }[]).map((p) => [p.payoutId, p.status])).toEqual([[id, "pending"]]);
    expect((await driverPayoutAccount(db(), a.id, sim.clock.now)).heldBalance).toEqual({ amountMinor: 5000, currency: "SEK" });
  });
});

describe("heldBalance: the sum the switch holds back", () => {
  const held = async () => (await driverPayoutAccount(db(), a.id, sim.clock.now)).heldBalance.amountMinor;

  it("zone off: the payouts that wait; the earnings of the running period, in no payout, are not in it; on: 0 as before", async () => {
    await payout(a, 5000);
    await db().insertInto("earnings_entries").values({ entry_id: newId("ern"), driver_id: a.id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: 700, at: sim.clock.now }).execute();
    const before = await held();
    await zone("Z001", true);
    const on = await held();
    await db().deleteFrom("earnings_entries").where("driver_id", "=", a.id).where("amount_minor", "=", "700" as never).execute();
    expect([before, on]).toEqual([5000, 0]);
  });
  it("after what the driver owes from earlier periods, taken once over two payouts: the very sum that is sent when the zone goes on", async () => {
    await payout(a, -1200);
    await payout(a, 1000);
    await payout(a, 5000);
    const waits = await held();
    await zone("Z001", true);
    await transferRun(db(), sim.clock.now);
    const sent = fake.ops("transfer").reduce((sum, t) => sum + Number(t["amountMinor"]), 0);
    expect([waits, sent]).toEqual([4800, 4800]);
  });
  it("without a ride share that is held: the very sum that is sent", async () => {
    const tripId = await insertTrip(db(), rider.id, { status: "completed", driverId: a.id });
    await db().updateTable("trips").set({ card_available_on: later(30 * 24 * H) }).where("trip_id", "=", tripId).execute();
    const id = await payout(a, 5000);
    await db().insertInto("earnings_entries").values({ entry_id: newId("ern"), driver_id: a.id, trip_id: tripId, payout_id: id, kind: "trip", currency: "SEK", amount_minor: 2000, at: sim.clock.now } as never).execute();
    const waits = await held();
    await zone("Z001", true);
    await transferRun(db(), sim.clock.now);
    expect([waits, fake.ops("transfer").map((t) => t["amountMinor"])]).toEqual([3000, [3000]]);
  });
  it.each(["paused by an admin", "a company's driver"])("%s: the whole waiting sum as before, zone on or off", async (who) => {
    await payout(a, -1200);
    await payout(a, 5000);
    const off = await db().transaction().execute(async (trx) => {
      if (who.startsWith("paused")) await trx.updateTable("drivers").set({ payout_hold_at: sim.clock.now, payout_hold_reason: "check", payout_hold_by: "test" }).where("driver_id", "=", a.id).execute();
      else {
        const fleetId = newId("flt");
        await trx.insertInto("fleets").values({ fleet_id: fleetId, name: "Test Taxi AB", owner_driver_id: b.id, org_number: "000000-0000", address: "Gatan 1", country: "SE", city_id: "stockholm", zone_id: "Z001", status: "approved", created_at: sim.clock.now, updated_at: sim.clock.now } as never).execute();
        await trx.updateTable("drivers").set({ fleet_id: fleetId, fleet_linked_at: later(-400 * 24 * H) }).where("driver_id", "=", a.id).execute();
      }
      return (await driverPayoutAccount(trx, a.id, sim.clock.now)).heldBalance.amountMinor;
    });
    await zone("Z001", true);
    const on = await held();
    await db().updateTable("drivers").set({ payout_hold_at: null, payout_hold_reason: null, payout_hold_by: null, fleet_id: null, fleet_linked_at: null }).where("driver_id", "=", a.id).execute();
    expect(off).toBe(5000);
    expect(on).toBe(5000);
  });
  it("each payout by its own zone: only the one that waits counts", async () => {
    await zone("Z001", true);
    await payout(a, 1000, "Z001");
    await payout(a, 300, "Z002");
    expect(await held()).toBe(300);
    await zone("Z001", false);
    await zone("Z002", true);
    expect(await held()).toBe(1000);
  });
  it("a driver without an active payout account: as before, all of it", async () => {
    await db().updateTable("driver_payout_accounts").set({ status: "pending" }).where("driver_id", "=", a.id).execute();
    await zone("Z001", true);
    await payout(a, 5000);
    expect(await held()).toBe(5000);
  });
});

/** contract.json#driverBankDetails.beforeTyped.oneWayOnly: drivers who type their bank are paid by hand, also with the switch on. */
describe("a zone whose drivers type their bank, the switch on: as a zone that is off", () => {
  async function typed(zoneId: string) {
    await zone(zoneId, true);
    await db().updateTable("config_live").set({ document: JSON.stringify({ zoneId, bankPayouts: { on: true }, bankDetails: { mode: "typed" } }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", zoneId).execute();
  }
  const paidByHand = (id: string, reason?: string) => owner.post(`/admin/payouts/${id}/paid`, reason ? { reason } : {});

  it("heldBalance is the waiting sum, the weekly day is shown (0.18.332: paid by hand) and nothing is sent", async () => {
    await typed("Z001");
    await payout(a, 5000);
    await payout(a, 700, null);
    const view = await driverPayoutAccount(db(), a.id, sim.clock.now);
    expect([view.heldBalance.amountMinor, view.nextPayoutAt]).toEqual([5700, ((await driverPayouts(db(), a.id, { limit: 5 }, sim.clock.now)) as Record<string, unknown>)["nextPayoutAt"]]);
    expect(view.nextPayoutAt).toEqual(expect.any(String));
    const items = (await driverPayouts(db(), a.id, { limit: 5 }, sim.clock.now)).items as Array<Record<string, unknown>>;
    expect(items.filter((i) => i["status"] === "pending").map((i) => "payoutDueLocal" in i)).toEqual([true, true]);
    expect(await transferRun(db(), sim.clock.now)).toBe(0);
  });
  it("a payout without a zone: the driver's zone now is typed: by hand, once", async () => {
    await typed("Z001");
    const id = await payout(a, 5000, null);
    expect((await paidByHand(id)).status).toBe(200);
    await zone("Z001", true);
    await cardJobRun(db(), later(10 * MIN));
    expect(fake.ops("transfer")).toEqual([]);
  });
  it.each(["made", "never made"] as const)("claimed before the zone went typed, %s at Stripe: asked at the click, paid once", async (how) => {
    await zone("Z001", true);
    const id = await payout(a, 5000);
    if (how === "made") loseAnswers = 1;
    else fake.state.transferOutages = 1;
    await transferRun(db(), sim.clock.now);
    await typed("Z001");
    await sim.advance(10 * 60);
    if (how === "never made") expect((await paidByHand(id)).body["details"]).toEqual(["not_sent"]);
    expect((await paidByHand(id, "paid by bank transfer")).status).toBe(how === "made" ? 409 : 200);
    await zone("Z001", true);
    await cardJobRun(db(), later(20 * MIN));
    expect([(await row(id)).status, atStripe.size]).toEqual(["paid", how === "made" ? 1 : 0]);
  });
});
