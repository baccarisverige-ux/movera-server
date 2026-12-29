import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TripRow } from "../../src/db/tripLog.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { commissionOf } from "../../src/rules/commission.js";
import { completeTrip, PriceChanged } from "../../src/trips/ride/finish.js";
import { netByDriver } from "../../src/drivers/owes.js";
import { feeIntoWallet } from "../../src/riders/debt.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * contract.json#completePreview.cashCount (v0.18.343): on a pay-in-car ride the cash booked is always what the rider
 * owes. A count below it (with or without a previewId) completes nothing: 409 price_changed with a fresh preview.
 * Fare 187.50 kr, the driver's part 150 kr: the honest end leaves him owing Movera 37.50 kr.
 */
let database: TestDatabase;
const NOW = new Date("2026-11-14T10:00:00Z");
const FARE = 18_750, EARN = 15_000;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });

async function onBoard(): Promise<{ trip: TripRow; driverId: string; riderId: string }> {
  const riderId = await insertRider(database.db);
  const driverId = await insertDriver(database.db);
  const id = await insertTrip(database.db, riderId, { status: "in_trip", driverId });
  const lines = [{ code: "base", amount: sek(FARE) }];
  await database.db.updateTable("trips").set({
    zone_id: "Z001", category_id: "economy", currency: "SEK", fare_minor: FARE, booked_fare_minor: FARE, fare_lines: JSON.stringify(lines), driver_earnings_minor: EARN,
    pickup_pay_minor: 0, driver_bonus_minor: 0, commission_minor: commissionOf(FARE, lines, EARN, 0, 0), payment_method: "cash",
    accepted_at: new Date(NOW.getTime() - 30 * 60_000), boarded_at: new Date(NOW.getTime() - 20 * 60_000), wallet_applied_minor: 0,
  }).where("trip_id", "=", id).execute();
  const trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;
  return { trip, driverId, riderId };
}
const complete = (trip: TripRow, driverId: string, cash?: number) =>
  database.db.transaction().execute((trx) => completeTrip(trx, { actor: "driver", subjectId: driverId }, trip.trip_id, { expectedVersion: trip.version, ...(cash === undefined ? {} : { cashCollected: sek(cash) }) }, NOW));

beforeAll(async () => {
  database = await freshDatabase();
  const pricing = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/pricing_document.json`, "utf8"));
  await database.db.insertInto("config_live").values({ doc: "pricing", zone_id: "Z001", version: 1, document: JSON.stringify(pricing), published_at: NOW, published_by: null }).execute();
});
afterAll(async () => {
  await database.drop();
});

describe("pay in car: the cash booked is what the rider owes", () => {
  it("no count sent: the owed amount is booked, he owes Movera 37.50 kr", async () => {
    const { trip, driverId } = await onBoard();
    await complete(trip, driverId);
    expect((await netByDriver(database.db, [driverId], "SEK")).get(driverId)).toBe(EARN - FARE);
  });

  it("the exact count is booked", async () => {
    const { trip, driverId } = await onBoard();
    const done = await complete(trip, driverId, FARE);
    expect(Number(done.cash_collected_minor)).toBe(FARE);
    expect((await netByDriver(database.db, [driverId], "SEK")).get(driverId)).toBe(EARN - FARE);
  });

  it("a count of 0 without a previewId completes nothing (price_changed)", async () => {
    const { trip, driverId } = await onBoard();
    await expect(complete(trip, driverId, 0)).rejects.toBeInstanceOf(PriceChanged);
    const row = await database.db.selectFrom("trips").select(["status", "cash_collected_minor"]).where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
    expect(row.status).toBe("in_trip");
    expect(await database.db.selectFrom("earnings_entries").select("entry_id").where("trip_id", "=", trip.trip_id).execute()).toEqual([]);
  });

  it("a count that leaves out an old fee carried by the ride completes nothing; the full count settles the fee", async () => {
    const { trip, driverId, riderId } = await onBoard();
    const old = await insertTrip(database.db, riderId, { status: "no_show" });
    await database.db.insertInto("rider_fees").values({ trip_id: old, rider_id: riderId, kind: "no_show", currency: "SEK", amount_minor: 6500, status: "owed", created_at: NOW }).execute();
    await database.db.transaction().execute((trx) => feeIntoWallet(trx, { tripId: old, riderId, amount: sek(6500), at: NOW }, NOW));
    await expect(complete(trip, driverId, FARE)).rejects.toBeInstanceOf(PriceChanged);
    const done = await complete(trip, driverId, FARE + 6500);
    expect(Number(done.cash_collected_minor)).toBe(FARE + 6500);
    const wallet = await database.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", riderId).where("currency", "=", "SEK").executeTakeFirstOrThrow();
    expect(Number(wallet.balance_minor)).toBe(0);
    expect((await netByDriver(database.db, [driverId], "SEK")).get(driverId)).toBe(EARN - FARE - 6500);
  });
});
