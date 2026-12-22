import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * K's question (ANSWERS-F 20:08), proof only, no change in src: the early-end PRICE check takes the driver's last stored
 * position however old it is (src/trips/ride/settings.ts endedBeforeDropoff, main 0d0e5f62 :373-376: driver_locations,
 * no age). The km on board come from the trace (kmOnBoard). What does the rider pay when the driver's phone was silent
 * for the last 20 minutes and the car did arrive at the drop-off?
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
const BROMMA = { address: "Brommaplan", lat: 59.3383, lng: 17.9393 };

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
});
afterAll(async () => {
  await sim.stop();
});

const pass = (minutes: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + minutes * 60_000);
};
/** Sergels torg to Brommaplan; on board, the car drives west with a fix every minute for `fixedMinutes`. */
async function ride(fixedMinutes: number, to: { address: string; lat: number; lng: number } = BROMMA, steps = 30): Promise<{ tripId: string; booked: Json }> {
  pass(60);
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver, { dropoff: to });
  await drive(driver, tripId, "in_trip");
  for (let m = 1; m <= fixedMinutes; m++) {
    pass(1);
    const f = Math.min(1, m / steps);
    await driver.moveTo({ lat: PLACES.sergels.lat + (to.lat - PLACES.sergels.lat) * f, lng: PLACES.sergels.lng + (to.lng - PLACES.sergels.lng) * f });
    await sim.tick();
  }
  const booked = await sim.db.selectFrom("trips").select(["fare_minor", "distance_meters", "duration_seconds"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  return { tripId, booked };
}
async function complete(tripId: string): Promise<Json> {
  const res = await driver.command(tripId, "complete");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const row = await sim.db.selectFrom("trips").select(["fare_minor", "driver_earnings_minor", "end_info"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  return { fare: Number(row.fare_minor), driver: Number(row.driver_earnings_minor), endInfo: row.end_info };
}

describe("the early-end price with a driver's position 20 minutes old", () => {
  it("control: fixes all the way, the last one at the drop-off: the booked price", async () => {
    const { tripId, booked } = await ride(30);
    await driver.moveTo(BROMMA);
    const end = await complete(tripId);
    console.log("EARLY-END control:", JSON.stringify({ booked, end }));
    expect(end["fare"]).toBe(Number(booked.fare_minor));
  });

  it("the phone silent for the last 20 minutes (last fix 1/3 of the way), the car at the drop-off: what the rider pays", async () => {
    const { tripId, booked } = await ride(10);
    pass(20);
    const end = await complete(tripId);
    console.log("EARLY-END old position:", JSON.stringify({ booked, end }));
    // Marked "ended before the drop-off" (6.56 km short) although the car is there; the price stays booked only because
    // the ride was not shorter in minutes (both are needed for a new price).
    expect([end["fare"], end["endInfo"]["endedEarly"], end["endInfo"]["repriced"]]).toEqual([24800, true, false]);
  });

  it("a long ride (booked over 35 min): 5 min of fixes, then the phone silent 20 min, the car at the drop-off", async () => {
    const FAR = { address: "far west", lat: 59.36, lng: 17.62 };
    const { tripId, booked } = await ride(5, FAR, 40);
    pass(20);
    const end = await complete(tripId);
    console.log("EARLY-END long:", JSON.stringify({ booked, end }));
    // Booked 800 kr (31.8 km, 79 min); the car is at the drop-off after 25 min, its last stored position 20 min old and
    // 3.2 km along: priced as driven, 184 kr. The rider pays 616 kr less, the driver gets 133.70 kr.
    expect([Number(booked.fare_minor), end["fare"], end["driver"], end["endInfo"]["repriced"]]).toEqual([80000, 18400, 13370, true]);
  });
});
