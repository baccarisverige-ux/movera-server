import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * LOC-5, Fable order A3 (26 Dec): a wide position is heard but never replaces the car's place. The admin's readers show the
 * last GOOD place, so they must show that place's own width (driver_locations.good_accuracy), never the width of a newer
 * wide position paired with an older good place. The rider's paths already do so (trips/service.ts, trips/eta.ts).
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
let admin: Admin;

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  admin = await sim.owner();
});
afterAll(async () => sim?.stop());

const ago = (s = 0) => new Date(sim.clock.now.getTime() - s * 1000).toISOString();
async function send(fix: object): Promise<void> {
  const res = await driver.post("/driver/location", { fixes: [fix] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe("A3: a good place with a newer wide position, as the admin sees it", () => {
  it("the live map, the nearby drivers of a trip and the live trip list show the good place's width", async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver);
    sim.clock.now = new Date(sim.clock.now.getTime() + 5_000);
    await send({ ...PLACES.nearSergels, accuracy: 12, measuredAt: ago() });
    sim.clock.now = new Date(sim.clock.now.getTime() + 5_000);
    await send({ lat: PLACES.nearSergels.lat + 0.02, lng: PLACES.nearSergels.lng, accuracy: 900, measuredAt: ago() });

    const live = await admin.get("/admin/live/drivers");
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    const mine = (live.body.items as Json[]).find((d) => d["driverId"] === driver.id);
    expect(mine?.["location"]).toMatchObject({ lat: PLACES.nearSergels.lat, lng: PLACES.nearSergels.lng, accuracy: 12 });

    const near = await admin.get(`/admin/trips/${tripId}/nearby-drivers?scope=zone`);
    expect(near.status, JSON.stringify(near.body)).toBe(200);
    const nearMine = (near.body.items as Json[]).find((d) => d["driverId"] === driver.id);
    expect(nearMine?.["location"]).toMatchObject({ lat: PLACES.nearSergels.lat, accuracy: 12 });

    const list = await admin.get("/admin/trips?limit=50");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const trip = (list.body.items as Json[]).find((t) => t["tripId"] === tripId);
    expect(trip?.["driverLocation"]).toMatchObject({ lat: PLACES.nearSergels.lat, accuracy: 12 });
  });
});
