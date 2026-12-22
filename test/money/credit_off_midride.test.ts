import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { standardKey } from "../../src/config/service.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { fixMoveraCredit } from "../../src/finance/moveraCredit.js";
import { commissionOf } from "../../src/rules/commission.js";
import { receiptOf } from "../../src/trips/finish.js";
import { tripProjection } from "../../src/trips/projection.js";
import { completeTrip } from "../../src/trips/ride/finish.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * Row L-P10-CREDIT-OFF-MIDRIDE (order M16, planner M; K: "No test found for the COUNTRY switch going off mid-ride").
 * Proof only: the end of a ride uses the Movera credit fixed at boarding (src/finance/moveraCredit.ts creditEndSet), so the
 * country's switch going off (or on) after boarding changes nothing for that ride: cash, the driver's credit entry and the
 * receipt's discount line all keep the amount of boarding. The neighbour test covers a promotion changed mid-trip
 * (test/money/movera_credit.test.ts "fixed at trip start"), not the country switch.
 */
let database: TestDatabase;
const ADMIN = { actor: "admin" as const, subjectId: "adm_m16" };
const NOW = new Date("2026-11-14T10:00:00Z");
const FARE = 15_000;
const DISCOUNT = 1_500;
const EARNINGS = 12_000;

async function setSwitch(enabled: boolean) {
  const key = standardKey("SE");
  const live = await database.db.selectFrom("config_live").select(["document", "version"]).where("doc", "=", "country_rules").where("zone_id", "=", key).executeTakeFirst();
  const document = { ...((live?.document as Record<string, unknown>) ?? {}), moveraCredit: { enabled } };
  if (live) await database.db.updateTable("config_live").set({ document: JSON.stringify(document), version: Number(live.version) + 1 }).where("doc", "=", "country_rules").where("zone_id", "=", key).execute();
  else await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: key, version: 1, document: JSON.stringify(document), published_at: NOW, published_by: null }).execute();
}
const row = async (id: string) => (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as unknown as TripRow;

/** A cash trip on board in Stockholm with a Movera discount line; the credit fixed at boarding, as the boarding step does. */
async function onBoard(): Promise<TripRow> {
  const riderId = await insertRider(database.db);
  const driverId = await insertDriver(database.db);
  const id = await insertTrip(database.db, riderId, { status: "in_trip", driverId });
  const fareLines = [{ code: "base", amount: { amountMinor: FARE, currency: "SEK" } }, { code: "discount", amount: { amountMinor: -DISCOUNT, currency: "SEK" }, paidBy: "movera" }];
  await database.db.updateTable("trips").set({
    zone_id: "Z001", category_id: "economy", currency: "SEK", fare_minor: FARE, booked_fare_minor: FARE, fare_lines: JSON.stringify(fareLines), driver_earnings_minor: EARNINGS,
    pickup_pay_minor: 0, driver_bonus_minor: 0, commission_minor: commissionOf(FARE, fareLines as never, EARNINGS, 0, 0), payment_method: "cash",
    accepted_at: new Date(NOW.getTime() - 30 * 60_000), boarded_at: new Date(NOW.getTime() - 20 * 60_000), wallet_applied_minor: 0,
  }).where("trip_id", "=", id).execute();
  const credit = await fixMoveraCredit(database.db, await row(id));
  await database.db.updateTable("trips").set({ movera_credit_minor: credit }).where("trip_id", "=", id).execute();
  return row(id);
}
const complete = (trip: TripRow) => database.db.transaction().execute((trx) => completeTrip(trx, ADMIN, trip.trip_id, { expectedVersion: trip.version, fare: { amountMinor: FARE, currency: "SEK" } }, NOW));
async function seen(done: TripRow) {
  const receipt = await receiptOf(database.db, done, "rider");
  const discount = (receipt.fareLines as Array<{ code: string; amount: { amountMinor: number }; paidBy?: string }>).find((l) => l.code === "discount" && l.paidBy === "movera");
  const ledger = (await database.db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", done.trip_id).where("kind", "=", "movera_credit").execute()).reduce((s, e) => s + Number(e.amount_minor), 0);
  return {
    cash: Number(done.cash_collected_minor),
    receiptCash: receipt.cashPaid.amountMinor,
    receiptDiscount: discount ? -discount.amount.amountMinor : 0,
    driverCredit: (tripProjection(done, "driver")["moveraCredit"] as { amountMinor: number } | undefined)?.amountMinor ?? 0,
    ledger,
  };
}

beforeAll(async () => {
  database = await freshDatabase();
  const pricing = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/pricing_document.json`, "utf8"));
  await database.db.insertInto("config_live").values({ doc: "pricing", zone_id: "Z001", version: 1, document: JSON.stringify(pricing), published_at: NOW, published_by: null }).execute();
});
afterAll(async () => {
  await database.drop();
});

describe("L-P10-CREDIT-OFF-MIDRIDE: the country's credit switch changes after boarding", () => {
  it("ON at boarding, OFF before the end: the amount of boarding is used, and the receipt says so", async () => {
    await setSwitch(true);
    const trip = await onBoard();
    expect(Number(trip.movera_credit_minor), "setup: the credit fixed at boarding").toBe(DISCOUNT);
    await setSwitch(false);
    expect(await seen(await complete(trip))).toEqual({ cash: FARE - DISCOUNT, receiptCash: FARE - DISCOUNT, receiptDiscount: DISCOUNT, driverCredit: DISCOUNT, ledger: DISCOUNT });
  });

  it("OFF at boarding, ON before the end: no credit, the full fare, as at boarding", async () => {
    await setSwitch(false);
    const trip = await onBoard();
    expect(Number(trip.movera_credit_minor), "setup: no credit at boarding").toBe(0);
    await setSwitch(true);
    const done = await complete(trip);
    const s = await seen(done);
    expect({ cash: s.cash, receiptCash: s.receiptCash, driverCredit: s.driverCredit, ledger: s.ledger }).toEqual({ cash: FARE, receiptCash: FARE, driverCredit: 0, ledger: 0 });
  });
});
