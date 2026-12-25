import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TripRow } from "../../src/db/tripLog.js";
import { markNoShow } from "../../src/trips/ride/cancel.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * contract.json#arrivedWaiting.reverseNoShow: takeBackDriverShare takes back the driver's share of the fee, so exactly
 * what he was paid for the no-show (his fee_share entry): never the ride's quoted pay, and nothing when he was paid nothing.
 */
let database: TestDatabase;
let app: FastifyInstance;
let admin: Record<string, string>;
const now = new Date("2026-11-14T10:00:00Z");
beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, { now });
  admin = (await adminSession(app, database.db, "super", { now })).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
const row = (id: string) => database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow() as Promise<TripRow>;
const paid = async (id: string) => (await database.db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", id).execute()).reduce((s, e) => s + Number(e.amount_minor), 0);

async function quoted(status: "arrived" | "driver_to_pickup") {
  const driverId = await insertDriver(database.db);
  const riderId = await insertRider(database.db);
  const id = await insertTrip(database.db, riderId, { status, driverId, kind: "live" });
  await database.db.updateTable("trips").set({
    zone_id: "Z001", category_id: "economy", currency: "SEK", payment_method: "cash", fare_minor: 25_000, booked_fare_minor: 25_000, fare_lines: JSON.stringify([{ code: "base", amount: { amountMinor: 25_000, currency: "SEK" } }]),
    driver_earnings_minor: 20_000, pickup_pay_minor: 1_500, driver_bonus_minor: 2_000, commission_minor: 1_500, accepted_at: new Date(now.getTime() - 20 * 60_000),
  }).where("trip_id", "=", id).execute();
  return { id, riderId };
}

const audited = async (id: string) => (await database.db.selectFrom("admin_audit").select("detail").where("target_id", "=", id).where("action", "=", "trip.reverse_no_show").executeTakeFirstOrThrow()).detail as Record<string, unknown>;
async function noShow(id: string, waive: boolean) {
  await database.db.transaction().execute(async (trx) => markNoShow(trx, (await trx.selectFrom("trips").selectAll().where("trip_id", "=", id).forUpdate().executeTakeFirstOrThrow()) as TripRow, "admin", waive, now));
}
const reverse = async (id: string, takeBackDriverShare: boolean) => call(app, "POST", `/admin/trips/${id}/reverse-no-show`, admin, { expectedVersion: (await row(id)).version, reason: "wrong no-show, test", takeBackDriverShare });

describe("a reversed no-show takes back only what the driver was paid for it", () => {
  it("paid nothing: nothing is taken, the audit and the trip say so, and the trip keeps no pay", async () => {
    const { id } = await quoted("arrived");
    await noShow(id, true);
    expect(await paid(id), "setup: paid nothing").toBe(0);
    // An older row that still holds the ride's quoted pay.
    await database.db.updateTable("trips").set({ driver_earnings_minor: 20_000, pickup_pay_minor: 1_500, driver_bonus_minor: 2_000, commission_minor: 1_500 }).where("trip_id", "=", id).execute();
    const res = await reverse(id, true);
    expect(res.statusCode, res.body).toBe(200);
    expect(await paid(id)).toBe(0);
    expect(await audited(id)).toMatchObject({ takeBackDriverShare: true, driverShare: 0, driverShareTaken: 0 });
    expect(res.json().cancellation.reversal.driverShareTakenBack).toBe(false);
    const r = await row(id);
    expect([r.driver_earnings_minor, r.pickup_pay_minor, r.driver_bonus_minor, r.commission_minor].map(Number)).toEqual([0, 0, 0, 0]);
  });

  it("paid a share of the fee: exactly that share is taken, also when the ride's pay says another number", async () => {
    const { id } = await quoted("arrived");
    await noShow(id, false);
    const share = await paid(id);
    expect(share, "setup: a share was paid").toBeGreaterThan(0);
    await database.db.updateTable("trips").set({ driver_earnings_minor: 20_000 }).where("trip_id", "=", id).execute();
    const res = await reverse(id, true);
    expect(res.statusCode, res.body).toBe(200);
    expect(await paid(id)).toBe(0);
    expect(await audited(id)).toMatchObject({ takeBackDriverShare: true, driverShare: share, driverShareTaken: share });
    expect(res.json().cancellation.reversal.driverShareTakenBack).toBe(true);
  });

  it("not taken back: he keeps the share he was paid, and the trip says that number", async () => {
    const { id } = await quoted("arrived");
    await noShow(id, false);
    const share = await paid(id);
    const res = await reverse(id, false);
    expect(res.statusCode, res.body).toBe(200);
    expect(await paid(id)).toBe(share);
    expect(await audited(id)).toMatchObject({ takeBackDriverShare: false, driverShare: share, driverShareTaken: 0 });
    const r = await row(id);
    expect([r.driver_earnings_minor, r.pickup_pay_minor, r.driver_bonus_minor, r.commission_minor].map(Number)).toEqual([share, 0, 0, -share]);
  });
});
