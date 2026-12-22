import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STALE_AFTER_SECONDS } from "../../src/drivers/service.js";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * K's money fault from the early-end proof (b5879661): "ended before the drop-off" took the driver's last stored
 * position however old it was. Now a position older than STALE_AFTER_SECONDS counts as no position: not marked early,
 * not priced again, the booked price stays (as with no position at all). trips.end_info keeps positionOld { ageSeconds,
 * distanceMeters } for the admin.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
const BROMMA = { address: "Brommaplan", lat: 59.3383, lng: 17.9393 };
const FAR = { address: "far west", lat: 59.36, lng: 17.62 };
type To = { address: string; lat: number; lng: number };

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
});
afterAll(async () => {
  await sim.stop();
});

const passSeconds = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};
/** On board, the car drives toward `to` with a fix every minute for `fixedMinutes` (`steps` minutes for the whole way). */
async function ride(to: To, fixedMinutes: number, steps: number): Promise<{ tripId: string; booked: number }> {
  passSeconds(3600);
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver, { dropoff: to });
  await drive(driver, tripId, "in_trip");
  for (let m = 1; m <= fixedMinutes; m++) {
    passSeconds(60);
    const f = Math.min(1, m / steps);
    await driver.moveTo({ lat: PLACES.sergels.lat + (to.lat - PLACES.sergels.lat) * f, lng: PLACES.sergels.lng + (to.lng - PLACES.sergels.lng) * f });
    await sim.tick();
  }
  const row = await sim.db.selectFrom("trips").select("fare_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  return { tripId, booked: Number(row.fare_minor) };
}
async function complete(tripId: string): Promise<{ fare: number; info: Json }> {
  const res = await driver.command(tripId, "complete");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const row = await sim.db.selectFrom("trips").select(["fare_minor", "end_info"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  return { fare: Number(row.fare_minor), info: row.end_info as Json };
}

describe("ended before the drop-off: an old position counts as no position", () => {
  it("the phone silent for the last 20 min, the car at the drop-off: not marked early, the booked price, positionOld kept", async () => {
    const { tripId, booked } = await ride(BROMMA, 10, 30);
    passSeconds(20 * 60);
    const end = await complete(tripId);
    expect(end.fare).toBe(booked);
    expect(end.info).toMatchObject({ endedEarly: false, positionOld: { ageSeconds: 1200 } });
    expect(Number(end.info["positionOld"]?.["distanceMeters"])).toBeGreaterThan(4500); // a third of the way: 4.8 km in a straight line
  });

  it("a long ride (800 kr): 5 min of fixes, 20 min silent, the car at the drop-off: the booked 800 kr, not 184 kr", async () => {
    const { tripId, booked } = await ride(FAR, 5, 40);
    passSeconds(20 * 60);
    const end = await complete(tripId);
    expect([booked, end.fare, end.info["endedEarly"], end.info["repriced"]]).toEqual([80000, 80000, false, undefined]);
  });

  it("stays: a fresh position far from the drop-off is still priced as driven", async () => {
    const { tripId, booked } = await ride(FAR, 5, 40);
    const end = await complete(tripId);
    expect(end.info).toMatchObject({ endedEarly: true, repriced: true });
    expect(end.fare).toBeLessThan(booked);
    expect(end.info).not.toHaveProperty("positionOld");
  });

  it("stays: a position just under the limit still counts", async () => {
    const { tripId, booked } = await ride(FAR, 5, 40);
    passSeconds(STALE_AFTER_SECONDS - 1);
    const end = await complete(tripId);
    expect(end.info).toMatchObject({ endedEarly: true, repriced: true });
    expect(end.fare).toBeLessThan(booked);
  });
});
