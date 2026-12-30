import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepAlerts } from "../../src/alerts/detector.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { commissionOf } from "../../src/rules/commission.js";
import { chargeRiderFee } from "../../src/trips/ride/money.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { PLACES, Sim, type Driver } from "../e2e/harness.js";

/**
 * contract.json#alertDesk.serverDetection.kindDefaults (v0.18.343, money check 2026-12-29): three money alerts found by
 * the server. cash_short: a pay-in-car cash count below what the rider owes was refused. fee_waived: part of a rider fee
 * was waived because the wallet floor left no room. payout_missed: ride money older than a weekly payout made for that
 * driver is in no payout.
 */
let sim: Sim;
let driver: Driver;
const database = { get db() { return sim.database.db; } };
const clock = { get now() { return sim.clock.now; } };
const FARE = 18_750, EARN = 15_000;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const sweep = () => database.db.transaction().execute((trx) => sweepAlerts(trx, clock.now));
const alertsOf = async (kind: string) => (await database.db.selectFrom("admin_alerts_live").select(["kind", "level", "state", "ref"]).where("kind", "=", kind).execute()).map((a) => ({ ...a, ref: a.ref as Record<string, string> }));
let n = 0;

beforeAll(async () => {
  sim = await Sim.start({});
  driver = await sim.driver(0, PLACES.nearSergels);
  const pricing = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/pricing_document.json`, "utf8"));
  await database.db.insertInto("config_live").values({ doc: "pricing", zone_id: "Z001", version: 1, document: JSON.stringify(pricing), published_at: clock.now, published_by: null }).onConflict((oc) => oc.columns(["doc", "zone_id"]).doUpdateSet({ document: JSON.stringify(pricing) })).execute();
});
afterAll(async () => {
  await sim.stop();
});

describe("money alerts of the 2026-12-29 check", () => {
  it("cash_short: a refused cash count below the amount owed raises an alert for that ride", async () => {
    const driverId = driver.id;
    const riderId = await insertRider(database.db);
    const tripId = await insertTrip(database.db, riderId, { status: "in_trip", driverId });
    const lines = [{ code: "base", amount: sek(FARE) }];
    await database.db.updateTable("trips").set({
      zone_id: "Z001", category_id: "economy", currency: "SEK", fare_minor: FARE, booked_fare_minor: FARE, fare_lines: JSON.stringify(lines), driver_earnings_minor: EARN,
      pickup_pay_minor: 0, driver_bonus_minor: 0, commission_minor: commissionOf(FARE, lines, EARN, 0, 0), payment_method: "cash",
      accepted_at: new Date(clock.now.getTime() - 30 * 60_000), boarded_at: new Date(clock.now.getTime() - 20 * 60_000), wallet_applied_minor: 0,
    }).where("trip_id", "=", tripId).execute();
    const version = (await database.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).version;
    const res = await driver.post(`/trips/${tripId}/complete`, { expectedVersion: version, cashCollected: sek(0) });
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "price_changed"]);
    await sweep();
    expect(await alertsOf("cash_short")).toEqual([{ kind: "cash_short", level: "important", state: "open", ref: expect.objectContaining({ tripId, driverId }) }]);
  });

  it("fee_waived: a fee larger than the room above the wallet floor raises an alert for that ride", async () => {
    const riderId = await insertRider(database.db);
    const tripId = await insertTrip(database.db, riderId, { status: "cancelled_by_rider" });
    await database.db.updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "=", tripId).execute();
    const trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as TripRow;
    const floor = Number((await database.db.selectFrom("wallet_floors").select("floor_minor").where("currency", "=", "SEK").executeTakeFirst())?.floor_minor ?? 0);
    await database.db.transaction().execute((trx) => chargeRiderFee(trx, trip, "cancel", sek(-floor + 10_000), clock.now));
    await sweep();
    expect(await alertsOf("fee_waived")).toEqual([{ kind: "fee_waived", level: "important", state: "open", ref: expect.objectContaining({ tripId, riderId }) }]);
  });

  it("payout_missed: ride money older than a weekly payout made for the driver, in no payout, raises an alert; newer money does not", async () => {
    const driverId = await insertDriver(database.db);
    await database.db.updateTable("drivers").set({ zone_ids: ["Z001"], country: "SE" }).where("driver_id", "=", driverId).execute();
    const other = await insertDriver(database.db);
    await database.db.updateTable("drivers").set({ zone_ids: ["Z001"], country: "SE" }).where("driver_id", "=", other).execute();
    for (const d of [driverId, other]) {
      await database.db.insertInto("payouts").values({ payout_id: `pyt_miss_${++n}`, driver_id: d, zone_id: "Z001", currency: "SEK", amount_minor: 5_000, lines: JSON.stringify([]), trip_count: 1, source: "weekly", status: "paid", period_start: new Date("2026-11-02T00:00:00Z"), period_end: new Date("2026-11-09T00:00:00Z"), created_at: clock.now } as never).execute();
    }
    const entry = (d: string, at: string) => database.db.insertInto("earnings_entries").values({ entry_id: `ern_miss_${++n}`, driver_id: d, trip_id: null, kind: "trip", currency: "SEK", amount_minor: 10_000, gross_minor: null, commission_minor: null, cash_minor: 0, at: new Date(at) }).execute();
    await entry(driverId, "2026-11-04T10:00:00Z");
    await entry(other, "2026-11-10T10:00:00Z");
    await sweep();
    expect(await alertsOf("payout_missed")).toEqual([{ kind: "payout_missed", level: "important", state: "open", ref: expect.objectContaining({ driverId }) }]);
  });
});
