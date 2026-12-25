import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * LOC-5 + LOC-9 (Rules plan/reports/rider-location/BOSS-READING.md): an old or wide driver position never prices a ride.
 * (a) an app that sends no ageAtSendMs and sends its last place again (marked resentAt, or not marked): the place keeps
 *     its own age, so a ride ended at the drop-off is never priced from where the car was minutes ago.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
const FAR = { address: "far west", lat: 59.36, lng: 17.62 };
const eastOf = (km: number) => ({ lat: FAR.lat, lng: FAR.lng + km / (111.32 * Math.cos((FAR.lat * Math.PI) / 180)) });

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
});
afterAll(async () => sim?.stop());

const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};
const ago = (s = 0) => new Date(sim.clock.now.getTime() - s * 1000).toISOString();
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();

async function send(...fixes: object[]): Promise<void> {
  const res = await driver.post("/driver/location", { fixes: fixes.map((f) => ({ accuracy: 5, ...f })) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
/** A new ride to FAR, on board; only the test sends positions from here on. */
async function onBoard(): Promise<{ tripId: string; booked: number }> {
  pass(3600);
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver, { dropoff: FAR });
  await drive(driver, tripId, "in_trip");
  sim.driverApps.delete(driver);
  return { tripId, booked: Number((await row(tripId)).fare_minor) };
}
async function complete(tripId: string): Promise<{ fare: number; info: Json }> {
  const res = await driver.command(tripId, "complete");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const t = await row(tripId);
  return { fare: Number(t.fare_minor), info: t.end_info as Json };
}

describe("(a) an old place sent again by an app without ageAtSendMs", () => {
  it("marked resentAt, measured 8 min ago, 15 km before the drop-off: old, the booked price stays", async () => {
    const { tripId, booked } = await onBoard();
    pass(540);
    await send({ ...eastOf(15), measuredAt: ago(480), resentAt: ago() });
    const end = await complete(tripId);
    expect(end.fare).toBe(booked);
    expect(end.info).toMatchObject({ endedEarly: false, positionOld: { ageSeconds: 480 } });
  });

  it("not marked, the same place sent a second time 8 min later: it keeps its first time, the booked price stays", async () => {
    const { tripId, booked } = await onBoard();
    pass(60);
    const same = { ...eastOf(15), measuredAt: ago() };
    await send(same);
    pass(480);
    await send(same);
    const end = await complete(tripId);
    expect(end.fare).toBe(booked);
    expect(end.info).toMatchObject({ endedEarly: false, positionOld: { ageSeconds: 480 } });
  });
});
