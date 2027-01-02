import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makePayouts } from "../../src/admin/payouts.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";

/** A payout by hand that waits for a second admin shows every amount his approval makes (one payout per currency). */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin; // asks
let finance: Admin; // the second admin
let driver: Driver;
const db = () => sim.database.db;
type Money = { amountMinor: number; currency: string };
const money = (amountMinor: number, currency = "SEK"): Money => ({ amountMinor, currency });
const sorted = (list: Money[]) => [...list].sort((a, b) => a.currency.localeCompare(b.currency) || a.amountMinor - b.amountMinor);

let n = 0;
async function earn(amountMinor: number, currency = "SEK", at = new Date(sim.clock.now.getTime() - 3_600_000)) {
  await db().insertInto("earnings_entries").values({ entry_id: `ern_shown_${n++}`, driver_id: driver.id, trip_id: null, kind: "adjustment", currency, amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, at } as never).execute();
}
async function ask(): Promise<string> {
  const asked = await owner.post("/admin/payouts", { driverId: driver.id, from: new Date(sim.clock.now.getTime() - 86_400_000).toISOString(), to: sim.clock.now.toISOString(), approvalAware: true });
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return asked.body["approvalId"];
}
const row = async (a: Admin, id: string): Promise<Json> => {
  const item = ((await a.get("/admin/approvals?limit=100")).body["items"] as Json[]).find((i) => i["approvalId"] === id);
  expect(item).toBeDefined();
  return item!;
};
const made = async () => sorted((await db().selectFrom("payouts").select(["amount_minor", "currency"]).where("driver_id", "=", driver.id).execute()).map((p) => money(Number(p.amount_minor), p.currency)));
const keepPreview = async (id: string, preview: unknown) => {
  const payload = (await db().selectFrom("approvals").select("payload").where("approval_id", "=", id).executeTakeFirstOrThrow()).payload as Json;
  const { preview: _old, ...rest } = payload;
  void _old;
  await db().updateTable("approvals").set({ payload: JSON.stringify(preview === undefined ? rest : { ...rest, preview }) as never }).where("approval_id", "=", id).execute();
};

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  finance = await sim.admin("finance");
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => { await sim.stop(); await osrm.close(); });
beforeEach(async () => {
  for (const t of ["approvals", "payout_adjustments", "earnings_entries", "payouts", "admin_approval_settings"] as const) await db().deleteFrom(t).execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: 200_000, EUR: 100, TND: 600_000 }), updated_at: sim.clock.now }).execute();
});

describe("more than one payout: every amount is shown, to the second admin and to who asked", () => {
  for (const [what, amounts] of [
    ["two currencies, one of them within its maximum", [money(200, "EUR"), money(45_000)]],
    ["three currencies", [money(200, "EUR"), money(45_000), money(7_000, "TND")]],
    ["an amount below zero", [money(200, "EUR"), money(-3_000)]],
  ] as const) {
    it(`${what}: shown, and exactly those are made`, async () => {
      for (const a of amounts) await earn(a.amountMinor, a.currency);
      const id = await ask();
      for (const admin of [finance, owner]) {
        const item = await row(admin, id);
        expect(item["run"]?.["count"]).toBe(amounts.length);
        expect(sorted(item["run"]["total"])).toEqual(sorted([...amounts]));
        expect(item["amount"]).toEqual(money(200, "EUR")); // as before: the one most over its maximum
      }
      expect(await made()).toEqual([]);
      const done = await finance.post(`/admin/approvals/${id}/approve`, {});
      expect([done.status, done.body["status"]]).toEqual([200, "approved"]);
      expect(sorted(done.body["run"]["total"])).toEqual(await made());
      expect(await made()).toEqual(sorted([...amounts]));
      expect(sorted((await row(owner, id))["run"]["total"])).toEqual(await made()); // also when it is decided
    });
  }
  it("rejected by the second admin: still shown, nothing made", async () => {
    await earn(200, "EUR");
    await earn(45_000);
    const id = await ask();
    const done = await finance.post(`/admin/approvals/${id}/reject`, { note: "no" });
    expect(done.body["status"]).toBe("rejected");
    expect(done.body["run"]).toMatchObject({ count: 2 });
    expect(await made()).toEqual([]);
  });
});

describe("as before", () => {
  it("one currency: one amount, no list", async () => {
    await earn(150_000);
    await earn(100_000);
    const item = await row(finance, await ask());
    expect(item["amount"]).toEqual(money(250_000));
    expect(item).not.toHaveProperty("run");
  });
  it("an old request without a usable preview: no list and no error", async () => {
    await earn(200, "EUR");
    await earn(45_000);
    const id = await ask();
    for (const preview of [undefined, null, "x", {}, [], [money(200, "EUR")], [money(200, "EUR"), null], [money(200, "EUR"), { amountMinor: "45000", currency: "SEK" }]]) {
      await keepPreview(id, preview);
      for (const admin of [finance, owner]) {
        const item = await row(admin, id);
        expect(item["amount"]).toEqual(money(200, "EUR"));
        expect(item).not.toHaveProperty("run");
      }
    }
  });
  it("the weekly run keeps its own count and totals", async () => {
    const end = new Date(sim.clock.now.getTime() - 1000);
    await earn(250_000, "SEK", new Date(end.getTime() - 3_600_000));
    await db().transaction().execute((trx) => makePayouts(trx, { driverId: driver.id, from: new Date(end.getTime() - 7 * 86_400_000), to: end, source: "weekly", by: null, waitForApproval: true }, sim.clock.now));
    const asked = await owner.post("/admin/payouts/runs/approve", { country: "SE", periodEnd: end.toISOString(), reason: "weekly", expectedCount: 1, expectedTotal: [money(250_000)], approvalAware: true });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    expect((await row(finance, asked.body["approvalId"]))["run"]).toEqual({ count: 1, total: [money(250_000)] });
  });
  it("another request of this driver keeps no list", async () => {
    const asked = await owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "correction", amount: money(250_000), reason: "a correction", approvalAware: true });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    await keepPreview(asked.body["approvalId"], [money(200, "EUR"), money(45_000)]);
    expect(await row(finance, asked.body["approvalId"])).not.toHaveProperty("run");
  });
});
