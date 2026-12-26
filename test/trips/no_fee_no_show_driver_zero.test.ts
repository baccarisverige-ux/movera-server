import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TripRow } from "../../src/db/tripLog.js";
import { markNoShow } from "../../src/trips/ride/cancel.js";
import { riderCancel } from "../../src/trips/service.js";
import { tripProjection } from "../../src/trips/projection.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * contract.json#moneyBase.commissionRow.admin, #driverTripDetails: a ride that ended with no paid ride pays the driver
 * only his share of a fee. driverTotal is what his earnings entries say: 0 without a fee, the share with one.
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

describe("a ride that ended without a paid ride: the driver's number is what he is paid", () => {
  it("no-show with the fee waived: driver 0, commission 0, in the ride, its details and the admin", async () => {
    const { id } = await quoted("arrived");
    const res = await call(app, "POST", `/admin/trips/${id}/no-show`, admin, { expectedVersion: (await row(id)).version, note: "waived for the test", waiveFee: true });
    expect(res.statusCode, res.body).toBe(200);
    const r = await row(id);
    expect([r.status, await paid(id)], "setup: ended, nothing paid").toEqual(["no_show", 0]);
    const view = tripProjection(r, "driver", { now });
    expect({ driverTotal: view["driverTotal"], commission: view["commission"] }).toEqual({ driverTotal: { amountMinor: 0, currency: "SEK" }, commission: { amountMinor: 0, currency: "SEK" } });
  });

  it("no-show with a fee: driver = his share, the bonus of the ride that never was is not in it", async () => {
    const { id } = await quoted("arrived");
    await database.db.transaction().execute(async (trx) => markNoShow(trx, (await trx.selectFrom("trips").selectAll().where("trip_id", "=", id).forUpdate().executeTakeFirstOrThrow()) as TripRow, "driver", false, now));
    const share = await paid(id);
    expect(share, "setup: a share was paid").toBeGreaterThan(0);
    expect(tripProjection(await row(id), "driver", { now })["driverTotal"]).toEqual({ amountMinor: share, currency: "SEK" });
  });

  it("the rider's cancel with a fee: driver = his share, without the bonus", async () => {
    const { id, riderId } = await quoted("driver_to_pickup");
    await database.db.transaction().execute(async (trx) => riderCancel(trx, riderId, id, { expectedVersion: (await row(id)).version, reasonCode: "plans_changed" }, now));
    const share = await paid(id);
    expect(share, "setup: a share was paid").toBeGreaterThan(0);
    expect(tripProjection(await row(id), "driver", { now })["driverTotal"]).toEqual({ amountMinor: share, currency: "SEK" });
  });
});
