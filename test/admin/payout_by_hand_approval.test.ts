import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { fakeOsrm, PLACES, Sim, until, type Admin, type Driver, type Json } from "../e2e/harness.js";
import { recordPaidToMovera } from "../../src/admin/driversOwing.js";
import { createPayout } from "../../src/admin/payouts.js";
import type { Trx } from "../../src/db/db.js";

/** A payout by hand that waits for a second admin: unchanged = approved and made, changed = rejected with payout_changed. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let finance: Admin;
let driver: Driver;
const db = () => sim.database.db;
const money = (amountMinor: number, currency = "SEK") => ({ amountMinor, currency });

let n = 0;
async function earn(amountMinor: number, currency: "SEK" | "EUR" = "SEK", on: Pick<Trx, "selectFrom" | "insertInto"> = db()) {
  const row = await on.selectFrom("drivers").select("zone_ids").where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
  expect(row.zone_ids.length).toBeGreaterThan(0);
  await on.insertInto("earnings_entries").values({ entry_id: `ern_byhand_${n++}`, driver_id: driver.id, trip_id: null, kind: "adjustment", currency, amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, at: new Date(sim.clock.now.getTime() - 3600_000) }).execute();
}
async function ask(): Promise<string> {
  const asked = await owner.post("/admin/payouts", { driverId: driver.id, from: new Date(sim.clock.now.getTime() - 86_400_000).toISOString(), to: sim.clock.now.toISOString(), note: "by hand", approvalAware: true });
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return asked.body["approvalId"];
}
const approve = async (id: string) => (await finance.post(`/admin/approvals/${id}/approve`, {})).body;
const payouts = async () => (await db().selectFrom("payouts").selectAll().where("driver_id", "=", driver.id).orderBy("currency").orderBy("amount_minor").execute()).map((p) => ({ ...money(Number(p.amount_minor), p.currency), status: p.status, by: p.created_by, note: p.note }));
const open = async () => (await db().selectFrom("earnings_entries").select("entry_id").where("driver_id", "=", driver.id).where("payout_id", "is", null).execute()).length;
const adminId = async (a: Admin): Promise<string> => (await a.get("/admin/auth/me")).body["adminId"];
const storedPreview = async (id: string) => (await db().selectFrom("approvals").select("payload").where("approval_id", "=", id).executeTakeFirstOrThrow()).payload as Json;

/** The second admin approves while another change of this driver's money is under way; `write` is that change, done before his approval can go on. */
const approveDuring = (id: string, write: (trx: Trx) => Promise<unknown>) => during(() => approve(id), write);
async function during<T>(go: () => Promise<T>, write: (trx: Trx) => Promise<unknown>): Promise<T> {
  let decision: Promise<T> | undefined;
  await db().transaction().execute(async (trx) => {
    await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driver.id).forUpdate().execute();
    decision = go();
    expect(await until(async () => (await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(trx)).rows[0]!.n > 0)).toBe(true);
    await write(trx);
  });
  return decision!;
}
const entries = async () => (await db().selectFrom("earnings_entries").select(["amount_minor", "payout_id"]).where("driver_id", "=", driver.id).orderBy("amount_minor").execute()).map((e) => [Number(e.amount_minor), e.payout_id !== null]);
const splitAudits = async () => (await db().selectFrom("admin_audit").select("action").where("target_id", "=", driver.id).where("action", "=", "driver.paid_movera_split").execute()).length;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  finance = await sim.admin("finance");
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => { await sim.stop(); await osrm.close(); });
beforeEach(async () => {
  await db().deleteFrom("approvals").execute();
  await db().deleteFrom("payout_adjustments").execute();
  await db().deleteFrom("earnings_entries").execute();
  await db().deleteFrom("payouts").execute();
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: 100, EUR: 100 }), updated_at: sim.clock.now }).execute();
});

describe("a payout by hand that waited for a second admin", () => {
  it("N1 unchanged: approved, and the payout has the asked amount", async () => {
    await earn(50_000);
    await earn(7_000);
    const id = await ask();
    expect((await storedPreview(id))["preview"]).toEqual([money(57_000)]);
    expect(await payouts()).toEqual([]); // nothing is made while it waits
    const done = await approve(id);
    expect([done["status"], done["decisionNote"] ?? null]).toEqual(["approved", null]);
    expect(await payouts()).toEqual([{ ...money(57_000), status: "pending", by: await adminId(owner), note: "by hand" }]);
    expect(await open()).toBe(0);
  });
  it("N1 approved twice: one payout", async () => {
    await earn(50_000);
    const id = await ask();
    await approve(id);
    expect((await finance.post(`/admin/approvals/${id}/approve`, {})).status).toBe(409);
    expect((await payouts()).length).toBe(1);
  });
  for (const [what, change] of [
    ["new earnings in the period", () => earn(1)],
    ["earnings taken by another payout", () => db().deleteFrom("earnings_entries").where("entry_id", "=", `ern_byhand_${n - 1}`).execute()],
    ["another currency added", () => earn(100, "EUR")],
  ] as const) {
    it(`N2 ${what}: rejected with payout_changed, nothing made`, async () => {
      await earn(50_000);
      await earn(2_000);
      const id = await ask();
      await change();
      const left = await open();
      const done = await approve(id);
      expect(done["status"]).toBe("rejected");
      expect(String(done["decisionNote"])).toMatch(/^payout_changed/);
      expect(await payouts()).toEqual([]);
      expect(await open()).toBe(left);
    });
  }
  it("N2 the same total moved between two currencies is a change", async () => {
    await earn(50_000);
    await earn(20_000, "EUR");
    const id = await ask();
    await db().updateTable("earnings_entries").set({ amount_minor: 20_000 }).where("currency", "=", "SEK").execute();
    await db().updateTable("earnings_entries").set({ amount_minor: 50_000 }).where("currency", "=", "EUR").execute();
    expect((await approve(id))["status"]).toBe("rejected");
    expect(await payouts()).toEqual([]);
  });
  it("N4 two currencies: one payout each, with the asked amounts", async () => {
    await earn(50_000);
    await earn(20_000, "EUR");
    expect((await approve(await ask()))["status"]).toBe("approved");
    expect((await payouts()).map(({ amountMinor, currency }) => ({ amountMinor, currency }))).toEqual([money(20_000, "EUR"), money(50_000)]);
  });
  it("N4 the same amounts kept in another order are the same payout; a missing or doubled one is not", async () => {
    for (const [stored, status] of [
      [[money(50_000), money(20_000, "EUR")], "approved"],
      [[money(50_000)], "rejected"],
      [[money(50_000), money(50_000), money(20_000, "EUR")], "rejected"],
    ] as const) {
      await db().deleteFrom("earnings_entries").execute();
      await db().deleteFrom("payouts").execute();
      await earn(50_000);
      await earn(20_000, "EUR");
      const id = await ask();
      await db().updateTable("approvals").set({ payload: JSON.stringify({ ...(await storedPreview(id)), preview: stored }) as never }).where("approval_id", "=", id).execute();
      expect((await approve(id))["status"]).toBe(status);
      expect((await payouts()).length).toBe(status === "approved" ? 2 : 0);
    }
  });
});

describe("the payout that is made is the payout that was approved, also when his money changes at that moment", () => {
  const refused = async (done: Json) => {
    expect(done["status"]).toBe("rejected");
    expect(String(done["decisionNote"])).toMatch(/^payout_changed/);
  };
  it("nothing changes: approved with the asked amount", async () => {
    await earn(50_000);
    const id = await ask();
    expect((await approveDuring(id, async () => undefined))["status"]).toBe("approved");
    expect((await payouts()).map((p) => p.amountMinor)).toEqual([50_000]);
  });
  it("new earnings in the period: rejected, nothing made", async () => {
    await earn(50_000);
    const id = await ask();
    await refused(await approveDuring(id, (trx) => earn(777, "SEK", trx)));
    expect(await payouts()).toEqual([]);
    expect(await entries()).toEqual([[777, false], [50_000, false]]);
  });
  it("another payout takes a part: rejected, only the other payout is made", async () => {
    await earn(50_000);
    const part = (await db().selectFrom("earnings_entries").select("at").executeTakeFirstOrThrow()).at;
    await db().updateTable("earnings_entries").set({ at: new Date(part.getTime() - 1_800_000) }).execute();
    await earn(2_000);
    const id = await ask();
    await refused(await approveDuring(id, (trx) => createPayout(trx, { subjectId: "adm_other", role: "super", zones: ["*"] } as never, { driverId: driver.id, from: part.toISOString(), to: new Date(part.getTime() + 1).toISOString() }, sim.clock.now)));
    expect((await payouts()).map((p) => p.amountMinor)).toEqual([2_000]);
    expect(await entries()).toEqual([[2_000, true], [50_000, false]]);
  });
  it("another payout takes everything: rejected, only the other payout is made", async () => {
    await earn(50_000);
    const id = await ask();
    await refused(await approveDuring(id, (trx) => createPayout(trx, { subjectId: "adm_other", role: "super", zones: ["*"] } as never, { driverId: driver.id, from: new Date(sim.clock.now.getTime() - 86_400_000).toISOString(), to: sim.clock.now.toISOString() }, sim.clock.now)));
    expect((await payouts()).map((p) => p.amountMinor)).toEqual([50_000]);
  });
  it("the driver pays Movera: a payout below zero is rejected, his payment stays whole", async () => {
    await earn(-50_000);
    const id = await ask();
    const splits = await splitAudits();
    await refused(await approveDuring(id, (trx) => recordPaidToMovera(trx, { adminId: null, driverId: driver.id, zone: null, currency: "SEK", amountMinor: 60_000, owedBefore: 60_000, reason: "Paid by bank", action: "driver.paid_movera" }, sim.clock.now)));
    expect(await payouts()).toEqual([]);
    expect(await entries()).toEqual([[-50_000, false], [60_000, false]]);
    expect(await splitAudits()).toBe(splits);
  });
});

it("under the maximum no second admin is asked: the payout is made and shown as it is then", async () => {
  await db().updateTable("admin_approval_settings").set({ max_minor: JSON.stringify({ SEK: 10_000_000, EUR: 100 }) }).execute();
  await earn(50_000);
  const res = await during(() => owner.post("/admin/payouts", { driverId: driver.id, from: new Date(sim.clock.now.getTime() - 86_400_000).toISOString(), to: sim.clock.now.toISOString(), approvalAware: true }), (trx) => earn(777, "SEK", trx));
  expect([res.status, res.body["amount"]], JSON.stringify(res.body)).toEqual([201, money(50_777)]);
  expect((await payouts()).map((p) => p.amountMinor)).toEqual([50_777]);
});

it("a stored request without a usable preview is rejected, never left waiting", async () => {
  for (const preview of [undefined, null, "50000", {}, [null], [{}]]) {
    await db().deleteFrom("earnings_entries").execute();
    await earn(50_000);
    const id = await ask();
    await db().updateTable("approvals").set({ payload: JSON.stringify({ ...(await storedPreview(id)), preview }) as never }).where("approval_id", "=", id).execute();
    const res = await finance.post(`/admin/approvals/${id}/approve`, {});
    expect([res.status, res.body["status"]], JSON.stringify(preview)).toEqual([200, "rejected"]);
    expect(String(res.body["decisionNote"])).toMatch(/^payout_changed/);
    expect(await payouts()).toEqual([]);
  }
});

it("N3 a payout adjustment that waited keeps no preview: approved as asked, also when other money came in between", async () => {
  const asked = await owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "bonus", amount: money(50_000), reason: "weekend", approvalAware: true });
  expect(asked.status).toBe(202);
  await earn(1_000);
  expect((await approve(asked.body["approvalId"]))["status"]).toBe("approved");
  expect((await db().selectFrom("payout_adjustments").select("amount_minor").execute()).map((a) => Number(a.amount_minor))).toEqual([50_000]);
});
