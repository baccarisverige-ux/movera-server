import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STALE_AFTER_SECONDS } from "../../src/drivers/service.js";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * K's money fault from the early-end proof (b5879661): "ended before the drop-off" took the driver's last stored
 * position however old it was. Now a position older than STALE_AFTER_SECONDS (age from the server's received_at) counts
 * as no position ONLY when the car could have reached the drop-off since then (distance <= the arrived limit + age x
 * OLD_POSITION_KM_PER_MINUTE): not marked early, the booked price stays. trips.end_info keeps positionOld { ageSeconds,
 * distanceMeters } for the admin. A far one that no car could have left behind in that time still counts (K's cheat).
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
    // v0.18.251 (contract.json#finish.earlyEnd.positionOld): in the admin's TripProjection.finish only, never the rider's or the driver's.
    const owner = await sim.owner();
    expect((await owner.trip(tripId))["finish"]["positionOld"]).toEqual(end.info["positionOld"]);
    expect((await rider.trip(tripId))["finish"]).not.toHaveProperty("positionOld");
    expect((await driver.trip(tripId))["finish"]).not.toHaveProperty("positionOld");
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

  it("K's cheat: 5 min driven, the phone silent 3 min, ended 22 km before the drop-off: priced as driven (no car drives 22 km in 3 min)", async () => {
    const { tripId, booked } = await ride(FAR, 5, 40);
    passSeconds(180);
    const end = await complete(tripId);
    expect(end.info).toMatchObject({ endedEarly: true, repriced: true });
    expect(end.fare).toBeLessThan(booked / 2);
    expect(end.info).not.toHaveProperty("positionOld");
  });

  it("K's phone clock 3 min behind: a position the server got just now is not old (age from received_at), 5 km from the drop-off: priced as driven", async () => {
    const { tripId, booked } = await ride(FAR, 0, 40);
    passSeconds(240);
    const at = { lat: FAR.lat, lng: FAR.lng + 5 / (111.32 * Math.cos((FAR.lat * Math.PI) / 180)) }; // 5 km east of the drop-off
    const sent = await driver.post("/driver/location", { fixes: [{ ...at, accuracy: 5, measuredAt: new Date(sim.clock.now.getTime() - 180_000).toISOString() }] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const end = await complete(tripId);
    expect(end.info).toMatchObject({ endedEarly: true, repriced: true });
    expect(end.fare).toBeLessThan(booked / 2);
  });

  it("stays: a position just under the limit still counts", async () => {
    const { tripId, booked } = await ride(FAR, 5, 40);
    passSeconds(STALE_AFTER_SECONDS - 1);
    const end = await complete(tripId);
    expect(end.info).toMatchObject({ endedEarly: true, repriced: true });
    expect(end.fare).toBeLessThan(booked);
  });
});

/**
 * LOC-5 second head (BOSS-READING 1 and 2, PRIORITY line 3: an old place never changes a price; the server judges places).
 * The early-end price reads the PLACE's age from heard_at (received - ageAtSendMs, contract.json#sendAge), never from
 * received_at when the app sent the age; a wide place (over 100 m, or accuracy 0 = unknown) counts as no position: not
 * early, the booked price stays. Old apps without the age: received_at as before.
 */
describe("LOC-5: the early-end price judges the place by its own age and width", () => {
  const eastOf = (p: To, km: number) => ({ lat: p.lat, lng: p.lng + km / (111.32 * Math.cos((p.lat * Math.PI) / 180)) });

  it("a place kept 8 min in the phone and sent late (ageAtSendMs 480000), 15 km before the drop-off: old, the booked price stays", async () => {
    const { tripId, booked } = await ride(FAR, 0, 40);
    passSeconds(9 * 60);
    const sent = await driver.post("/driver/location", { fixes: [{ ...eastOf(FAR, 15), accuracy: 5, measuredAt: new Date(sim.clock.now.getTime() - 480_000).toISOString(), ageAtSendMs: 480_000 }] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const end = await complete(tripId);
    expect(end.fare).toBe(booked);
    expect(end.info).toMatchObject({ endedEarly: false, positionOld: { ageSeconds: 480 } });
  });

  for (const [what, accuracy] of [["wider than 100 m (500 m)", 500], ["with no width (accuracy 0 = unknown)", 0]] as const) {
    it(`a fresh place ${what}, 5 km before the drop-off: no position, not early, the booked price stays`, async () => {
      const { tripId, booked } = await ride(FAR, 0, 40);
      passSeconds(240);
      const sent = await driver.post("/driver/location", { fixes: [{ ...eastOf(FAR, 5), accuracy, measuredAt: sim.clock.now.toISOString(), ageAtSendMs: 1_000 }] });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const end = await complete(tripId);
      expect(end.fare).toBe(booked);
      expect(end.info).toMatchObject({ endedEarly: false });
      expect(end.info).not.toHaveProperty("repriced");
    });
  }

  for (const [what, skewMs] of [["2 min SLOW", -120_000], ["2 min FAST", 120_000]] as const) {
    it(`stays: a phone ${what} sends a fresh good place (age 2 s), 5 km before the drop-off: priced as driven`, async () => {
      const { tripId, booked } = await ride(FAR, 0, 40);
      passSeconds(240);
      const sent = await driver.post("/driver/location", { fixes: [{ ...eastOf(FAR, 5), accuracy: 5, measuredAt: new Date(sim.clock.now.getTime() - 2_000 + skewMs).toISOString(), ageAtSendMs: 2_000 }] });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const end = await complete(tripId);
      expect(end.info).toMatchObject({ endedEarly: true, repriced: true });
      expect(end.fare).toBeLessThan(booked / 2);
    });
  }
});
