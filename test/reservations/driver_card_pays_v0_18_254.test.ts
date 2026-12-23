import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { driverReservations } from "../../src/reservations/service.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * L-DRIVER-CARD-PAYS fields (contract 0.18.254, DriverReservation.paymentMethod / payInCarAmount; leading 12:11): every
 * GET /driver/reservations item carries the trip's payment method, and while it is cash what the rider pays in the car
 * (fare less the wallet part less Movera's discount, the same number as TripProjection.cashToCollect). Sent to every
 * driver app, whatever contract version it claims (the driver app keeps claiming 0.18.252 on purpose).
 */

let database: TestDatabase;
let riderId: string;
const NOW = new Date("2026-12-20T08:00:00Z");
const AT = new Date("2026-12-20T14:00:00Z");

async function booked(driverId: string, m: { method: string; fare: number; wallet?: number }): Promise<string> {
  const id = await insertTrip(database.db, riderId, { status: "accepted", kind: "scheduled", driverId });
  const state = { mode: "list", rideType: "normal", dispatchAt: AT.toISOString(), freeChangeUntil: AT.toISOString(), noDriver: false };
  await database.db.updateTable("trips").set({
    currency: "SEK", scheduled_at: AT, accepted_at: NOW, payment_method: m.method, fare_minor: m.fare, wallet_applied_minor: m.wallet ?? null, reservation: JSON.stringify(state),
  }).where("trip_id", "=", id).execute();
  return id;
}
const row = async (driverId: string, tripId: string) => (await driverReservations(database.db, driverId, "accepted", NOW)).items.find((i) => i["tripId"] === tripId)!;

beforeAll(async () => {
  database = await freshDatabase();
  riderId = await insertRider(database.db);
});
afterAll(async () => {
  await database.drop();
});

describe("DriverReservation.paymentMethod and payInCarAmount (0.18.254)", () => {
  it("pay in the car: the method and the fare less the wallet part (244,00 with 50,00 from the wallet: 194,00)", async () => {
    const driverId = await insertDriver(database.db);
    const tripId = await booked(driverId, { method: "cash", fare: 24_400, wallet: 5_000 });
    const item = await row(driverId, tripId);
    expect(item["paymentMethod"]).toBe("cash");
    expect(item["payInCarAmount"]).toEqual({ amountMinor: 19_400, currency: "SEK" });
  });

  it("a card ride: the method, and no pay-in-car amount", async () => {
    const driverId = await insertDriver(database.db);
    const tripId = await booked(driverId, { method: "card", fare: 24_400 });
    const item = await row(driverId, tripId);
    expect(item["paymentMethod"]).toBe("card");
    expect("payInCarAmount" in item).toBe(false);
  });

});
