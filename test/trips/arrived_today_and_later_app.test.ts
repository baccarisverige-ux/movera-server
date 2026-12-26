import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";

/**
 * The pickup's Arrived, the automatic arrival, the waiting clock and the no-show, for the two driver apps:
 * "today" sends no age with its places (contract.json#sendAge.oldApps), "later" sends ageAtSendMs. Today's app holds a
 * place wider than 50 m back from the tap. Every answer under "both apps" is the one the server gave before it kept
 * the last good place (step 0234); the last part names what is new.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(0);
});
afterAll(async () => sim?.stop());
/** Every ride is over and the driver is offline: the next ride starts clean. */
async function endRides(): Promise<void> {
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).where("status", "not in", ["completed", "cancelled"]).execute();
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
}
afterEach(endRides);

type App = "today" | "later";
type At = { lat: number; lng: number };
const PICKUP: At = PLACES.sergels;
/** About 2 km from the pickup. */
const AWAY: At = { lat: PLACES.nearSergels.lat + 0.02, lng: PLACES.nearSergels.lng };
const pass = (seconds: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000));
/** One place as the app sends it: `age` seconds old at sending, dated by a phone whose clock is `clock` seconds off. */
const place = (app: App, at: At, accuracy: number, { age = 0, clock = 0 } = {}) => ({
  lat: at.lat, lng: at.lng, accuracy,
  measuredAt: new Date(sim.clock.now.getTime() + (clock - age) * 1000).toISOString(),
  ...(app === "later" ? { ageAtSendMs: age * 1000 } : {}),
});
async function onTheWay(): Promise<string> {
  sim.driverApps.delete(driver);
  pass(3600);
  await driver.goOnline(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await drive(driver, tripId, "driver_to_pickup");
  sim.driverApps.delete(driver);
  return tripId;
}
async function send(fix: object): Promise<void> {
  const res = await driver.post("/driver/location", { fixes: [fix] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await sim.tick();
}
/** A step of the driver app of today (contract 0.18.252 in its header); the answer as "200" or "409 <reason>". */
async function step(tripId: string, path: "arrive" | "no-show", location?: object): Promise<string> {
  const expectedVersion = (await driver.trip(tripId))["version"];
  const res = await sim.request("POST", `/trips/${tripId}/${path}`, driver.token, { expectedVersion, ...(location ? { location } : {}) }, { headers: { "x-contract-version": "0.18.252" } });
  return res.status === 200 ? "200" : `${res.status} ${res.body["reason"]}`;
}
const row = (tripId: string) => sim.db.selectFrom("trips").select(["status", "waiting"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const waitingOf = async (tripId: string) => (await row(tripId)).waiting as { arrivedAt: string; away?: { since: string } };
async function drivesAwayFor60s(tripId: string, app: App, accuracy: number): Promise<void> {
  for (let i = 0; i < 6; i++) {
    pass(10);
    await send(place(app, { lat: AWAY.lat + i * 0.001, lng: AWAY.lng }, accuracy));
  }
  expect((await row(tripId)).status).toBe("arrived");
}

describe.each(["today", "later"] as const)("both apps, as before: the app of %s", (app) => {
  it("Arrived with a good place at the pickup: taken, and the waiting starts at the server's time of the tap", async () => {
    const tripId = await onTheWay();
    expect(await step(tripId, "arrive", place(app, PICKUP, 40))).toBe("200");
    expect((await waitingOf(tripId)).arrivedAt).toBe(sim.clock.now.toISOString());
  });

  it("Arrived with a good place 2 km away: not_at_pickup", async () => {
    expect(await step(await onTheWay(), "arrive", place(app, AWAY, 8))).toBe("409 not_at_pickup");
  });

  it("Arrived with a place 5 min old: that place does not count, the newer stored one does", async () => {
    const tripId = await onTheWay();
    await send(place(app, AWAY, 8));
    pass(5);
    expect(await step(tripId, "arrive", place(app, PICKUP, 8, { age: 300 }))).toBe("409 not_at_pickup");
  });

  it("Arrived from a phone whose clock is 2 min slow: taken", async () => {
    const tripId = await onTheWay();
    expect(await step(tripId, "arrive", place(app, PICKUP, 8, { clock: -120 }))).toBe("200");
  });

  it("Arrived without a place: a stored place up to 100 m wide counts", async () => {
    const tripId = await onTheWay();
    await send(place(app, PICKUP, 100));
    expect((await row(tripId)).status).toBe("driver_to_pickup");
    pass(5);
    expect(await step(tripId, "arrive")).toBe("200");
  });

  it("the automatic arrival: from good places at the pickup, never from wide ones or from one 9 min old", async () => {
    const good = await onTheWay();
    for (let i = 0; i < 4; i++) { pass(6); await send(place(app, PICKUP, 8)); }
    expect((await row(good)).status).toBe("arrived");
    for (const [accuracy, age] of [[150, 0], [8, 540]] as const) {
      await endRides();
      const tripId = await onTheWay();
      for (let i = 0; i < 4; i++) { pass(6); await send(place(app, PICKUP, accuracy, { age })); }
      expect((await row(tripId)).status, `width ${accuracy}, age ${age}`).toBe("driver_to_pickup");
    }
  });

  it("the waiting clock stands still after good places 2 km away, and goes on through wide ones", async () => {
    const left = await onTheWay();
    expect(await step(left, "arrive", place(app, PICKUP, 8))).toBe("200");
    await drivesAwayFor60s(left, app, 8);
    expect((await waitingOf(left)).away).toBeDefined();
    expect(await step(left, "no-show")).toMatch(/^409 /);

    await endRides();
    const stayed = await onTheWay();
    expect(await step(stayed, "arrive", place(app, PICKUP, 8))).toBe("200");
    await drivesAwayFor60s(stayed, app, 400);
    expect((await waitingOf(stayed)).away).toBeUndefined();
    pass(1800);
    expect(await step(stayed, "no-show")).toBe("200");
  });
});

describe("what is new", () => {
  it("the later app: a place 5 min old is old also when the phone's clock is 5 min fast", async () => {
    const tripId = await onTheWay();
    await send(place("later", AWAY, 8));
    pass(5);
    expect(await step(tripId, "arrive", place("later", PICKUP, 8, { age: 300, clock: 300 }))).toBe("409 not_at_pickup");
  });

  it.each(["today", "later"] as const)("the app of %s, Arrived without a place: the last good place counts, not a newer wide one", async (app) => {
    const near = await onTheWay();
    await send(place(app, PICKUP, 80));
    pass(10);
    await send(place(app, AWAY, 250));
    pass(5);
    expect(await step(near, "arrive")).toBe("200");
    await endRides();

    const far = await onTheWay();
    await send(place(app, AWAY, 8));
    pass(10);
    await send(place(app, PICKUP, 250));
    pass(5);
    expect(await step(far, "arrive")).toBe("409 not_at_pickup");
  });

  it("the later app: places with no known width (accuracy 0) make no automatic arrival; the driver's own tap is taken", async () => {
    const tripId = await onTheWay();
    for (let i = 0; i < 4; i++) { pass(6); await send(place("later", PICKUP, 0)); }
    expect((await row(tripId)).status).toBe("driver_to_pickup");
    pass(5);
    expect(await step(tripId, "arrive", place("later", PICKUP, 8))).toBe("200");
  });
});

describe("the app of today with no known width (accuracy 0), as before", () => {
  it("four such places at the pickup: the automatic arrival", async () => {
    const tripId = await onTheWay();
    for (let i = 0; i < 4; i++) { pass(6); await send(place("today", PICKUP, 0)); }
    expect((await row(tripId)).status).toBe("arrived");
  });

  it("Arrived without a place: the stored one counts", async () => {
    const tripId = await onTheWay();
    await send(place("today", PICKUP, 0));
    pass(5);
    expect(await step(tripId, "arrive")).toBe("200");
  });

  it("the waiting clock stands still after such places 2 km away", async () => {
    const tripId = await onTheWay();
    expect(await step(tripId, "arrive", place("today", PICKUP, 8))).toBe("200");
    await drivesAwayFor60s(tripId, "today", 0);
    expect((await waitingOf(tripId)).away).toBeDefined();
  });

  it("such a place at the drop-off: 'almost there'", async () => {
    const tripId = await onTheWay();
    await drive(driver, tripId, "in_trip");
    pass(600);
    await send(place("today", PLACES.medborgar, 0));
    expect((await row(tripId)).status).toBe("approaching_dropoff");
  });
});
