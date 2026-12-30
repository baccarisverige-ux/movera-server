import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "../../src/auth/guard.js";
import { markPayoutPaid } from "../../src/admin/payouts.js";
import { owedByDriver } from "../../src/drivers/owes.js";
import { payoutDriverHandler } from "../../src/jobs/payouts.js";
import type { Timer } from "../../src/jobs/timers.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";

/**
 * contract.json#payoutSummary.markPaidBelowZero (v0.18.343): Mark as paid is for money Movera sends. A payout below 0
 * (the driver owes Movera) is refused with 409 conflict, reason payout_below_zero, and nothing changes; "Driver paid
 * Movera" (POST /admin/drivers/{driverId}/paid-movera) is the one door that settles it, with the amount and a reason.
 */
let database: TestDatabase;
const SUPER: Principal = { actor: "admin", subjectId: "adm_t", sessionId: "s_t", zones: ["*"], role: "super", perms: [] } as unknown as Principal;
let n = 0;
async function driver() {
  const id = await insertDriver(database.db);
  await database.db.updateTable("drivers").set({ zone_ids: ["Z001"], country: "SE" }).where("driver_id", "=", id).execute();
  return id;
}
const entry = (driverId: string, at: Date, amount: number, cash = 0) =>
  database.db.insertInto("earnings_entries").values({ entry_id: `ern_bz_${++n}`, driver_id: driverId, trip_id: null, kind: "trip", currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: cash, at }).execute();
const step = (driverId: string, at: Date) =>
  database.db.transaction().execute((trx) => payoutDriverHandler(trx, { kind: "payout_driver", refId: driverId, payload: {}, attempts: 0, firedAt: at } as unknown as Timer));
const owed = async (driverId: string) => (await owedByDriver(database.db, [driverId], "SEK")).get(driverId) ?? 0;

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

describe("Mark as paid on a payout below 0", () => {
  it("is refused (payout_below_zero); what the driver owes stays", async () => {
    const d = await driver();
    // He earned 170 kr and holds 200 kr cash: he owes Movera 30 kr.
    await entry(d, new Date("2026-10-27T10:00:00Z"), 17_000, 20_000);
    await step(d, new Date("2026-11-02T08:00:00Z"));
    const [p] = await database.db.selectFrom("payouts").select(["payout_id", "amount_minor"]).where("driver_id", "=", d).execute();
    expect(Number(p!.amount_minor)).toBe(-3_000);
    expect(await owed(d)).toBe(3_000);
    await expect(database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, p!.payout_id, {}, new Date("2026-11-03T09:00:00Z")))).rejects.toMatchObject({ options: { reason: "payout_below_zero" } });
    await expect(database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, p!.payout_id, { reason: "paid", note: "x" }, new Date("2026-11-03T09:00:00Z")))).rejects.toMatchObject({ options: { reason: "payout_below_zero" } });
    const after = await database.db.selectFrom("payouts").select("status").where("payout_id", "=", p!.payout_id).executeTakeFirstOrThrow();
    expect(after.status).toBe("pending");
    expect(await owed(d)).toBe(3_000);
  });

  it("a payout of 0 is still closed as before", async () => {
    const d = await driver();
    await entry(d, new Date("2026-10-27T10:00:00Z"), 20_000, 20_000);
    await step(d, new Date("2026-11-02T08:00:00Z"));
    const [p] = await database.db.selectFrom("payouts").select(["payout_id", "amount_minor"]).where("driver_id", "=", d).execute();
    expect(Number(p!.amount_minor)).toBe(0);
    await database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, p!.payout_id, {}, new Date("2026-11-03T09:00:00Z")));
    const after = await database.db.selectFrom("payouts").select("status").where("payout_id", "=", p!.payout_id).executeTakeFirstOrThrow();
    expect(after.status).toBe("paid");
  });
});
