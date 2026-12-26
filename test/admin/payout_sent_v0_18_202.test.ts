import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Principal } from "../../src/auth/guard.js";
import { makePayouts, markPayoutPaid } from "../../src/admin/payouts.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * v0.18.202 step 4c (contract.json#driverNoticeGroups.payoutSent; Fable 2026-12-05): marking a payout paid writes one
 * payout_sent notice (group money, not important) in the same transaction; the push goes after commit.
 */
let database: TestDatabase;
const SUPER: Principal = { actor: "admin", subjectId: "adm_ps", sessionId: "s_ps", zones: ["*"], role: "super", perms: [] } as unknown as Principal;
const FROM = new Date("2026-11-02T00:00:00Z");
const TO = new Date("2026-11-09T00:00:00Z");
const PAID_AT = new Date("2026-11-20T09:00:00Z");
let n = 0;
const entry = (driverId: string, amount: number) => database.db.insertInto("earnings_entries").values({ entry_id: `ern_ps_${++n}`, driver_id: driverId, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: 0, at: new Date("2026-11-04T10:00:00Z") }).execute();
const payout = async (driverId: string, amount: number) => {
  await entry(driverId, amount);
  return (await database.db.transaction().execute((trx) => makePayouts(trx, { driverId, from: FROM, to: TO, source: "manual", by: null }, new Date("2026-11-19T00:00:00Z"))))[0]!;
};
const sent = (driverId: string) => database.db.selectFrom("notifications").selectAll().where("subject_id", "=", driverId).where("kind", "=", "payout_sent").execute();

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

describe("payout_sent", () => {
  it("one notice: money group, not important, payout id + amount, 3 languages, deep link; waiting for its push", async () => {
    const d = await insertDriver(database.db);
    await database.db.updateTable("drivers").set({ language: "en" }).where("driver_id", "=", d).execute();
    const p = await payout(d, 123450);
    await database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, p.payout_id, {}, PAID_AT));
    const rows = await sent(d);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ notice_group: "money", important: false, bell: true, pushed_at: null, title: "Payout sent", body: "1 234,50 kr has been paid out to you.", deep_link: `movera-driver://payouts/${p.payout_id}` });
    expect(rows[0]!.data).toMatchObject({ payoutId: p.payout_id, amount: { amountMinor: 123450, currency: "SEK" } });
    const texts = (rows[0]!.data as { texts: { title: Record<string, string> } }).texts;
    expect(Object.keys(texts.title).sort()).toEqual(["en", "fr", "sv"]);
  });
  it("marking it paid again writes nothing", async () => {
    const d = await insertDriver(database.db);
    const p = await payout(d, 5000);
    await database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, p.payout_id, {}, PAID_AT));
    await expect(database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, p.payout_id, {}, PAID_AT))).rejects.toThrow();
    expect(await sent(d)).toHaveLength(1);
  });
  it("several payouts marked paid: one notice each", async () => {
    const ds = [await insertDriver(database.db), await insertDriver(database.db), await insertDriver(database.db)];
    for (const d of ds) {
      const p = await payout(d, 1000);
      await database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, p.payout_id, {}, PAID_AT));
    }
    for (const d of ds) expect(await sent(d)).toHaveLength(1);
  });
  it("same transaction: a failure after the status change leaves no notice", async () => {
    const d = await insertDriver(database.db);
    const p = await payout(d, 2000);
    await expect(database.db.transaction().execute(async (trx) => { await markPayoutPaid(trx, SUPER, p.payout_id, {}, PAID_AT); throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await sent(d)).toHaveLength(0);
  });
  it("a payout of 0 or less (the driver owes Movera) writes no notice", async () => {
    const d = await insertDriver(database.db);
    const p = await payout(d, -3000);
    await database.db.transaction().execute((trx) => markPayoutPaid(trx, SUPER, p.payout_id, {}, PAID_AT)).catch(() => undefined);
    expect(await sent(d)).toHaveLength(0);
  });
});
