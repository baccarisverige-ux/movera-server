import { vi } from "vitest";
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "../../src/auth/guard.js";
import { listOwingDrivers } from "../../src/admin/driversOwing.js";
import { listPayouts, markPayoutPaid } from "../../src/admin/payouts.js";
import { moveraBalanceOf, owedByDriver } from "../../src/drivers/owes.js";
import { payoutDriverHandler } from "../../src/jobs/payouts.js";
import type { Timer } from "../../src/jobs/timers.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";

/**
 * Owner 2026-12-29 (fault 6 "Yes, add them"): what a driver owes = his payouts below 0 less his open payouts above 0.
 * Paying a payout above 0 by hand first settles what he owes (one transaction, entries written); the payout says how
 * much of it was settled against the debt.
 */
let database: TestDatabase;
const SUPER: Principal = { actor: "admin", subjectId: "adm_t", sessionId: "s_t", zones: ["*"], role: "super", perms: [] } as unknown as Principal;
let n = 0;
async function driver() {
  const id = await insertDriver(database.db);
  await database.db.updateTable("drivers").set({ zone_ids: ["TN-TC"], country: "TN" }).where("driver_id", "=", id).execute();
  return id;
}
const entry = (driverId: string, at: string, amount: number, cash = 0, kind: "trip" | "bonus" = "trip") =>
  database.db.insertInto("earnings_entries").values({ entry_id: `ern_net_${++n}`, driver_id: driverId, trip_id: null, kind, currency: "TND", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: kind === "trip" ? cash : null, at: new Date(at) }).execute();
const step = (driverId: string, at: string) =>
  database.db.transaction().execute((trx) => payoutDriverHandler(trx, { kind: "payout_driver", refId: driverId, payload: {}, attempts: 0, firedAt: new Date(at) } as unknown as Timer));
const owed = async (d: string) => (await owedByDriver(database.db, [d], "TND")).get(d) ?? 0;
const payouts = (d: string) => database.db.selectFrom("payouts").select(["payout_id", "amount_minor", "status"]).where("driver_id", "=", d).orderBy("period_start").execute();

/** Week 1 he owes 30 DT (cash 200, earned 170); week 2 Movera owes him 20 DT (a bonus). */
async function twoWeeks() {
  const d = await driver();
  await entry(d, "2026-10-27T10:00:00Z", 170_000, 200_000);
  await step(d, "2026-11-02T08:00:00Z");
  await entry(d, "2026-11-04T10:00:00Z", 20_000, 0, "bonus");
  await step(d, "2026-11-09T08:00:00Z");
  const rows = await payouts(d);
  expect(rows.map((r) => [Number(r.amount_minor), r.status])).toEqual([[-30_000, "pending"], [20_000, "pending"]]);
  return { d, minus: rows[0]!.payout_id, plus: rows[1]!.payout_id };
}

beforeAll(async () => { database = await freshDatabase(); });
afterAll(async () => database.drop());

describe("plus and minus payouts of one driver", () => {
  it("what he owes is the minus payout less the open plus payout, everywhere it is read", async () => {
    const { d } = await twoWeeks();
    expect(await owed(d)).toBe(10_000);
    expect(await moveraBalanceOf(database.db, d, "TND")).toEqual({ owedToMovera: { amountMinor: 10_000, currency: "TND" }, moveraOwesYou: { amountMinor: 0, currency: "TND" } });
    const list = await listOwingDrivers(database.db, SUPER, { limit: 200 });
    expect(list.items.find((i: { driverId: string }) => i.driverId === d)?.owed).toEqual({ amountMinor: 10_000, currency: "TND" });
  });

  it("paying the plus payout by hand settles the debt first: nothing is sent, 20 DT settled, 10 DT still owed", async () => {
    const { d, minus, plus } = await twoWeeks();
    await database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, plus, { note: "bank" }, new Date("2026-11-10T09:00:00Z")));
    const rows = await database.db.selectFrom("payouts").select(["payout_id", "status", "settled_debt_minor"] as never).where("driver_id", "=", d).orderBy("period_start").execute() as unknown as { payout_id: string; status: string; settled_debt_minor: string | null }[];
    expect(rows.find((r) => r.payout_id === plus)).toMatchObject({ status: "paid" });
    expect(Number(rows.find((r) => r.payout_id === plus)!.settled_debt_minor)).toBe(20_000);
    expect(rows.find((r) => r.payout_id === minus)).toMatchObject({ status: "pending" });
    expect(await owed(d)).toBe(10_000);
    const view = (await listPayouts(database.db, SUPER, { driverId: d, limit: 50 } as never)).items.find((p: { payoutId: string }) => p.payoutId === plus) as { settledAgainstDebt?: unknown };
    expect(view.settledAgainstDebt).toEqual({ amountMinor: 20_000, currency: "TND" });
  });

  it("a plus payout larger than the debt: the minus payout is paid, the rest is sent", async () => {
    const d = await driver();
    await entry(d, "2026-10-27T10:00:00Z", 170_000, 200_000);
    await step(d, "2026-11-02T08:00:00Z");
    await entry(d, "2026-11-04T10:00:00Z", 50_000, 0, "bonus");
    await step(d, "2026-11-09T08:00:00Z");
    const [minus, plus] = await payouts(d);
    await database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, plus!.payout_id, {}, new Date("2026-11-10T09:00:00Z")));
    const after = await payouts(d);
    expect(after.map((r) => r.status)).toEqual(["paid", "paid"]);
    expect(await owed(d)).toBe(0);
    const row = await database.db.selectFrom("payouts").select(["settled_debt_minor"] as never).where("payout_id", "=", plus!.payout_id).executeTakeFirstOrThrow() as unknown as { settled_debt_minor: string };
    expect(Number(row.settled_debt_minor)).toBe(30_000);
    void minus;
  });
});
