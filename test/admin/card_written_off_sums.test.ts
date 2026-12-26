import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UNDER_MINIMUM_BY } from "../../src/payments/cardDebtSmall.js";
import { WRITTEN_OFF_BY } from "../../src/payments/cardDebtWriteOff.js";
import { Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";

/**
 * v0.18.234 (contract.json#debtWallet.erasedRider.writtenOffSums): CardMoneyOverview.writtenOff = how many card debts
 * Movera wrote off and how much, one row per currency and reason, within the admin's zones, over ALL of them (not only
 * the newest 200 rows of debts). Left out when there is none. Fails before: the list was built nowhere.
 */
let sim: Sim;
let rider: Rider;
let finance: Admin;
let elsewhere: Admin;
let seq = 0;
const db = () => sim.database.db;

async function debt(amount: number, o: { by?: string | null; status?: "written_off" | "paid" | "open"; currency?: string; zone?: string } = {}) {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: o.zone ?? "Z001" }).where("trip_id", "=", tripId).execute();
  await db().insertInto("rider_card_debts").values({
    debt_id: `cdb_w_${++seq}`, rider_id: rider.id, trip_id: tripId, currency: o.currency ?? "SEK", amount_minor: amount, payment_method_id: null, retries: 0, next_retry_at: null,
    status: o.status ?? "written_off", created_at: new Date(sim.clock.now.getTime() - 1_000 * seq), paid_at: null, paid_by: null, written_off_at: o.by === null ? null : sim.clock.now, written_off_by: o.by === undefined ? WRITTEN_OFF_BY : o.by,
  }).execute();
}
const overview = async (who: Admin = finance) => {
  const res = await who.get("/admin/payments/card");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Json;
};
const row = (currency: string, reason: string, count: number, amountMinor: number) => ({ currency, reason, count, amount: { amountMinor, currency } });

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  finance = await sim.admin("finance");
  elsewhere = await sim.admin("finance", ["Z002"]);
});
afterAll(async () => {
  await sim.stop();
});
beforeEach(async () => {
  await db().deleteFrom("rider_card_debts").execute();
});

describe("GET /admin/payments/card: writtenOff", () => {
  it("one row per currency and reason, with the count and the sum", async () => {
    await debt(4_200);
    await debt(800);
    await debt(20, { by: UNDER_MINIMUM_BY });
    await debt(35, { by: UNDER_MINIMUM_BY, currency: "EUR" });
    expect((await overview())["writtenOff"]).toEqual([row("EUR", "under_minimum", 1, 35), row("SEK", "erased_rider", 2, 5_000), row("SEK", "under_minimum", 1, 20)]);
  });

  it("counts all of them, also beyond the newest 200 debts", async () => {
    for (let i = 0; i < 203; i++) await debt(10, { by: UNDER_MINIMUM_BY });
    const o = await overview();
    expect((o["debts"] as Json[]).length).toBe(200);
    expect(o["writtenOff"]).toEqual([row("SEK", "under_minimum", 203, 2_030)]);
  });

  it("only the debts of the admin's own zones", async () => {
    await debt(4_200);
    await debt(20, { by: UNDER_MINIMUM_BY, zone: "Z002" });
    expect((await overview(elsewhere))["writtenOff"]).toEqual([row("SEK", "under_minimum", 1, 20)]);
    const owner = await sim.owner();
    expect((await overview(owner))["writtenOff"]).toEqual([row("SEK", "erased_rider", 1, 4_200), row("SEK", "under_minimum", 1, 20)]);
  });

  it("a debt written off and paid later is not counted: Movera got that money", async () => {
    await debt(4_200);
    await debt(900, { status: "paid" });
    expect((await overview())["writtenOff"]).toEqual([row("SEK", "erased_rider", 1, 4_200)]);
  });

  it("left out when there is none", async () => {
    await debt(700, { status: "open", by: null });
    expect(await overview()).not.toHaveProperty("writtenOff");
    await debt(700, { zone: "Z001" });
    expect(await overview(elsewhere)).not.toHaveProperty("writtenOff");
  });
});
