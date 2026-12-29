import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { payoutDriverHandler } from "../../src/jobs/payouts.js";
import type { Timer } from "../../src/jobs/timers.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";

/**
 * contract.json#payouts.schedule.rhythmChange (v0.18.343): when the country's payout rhythm changes (weekly -> every 2
 * weeks), the first new period starts where the last made payout ended, so no ride falls between two periods.
 */
let database: TestDatabase;
let n = 0;
async function driver() {
  const id = await insertDriver(database.db);
  await database.db.updateTable("drivers").set({ zone_ids: ["Z001"], country: "SE" }).where("driver_id", "=", id).execute();
  return id;
}
const entry = (driverId: string, at: Date, amount: number) =>
  database.db.insertInto("earnings_entries").values({ entry_id: `ern_rc_${++n}`, driver_id: driverId, trip_id: null, kind: "trip", currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: 0, at }).execute();
const step = (driverId: string, at: Date) =>
  database.db.transaction().execute((trx) => payoutDriverHandler(trx, { kind: "payout_driver", refId: driverId, payload: {}, attempts: 0, firedAt: at } as unknown as Timer));
const schedule = (frequency: string) =>
  database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 1, document: JSON.stringify({ country: "SE", payoutSchedule: { frequency, day: "monday", time: "08:00" } }), published_by: "adm_t", published_at: new Date("2026-11-02T09:00:00Z") } as never)
    .onConflict((oc) => oc.columns(["doc", "zone_id"] as never).doUpdateSet({ document: JSON.stringify({ country: "SE", payoutSchedule: { frequency, day: "monday", time: "08:00" } }) } as never)).execute();

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

describe("payout rhythm change", () => {
  it("weekly -> every 2 weeks: the ride of the week after the switch is in the first 2-week payout", async () => {
    await schedule("weekly");
    const d = await driver();
    await entry(d, new Date("2026-10-27T10:00:00Z"), 10_000);
    await step(d, new Date("2026-11-02T08:00:00Z"));
    expect((await database.db.selectFrom("payouts").select("payout_id").where("driver_id", "=", d).execute()).length).toBe(1);
    await schedule("every_2_weeks");
    await entry(d, new Date("2026-11-04T10:00:00Z"), 10_000);
    // The 2-week period that holds 4 Nov ends on 9 Nov.
    await step(d, new Date("2026-11-09T08:00:00Z"));
    const unpaid = await database.db.selectFrom("earnings_entries").select("entry_id").where("driver_id", "=", d).where("payout_id", "is", null).execute();
    expect(unpaid).toEqual([]);
    const rows = await database.db.selectFrom("payouts").select(["period_start", "period_end", "amount_minor"]).where("driver_id", "=", d).orderBy("period_start").execute();
    expect(rows.map((r) => [new Date(r.period_start).toISOString(), new Date(r.period_end).toISOString(), Number(r.amount_minor)])).toEqual([
      ["2026-10-26T07:00:00.000Z", "2026-11-02T07:00:00.000Z", 10_000],
      ["2026-11-02T07:00:00.000Z", "2026-11-09T07:00:00.000Z", 10_000],
    ]);
  });

  it("every 2 weeks -> weekly: nothing is paid twice and nothing is left out", async () => {
    await schedule("every_2_weeks");
    const d = await driver();
    await entry(d, new Date("2026-11-04T10:00:00Z"), 10_000);
    await step(d, new Date("2026-11-09T08:00:00Z"));
    await schedule("weekly");
    await entry(d, new Date("2026-11-11T10:00:00Z"), 5_000);
    await step(d, new Date("2026-11-16T08:00:00Z"));
    const unpaid = await database.db.selectFrom("earnings_entries").select("entry_id").where("driver_id", "=", d).where("payout_id", "is", null).execute();
    expect(unpaid).toEqual([]);
    const total = (await database.db.selectFrom("payouts").select("amount_minor").where("driver_id", "=", d).execute()).reduce((s, r) => s + Number(r.amount_minor), 0);
    expect(total).toBe(15_000);
  });
});
