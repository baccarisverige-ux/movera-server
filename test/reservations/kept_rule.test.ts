import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * W1-14: which accepted booked rides are kept for later. The server says trips.reservation.held; the driver app reads it
 * from the driver's projection (kept_for_later.dart). Every way a ride gets there, side by side; and every other step
 * straight from accepted on a kept ride.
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
/** The driver app's rule (movera-driver-app lib/core/scheduled/kept_for_later.dart keptForLater). */
const appRule = (p: Json) => p.kind === "scheduled" && p.status === "accepted" && p.reservation?.mode === "list" && Date.parse(p.reservation.dispatchAt) > Date.parse(p.updatedAt);
type Look = { app: boolean; server: boolean };
/** Both rules on the ride as it is now: what the app reads in the driver's projection, and what the server keeps. */
async function both(tripId: string, d: Driver = a): Promise<Look> {
  const p = (await d.get(`/trips/${tripId}`)).body;
  expect(p.status).toBe("accepted");
  return { app: appRule(p), server: ((await row(tripId)).reservation as Json).held === true };
}
const KEPT: Look = { app: true, server: true };
const STARTED: Look = { app: false, server: false };
async function reschedule(tripId: string, at: string) {
  const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body.quotes[0];
  const res = await rider.post(`/trips/${tripId}/reschedule`, { quoteId: quote.quoteId, expectedVersion: (await row(tripId)).version });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const take = (d: Driver, tripId: string) => d.post(`/driver/reservations/${tripId}/accept`, {});
async function won(tripId: string): Promise<Driver> {
  await sim.tick();
  for (const d of [a, b]) {
    const offer = await d.offerFor(tripId);
    if (!offer) continue;
    expect((await d.accept(offer)).status).toBe(200);
    return d;
  }
  throw new Error("no offer");
}

const giveBack = async (d: Driver, tripId: string) => expect((await d.post(`/driver/reservations/${tripId}/release`, { reasonCode: "scheduled_other" })).status).toBeLessThan(300);
const keep = async (d: Driver, tripId: string) => expect((await d.post(`/driver/reservations/${tripId}/keep`, { keep: true })).status).toBe(200);

describe("W1-14: the app and the server call the same booked rides kept for later", () => {
  it("taken from the list early: kept, also after its search time and after its pickup time", async () => {
    const trip = await book(minutes(180));
    expect((await take(a, trip.tripId)).status).toBe(200);
    expect(await both(trip.tripId)).toEqual(KEPT);
    for (const m of [61, 40, 25, 1, -5, -30]) {
      await beforePickup(trip, m);
      expect(await both(trip.tripId), `${m} min before the pickup`).toEqual(KEPT);
    }
  });

  it("given by the admin early: kept", async () => {
    expect(await both((await kept()).tripId)).toEqual(KEPT);
  });

  it("after the search time it cannot be taken from the list any more", async () => {
    const trip = await book(minutes(180));
    await beforePickup(trip, 20);
    expect((await take(a, trip.tripId)).body).toMatchObject({ code: "conflict", reason: "reservation_in_dispatch" });
  });

  it("won in the search, booked long before or just now: started, not kept", async () => {
    const early = await book(minutes(180));
    await beforePickup(early, 20);
    const one = await won(early.tripId);
    expect(await both(early.tripId, one)).toEqual(STARTED);
    await one.command(early.tripId, "cancel", { reasonCode: "scheduled_other" });
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", early.tripId).execute();
    const soon = await book(minutes(20));
    expect(await both(soon.tripId, await won(soon.tripId))).toEqual(STARTED);
  });

  it("given back: kept by the next one who takes it from the list, started by the one who wins it in the search", async () => {
    const one = await book(minutes(180));
    await take(a, one.tripId);
    await giveBack(a, one.tripId);
    expect((await take(b, one.tripId)).status).toBe(200);
    expect(await both(one.tripId, b)).toEqual(KEPT);
    const two = await book(minutes(200));
    await take(a, two.tripId);
    await giveBack(a, two.tripId);
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", one.tripId).execute();
    await beforePickup(two, 20);
    expect(await both(two.tripId, await won(two.tripId))).toEqual(STARTED);
  });

  it("a new time after the accept: kept before and after his answer", async () => {
    const trip = await book(minutes(180));
    await take(a, trip.tripId);
    for (const m of [300, 31]) {
      await reschedule(trip.tripId, minutes(m));
      expect(await both(trip.tripId), `moved to ${m} min, not answered`).toEqual(KEPT);
      await keep(a, trip.tripId);
      expect(await both(trip.tripId), `moved to ${m} min, answered`).toEqual(KEPT);
    }
  });

  it("moved so near that its search time is past: the app reads started, the server still decides by the booked-start rule", async () => {
    const trip = await book(minutes(180));
    await take(a, trip.tripId);
    await reschedule(trip.tripId, minutes(20));
    expect(await both(trip.tripId)).toEqual({ app: false, server: true });
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", a.id).execute();
    expect((await generic(a, trip.tripId)).body).toMatchObject({ reason: "driver_not_available" });
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", a.id).execute();
    expect((await generic(a, trip.tripId)).body).toMatchObject({ status: "driver_to_pickup" });
  });
});

describe("W1-14: no other step starts a ride kept for later", () => {
  for (const step of ["arrive", "board", "start"] as const) {
    it(`${step}: refused before and after its start time, and nothing changed`, async () => {
      const trip = await kept();
      for (const m of [120, 50]) {
        await beforePickup(trip, m);
        const before = await stateNow(trip.tripId);
        const { version, sequence } = await row(trip.tripId);
        expect((await a.command(trip.tripId, step)).body).toMatchObject({ code: "invalid_transition", projection: { status: "accepted" } });
        expect(await stateNow(trip.tripId)).toEqual(before);
        expect(await row(trip.tripId)).toMatchObject({ version, sequence });
      }
    });
  }
});
