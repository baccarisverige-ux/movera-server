import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/ids.js";
import { releaseHeldShares, transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { bankApproved, bankNotApproved } from "../bank/bankReviewHelp.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";

/**
 * contract.json#driverBankDetails.approvedBank (0.18.332): every door money leaves by, with a bank that is approved, stops
 * being approved, and is approved again. Nothing that waited is lost and nothing is paid twice. All against a fake Stripe.
 */
const fake = cardFake();
const atStripe = new Map<string, string>();
fake.card.findTransferByGroup = async (group: string) => (atStripe.has(group) ? { id: atStripe.get(group)! } : null);
let sim: Sim;
/** The company's owner; `driver` drives for himself, or for that company where a test says so. */
let companyOwner: Driver;
let driver: Driver;
let rider: Rider;
let owner: Admin;
let fleetId: string;
let n = 0;
const db = () => sim.database.db;
const HOUR = 3_600_000;

async function payout(amountMinor: number, more: Record<string, unknown> = {}): Promise<string> {
  const payoutId = newId("pyt", sim.clock.now.getTime() + ++n);
  const start = new Date(sim.clock.now.getTime() - (400 - n) * HOUR);
  await db().insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: amountMinor, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: start, period_end: new Date(start.getTime() + HOUR), created_at: sim.clock.now, ...more } as never).execute();
  return payoutId;
}
const status = async (id: string) => (await db().selectFrom("payouts").select("status").where("payout_id", "=", id).executeTakeFirstOrThrow()).status;
const account = () => db().insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: `acct_door_${driver.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
const approve = (id = driver.id) => bankApproved(db(), id, sim.clock.now);
const refuse = (id = driver.id) => db().updateTable("driver_bank_reviews").set({ decision: "rejected" }).where("driver_id", "=", id).execute();
const pay = async (id: string, body = {}) => {
  const res = await owner.post(`/admin/payouts/${id}/paid`, body);
  return [res.status, res.body["reason"]];
};
const run = () => transferRun(db(), sim.clock.now);
const sent = () => fake.ops("transfer").length;
async function plan(id: string, more: Record<string, unknown> = {}) {
  const stored = { payoutId: id, driverId: driver.id, zoneId: "Z001", currency: "SEK", accountId: `acct_door_${driver.id}`, gross: 5000, netted: 0, amount: 5000, items: [] };
  await db().insertInto("card_ops").values({ op_key: `card_payout:${id}`, kind: "transfer", ref_id: id, status: "pending", stripe_id: null, result: null, payload: JSON.stringify(stored), created_at: sim.clock.now, done_at: null, ...more } as never).execute();
}
async function zone(mode: "stripe" | "typed") {
  await db().deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
  await db().insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 500 + ++n, document: JSON.stringify({ zoneId: "Z001", bankPayouts: { on: true }, bankDetails: { mode } }), published_at: sim.clock.now, published_by: null }).execute();
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(db());
  companyOwner = await sim.driver(0, null);
  driver = await sim.driver(1, PLACES.nearSergels);
  rider = await sim.rider(0);
  owner = await sim.owner();
  fleetId = (await db().selectFrom("fleets").select("fleet_id").where("owner_driver_id", "=", companyOwner.id).executeTakeFirstOrThrow()).fleet_id;
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await sim.advance(60);
  fake.reset();
  atStripe.clear();
  setCardStripe(fake.api);
  for (const t of ["card_job_failures", "card_alerts", "card_transfer_items", "driver_payout_accounts", "driver_bank_reviews", "driver_bank_details", "driver_bank_holds"] as const) await db().deleteFrom(t).execute();
  await db().updateTable("payouts").set({ status: "paid", paid_at: sim.clock.now, paid_by: "test" }).where("status", "<>", "paid").execute();
  await db().updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null, zone_ids: ["Z001"], payout_hold_at: null, payout_hold_reason: null }).where("driver_id", "=", driver.id).execute();
  await db().deleteFrom("payout_adjustments").where("driver_id", "=", driver.id).execute();
  await db().deleteFrom("earnings_entries").where("driver_id", "=", driver.id).execute();
  // The leavings are read from the audit, which is append only: a test that left a company is forgotten here.
  await sql`ALTER TABLE admin_audit DISABLE TRIGGER USER`.execute(db());
  await db().deleteFrom("admin_audit").where("action", "=", "payout.hold").where("target_id", "=", driver.id).execute();
  await sql`ALTER TABLE admin_audit ENABLE TRIGGER USER`.execute(db());
  await zone("stripe");
});

describe("Mark as paid", () => {
  it("approved: paid; then refused, or only clear: not", async () => {
    await approve();
    expect(await pay(await payout(5000))).toEqual([200, undefined]);
    await refuse();
    const id = await payout(5000);
    expect(await pay(id)).toEqual([409, "bank_not_approved"]);
    // The statement is clear and the details are there, but nobody has approved the two together.
    await db().deleteFrom("driver_bank_reviews").execute();
    expect(await pay(id)).toEqual([409, "bank_not_approved"]);
    expect(await status(id)).toBe("pending");
  });
  it.each([
    ["other details", () => db().updateTable("driver_bank_details").set({ bank_id: "bnk_other" }).where("driver_id", "=", driver.id).execute()],
    ["another statement file", () => db().updateTable("documents").set({ uploaded_at: new Date(sim.clock.now.getTime() + 1) }).where("owner_id", "=", driver.id).where("type", "=", "bank_statement").execute()],
    ["a statement rejected later", () => db().updateTable("documents").set({ status: "rejected" }).where("owner_id", "=", driver.id).where("type", "=", "bank_statement").execute()],
  ])("approved, then %s: shut by hand and for the card job", async (_what, change) => {
    await account();
    await approve();
    const id = await payout(5000);
    await change();
    expect(await run()).toBe(0);
    expect(await pay(id)).toEqual([409, "bank_not_approved"]);
    expect([sent(), await status(id)]).toEqual([0, "pending"]);
  });
  it("a transfer Stripe refused is not closed by hand either, and stays as it was", async () => {
    await account();
    const id = await payout(5000);
    await plan(id, { refusals: 1, result: JSON.stringify({ notSent: "x" }) });
    expect(await pay(id, { reason: "Paid by bank transfer" })).toEqual([409, "bank_not_approved"]);
    expect((await db().selectFrom("card_ops").select("status").where("op_key", "=", `card_payout:${id}`).executeTakeFirstOrThrow()).status).toBe("pending");
    await approve();
    expect(await pay(id, { reason: "Paid by bank transfer" })).toEqual([200, undefined]);
  });
  it("a refusal and a payment at the same moment: the payment waits for the decision", async () => {
    await approve();
    const id = await payout(5000);
    let answered = false;
    let paying: Promise<unknown[]> | undefined;
    await db().transaction().execute(async (trx) => {
      await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driver.id).forUpdate().execute();
      paying = pay(id).finally(() => (answered = true));
      await new Promise((done) => setTimeout(done, 300));
      expect(answered).toBe(false);
      await trx.updateTable("driver_bank_reviews").set({ decision: "rejected" }).where("driver_id", "=", driver.id).execute();
    });
    expect(await paying).toEqual([409, "bank_not_approved"]);
  });
});

describe("a company's money", () => {
  const reason = "Paid the company by bank transfer";
  it("paid outside only while the bank of the company's owner is approved; the driver's own bank does not count", async () => {
    await approve();
    const id = await payout(7000, { source: "weekly", payee_fleet_id: fleetId, payee_split: true });
    expect(await pay(id, { reason })).toEqual([409, "bank_not_approved"]);
    await approve(companyOwner.id);
    const listed = ((await owner.get("/admin/payouts?limit=200")).body["items"] as Array<Record<string, unknown>>).find((p) => p["payoutId"] === id)!;
    expect(listed["bankReview"]).toEqual({ state: "approved", statement: "approved", last4: "0003" });
    expect(await pay(id, { reason })).toEqual([200, undefined]);
  });
  it("a payment waits for a decision on the owner's bank too", async () => {
    await approve(companyOwner.id);
    const id = await payout(7000, { source: "weekly", payee_fleet_id: fleetId, payee_split: true });
    let paying: Promise<unknown[]> | undefined;
    await db().transaction().execute(async (trx) => {
      await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", companyOwner.id).forUpdate().execute();
      paying = pay(id, { reason });
      await new Promise((done) => setTimeout(done, 300));
      await trx.updateTable("driver_bank_reviews").set({ decision: "rejected" }).where("driver_id", "=", companyOwner.id).execute();
    });
    expect(await paying).toEqual([409, "bank_not_approved"]);
  });
  it("a member with an approved bank of their own gets none of it, in the company or after leaving it", async () => {
    await account();
    await approve();
    await db().updateTable("drivers").set({ fleet_id: fleetId, fleet_linked_at: new Date(sim.clock.now.getTime() - 1000 * HOUR) }).where("driver_id", "=", driver.id).execute();
    const id = await payout(5000);
    expect(await run()).toBe(0);
    expect(await pay(id)).toEqual([409, "payout_goes_to_company"]);
    const { holdLeavingMember } = await import("../../src/payments/companyStop.js");
    await db().transaction().execute(async (trx) => {
      await holdLeavingMember(trx, driver.id, sim.clock.now);
      await trx.updateTable("drivers").set({ fleet_id: null, fleet_linked_at: null }).where("driver_id", "=", driver.id).execute();
    });
    expect(await run()).toBe(0);
    expect(await pay(id, { reason })).toEqual([409, "bank_not_approved"]);
    await approve(companyOwner.id);
    expect(await pay(id, { reason })).toEqual([200, undefined]);
    expect(sent()).toBe(0);
  });
});

describe("the card job", () => {
  it("approved: sent once", async () => {
    await account();
    await approve();
    const id = await payout(5000);
    expect([await run(), await run(), sent(), await status(id)]).toEqual([1, 0, 1, "paid"]);
  });
  it("a plan stored before, new or refused by Stripe, is not sent while the bank is not approved, in either kind of zone; after it, once", async () => {
    await account();
    // v0.18.343 (driverBankDetails.approvedBank.stripeZone): a typed bank not approved yet keeps the card job waiting.
    await bankNotApproved(db(), driver.id, sim.clock.now);
    const [fresh, refused] = [await payout(5000), await payout(5000)];
    await plan(fresh);
    await plan(refused, { refusals: 1 });
    for (const mode of ["stripe", "typed", "stripe"] as const) {
      await zone(mode);
      expect([await run(), sent()]).toEqual([0, 0]);
    }
    await approve();
    await run();
    await sim.advance(3600);
    await run();
    expect([sent(), await status(fresh), await status(refused)]).toEqual([2, "paid", "paid"]);
  });
  it("a held share follows the bank as it is when it is released", async () => {
    await account();
    await approve();
    const id = await payout(2000, { status: "paid", paid_at: sim.clock.now, paid_by: "stripe_connect" });
    const tripId = await insertTrip(db(), rider.id, { status: "completed", driverId: driver.id });
    await db().insertInto("card_transfer_items").values({ payout_id: id, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 700, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    await refuse();
    expect([await releaseHeldShares(db(), fake.card, sim.clock.now), sent()]).toEqual([0, 0]);
    await approve();
    expect([await releaseHeldShares(db(), fake.card, sim.clock.now), sent()]).toEqual([1, 1]);
  });
  it.each(["a new payout", "a plan stored before", "a held share"])("a refusal at the same moment as the job, %s: the job waits for the decision and sends nothing", async (what) => {
    await account();
    await approve();
    const held = what === "a held share";
    const id = await payout(5000, held ? { status: "paid", paid_at: sim.clock.now, paid_by: "stripe_connect" } : {});
    if (what === "a plan stored before") await plan(id);
    if (held) {
      const tripId = await insertTrip(db(), rider.id, { status: "completed", driverId: driver.id });
      await db().insertInto("card_transfer_items").values({ payout_id: id, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 700, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    }
    let answered = false;
    let running: Promise<number> | undefined;
    await db().transaction().execute(async (trx) => {
      await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driver.id).forUpdate().execute();
      running = (held ? releaseHeldShares(db(), fake.card, sim.clock.now) : run()).finally(() => (answered = true));
      await new Promise((done) => setTimeout(done, 400));
      expect(answered).toBe(false);
      await trx.updateTable("driver_bank_reviews").set({ decision: "rejected" }).where("driver_id", "=", driver.id).execute();
    });
    expect([await running, sent(), await status(id)]).toEqual([0, 0, held ? "paid" : "pending"]);
  });
  it("a transfer being sent when the bank is refused is recorded once; the next payout waits", async () => {
    await account();
    await approve();
    const [first, second] = [await payout(5000), await payout(6000)];
    const real = fake.card.transfer.bind(fake.card);
    fake.card.transfer = async (input) => {
      const out = await real(input);
      await db().transaction().execute(async (trx) => {
        await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driver.id).forUpdate().execute();
        await trx.updateTable("driver_bank_reviews").set({ decision: "rejected" }).where("driver_id", "=", driver.id).execute();
      });
      return out;
    };
    try {
      expect(await run()).toBe(1);
    } finally {
      fake.card.transfer = real;
    }
    expect([sent(), await status(first), await status(second)]).toEqual([1, "paid", "pending"]);
    expect(await db().selectFrom("card_transfers").select("payout_id").where("payout_id", "in", [first, second]).execute()).toEqual([{ payout_id: first }]);
  });
});

describe("weeks that waited", () => {
  it("refused, then approved: every week is still there and is paid once, by hand and by the card job", async () => {
    const byHand = [await payout(1000), await payout(2000), await payout(3000)];
    for (const id of byHand) expect(await pay(id)).toEqual([409, "bank_not_approved"]);
    await approve();
    await refuse();
    for (const id of byHand) expect(await pay(id)).toEqual([409, "bank_not_approved"]);
    await approve();
    for (const id of byHand) expect(await pay(id)).toEqual([200, undefined]);
    for (const id of byHand) expect(await pay(id)).toEqual([409, "already_paid"]);
    await refuse();
    await account();
    const byCard = [await payout(4000), await payout(5000), await payout(6000)];
    expect([await run(), sent()]).toEqual([0, 0]);
    await approve();
    expect([await run(), await run(), sent()]).toEqual([3, 0, 3]);
    expect(await Promise.all(byCard.map(status))).toEqual(["paid", "paid", "paid"]);
  });
});

describe("what is not stopped, because no money leaves", () => {
  it("a payout of 0 or less, Create payout, the approval of a run", async () => {
    expect(await pay(await payout(0))).toEqual([200, undefined]);
    // v0.18.343 (payoutSummary.markPaidBelowZero): below 0 Mark as paid is refused before any bank check; Driver paid Movera settles it.
    expect(await pay(await payout(-5000))).toEqual([409, "payout_below_zero"]);
    const from = new Date(sim.clock.now.getTime() - 24 * HOUR);
    await db().insertInto("earnings_entries").values({ entry_id: newId("ern", sim.clock.now.getTime() + ++n), driver_id: driver.id, kind: "adjustment", currency: "SEK", amount_minor: 4000, at: new Date(sim.clock.now.getTime() - HOUR) } as never).execute();
    const created = await owner.post("/admin/payouts", { driverId: driver.id, from: from.toISOString(), to: sim.clock.now.toISOString() });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const periodEnd = new Date(sim.clock.now.getTime() - 2 * HOUR);
    const waiting = await payout(8000, { source: "weekly", status: "pending_approval", period_end: periodEnd });
    const approved = await owner.post("/admin/payouts/runs/approve", { country: "SE", periodEnd: periodEnd.toISOString(), reason: "The week is checked", expectedCount: 1, expectedTotal: [{ amountMinor: 8000, currency: "SEK" }] });
    expect(approved.status, JSON.stringify(approved.body)).toBeLessThan(300);
    expect(await status(waiting)).toBe("pending");
    expect(await pay(waiting)).toEqual([409, "bank_not_approved"]);
  });
  it.each([["bonus", 4000], ["correction", -4000]] as const)("Add or take money (%s %s): saved for the next payout, a waiting payout stays as it is and nothing is sent", async (type, amountMinor) => {
    await account();
    // v0.18.343 (driverBankDetails.approvedBank.stripeZone): a typed bank not approved yet keeps the card job waiting.
    await bankNotApproved(db(), driver.id, sim.clock.now);
    const id = await payout(5000);
    const res = await owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type, amount: { amountMinor, currency: "SEK" }, reason: "Weekend" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ type, amount: { amountMinor, currency: "SEK" }, payoutId: null });
    const entries = await db().selectFrom("earnings_entries").select(["kind", "amount_minor", "payout_id"]).where("driver_id", "=", driver.id).execute();
    expect(entries.map((e) => [e.kind, Number(e.amount_minor), e.payout_id])).toEqual([["adjustment", amountMinor, null]]);
    expect(await run()).toBe(0);
    expect(await pay(id)).toEqual([409, "bank_not_approved"]);
    expect([sent(), await status(id)]).toEqual([0, "pending"]);
  });
  it("Driver paid Movera", async () => {
    await payout(-9000);
    const res = await owner.post(`/admin/drivers/${driver.id}/paid-movera`, { expectedOwed: { amountMinor: 9000, currency: "SEK" }, amount: { amountMinor: 9000, currency: "SEK" }, reason: "Paid by bank" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
