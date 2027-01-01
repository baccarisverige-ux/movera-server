import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * W1-14: a booked ride whose new time is before its search is kept for later: its driver is free and the booked-start rule
 * starts it. A driver whose booked ride goes back is free.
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
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const timers = async (tripId: string) => (await sim.db.selectFrom("timers").select(["kind", "ref_id"]).where("ref_id", "like", `${tripId}%`).execute()).map((t) => `${t.kind}${t.ref_id.slice(tripId.length)}`).sort();
const dueAt = async (tripId: string) => Object.fromEntries((await sim.db.selectFrom("timers").select(["kind", "due_at"]).where("ref_id", "like", `${tripId}%`).execute()).map((t) => [t.kind, t.due_at.toISOString()]));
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

const keep = async (d: Driver, tripId: string, yes = true) => expect((await d.post(`/driver/reservations/${tripId}/keep`, { keep: yes })).status).toBe(200);

const zone = (search: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), dispatchBeforeMin: search, exclusiveBeforeMin: search, radarBeforeMin: search, freeChangeBeforeMin: 60 } }));
/** The driver's current trip. */
async function wonEarly() {
  await zone(90);
  const trip = await book(minutes(180));
  await beforePickup(trip, 85);
  const d = await won(trip.tripId);
  expect(await both(trip.tripId, d)).toEqual(STARTED);
  expect((await stateNow(trip.tripId, d)).driver).toBe("on_trip");
  return { tripId: trip.tripId as string, d };
}
const online = async (d: Driver) => (await sim.db.selectFrom("drivers").select("online_status").where("driver_id", "=", d.id).executeTakeFirstOrThrow()).online_status;
const kinds = async (subjectId: string, tripId: string) => (await sim.db.selectFrom("notifications").select("kind").where("subject_id", "=", subjectId).where("trip_id", "=", tripId).execute()).map((n) => n.kind as string);

describe("W1-14: a booked ride whose new time is before its search", () => {
  it("is kept for later, and the driver is free: no ETA, only his answer is waited for", async () => {
    const { tripId, d } = await wonEarly();
    await reschedule(tripId, minutes(300));
    expect(await both(tripId, d)).toEqual(KEPT);
    expect(await stateNow(tripId, d)).toEqual({ status: "accepted", held: true, driver: "online", etaTarget: null, timers: ["resv_change_ask", "resv_dispatch", "resv_no_driver", "resv_no_driver_stop", "resv_overdue", "resv_rider_reminder"] });
    expect(await dueAt(tripId)).toEqual({ resv_change_ask: minutes(15), resv_dispatch: minutes(300 - 90), resv_no_driver: minutes(300 - 10), resv_no_driver_stop: minutes(300 + 15), resv_overdue: minutes(300), resv_rider_reminder: minutes(300 - 60) });
    // The same question as on every changed ride a driver holds, once; the rider's booked card, without a driver on his way.
    expect((await kinds(d.id, tripId)).filter((k) => k === "reservation_change_ask")).toHaveLength(1);
    expect((await d.get(`/trips/${tripId}`)).body.reservation.changeAsk.until).toBeTruthy();
    const seen = await rider.trip(tripId);
    expect(seen).toMatchObject({ status: "accepted", reservation: { mode: "list" } });
    expect(seen.driver ?? null).toBeNull();
    expect(seen.eta ?? null).toBeNull();
  });

  it("head-to-pickup follows the booked-start rule; his Yes plans it as a ride from Scheduled rides", async () => {
    const { tripId, d } = await wonEarly();
    await reschedule(tripId, minutes(300));
    expect((await generic(d, tripId)).body).toMatchObject({ code: "conflict", reason: "reservation_too_early" });
    await keep(d, tripId);
    expect(await both(tripId, d)).toEqual(KEPT);
    const other = await book(minutes(400));
    expect((await take(d, other.tripId)).status).toBe(200);
    // Without the Home popup of a ride nobody took yet (it does nothing on a taken one).
    expect((await stateNow(tripId, d)).timers).toEqual((await stateNow(other.tripId, d)).timers.filter((t) => t !== "resv_popup"));
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", other.tripId).execute();
    await beforePickup({ scheduledAt: (await rider.trip(tripId)).scheduledAt }, 60);
    expect((await generic(d, tripId)).body).toMatchObject({ status: "driver_to_pickup" });
    expect(await stateNow(tripId, d)).toMatchObject({ held: false, driver: "on_trip" });
  });

  it("he gets live rides", async () => {
    const { tripId, d } = await wonEarly();
    const other = d === a ? b : a;
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", other.id).execute();
    await reschedule(tripId, minutes(300));
    const live = await rider.book();
    await sim.tick();
    expect(await d.offerFor(live.tripId)).toBeTruthy();
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", other.id).execute();
  });

  it("his No: back to the list and he is free", async () => {
    const { tripId, d } = await wonEarly();
    await reschedule(tripId, minutes(300));
    await keep(d, tripId, false);
    expect((await row(tripId)).status).toBe("requested");
    expect(await online(d)).toBe("online");
  });

  it("a new time inside its search: his current trip; after his No he is free", async () => {
    const { tripId, d } = await wonEarly();
    await reschedule(tripId, minutes(80));
    expect(await both(tripId, d)).toEqual(STARTED);
    expect(await online(d)).toBe("on_trip");
    await keep(d, tripId, false);
    expect((await row(tripId)).status).toBe("searching");
    expect(await online(d)).toBe("online");
  });

  it("on the way to the pickup: no change, nothing moves", async () => {
    const { tripId, d } = await wonEarly();
    expect((await generic(d, tripId)).status).toBe(200);
    const before = await stateNow(tripId, d);
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(300) })).body.quotes[0];
    const res = await rider.post(`/trips/${tripId}/reschedule`, { quoteId: quote.quoteId, expectedVersion: (await row(tripId)).version });
    expect(res.body).toMatchObject({ code: "conflict", reason: "not_a_reservation" });
    expect(await stateNow(tripId, d)).toEqual(before);
  });

  it("the default zone: no change after the change time, nothing moves", async () => {
    await zone(30);
    const trip = await book(minutes(180));
    await beforePickup(trip, 20);
    const d = await won(trip.tripId);
    const before = await stateNow(trip.tripId, d);
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(300) })).body.quotes[0];
    const res = await rider.post(`/trips/${trip.tripId}/reschedule`, { quoteId: quote.quoteId, expectedVersion: (await row(trip.tripId)).version });
    expect(res.body).toMatchObject({ code: "conflict", reason: "change_too_late" });
    expect(await stateNow(trip.tripId, d)).toEqual(before);
  });
});

describe("W1-14: a driver whose booked ride goes back is free", () => {
  const doors: Record<string, (d: Driver, tripId: string, expectedVersion: number) => Promise<{ status: number; body: Json }>> = {
    "his give-back": (d, tripId) => d.post(`/driver/reservations/${tripId}/release`, { reasonCode: "scheduled_other" }),
    "the admin's unassign": (_d, tripId, expectedVersion) => owner.post(`/admin/trips/${tripId}/reservation/unassign`, { expectedVersion, reason: "Test" }),
    "the admin's reassign": (_d, tripId, expectedVersion) => owner.tripCommand(tripId, "reassign", { expectedVersion, reasonCode: "admin_operational", note: "Test" }),
  };
  for (const [name, door] of Object.entries(doors)) {
    it(`${name}: his current trip`, async () => {
      await zone(30);
      const trip = await book(minutes(20));
      const d = await won(trip.tripId);
      expect(await online(d)).toBe("on_trip");
      const res = await door(d, trip.tripId, (await row(trip.tripId)).version);
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      expect((await row(trip.tripId)).driver_id).toBeNull();
      expect(await online(d)).toBe("online");
    });

    it(`${name}: a ride kept for later leaves his current trip, and his place in the line, as they are`, async () => {
      await zone(30);
      const trip = await book(minutes(180));
      expect((await take(a, trip.tripId)).status).toBe(200);
      const free = () => sim.db.selectFrom("drivers").select(["online_status", "last_free_at"]).where("driver_id", "=", a.id).executeTakeFirstOrThrow();
      const before = await free();
      const res = await door(a, trip.tripId, (await row(trip.tripId)).version);
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      expect(await free()).toEqual(before);
    });
  }
});
