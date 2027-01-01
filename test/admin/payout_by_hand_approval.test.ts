import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";

/** A payout by hand that waits for a second admin: unchanged = approved and made, changed = rejected with payout_changed. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let finance: Admin;
let driver: Driver;
const db = () => sim.database.db;
const money = (amountMinor: number, currency = "SEK") => ({ amountMinor, currency });

let n = 0;
async function earn(amountMinor: number, currency: "SEK" | "EUR" = "SEK") {
  const row = await db().selectFrom("drivers").select("zone_ids").where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
  expect(row.zone_ids.length).toBeGreaterThan(0);
  await db().insertInto("earnings_entries").values({ entry_id: `ern_byhand_${n++}`, driver_id: driver.id, trip_id: null, kind: "adjustment", currency, amount_minor: amountMinor, gross_minor: null, commission_minor: null, cash_minor: null, at: new Date(sim.clock.now.getTime() - 3600_000) }).execute();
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

it("N3 a payout adjustment that waited keeps no preview: approved as asked, also when other money came in between", async () => {
  const asked = await owner.post(`/admin/drivers/${driver.id}/payout-adjustments`, { type: "bonus", amount: money(50_000), reason: "weekend", approvalAware: true });
  expect(asked.status).toBe(202);
  await earn(1_000);
  expect((await approve(asked.body["approvalId"]))["status"]).toBe("approved");
  expect((await db().selectFrom("payout_adjustments").select("amount_minor").execute()).map((a) => Number(a.amount_minor))).toEqual([50_000]);
});
