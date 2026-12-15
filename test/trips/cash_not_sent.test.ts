import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TripRow } from "../../src/db/tripLog.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { commissionOf } from "../../src/rules/commission.js";
import { completePreview, completeTrip, PriceChanged } from "../../src/trips/ride/finish.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * Fable re-review (MUST, server part of the driver item): the server never records cash as collected when the driver
 * app did not send it. A ride switched to pay in car during the ride (wallet -> cash, cardPayments.switchMethod) and
 * completed by an app that still showed it as not cash (previewId, no cashCollected) is 409 price_changed with a fresh
 * preview, so the driver sees the cash to collect; never completed with cash "collected" that nobody counted.
 */

let database: TestDatabase;
const NOW = new Date("2026-11-14T10:00:00Z");

type Case = { currency: "SEK" | "TND"; zone: string; fare: number; earnings: number; pickup: number; bonus: number; wallet: number };
const SEK: Case = { currency: "SEK", zone: "Z001", fare: 18_750, earnings: 15_000, pickup: 360, bonus: 1_000, wallet: 2_500 };

async function onBoard(c: Case, method: "card" | "cash" | "wallet", wallet: number): Promise<{ trip: TripRow; driverId: string }> {
  const riderId = await insertRider(database.db);
  const driverId = await insertDriver(database.db);
  const id = await insertTrip(database.db, riderId, { status: "in_trip", driverId });
  const lines = [{ code: "base", amount: { amountMinor: c.fare, currency: c.currency } }];
  if (wallet > 0) await database.db.transaction().execute((trx) => creditWallet(trx, riderId, { amountMinor: wallet, currency: c.currency }, null, NOW, "adjustment"));
  await database.db.updateTable("trips").set({
    zone_id: c.zone, category_id: "economy", currency: c.currency, fare_minor: c.fare, booked_fare_minor: c.fare, fare_lines: JSON.stringify(lines), driver_earnings_minor: c.earnings,
    pickup_pay_minor: c.pickup, driver_bonus_minor: c.bonus, commission_minor: commissionOf(c.fare, lines, c.earnings, c.pickup, c.bonus), payment_method: method,
    accepted_at: new Date(NOW.getTime() - 30 * 60_000), boarded_at: new Date(NOW.getTime() - 20 * 60_000), wallet_applied_minor: wallet,
  }).where("trip_id", "=", id).execute();
  const trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;
  return { trip, driverId };
}


beforeAll(async () => {
  database = await freshDatabase();
  const pricing = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/pricing_document.json`, "utf8"));
  await database.db.insertInto("config_live").values({ doc: "pricing", zone_id: "Z001", version: 1, document: JSON.stringify(pricing), published_at: NOW, published_by: null }).execute();
});
afterAll(async () => {
  await database.drop();
});

describe("the server never records cash the driver app did not send", () => {
  it("wallet -> cash during the ride, the app completes with its preview and no cashCollected: 409 price_changed, not completed", async () => {
    const { trip, driverId } = await onBoard(SEK, "wallet", 0);
    const preview = await completePreview(database.db, driverId, trip.trip_id, NOW);
    expect(preview.cashDue.amountMinor).toBe(0);
    // The rider switches to pay in car (the wallet may switch to cash).
    await database.db.updateTable("trips").set({ payment_method: "cash" }).where("trip_id", "=", trip.trip_id).execute();
    await expect(database.db.transaction().execute((trx) => completeTrip(trx, { actor: "driver", subjectId: driverId }, trip.trip_id, { expectedVersion: trip.version, previewId: preview.previewId }, NOW))).rejects.toBeInstanceOf(PriceChanged);
    const row = await database.db.selectFrom("trips").select(["status", "cash_collected_minor"]).where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
    expect(row).toEqual({ status: "in_trip", cash_collected_minor: null });
    // The app shows the fresh cash sheet and sends what the driver counted: then it completes with that cash.
    const fresh = await completePreview(database.db, driverId, trip.trip_id, NOW);
    expect(fresh.cashDue.amountMinor).toBe(SEK.fare);
    const done = await database.db.transaction().execute((trx) => completeTrip(trx, { actor: "driver", subjectId: driverId }, trip.trip_id, { expectedVersion: trip.version, previewId: fresh.previewId, cashCollected: fresh.cashDue }, NOW));
    expect(Number(done.cash_collected_minor)).toBe(SEK.fare);
  });
});
