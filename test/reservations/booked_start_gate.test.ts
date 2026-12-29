import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * W1-14: a booked ride kept for later (reservation.held) starts by the booked-start rule on every door: POST
 * /trips/{tripId}/head-to-pickup answers and does the same as POST /driver/reservations/{tripId}/start
 * (contract.json#bookLater.driver.start). A live ride and a booked ride that is not kept for later: as before.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;
let b: Driver;
let owner: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, PLACES.odenplan);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  // Nothing of the case before is left: its trips are closed, their offers and the drivers are free again.
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await sim.db.updateTable("drivers").set({ online_status: "online" }).where("online_status", "=", "on_trip").execute();
  await jump(6 * 3600);
  await rider.get("/rider/profile"); // the clock jumped hours: the app refreshes its token first
  owner = await sim.admin("super");
});

async function jump(seconds: number) {
  sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000);
  for (const d of [a, b]) if (d.position) await d.heartbeat();
  await sim.tick();
}
const minutes = (m: number) => new Date(sim.clock.now.getTime() + m * 60_000).toISOString();
const beforePickup = (trip: Json, m: number) => jump((Date.parse(trip.scheduledAt as string) - m * 60_000 - sim.clock.now.getTime()) / 1000);
async function book(at: string): Promise<Json> {
  const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body.quotes[0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
/** A ride for +3 h, given by the admin as an Exclusive offer and accepted by driver a: kept for later. */
async function kept(): Promise<Json> {
  const trip = await book(minutes(180));
  const version = (await owner.get(`/admin/trips/${trip.tripId}`)).body.version;
  const given = await owner.tripCommand(trip.tripId, "assign", { expectedVersion: version, driverId: a.id });
  expect(given.status, JSON.stringify(given.body)).toBe(200);
  const accepted = await a.accept((await a.offerFor(trip.tripId))!);
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  expect(await stateNow(trip.tripId)).toMatchObject({ status: "accepted", held: true, driver: "online" });
  return trip;
}
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const timers = async (tripId: string) => (await sim.db.selectFrom("timers").select(["kind", "ref_id"]).where("ref_id", "like", `${tripId}%`).execute()).map((t) => `${t.kind}${t.ref_id.slice(tripId.length)}`).sort();
/** What a start changes: the trip, the driver, the ETA and the timers of the ride. */
async function stateNow(tripId: string, driver: Driver = a) {
  const trip = await row(tripId);
  const d = await sim.db.selectFrom("drivers").select("online_status").where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
  return { status: trip.status as string, held: (trip.reservation as Json | null)?.held, driver: d.online_status as string, etaTarget: (trip.eta as Json | null)?.target ?? null, timers: await timers(tripId) };
}
const generic = (d: Driver, tripId: string) => d.command(tripId, "head-to-pickup");
const booked = (tripId: string) => a.post(`/driver/reservations/${tripId}/start`, {});

describe("W1-14: head-to-pickup of a booked ride kept for later follows the booked-start rule", () => {
  it("before the start time: 409 reservation_too_early with the driver's projection, and nothing changed", async () => {
    const trip = await kept();
    const before = await stateNow(trip.tripId);
    const { version, sequence } = await row(trip.tripId);
    const res = await generic(a, trip.tripId);
    expect({ status: res.status, reason: res.body.reason }).toEqual({ status: 409, reason: "reservation_too_early" });
    expect(res.body).toMatchObject({ code: "conflict", projection: { tripId: trip.tripId, status: "accepted", version } });
    expect(await stateNow(trip.tripId)).toEqual(before);
    expect(await row(trip.tripId)).toMatchObject({ version, sequence });
    // The rider sees no car on the way; the driver still gets live rides.
    expect((await rider.trip(trip.tripId)).status).toBe("accepted");
    expect((await a.get("/driver/profile")).body.onlineStatus).toBe("online");
    // The other door says the same.
    expect((await booked(trip.tripId)).body.reason).toBe(res.body.reason);
  });

  it("the same for a ride the driver took from Scheduled rides; one minute before the start time is still too early", async () => {
    const trip = await book(minutes(180));
    expect((await a.post(`/driver/reservations/${trip.tripId}/accept`, {})).status).toBe(200);
    await beforePickup(trip, 61);
    expect((await generic(a, trip.tripId)).body).toMatchObject({ reason: "reservation_too_early" });
    await beforePickup(trip, 60);
    expect((await generic(a, trip.tripId)).body).toMatchObject({ status: "driver_to_pickup" });
  });

  it("in time: 200 and the full booked start, the same as the booked ride's own start", async () => {
    const one = await kept();
    await beforePickup(one, 60);
    const before = await stateNow(one.tripId);
    expect((await booked(one.tripId)).status).toBe(200);
    const byBooked = await stateNow(one.tripId);
    expect(byBooked).toMatchObject({ status: "driver_to_pickup", held: false, driver: "on_trip" });
    expect(byBooked.timers).not.toEqual(before.timers);
    await a.command(one.tripId, "cancel", { reasonCode: "scheduled_other" });

    const two = await kept();
    await beforePickup(two, 60);
    const res = await generic(a, two.tripId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ tripId: two.tripId, status: "driver_to_pickup" });
    expect(await stateNow(two.tripId)).toEqual(byBooked);
  });

  it("in time but on another trip or offline: refused as the booked start refuses it, and the ride stays kept", async () => {
    const trip = await kept();
    await beforePickup(trip, 60);
    const live = await rider.book();
    // The live ride is his current trip (set in the database: so near a booked ride the search may leave him out).
    await sim.db.updateTable("trips").set({ status: "accepted", driver_id: a.id }).where("trip_id", "=", live.tripId).execute();
    expect((await generic(a, trip.tripId)).body).toMatchObject({ code: "conflict", reason: "driver_on_trip" });
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", live.tripId).execute();
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", a.id).execute();
    expect((await generic(a, trip.tripId)).body).toMatchObject({ code: "conflict", reason: "driver_not_available" });
    expect(await stateNow(trip.tripId)).toMatchObject({ status: "accepted", held: true, driver: "offline" });
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", a.id).execute();
  });

  it("the version rule and the owner rule stay: an old version is refused, another driver finds no such trip", async () => {
    const trip = await kept();
    await beforePickup(trip, 60);
    const version = (await row(trip.tripId)).version;
    expect((await a.post(`/trips/${trip.tripId}/head-to-pickup`, { expectedVersion: version - 1 })).body).toMatchObject({ code: "version_mismatch" });
    expect((await b.post(`/trips/${trip.tripId}/head-to-pickup`, { expectedVersion: version })).status).toBe(404);
    expect((await row(trip.tripId)).status).toBe("accepted");
    // The same tap sent twice (the same key) is one start.
    const first = await a.post(`/trips/${trip.tripId}/head-to-pickup`, { expectedVersion: version }, "w114-same-key-0001");
    const again = await a.post(`/trips/${trip.tripId}/head-to-pickup`, { expectedVersion: version }, "w114-same-key-0001");
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.body).toEqual(first.body);
  });
});

describe("W1-14: everything else heads to the pickup as before", () => {
  /** The first open offer of the trip, accepted by the driver who has it. */
  async function taken(tripId: string): Promise<Driver> {
    await sim.tick();
    for (const d of [a, b]) {
      const offer = await d.offerFor(tripId);
      if (!offer) continue;
      expect((await d.accept(offer)).status).toBe(200);
      return d;
    }
    throw new Error(`no offer for ${tripId}`);
  }

  it("a live ride", async () => {
    const { tripId } = await rider.book();
    const d = await taken(tripId);
    const before = await stateNow(tripId, d);
    expect(before).toMatchObject({ status: "accepted", driver: "on_trip" });
    expect((await generic(d, tripId)).status).toBe(200);
    expect(await stateNow(tripId, d)).toEqual({ ...before, status: "driver_to_pickup" });
  });

  it("a booked ride taken in the search (not kept for later)", async () => {
    const trip = await book(minutes(20));
    const d = await taken(trip.tripId);
    const before = await stateNow(trip.tripId, d);
    expect(before).toMatchObject({ status: "accepted", driver: "on_trip" });
    expect(before.held).not.toBe(true);
    expect((await generic(d, trip.tripId)).status).toBe(200);
    expect(await stateNow(trip.tripId, d)).toEqual({ ...before, status: "driver_to_pickup" });
  });
});
