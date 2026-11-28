import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drive, fakeOsrm, PLACES, Sim, type Driver, type Json } from "./harness.js";

/**
 * Owner 2026-11-28 (Rules decisions/session-2026-11-06.md end): the trip radar hold = stop new trips AND go offline after the trip.
 * Hold again (radar ON) or the banner "Ångra" (availability online) = new trips back on AND offline-after-trip cancelled.
 * Contract v0.18.181 (contract.json#nextTripsSwitch) reverses the 2026-11-11 behaviour (radar off only stopped next trips; the
 * trip end put him back online). Older rules: (decisions/driver-g15.md, job 5 answer 2026-11-05, contract.json#afterTestRules.bookedNext): a driver on a trip
 * gets only Exclusive offers (live or booked), never Radar, and only once the rider is on board and he has driven at
 * least minRouteDonePct (70) % of the route. v0.18.65 §86 (contract.json#nextTripsSwitch): the trip sheet's radar
 * "stop next trips" reaches the server: no on-trip offers while it is off (fail-before: the server kept sending them,
 * only the phone hid them; POST /driver/next-trips was 404).
 */

let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let a: Driver;
let b: Driver;
const ENDED = ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"];

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-11T05:00:00Z") });
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, PLACES.odenplan);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ENDED as never).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  // Only A is around (B offline), so every offer of a case is A's or nobody's.
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
  await sim.db.updateTable("drivers").set({ online_status: "online", online_since: sim.clock.now, offline_after_trip: false, next_trips_off: false }).where("driver_id", "=", a.id).execute();
  await jump(3600);
  await a.moveTo(PLACES.nearSergels);
  await sim.tick();
});

async function jump(seconds: number) {
  sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000);
  if (a.position) await a.heartbeat();
  await sim.tick();
}
const profile = async (d: Driver) => (await d.get("/driver/profile")).body as Json;
const nextTrips = (d: Driver, on: boolean) => d.post("/driver/next-trips", { on });
const kindsTo = async (driverId: string, tripId: string) =>
  (await sim.db.selectFrom("offers").select("kind").where("driver_id", "=", driverId).where("trip_id", "=", tripId).execute()).map((o) => o.kind);
/** A live trip for A, accepted and driven until `until`. */
async function liveTrip(until: "arrived" | "in_trip"): Promise<Json> {
  const trip = await (await sim.rider(1)).book();
  await sim.tick();
  const offer = await a.offerFor(trip.tripId);
  expect(offer, "A gets the live offer").toBeDefined();
  expect((await a.accept(offer!)).status).toBe(200);
  await drive(a, trip.tripId, until);
  return trip;
}
async function complete(tripId: string) {
  await a.moveTo(PLACES.medborgar);
  const pv = (await a.get(`/driver/trips/${tripId}/complete-preview`)).body;
  const done = await a.command(tripId, "complete", { previewId: pv.previewId, cashCollected: pv.cashDue });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}

describe("v0.18.181 trip radar hold = no new trips + offline after the trip (owner 2026-11-28)", () => {
  it("R1: hold OFF on the trip sets offline-after-trip; the trip end puts him offline and no new offer comes", async () => {
    const live = await liveTrip("in_trip");
    const off = (await nextTrips(a, false)).body as Json;
    expect(off, "the hold schedules offline after the trip").toMatchObject({ onlineStatus: "on_trip", nextTripsOff: true, offlineAfterTrip: true });
    await complete(live.tripId);
    expect(await profile(a), "trip ended: offline").toMatchObject({ onlineStatus: "offline", offlineReason: "after_trip", offlineAfterTrip: false, nextTripsOff: false });
    await a.moveTo(PLACES.nearSergels);
    const ride = await (await sim.rider(2)).book();
    for (let i = 0; i < 3; i++) await jump(20);
    expect(await kindsTo(a.id, ride.tripId), "offline: no offers").toEqual([]);
  });

  it("R3 undo: hold OFF then hold ON clears both; the trip end stays online and offers come again", async () => {
    const live = await liveTrip("in_trip");
    await nextTrips(a, false);
    const on = (await nextTrips(a, true)).body as Json;
    expect(on).toMatchObject({ onlineStatus: "on_trip", nextTripsOff: false, offlineAfterTrip: false });
    await complete(live.tripId);
    expect(await profile(a)).toMatchObject({ onlineStatus: "online", offlineAfterTrip: false, nextTripsOff: false });
    const row = await sim.db.selectFrom("drivers").select("offline_after_trip").where("driver_id", "=", a.id).executeTakeFirstOrThrow();
    expect(row.offline_after_trip).toBe(false);
    await a.moveTo(PLACES.nearSergels);
    const ride = await (await sim.rider(2)).book();
    await sim.tick();
    expect(await a.offerFor(ride.tripId), "online again: offers resume").toBeDefined();
  });

  it("R3 (not locked): after Trip settings 'Go offline after this trip', hold ON turns trips on and cancels the offline plan", async () => {
    const live = await liveTrip("in_trip");
    const pv = await profile(a);
    const sched = await a.post("/driver/availability", { expectedVersion: pv["version"], onlineStatus: "offline" });
    expect(sched.body).toMatchObject({ onlineStatus: "on_trip", offlineAfterTrip: true });
    const on = (await nextTrips(a, true)).body as Json;
    expect(on, "hold ON undoes the pending offline").toMatchObject({ nextTripsOff: false, offlineAfterTrip: false });
    await complete(live.tripId);
    expect(await profile(a)).toMatchObject({ onlineStatus: "online" });
  });

  it("banner Ångra (availability online on the trip) after a hold OFF clears next_trips_off AND offline_after_trip in one go", async () => {
    const live = await liveTrip("in_trip");
    const off = (await nextTrips(a, false)).body as Json;
    expect(off).toMatchObject({ nextTripsOff: true, offlineAfterTrip: true });
    const undo = await a.post("/driver/availability", { expectedVersion: off["version"], onlineStatus: "online" });
    expect(undo.status, JSON.stringify(undo.body)).toBe(200);
    expect(undo.body).toMatchObject({ onlineStatus: "on_trip", nextTripsOff: false, offlineAfterTrip: false });
    await complete(live.tripId);
    expect(await profile(a)).toMatchObject({ onlineStatus: "online" });
  });

  it("the same hold again changes nothing (idempotent, same version)", async () => {
    await liveTrip("in_trip");
    const off = (await nextTrips(a, false)).body as Json;
    expect((await nextTrips(a, false)).body).toMatchObject({ nextTripsOff: true, offlineAfterTrip: true, version: off["version"] });
  });
});
