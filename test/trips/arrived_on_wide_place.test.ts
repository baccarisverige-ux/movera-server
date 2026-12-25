import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookAndAccept, drive, PLACES, Sim, type Admin, type Driver, type Json, type Res, type Rider } from "../e2e/harness.js";

/**
 * LOC-3 (contract.json#arriveWide, 0.18.310; Rules plan/reports/rider-location/BOSS-READING.md, the last two parts):
 * "Arrived" in a garage or under a roof. The server alone judges the place that comes with the tap. A place above 100 and
 * at most 300 m wide is taken only when the last good place backs it; such an arrival is marked for the admin.
 * The same rule at the pickup and at a middle stop.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const TARGET = PLACES.sergels;
/** Metres north of the pickup / stop. */
const at = (m: number) => ({ lat: TARGET.lat + m / 111_194.9266, lng: TARGET.lng });

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => sim?.stop());
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).where("status", "not in", ["completed", "cancelled"]).execute();
  await sim.db.deleteFrom("offers").execute();
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
  await sim.db.deleteFrom("driver_locations").execute();
  pass(3600);
  sim.driverApps.delete(driver);
  await driver.goOnline(PLACES.nearSergels);
});

const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};
const ago = (s = 0) => new Date(sim.clock.now.getTime() - s * 1000).toISOString();
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const stored = () => sim.db.selectFrom("driver_locations").selectAll().where("driver_id", "=", driver.id).executeTakeFirstOrThrow();

/** A place as the driver app sends it: with its width and its age at sending. */
const place = (meters: number, accuracy: number, age = 0) => ({ ...at(meters), accuracy, measuredAt: ago(age), ageAtSendMs: age * 1000 });
/** The driver's last good place, just measured. */
async function goodPlace(meters: number): Promise<void> {
  const res = await driver.post("/driver/location", { fixes: [place(meters, 5)] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

type Where = { name: string; refused: string; ready: () => Promise<string>; tap: (tripId: string, location?: object) => Promise<Res>; mark: (trip: Json) => unknown; arrivedAt: (trip: Json) => unknown };
const post = async (tripId: string, path: string, location?: object) => {
  const version = (await driver.trip(tripId))["version"];
  return sim.request("POST", path, driver.token, { expectedVersion: version, ...(location ? { location } : {}) }, { headers: { "x-contract-version": "0.18.310" } });
};
const PICKUP: Where = {
  name: "the pickup",
  refused: "not_at_pickup",
  ready: async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver);
    await drive(driver, tripId, "driver_to_pickup");
    pass(60);
    return tripId;
  },
  tap: (tripId, location) => post(tripId, `/trips/${tripId}/arrive`, location),
  mark: (trip) => trip["waiting"]?.arrivedOnWide,
  arrivedAt: (trip) => trip["waiting"]?.arrivedAt,
};
const STOP: Where = {
  name: "a middle stop",
  refused: "not_at_stop",
  ready: async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver);
    await drive(driver, tripId, "in_trip");
    await sim.db.updateTable("trips").set({ stops: JSON.stringify([{ ...TARGET, address: "stop" }]) }).where("trip_id", "=", tripId).execute();
    pass(60);
    return tripId;
  },
  tap: (tripId, location) => post(tripId, `/driver/trips/${tripId}/stops/0/arrive`, location),
  mark: (trip) => trip["stopVisits"]?.[0]?.arrivedOnWide,
  arrivedAt: (trip) => trip["stopVisits"]?.[0]?.arrivedAt,
};

describe.each([PICKUP, STOP])("Arrived on a wide place: $name", (where) => {
  const adminTrip = async (tripId: string): Promise<Json> => {
    const res = await owner.get(`/admin/trips/${tripId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body["trip"] ?? res.body;
  };
  async function refused(tripId: string, location: object, reason = where.refused): Promise<void> {
    const res = await where.tap(tripId, location);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ code: "invalid_transition", reason });
    const t = await row(tripId);
    expect([t.waiting, t.stop_visits ?? []].flat().filter((v) => (v as Json | null)?.["arrivedOnWide"])).toEqual([]);
  }
  /** Taken, and marked in the admin's answer; the driver's and the rider's answers and events never carry the mark. */
  async function taken(tripId: string, location: object, mark: object): Promise<void> {
    const res = await where.tap(tripId, location);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(where.arrivedAt(res.body)).toBe(sim.clock.now.toISOString());
    expect(where.mark(await adminTrip(tripId))).toEqual(mark);
    for (const seen of [res.body, await driver.trip(tripId), await rider.trip(tripId)]) expect(JSON.stringify(seen)).not.toContain("arrivedOnWide");
  }

  it("301 m wide: refused, also with a good place near", async () => {
    const id = await where.ready();
    await goodPlace(120);
    await refused(id, place(0, 301));
  });

  it("wide + the last good place 301 m away: refused", async () => {
    const id = await where.ready();
    await goodPlace(301);
    await refused(id, place(0, 150));
  });

  it("wide + the last good place far and old: refused (a far good place refuses whatever its age)", async () => {
    const id = await where.ready();
    await goodPlace(2000);
    pass(1200);
    await refused(id, place(0, 150));
  });

  it("wide + the last good place near but 10 min 1 s old: refused; 10 min old: taken and marked", async () => {
    const id = await where.ready();
    await goodPlace(120);
    pass(601);
    await refused(id, place(0, 150));
    pass(-1);
    await taken(id, place(0, 150), { accuracy: 150, goodPlaceMeters: 120, goodPlaceAgeSeconds: 600 });
  });

  it("wide + no good place at all: refused", async () => {
    const id = await where.ready();
    await sim.db.deleteFrom("driver_locations").where("driver_id", "=", driver.id).execute();
    await refused(id, place(0, 150));
    expect((await driver.post("/driver/location", { fixes: [place(0, 150)] })).status).toBe(200);
    await refused(id, place(0, 150));
  });

  it("wide + a good place near, 9 min old: taken and marked; the clock starts at the server's time of the tap", async () => {
    const id = await where.ready();
    await goodPlace(120);
    pass(540);
    await taken(id, place(40, 300, 20), { accuracy: 300, goodPlaceMeters: 120, goodPlaceAgeSeconds: 540 });
    if (where === PICKUP) {
      const w = (await row(id)).waiting as Json;
      expect(w["waitFrom"]).toBe(sim.clock.now.toISOString());
      expect(Date.parse(w["freeUntil"])).toBe(sim.clock.now.getTime() + w["freeWaitMin"] * 60_000);
      expect(w["away"]).toBeUndefined();
    }
  });

  it("250 m wide, centre 151 m off: refused; centre 150 m off with a good place near: taken and marked", async () => {
    const id = await where.ready();
    await goodPlace(120);
    pass(60);
    await refused(id, place(151, 250));
    await taken(id, place(149.99, 250), { accuracy: 250, goodPlaceMeters: 120, goodPlaceAgeSeconds: 60 });
  });

  it("width 0 (the phone gave none): refused", async () => {
    const id = await where.ready();
    await goodPlace(120);
    await refused(id, place(0, 0));
  });

  it("a wide place older than the zone's limit when it was sent: refused as too old, whatever the phone's date says", async () => {
    const id = await where.ready();
    await goodPlace(120);
    await refused(id, { ...place(0, 150, 61), measuredAt: ago() }, "position_stale");
  });

  it("a wide place never moves the stored place", async () => {
    const id = await where.ready();
    await goodPlace(120);
    pass(30);
    const before = await stored();
    await where.tap(id, place(0, 150));
    expect(await stored()).toEqual(before);
  });

  it.each([
    ["100 m wide: today's rule, no good place asked for, no mark", () => place(200, 100)],
    ["an app that sends no age: judged as today, no mark", () => ({ ...at(200), accuracy: 150, measuredAt: ago() })],
  ])("%s", async (_name, location) => {
    const id = await where.ready();
    await goodPlace(2000);
    pass(60);
    const res = await where.tap(id, location());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(where.mark(await adminTrip(id))).toBeUndefined();
  });

  it("the back tap while the clock stands still: a wide place needs the good place within the leave distance; then marked", async () => {
    const id = await where.ready();
    await goodPlace(120);
    expect((await where.tap(id, place(0, 5))).status).toBe(200);
    const since = ago();
    const t = await row(id);
    await sim.db.updateTable("trips").set(where === PICKUP ? { waiting: JSON.stringify({ ...(t.waiting as Json), away: { since } }) } : { stop_visits: JSON.stringify((t.stop_visits as Json[]).map((v) => ({ ...v, away: { since } }))) }).where("trip_id", "=", id).execute();
    pass(60);
    await goodPlace(250);
    const res = await where.tap(id, place(0, 150));
    expect([res.status, res.body["reason"]]).toEqual([409, where.refused]);
    pass(60);
    await goodPlace(120);
    pass(60);
    expect((await where.tap(id, place(0, 150))).status).toBe(200);
    expect(where.mark(await adminTrip(id))).toEqual({ accuracy: 150, goodPlaceMeters: 120, goodPlaceAgeSeconds: 60 });
  });
});

it("the live events: the mark is in the admin's stored event, never in the driver's or the rider's stream", async () => {
  const { redactProjection } = await import("../../src/realtime/events.js");
  const id = await PICKUP.ready();
  await goodPlace(120);
  expect((await PICKUP.tap(id, place(0, 150))).status).toBe(200);
  const event = await sim.db.selectFrom("trip_events").selectAll().where("trip_id", "=", id).orderBy("sequence", "desc").limit(20).execute();
  expect(JSON.stringify(event)).toContain("arrivedOnWide");
  for (const e of event.filter((x) => x.projection)) for (const viewer of ["driver", "rider"] as const) expect(JSON.stringify(redactProjection(e.projection as Json, viewer))).not.toContain("arrivedOnWide");
});
