import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POSITION_FRESH_SECONDS } from "../../src/drivers/fixAge.js";
import { snapTripGaps } from "../../src/trips/ride/gapRoads.js";
import { driven } from "../../src/trips/ride/settings.js";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * LOC-5 + LOC-9 (Rules plan/reports/rider-location/BOSS-READING.md): an old or wide driver position never prices a ride.
 * (a) an app that sends no ageAtSendMs and sends its last place again (marked resentAt, or not marked): the place keeps
 *     its own age, so a ride ended at the drop-off is never priced from where the car was minutes ago.
 * (b) a width of 0 is unknown (contract.json#sendAge.noWidth): never an exact point of the driven km.
 * (c) too few points to measure the km: never worked out from a wide place, only from the last good one.
 * (d) a wide place is heard but is not the car's place: no car event, no "almost there", no matching on it. The last good
 *     place stays, and while that one is fresh the driver keeps getting offers.
 * (e) an old place from a phone whose clock is ahead is old, and never replaces a newer one.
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
/** Every test starts with no ride and no offer, and the driver just online near Sergels torg. */
beforeEach(async () => {
  await endRides();
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
  await sim.db.deleteFrom("driver_locations").execute();
  pass(3600);
  sim.driverApps.delete(driver);
  await driver.goOnline(PLACES.nearSergels);
});
async function endRides(): Promise<void> {
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).where("status", "not in", ["completed", "cancelled"]).execute();
  await sim.db.deleteFrom("offers").execute();
}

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
  const { tripId } = await bookAndAccept(sim, rider, driver, { dropoff: FAR });
  await drive(driver, tripId, "in_trip");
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

/** A place just measured by an app that sends its age (contract.json#sendAge). */
const now = (at: { lat: number; lng: number }, more: object = {}) => ({ ...at, measuredAt: ago(), ageAtSendMs: 0, ...more });
const stored = () => sim.db.selectFrom("driver_locations").selectAll().where("driver_id", "=", driver.id).executeTakeFirstOrThrow();

describe("(b) a width of 0 is unknown, never exact", () => {
  it("six places with width 0, 2 km apart: none of it is driven distance", async () => {
    const { tripId } = await onBoard();
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    for (let i = 0; i < 6; i++) {
      pass(60);
      await send(now({ lat: PLACES.sergels.lat + (i % 2) * 0.02, lng: PLACES.sergels.lng }, { accuracy: 0 }));
    }
    expect((await driven(sim.db, await row(tripId), sim.clock.now)).km).toBeLessThan(0.5);
  });

  it("no road is asked for a gap between two places with width 0", async () => {
    const { tripId } = await onBoard();
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("trip_gap_roads").where("trip_id", "=", tripId).execute();
    for (const lat of [59.34, 59.36]) {
      pass(60);
      await send(now({ lat, lng: 18.06 }, { accuracy: 0 }));
    }
    const router = { route: async () => ({ source: "osrm", distanceMeters: 3000 }) } as unknown as Parameters<typeof snapTripGaps>[1];
    await snapTripGaps(sim.db, router, tripId, (await row(tripId)).boarded_at!);
    expect(await sim.db.selectFrom("trip_gap_roads").select("road_m").where("trip_id", "=", tripId).execute()).toEqual([]);
  });
});

describe("(c) too few points: the km never come from a wide place", () => {
  it("one place 3,000 m wide, 24 km away: the last good place counts, at the pickup", async () => {
    const { tripId } = await onBoard();
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    pass(60);
    await send(now(eastOf(1), { accuracy: 3000 }));
    expect((await driven(sim.db, await row(tripId), sim.clock.now)).km).toBeLessThan(0.5);
  });

  // Owner 2026-12-27 (sendAge.widePlace, the exception): was 0 km; now as on main 5e919fdc, whose figure this is.
  it("only a wide place was ever heard: the km from the pickup to it, as before", async () => {
    const { tripId } = await onBoard();
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("driver_locations").where("driver_id", "=", driver.id).execute();
    pass(60);
    await send(now(eastOf(1), { accuracy: 3000 }));
    expect((await driven(sim.db, await row(tripId), sim.clock.now)).km).toBe(30.518);
  });
});

describe("(d) a wide place is heard, but it is not the car's place", () => {
  it("on a trip: no car event, no 'almost there'; the trip shows the last good place; he counts as heard", async () => {
    const { tripId } = await onBoard();
    pass(60);
    await send(now(eastOf(20)));
    const events = async () => (await sim.db.selectFrom("trip_events").select("location").where("trip_id", "=", tripId).where("kind", "=", "location").execute()).map((e) => JSON.stringify(e));
    pass(10);
    await send(now(FAR, { accuracy: 3000 }));
    await sim.tick();
    expect((await events()).filter((e) => e.includes(String(FAR.lng)))).toEqual([]);
    expect((await row(tripId)).status).toBe("in_trip");
    expect((await rider.trip(tripId))["driverLocation"]).toMatchObject({ lng: eastOf(20).lng, accuracy: 5 });
    expect((await stored()).received_at.getTime()).toBe(sim.clock.now.getTime());
  });

  it("a good place and a newer wide one in the same batch: the good one is the car's place", async () => {
    await onBoard();
    pass(60);
    await send({ ...eastOf(18), measuredAt: ago(10), ageAtSendMs: 10_000 }, now(FAR, { accuracy: 3000 }));
    expect(Number((await stored()).lng)).toBe(eastOf(18).lng);
  });

  const SOUTH_1KM = { lat: PLACES.sergels.lat - 0.009, lng: PLACES.sergels.lng };
  const pickupMeters = async (offer: Json) => Number((await sim.db.selectFrom("offers").select("pickup_meters").where("offer_id", "=", String(offer["offerId"])).executeTakeFirstOrThrow()).pickup_meters);
  async function offered(): Promise<Json | undefined> {
    const { tripId } = await rider.book();
    await sim.tick();
    return driver.offerFor(tripId);
  }

  it("one wide place 40 km off comes in between: the driver keeps getting offers, from his last good place", async () => {
    pass(20);
    await send(now(FAR, { accuracy: 3000 }));
    const offer = await offered();
    expect(offer).toBeDefined();
    const kept = await sim.db.selectFrom("offers").select("pickup_meters").where("offer_id", "=", String(offer!["offerId"])).executeTakeFirstOrThrow();
    expect(Number(kept.pickup_meters)).toBeLessThan(1000);
  });

  it("a wide place at the pickup of a driver whose good place is far: no offer from it", async () => {
    pass(20);
    await send(now(FAR));
    pass(20);
    await send(now(PLACES.nearSergels, { accuracy: 3000 }));
    expect(await offered()).toBeUndefined();
  });

  // Owner 26 Dec ~21:11 and ~21:25 UTC (decisions/session-2026-12-26-account2-answers.md:15, :17): a driver with only rough
  // places keeps getting offers; the offer's distance and pickup pay come from the newest rough place, as before row 10.
  it("only wide places for longer than the fresh time (300 s): he still gets offers, from his newest rough place", async () => {
    for (let s = 0; s <= POSITION_FRESH_SECONDS; s += 20) {
      pass(20);
      await send(now(SOUTH_1KM, { accuracy: 150 }));
    }
    const offer = await offered();
    expect(offer).toBeDefined();
    expect(await pickupMeters(offer!)).toBeGreaterThan(900);
  });

  it("the app of today (no ageAtSendMs), only places 150 m wide for longer than 300 s: he still gets offers, from the newest one", async () => {
    for (let s = 0; s <= POSITION_FRESH_SECONDS; s += 20) {
      pass(20);
      await send({ ...SOUTH_1KM, measuredAt: ago(), accuracy: 150 });
    }
    const offer = await offered();
    expect(offer).toBeDefined();
    expect(await pickupMeters(offer!)).toBeGreaterThan(900);
  });

  it("the app of today sends the same wide place again for longer than 300 s (measured once): no offer from it, as before", async () => {
    pass(20);
    const same = { ...SOUTH_1KM, measuredAt: ago(), accuracy: 150 };
    for (let s = 0; s <= POSITION_FRESH_SECONDS; s += 20) {
      pass(20);
      await send(same);
    }
    expect(await offered()).toBeUndefined();
  });

  it("Arrived without a place: only a wide one stored is refused as too old; a fresh good one before it counts", async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver, { dropoff: FAR });
    await drive(driver, tripId, "driver_to_pickup");
    await sim.db.deleteFrom("driver_locations").where("driver_id", "=", driver.id).execute();
    pass(20);
    await send(now(PLACES.sergels, { accuracy: 3000 }));
    const arrive = async () => driver.post(`/trips/${tripId}/arrive`, { expectedVersion: (await driver.trip(tripId))["version"] });
    const refused = await arrive();
    expect([refused.status, JSON.stringify(refused.body).includes("position_stale")]).toEqual([409, true]);
    pass(10);
    await send(now(PLACES.sergels));
    pass(10);
    await send(now(FAR, { accuracy: 3000 }));
    expect((await arrive()).status).toBe(200);
  });
});

describe("(d) going online with a wide place", () => {
  it("is allowed; he gets offers from the wide place (owner 26 Dec, answers.md:15, :17)", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
    await sim.db.deleteFrom("driver_locations").execute();
    pass(60);
    const profile = (await driver.get("/driver/profile")).body;
    const res = await driver.post("/driver/availability", { expectedVersion: profile["version"], onlineStatus: "online", location: now(PLACES.nearSergels, { accuracy: 400 }) });
    expect([res.status, res.body["onlineStatus"]]).toEqual([200, "online"]);
    const { tripId } = await rider.book();
    await sim.tick();
    expect(await driver.offerFor(tripId)).toBeDefined();
  });

  it("is also allowed when the last good place is 30 min old (he comes back in a garage); offers come from the wide place, not the old one", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
    pass(1800);
    const profile = (await driver.get("/driver/profile")).body;
    const res = await driver.post("/driver/availability", { expectedVersion: profile["version"], onlineStatus: "online", location: now(PLACES.nearSergels, { accuracy: 400 }) });
    expect([res.status, res.body["reason"]]).toEqual([200, undefined]);
    const { tripId } = await rider.book();
    await sim.tick();
    const offer = await driver.offerFor(tripId);
    expect(offer).toBeDefined();
    const kept = await sim.db.selectFrom("offers").select("pickup_meters").where("offer_id", "=", String(offer!["offerId"])).executeTakeFirstOrThrow();
    expect(Number(kept.pickup_meters)).toBeLessThan(400);
  });
});

describe("(e) an old place from a phone whose clock is ahead", () => {
  it("8 min old, dated now: not fresh for offers", async () => {
    pass(600);
    await send({ ...PLACES.nearSergels, measuredAt: ago(), ageAtSendMs: 480_000 });
    const { tripId } = await rider.book();
    await sim.tick();
    expect(await driver.offerFor(tripId)).toBeUndefined();
  });

  it("a place 60 s old, dated later than the stored one, never replaces the newer place", async () => {
    await onBoard();
    pass(120);
    await send(now(eastOf(10)));
    pass(5);
    await send({ ...eastOf(20), measuredAt: ago(-50), ageAtSendMs: 60_000 });
    expect(Number((await stored()).lng)).toBe(eastOf(10).lng);
  });
});

/** A place just measured by the app of today: no age at sending (contract.json#sendAge.oldApps). */
const today = (at: { lat: number; lng: number }, more: object = {}) => ({ ...at, measuredAt: ago(), ...more });

describe("(f) the app of today, no known width (accuracy 0) and no ageAtSendMs: judged as before", () => {
  it("only such places: the driver gets offers, from his newest place", async () => {
    await sim.db.deleteFrom("driver_locations").execute();
    pass(20);
    await send(today(PLACES.nearSergels, { accuracy: 0 }));
    const { tripId } = await rider.book();
    await sim.tick();
    expect(await driver.offerFor(tripId)).toBeDefined();
  });

  it("on a trip: the car event goes out and the trip shows the place", async () => {
    const { tripId } = await onBoard();
    pass(60);
    await send(today(eastOf(20), { accuracy: 0 }));
    await sim.tick();
    const events = (await sim.db.selectFrom("trip_events").select("location").where("trip_id", "=", tripId).where("kind", "=", "location").execute()).map((e) => JSON.stringify(e));
    expect(events.filter((e) => e.includes(String(eastOf(20).lng)))).not.toEqual([]);
    expect((await rider.trip(tripId))["driverLocation"]).toMatchObject({ lng: eastOf(20).lng, accuracy: 0 });
  });

  it("the driven distance is measured from them", async () => {
    const { tripId } = await onBoard();
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    for (let i = 0; i < 6; i++) {
      pass(60);
      await send(today({ lat: PLACES.sergels.lat + i * 0.01, lng: PLACES.sergels.lng }, { accuracy: 0 }));
    }
    expect((await driven(sim.db, await row(tripId), sim.clock.now)).km).toBeGreaterThan(5);
  });

  it("the road is asked for a gap between two of them", async () => {
    const { tripId } = await onBoard();
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("trip_gap_roads").where("trip_id", "=", tripId).execute();
    for (const lat of [59.34, 59.36]) {
      pass(60);
      await send(today({ lat, lng: 18.06 }, { accuracy: 0 }));
    }
    const router = { route: async () => ({ source: "osrm", distanceMeters: 3000 }) } as unknown as Parameters<typeof snapTripGaps>[1];
    await snapTripGaps(sim.db, router, tripId, (await row(tripId)).boarded_at!);
    expect(await sim.db.selectFrom("trip_gap_roads").select("trip_id").where("trip_id", "=", tripId).execute()).toHaveLength(1);
  });

  it("ended 5 km before the drop-off: ended early, as with a good place", async () => {
    const { tripId } = await onBoard();
    pass(1200);
    await send(today(eastOf(5), { accuracy: 0 }));
    expect((await complete(tripId)).info).toMatchObject({ endedEarly: true });
  });
});

describe("(f) the app of today, a place over 100 m wide after one with no known width: new, as after every good place", () => {
  it("the one before stays the car's place", async () => {
    await sim.db.deleteFrom("driver_locations").execute();
    pass(20);
    await send(today(PLACES.nearSergels, { accuracy: 0 }));
    pass(20);
    await send(today(FAR, { accuracy: 3000 }));
    expect(Number((await stored()).lng)).toBe(PLACES.nearSergels.lng);
  });
});
