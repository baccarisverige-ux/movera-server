import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countDay } from "../../src/admin/kpis.js";
import { commissionOf } from "../../src/rules/commission.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * Key numbers: card money that never stayed with Movera. A lost bank dispute (Stripe takes the disputed amount back;
 * the driver's share comes back as an adjustment entry) and a written-off card debt are taken off moveraEarnings on the
 * trip's day and shown as cardLosses.
 */

let database: TestDatabase;
let driverId: string;
let riderId: string;
const now = new Date("2026-10-28T10:00:00Z");
const SE = { zone_id: "Z001", time_zone: "Europe/Stockholm", currency: "SEK" };
let n = 0;

async function paidTrip(endedAt: string, fare: number, earnings: number) {
  const id = await insertTrip(database.db, riderId, { status: "completed", driverId });
  const lines = [{ code: "base", amount: { amountMinor: fare, currency: "SEK" } }];
  await database.db.updateTable("trips").set({
    zone_id: SE.zone_id, currency: "SEK", fare_minor: fare, fare_lines: JSON.stringify(lines), driver_earnings_minor: earnings,
    pickup_pay_minor: 0, driver_bonus_minor: 0, commission_minor: commissionOf(fare, lines, earnings, 0, 0),
    ended_at: new Date(endedAt), payment_status: "captured",
  }).where("trip_id", "=", id).execute();
  await entry(id, "trip", earnings);
  return id;
}
const entry = (tripId: string, kind: "trip" | "adjustment", amount: number) =>
  database.db.insertInto("earnings_entries").values({ entry_id: `ern_cl_${++n}`, driver_id: driverId, trip_id: tripId, kind, currency: "SEK", amount_minor: amount, gross_minor: null, commission_minor: null, cash_minor: null, at: now }).execute();

beforeAll(async () => {
  database = await freshDatabase();
  riderId = await insertRider(database.db);
  driverId = await insertDriver(database.db);
});
afterAll(async () => database.drop());

describe("key numbers: card money lost after the ride", () => {
  it("a lost dispute: Movera keeps nothing of the ride, the day shows the loss", async () => {
    // Ride 300 kr, driver 240 kr, commission 60 kr.
    const id = await paidTrip("2026-10-26T09:00:00Z", 30_000, 24_000);
    const before = await countDay(database.db, SE, "2026-10-26");
    expect(before.moveraEarnings).toBe(6_000);
    await database.db.insertInto("card_disputes").values({ dispute_id: `dp_cl_${id}`, trip_id: id, payment_intent_id: `pi_${id}`, currency: "SEK", amount_minor: 30_000, reason: "fraudulent", status: "lost", evidence: JSON.stringify({}), created_at: now, closed_at: now } as never).execute();
    await entry(id, "adjustment", -24_000);
    const after = await countDay(database.db, SE, "2026-10-26");
    expect(after.moveraEarnings).toBe(0);
    expect((after as unknown as { cardLosses: number }).cardLosses).toBe(30_000);
  });

  it("a written-off card debt is taken off the day", async () => {
    // Ride 100 kr, driver 80 kr; 40 kr of it was never charged and is written off.
    const id = await paidTrip("2026-10-27T09:00:00Z", 10_000, 8_000);
    await database.db.insertInto("rider_card_debts").values({ debt_id: `cdb_cl_${id}`, rider_id: riderId, trip_id: id, currency: "SEK", amount_minor: 4_000, payment_method_id: null, retries: 0, next_retry_at: null, status: "written_off", created_at: now, paid_at: null } as never).execute();
    const day = await countDay(database.db, SE, "2026-10-27");
    expect(day.moveraEarnings).toBe(2_000 - 4_000);
    expect((day as unknown as { cardLosses: number }).cardLosses).toBe(4_000);
  });
});
