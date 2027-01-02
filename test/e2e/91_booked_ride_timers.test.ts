import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { dispatchHandlers, withdrawHandler } from "../../src/dispatch/runtime.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { OsrmRouter } from "../../src/maps/routing.js";
import { pricingHandlers } from "../../src/pricing/surge.js";
import { heardAgainAt, setOfflineWithoutPosition } from "../../src/drivers/presence.js";
import { offlineIfDocumentsExpired } from "../../src/drivers/reminders.js";
import { rideHandlers, takeBackNotHeading } from "../../src/trips/ride.js";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * A booked ride without a driver is searched on time and ends with "no driver found" noDriverStopAfterMin (15 min) after its
 * pickup time (contract.json#bookLater.plan, .noDriver, P17), whatever happened to it before. `check` holds after every step.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;
let b: Driver;
let owner: Admin;
let open: string[] = [];
const OVER = ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"] as const;
const RIDER_TIMERS = ["resv_dispatch", "resv_no_driver", "resv_no_driver_stop", "resv_overdue", "resv_rider_reminder"];
let STOP_AFTER = 15;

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
  open = [];
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", [...OVER]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await sim.db.deleteFrom("timers").where("kind", "like", "resv_%").execute();
  await fresh(6 * 60);
});

/** Hours later, both drivers online and near, everybody signed in. */
async function fresh(min: number) {
  sim.clock.now = new Date(sim.clock.now.getTime() + min * 60_000);
  await sim.db.updateTable("drivers").set({ account_status: "active", online_status: "online", offline_after_trip: false }).where("driver_id", "in", [a.id, b.id]).execute();
  await a.moveTo(PLACES.nearSergels);
  await b.moveTo(PLACES.odenplan);
  await tick();
  await rider.get("/rider/profile");
  owner = await sim.admin("super");
}
const minutes = (m: number) => new Date(sim.clock.now.getTime() + m * 60_000).toISOString();
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const state = async (tripId: string) => (await row(tripId)).reservation as Json;
const timers = async (tripId: string) => (await sim.db.selectFrom("timers").select(["kind", "due_at"]).where("ref_id", "like", `${tripId}%`).orderBy("kind").execute()).map((t) => ({ kind: t.kind, due: t.due_at.toISOString() }));
const riderTimers = async (tripId: string) => (await timers(tripId)).filter((t) => RIDER_TIMERS.includes(t.kind));
const told = async (id: string, tripId: string, kind: string) => (await sim.db.selectFrom("notifications").select("kind").where("subject_id", "=", id).where("trip_id", "=", tripId).where("kind", "=", kind).execute()).length;
const offers = async (tripId: string) => (await sim.db.selectFrom("offers").select("offer_id").where("trip_id", "=", tripId).execute()).length;
const online = async (d: Driver) => (await sim.db.selectFrom("drivers").select("online_status").where("driver_id", "=", d.id).executeTakeFirstOrThrow()).online_status;

/** No booked ride that is not over waits without a driver and without something that will move it and end it. */
async function check() {
  for (const tripId of open) {
    const t = await row(tripId);
    if ((OVER as readonly string[]).includes(t.status) || t.driver_id) continue;
    const kinds = (await timers(tripId)).map((x) => x.kind);
    const why = `${tripId} ${t.status} ${JSON.stringify(kinds)}`;
    expect(kinds.some((k) => ["resv_dispatch", "resv_no_driver_stop", "dispatch_round"].includes(k)), `nothing will move it: ${why}`).toBe(true);
    expect(kinds, `nothing will end it: ${why}`).toContain("resv_no_driver_stop");
    expect((t.reservation as Json | null)?.changeAsk ?? null, `a question without a driver: ${why}`).toBeNull();
    expect(kinds).not.toContain("resv_change_ask");
  }
}
async function tick() {
  await sim.tick();
  await check();
  for (const tripId of open) {
    const t = await row(tripId);
    if (!t.driver_id && sim.clock.now.getTime() >= t.scheduled_at!.getTime() + STOP_AFTER * 60_000) expect([...OVER], `past its end and not over: ${tripId} ${t.status}`).toContain(t.status);
  }
}
async function pass(min: number) {
  for (let i = 0; i < min; i++) {
    sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
    await a.heartbeat();
    await b.heartbeat();
    await tick();
  }
}
const passTo = (at: string, plus: number) => pass(Math.round((Date.parse(at) - sim.clock.now.getTime()) / 60_000) + plus);
async function ok(res: Promise<{ status: number; body: Json }>) {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  await check();
  return r.body;
}
async function quote(at: string) {
  const q = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at });
  expect(q.status, JSON.stringify(q.body)).toBe(201);
  return q.body.quotes[0].quoteId as string;
}
async function book(at: string): Promise<string> {
  const res = await rider.post("/trips", { quoteId: await quote(at), categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  open.push(res.body.tripId as string);
  await check();
  return res.body.tripId as string;
}
async function reschedule(tripId: string, at: string) {
  await ok(rider.post(`/trips/${tripId}/reschedule`, { quoteId: await quote(at), expectedVersion: (await row(tripId)).version }));
}
/** When a button and a timer stop each other the button may get 503 server_busy, with nothing done: sent once more, as it asks. */
async function onceMore(send: () => Promise<{ status: number; body: Json }>) {
  const first = await send();
  if (first.status !== 503) return first;
  expect(first.body).toMatchObject({ reason: "server_busy", retryable: true });
  return send();
}
const take = (d: Driver, tripId: string) => ok(d.post(`/driver/reservations/${tripId}/accept`, {}));
const answer = (d: Driver, tripId: string, yes: boolean) => ok(d.post(`/driver/reservations/${tripId}/keep`, { keep: yes }));
const release = (d: Driver, tripId: string) => ok(d.post(`/driver/reservations/${tripId}/release`, { reasonCode: "scheduled_other" }));
const unassign = async (tripId: string) => ok(owner.tripCommand(tripId, "reservation/unassign", { expectedVersion: (await row(tripId)).version, reason: "check" }));
const reassign = async (tripId: string) => ok(owner.tripCommand(tripId, "reassign", { expectedVersion: (await row(tripId)).version, reasonCode: "admin_operational", note: "check" }));
async function goOffline(d: Driver) {
  if ((await online(d)) !== "online") return;
  await ok(d.post("/driver/availability", { expectedVersion: (await d.get("/driver/profile")).body.version, onlineStatus: "offline" }));
}
/** A booked ride `a` holds, its time changed: the question is open. */
async function asked(from: number, to: number) {
  const tripId = await book(minutes(from));
  await take(a, tripId);
  const at = minutes(to);
  await reschedule(tripId, at);
  expect((await state(tripId)).changeAsk).toBeTruthy();
  return { tripId, at };
}
/** Nobody takes it: over at the pickup time + 15 min, the rider told once, no fee. */
async function endsWithoutDriver(tripId: string, at: string) {
  await goOffline(a);
  await goOffline(b);
  await passTo(at, STOP_AFTER - 1);
  expect(["requested", "searching", "offered"]).toContain((await row(tripId)).status);
  await pass(2);
  const end = await row(tripId);
  expect({ status: end.status, fee: (await rider.trip(tripId)).cancellation?.fee ?? null }).toEqual({ status: "expired", fee: null });
  expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
  expect(await told(rider.id, tripId, "reservation_no_driver")).toBe(1);
}
/** Searched on time (drivers near are asked), then as above. */
async function searchedAndEnds(tripId: string, at: string) {
  const before = await offers(tripId);
  await passTo(at, -25);
  expect(await offers(tripId)).toBeGreaterThan(before);
  await endsWithoutDriver(tripId, at);
}

describe("a booked ride given back with no question open", () => {
  it("is searched on time and ends", async () => {
    const at = minutes(240);
    const tripId = await book(at);
    await take(a, tripId);
    await release(a, tripId);
    await searchedAndEnds(tripId, at);
  });

  it("given back after the time of 'no driver yet': the rider hears it then, once", async () => {
    const at = minutes(180);
    const tripId = await book(at);
    await take(a, tripId);
    await passTo(at, -5);
    await release(a, tripId);
    await pass(1);
    expect(await told(rider.id, tripId, "reservation_no_driver")).toBe(1);
    await endsWithoutDriver(tripId, at);
  });
});

describe("the ride leaves its driver while 'Keep it at the new time?' is open", () => {
  const ways: Record<string, (tripId: string) => Promise<unknown>> = {
    "he gives it back": (tripId) => release(a, tripId),
    "he cancels it": (tripId) => ok(a.command(tripId, "cancel", { reasonCode: "scheduled_other" })),
    "staff take him off": (tripId) => unassign(tripId),
    "staff reassign it": (tripId) => reassign(tripId),
  };
  for (const [name, way] of Object.entries(ways)) {
    it(`${name}: searched at the new time, then over`, async () => {
      const { tripId, at } = await asked(240, 300);
      await way(tripId);
      expect((await row(tripId)).status).toBe("requested");
      await searchedAndEnds(tripId, at);
    });
  }

  it("staff reassign it and press Send now", async () => {
    const { tripId, at } = await asked(240, 300);
    await reassign(tripId);
    await ok(owner.tripCommand(tripId, "reservation/dispatch-now", { expectedVersion: (await row(tripId)).version }));
    expect((await row(tripId)).status).toBe("searching");
    await tick();
    expect(await offers(tripId)).toBeGreaterThan(0);
    await endsWithoutDriver(tripId, at);
  });

  it("he starts it and then cancels: the next driver has no old question", async () => {
    const { tripId, at } = await asked(150, 62);
    await pass(5);
    await ok(a.post(`/driver/reservations/${tripId}/start`, {}));
    await ok(a.command(tripId, "cancel", { reasonCode: "scheduled_other" }));
    expect((await state(tripId)).changeAsk ?? null).toBeNull();
    await endsWithoutDriver(tripId, at);
  });
});

describe("the question is answered with No, or not answered", () => {
  it("No, and the new time is inside the search: warned, then over", async () => {
    const { tripId, at } = await asked(150, 25);
    await answer(a, tripId, false);
    expect((await row(tripId)).status).toBe("searching");
    await endsWithoutDriver(tripId, at);
  });

  it("no answer, the new time far away: planned again", async () => {
    const { tripId, at } = await asked(240, 300);
    await pass(16);
    expect((await row(tripId)).status).toBe("requested");
    await searchedAndEnds(tripId, at);
  });

  it("no answer, the new time inside the search: warned, then over", async () => {
    const { tripId, at } = await asked(150, 25);
    await goOffline(b);
    await pass(16);
    expect((await row(tripId)).status).toBe("searching");
    await endsWithoutDriver(tripId, at);
  });

  it("the rider changes the time a second time: the timers are those of the last time", async () => {
    const { tripId } = await asked(240, 300);
    const at = minutes(200);
    await reschedule(tripId, at);
    await release(a, tripId);
    expect((await riderTimers(tripId)).find((t) => t.kind === "resv_no_driver_stop")?.due).toBe(new Date(Date.parse(at) + STOP_AFTER * 60_000).toISOString());
    await searchedAndEnds(tripId, at);
  });

  it("the rider cancels: over, free, and the question is gone", async () => {
    const { tripId } = await asked(240, 300);
    const done = await ok(rider.command(tripId, "cancel", { reasonCode: "plans_changed" }));
    expect(done).toMatchObject({ status: "cancelled_by_rider", cancellation: { fee: null } });
    const before = await sim.db.selectFrom("notifications").select("kind").where("trip_id", "=", tripId).execute();
    await pass(320);
    expect(await timers(tripId)).toEqual([]);
    expect((await row(tripId)).status).toBe("cancelled_by_rider");
    expect(await sim.db.selectFrom("notifications").select("kind").where("trip_id", "=", tripId).execute()).toHaveLength(before.length);
  });

  it("the driver is suspended: back on the list when the question ends, searched, over", async () => {
    const { tripId, at } = await asked(240, 300);
    const v = (await owner.get(`/admin/drivers/${a.id}`)).body;
    await ok(owner.post(`/admin/drivers/${a.id}/status`, { expectedVersion: v.version ?? v.driver?.version, accountStatus: "suspended", note: "check" }));
    await pass(16);
    expect((await row(tripId)).driver_id).toBeNull();
    await searchedAndEnds(tripId, at);
  });

  it("the server restarts between the change and the give-back: the timers are still there", async () => {
    const { tripId, at } = await asked(240, 300);
    const before = await timers(tripId);
    await sim.app.close();
    sim.app = await buildApp({ env: sim.env, logger: false, db: sim.db, clock: () => sim.clock.now, hub: sim.hub, router: new OsrmRouter(osrm.url) });
    sim.worker = new TimerWorker(sim.db, { handlers: { ...dispatchHandlers, ...rideHandlers, ...pricingHandlers }, logger: { warn: () => undefined, error: (data, message) => sim.timerErrors.push({ data, message }) }, clock: () => sim.clock.now });
    await sim.app.listen({ host: "127.0.0.1", port: 0 });
    sim.base = `http://127.0.0.1:${(sim.app.server.address() as AddressInfo).port}/api/v1`;
    expect(await timers(tripId)).toEqual(before);
    await release(a, tripId);
    await searchedAndEnds(tripId, at);
  });

  it("the driver asks for his account to be deleted: refused while he holds it, then given back as always", async () => {
    const { tripId, at } = await asked(240, 300);
    const r = await a.post("/driver/account/deletion", {});
    expect([r.status, r.body["reason"]]).toEqual([409, "deletion_open_trip"]);
    await release(a, tripId);
    await searchedAndEnds(tripId, at);
  });

  it("Yes, and given back a minute later", async () => {
    const { tripId, at } = await asked(240, 300);
    const before = await riderTimers(tripId);
    await answer(a, tripId, true);
    expect(await riderTimers(tripId)).toEqual(before);
    await pass(1);
    await release(a, tripId);
    await searchedAndEnds(tripId, at);
  });

  it("an earlier time, inside the last hour, given back", async () => {
    const { tripId, at } = await asked(150, 50);
    await release(a, tripId);
    await searchedAndEnds(tripId, at);
  });

  it("a time three days later, given back", async () => {
    const { tripId, at } = await asked(240, 3 * 24 * 60);
    await release(a, tripId);
    await fresh(3 * 24 * 60 - 60);
    await searchedAndEnds(tripId, at);
  });

  it("No and the end of the question at the same moment: given back once", async () => {
    for (let i = 0; i < 4; i++) {
      const { tripId } = await asked(240, 300);
      sim.clock.now = new Date(Date.parse((await state(tripId)).changeAsk.until) + 1000);
      const [no] = await Promise.all([onceMore(() => a.post(`/driver/reservations/${tripId}/keep`, { keep: false })), sim.tick()]);
      expect([200, 404], JSON.stringify(no.body)).toContain(no.status);
      await tick();
      expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
      expect(await told(a.id, tripId, "reservation_changed")).toBe(1);
      expect((await riderTimers(tripId)).map((t) => t.kind)).toEqual(RIDER_TIMERS);
      await ok(rider.command(tripId, "cancel", { reasonCode: "plans_changed" }));
    }
  });
});

describe("the ride was his current trip when the time moved to later", () => {
  it("kept for later, then given back: searched at the new time, then over", async () => {
    const zone = (min: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), dispatchBeforeMin: min, exclusiveBeforeMin: min, radarBeforeMin: min, freeChangeBeforeMin: 60 } }));
    await zone(90);
    const first = minutes(180);
    const tripId = await book(first);
    await goOffline(b);
    await passTo(first, -90);
    await tick();
    const offer = await a.offerFor(tripId);
    expect((await a.accept(offer!)).status).toBe(200);
    expect(await online(a)).toBe("on_trip");
    const at = minutes(300);
    await reschedule(tripId, at);
    expect(await online(a)).toBe("online");
    await release(a, tripId);
    await b.goOnline(PLACES.odenplan);
    await zone(30);
    await searchedAndEnds(tripId, at);
  });
});

describe("a started booked ride loses its driver late", () => {
  /** `a` is on his way to the pickup, `late` minutes after the pickup time. */
  async function started(late: number, ahead = 180) {
    const at = minutes(ahead);
    const tripId = await book(at);
    await take(a, tripId);
    await passTo(at, -30);
    await ok(a.post(`/driver/reservations/${tripId}/start`, {}));
    await passTo(at, late);
    expect(await row(tripId)).toMatchObject({ status: "driver_to_pickup", driver_id: a.id });
    return { tripId, at };
  }
  const drops = (tripId: string) => ok(a.command(tripId, "cancel", { reasonCode: "scheduled_vehicle_issue" }));
  /** One timer round later: over, the rider told once, no fee, nobody asked for it any more. */
  async function isOver(tripId: string) {
    await tick();
    const seen = await rider.trip(tripId);
    expect({ status: seen.status, noDriverFound: seen.reservation?.noDriverFound, fee: seen.cancellation?.fee ?? null }).toEqual({ status: "expired", noDriverFound: true, fee: null });
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
    expect(await offers(tripId)).toBe(0);
    expect(await online(a)).toBe("online");
    await pass(5);
    expect((await row(tripId)).status).toBe("expired");
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
  }

  it("10 min after the pickup time: searched, over at 15", async () => {
    const { tripId, at } = await started(10);
    await drops(tripId);
    expect((await row(tripId)).status).toBe("searching");
    await passTo(at, 14);
    expect(["searching", "offered"]).toContain((await row(tripId)).status);
    await pass(1);
    expect((await row(tripId)).status).toBe("expired");
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
  });

  it("14 min after: searched one minute more, then over", async () => {
    const { tripId } = await started(14);
    await drops(tripId);
    expect((await row(tripId)).status).toBe("searching");
    await pass(1);
    expect((await row(tripId)).status).toBe("expired");
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
  });

  it("20 min after: over at once", async () => {
    const { tripId } = await started(20);
    await drops(tripId);
    await isOver(tripId);
  });

  it("exactly at 15 min, dropped before the timer runs", async () => {
    const { tripId } = await started(14);
    sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
    await drops(tripId);
    await isOver(tripId);
  });

  it("exactly at 15 min, dropped after the timer ran", async () => {
    const { tripId } = await started(15);
    await drops(tripId);
    await isOver(tripId);
  });

  it("taken back for not heading to the pickup, 20 min after", async () => {
    const { tripId } = await started(20);
    await sim.db.transaction().execute(async (trx) => takeBackNotHeading(trx, await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).forNoKeyUpdate().executeTakeFirstOrThrow(), sim.clock.now));
    await check();
    await isOver(tripId);
  });

  it("his phone is silent: before boarding the server leaves him the ride; over when he drops it", async () => {
    const { tripId } = await started(5);
    for (let i = 0; i < 60; i++) {
      sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
      await b.heartbeat();
      await tick();
    }
    expect(await row(tripId)).toMatchObject({ status: "driver_to_pickup", driver_id: a.id });
    await a.heartbeat();
    await drops(tripId);
    await isOver(tripId);
  });

  it("staff press Reassign 20 min after: it ends too, and staff see why", async () => {
    const { tripId } = await started(20);
    await reassign(tripId);
    await isOver(tripId);
    expect((await owner.get(`/admin/trips/${tripId}`)).body).toMatchObject({ status: "expired", reservation: { noDriverFound: true } });
  });

  // Its own time limit: it walks 420 minutes one by one, which takes GitHub 18 to 20 s (the general limit is 20 s).
  it("the zone ends a ride after 240 min: dropped at 20 min, searched until then", async () => {
    const zone = (min: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), noDriverStopAfterMin: min } }));
    await zone(240);
    STOP_AFTER = 240;
    try {
      const { tripId, at } = await started(20);
      await drops(tripId);
      expect((await row(tripId)).status).toBe("searching");
      await passTo(at, 239);
      expect(["searching", "offered"]).toContain((await row(tripId)).status);
      await pass(1);
      expect((await row(tripId)).status).toBe("expired");
      expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
    } finally {
      owner = await sim.admin("super");
      await zone(15);
      STOP_AFTER = 15;
    }
  }, 60_000);

  it("past its end time with a driver: the time cannot be changed, nothing is ended; taken off by staff it is over", async () => {
    const at = minutes(180);
    const tripId = await book(at);
    await take(a, tripId);
    await passTo(at, 20);
    const res = await rider.post(`/trips/${tripId}/reschedule`, { quoteId: await quote(minutes(300)), expectedVersion: (await row(tripId)).version });
    expect(res.body).toMatchObject({ code: "conflict", reason: "change_too_late" });
    await tick();
    expect(await row(tripId)).toMatchObject({ status: "accepted", driver_id: a.id });
    await unassign(tripId);
    await isOver(tripId);
  });

  it.each([[14, "as the timer comes due"], [20, "after it"]])("two server copies and the drop at the same moment, twice (%i min, %s): ended once", async (late) => {
    const copy = new TimerWorker(sim.db, { handlers: { ...dispatchHandlers, ...rideHandlers, ...pricingHandlers }, logger: { warn: () => undefined, error: (data, message) => sim.timerErrors.push({ data, message }) }, clock: () => sim.clock.now });
    for (let i = 0; i < 2; i++) {
      const { tripId } = await started(late, 45);
      if (late === 14) sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
      const [dropped] = await Promise.all([a.command(tripId, "cancel", { reasonCode: "scheduled_vehicle_issue" }), sim.worker.runDue(), copy.runDue()]);
      expect(dropped.status, JSON.stringify(dropped.body)).toBe(200);
      await Promise.all([sim.worker.runDue(), copy.runDue()]);
      await isOver(tripId);
      const versions = (await sim.db.selectFrom("trip_events").select("version").where("trip_id", "=", tripId).where("kind", "=", "trip_projection").execute()).map((e) => Number(e.version));
      expect(versions.filter((v) => v === Math.max(...versions)), "ended once").toHaveLength(1);
      await fresh(60);
    }
    expect(sim.timerErrors).toEqual([]);
  });

  it("second lock: without its end timer, a search that ends after the end time ends the ride with the booked ending", async () => {
    const { tripId } = await started(10);
    await drops(tripId);
    open = [];
    await sim.db.deleteFrom("timers").where("kind", "=", "resv_no_driver_stop").where("ref_id", "=", tripId).execute();
    await pass(120);
    expect((await rider.trip(tripId))).toMatchObject({ status: "expired", reservation: { noDriverFound: true } });
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
  });
});

describe("the end of a booked ride does not need its stored plan", () => {
  const forget = async (tripId: string, timersToo = false) => {
    await sim.db.updateTable("trips").set({ reservation: null }).where("trip_id", "=", tripId).execute();
    if (timersToo) await sim.db.deleteFrom("timers").where("kind", "like", "resv_%").where("ref_id", "like", `${tripId}%`).execute();
  };
  /** Over with the booked ending, the rider told once, no fee, and the apps get a whole reservation object. */
  async function ended(tripId: string) {
    const seen = await rider.trip(tripId);
    expect({ status: seen.status, fee: seen.cancellation?.fee ?? null }).toEqual({ status: "expired", fee: null });
    expect(seen.reservation).toMatchObject({ mode: expect.stringMatching(/^(now|list)$/), dispatchAt: expect.any(String), freeChangeUntil: expect.any(String), noDriver: true, noDriverFound: true });
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
    await pass(5);
    expect((await row(tripId)).status).toBe("expired");
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
    expect(sim.timerErrors).toEqual([]);
  }

  it("the plan is gone right after the booking: over at 15 min", async () => {
    const at = minutes(180);
    const tripId = await book(at);
    await forget(tripId);
    await goOffline(a);
    await goOffline(b);
    await passTo(at, 14);
    expect((await row(tripId)).status).toBe("requested");
    await pass(1);
    await ended(tripId);
  });

  it("the plan and its timers are gone while it is searched: over when that search ends", async () => {
    const at = minutes(180);
    const tripId = await book(at);
    await goOffline(a);
    await goOffline(b);
    await passTo(at, -8);
    expect((await row(tripId)).status).toBe("searching");
    open = [];
    await forget(tripId, true);
    await passTo(at, 60);
    await ended(tripId);
  });

  it("the plan is gone and its driver drops it 20 min after the pickup time: over at once", async () => {
    const at = minutes(180);
    const tripId = await book(at);
    await take(a, tripId);
    await passTo(at, -30);
    await ok(a.post(`/driver/reservations/${tripId}/start`, {}));
    await passTo(at, 20);
    await forget(tripId);
    await ok(a.command(tripId, "cancel", { reasonCode: "scheduled_vehicle_issue" }));
    await tick();
    await ended(tripId);
  });
});

describe("the driver who holds a booked ride is gone in the last hour", () => {
  /** `a` holds the ride and has not started it; it is `before` minutes before the pickup time. */
  async function held(before: number, ahead = 120) {
    const at = minutes(ahead);
    const tripId = await book(at);
    await take(a, tripId);
    await passTo(at, -before);
    expect(await row(tripId)).toMatchObject({ status: "accepted", driver_id: a.id });
    return { tripId, at };
  }
  const lostNotices = (tripId: string) => told(a.id, tripId, "reservation_lost");
  /** One minute after another with only `b`'s phone alive. */
  async function passSilent(min: number) {
    for (let i = 0; i < min; i++) {
      sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
      await b.heartbeat();
      await sweep();
      await tick();
    }
  }
  /** The server's own look for phones it does not hear (drivers/presence.ts). */
  const sweep = () => sim.db.transaction().execute(async (trx) => setOfflineWithoutPosition(trx, sim.clock.now, await heardAgainAt(trx, sim.clock.now)));
  const setStatus = async (d: Driver, accountStatus: "suspended" | "on_hold") => ok(owner.post(`/admin/drivers/${d.id}/status`, { expectedVersion: (await owner.get(`/admin/drivers/${d.id}`)).body.version, accountStatus, note: "check" }));
  const suspend = (d: Driver) => setStatus(d, "suspended");
  const activate = (d: Driver) => sim.db.updateTable("drivers").set({ account_status: "active" }).where("driver_id", "=", d.id).execute();
  async function isHis(tripId: string) {
    expect(await row(tripId)).toMatchObject({ status: "accepted", driver_id: a.id });
    expect(await lostNotices(tripId)).toBe(0);
  }
  /** Not his any more, told once (`notices`; never when his account is suspended: he was not offline); the other driver near is asked before the pickup time. */
  async function isLost(tripId: string, at: string, notices = 1) {
    const t = await row(tripId);
    expect(t.driver_id).not.toBe(a.id);
    expect(t.cancelled_driver_ids).toContain(a.id);
    expect(await lostNotices(tripId)).toBe(notices);
    if (sim.clock.now.getTime() < Date.parse(at) - 5 * 60_000) await passTo(at, -5);
    else await pass(1);
    expect(await sim.db.selectFrom("offers").select("offer_id").where("trip_id", "=", tripId).where("driver_id", "=", b.id).execute()).not.toHaveLength(0);
    expect(await sim.db.selectFrom("offers").select("offer_id").where("trip_id", "=", tripId).where("driver_id", "=", a.id).execute()).toHaveLength(0);
    expect(await lostNotices(tripId)).toBe(notices);
  }

  it("offline 70 min before pickup: lost at the first look", async () => {
    const { tripId, at } = await held(70);
    await goOffline(a);
    await passTo(at, -56);
    await isHis(tripId);
    await pass(1);
    await isLost(tripId, at);
  });

  it("offline 50 min before pickup: lost 5 min later", async () => {
    const { tripId, at } = await held(50);
    await goOffline(a);
    await pass(4);
    await isHis(tripId);
    await pass(1);
    await isLost(tripId, at);
  });

  it("offline 58 min before pickup, before the first look: he too has his 5 min", async () => {
    const { tripId, at } = await held(58);
    await goOffline(a);
    await passTo(at, -54);
    await isHis(tripId);
    await pass(1);
    await isLost(tripId, at);
  });

  it("suspended 50 min before pickup: lost at once", async () => {
    const { tripId, at } = await held(50);
    await suspend(a);
    await tick();
    await isLost(tripId, at, 0);
  });

  it("suspended while he is already offline: lost at once", async () => {
    const { tripId, at } = await held(50);
    await goOffline(a);
    await pass(1);
    await suspend(a);
    await tick();
    await isLost(tripId, at, 0);
  });

  it("his phone dies 50 min before pickup: set offline as always, lost 5 min after that", async () => {
    const { tripId, at } = await held(50);
    let min = 0;
    while ((await online(a)) === "online" && min++ < 30) await passSilent(1);
    expect(await online(a)).toBe("offline");
    await passSilent(4);
    await isHis(tripId);
    await passSilent(1);
    const t = await row(tripId);
    expect(t.driver_id).not.toBe(a.id);
    expect(await lostNotices(tripId)).toBe(1);
    await passSilent(Math.max(1, Math.round((Date.parse(at) - sim.clock.now.getTime()) / 60_000) - 5));
    expect(await sim.db.selectFrom("offers").select("offer_id").where("trip_id", "=", tripId).where("driver_id", "=", b.id).execute()).not.toHaveLength(0);
  });

  it("N1 offline, online again after 3 min: he keeps it", async () => {
    const { tripId } = await held(50);
    await goOffline(a);
    await pass(3);
    await a.goOnline(PLACES.nearSergels);
    await pass(10);
    await isHis(tripId);
  });

  it("N2 offline, online, offline again: lost 5 min after the last time", async () => {
    const { tripId, at } = await held(50);
    await goOffline(a);
    await pass(3);
    await a.goOnline(PLACES.nearSergels);
    await pass(1);
    await goOffline(a);
    await pass(4);
    await isHis(tripId);
    await pass(1);
    await isLost(tripId, at);
  });

  it("N3 offline 2 min before pickup: lost 3 min after it, others asked, over at 15", async () => {
    const { tripId, at } = await held(2);
    await goOffline(a);
    await passTo(at, 2);
    await isHis(tripId);
    await pass(1);
    await isLost(tripId, at);
    await passTo(at, 15);
    expect((await row(tripId)).status).toBe("expired");
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
  });

  describe("N4 set offline by a block", () => {
    const driverRow = () => sim.db.selectFrom("drivers").selectAll().where("driver_id", "=", a.id).executeTakeFirstOrThrow();
    async function losesItInFive(tripId: string, at: string) {
      expect(await online(a)).toBe("offline");
      await pass(4);
      await isHis(tripId);
      await pass(1);
      await isLost(tripId, at);
    }

    it("his car is blocked", async () => {
      const { tripId, at } = await held(50);
      const car = await sim.db.selectFrom("vehicles").selectAll().where("vehicle_id", "=", (await driverRow()).vehicle_id!).executeTakeFirstOrThrow();
      try {
        await ok(owner.post(`/admin/vehicles/${car.vehicle_id}/review`, { expectedVersion: car.version, decision: "blocked", note: "papers" }));
        await losesItInFive(tripId, at);
      } finally {
        await sim.db.updateTable("vehicles").set({ status: car.status }).where("vehicle_id", "=", car.vehicle_id).execute();
      }
    });

    it("his fleet is blocked", async () => {
      const { tripId, at } = await held(50);
      const d = await driverRow();
      await sim.db.insertInto("fleets").values({ fleet_id: "flt_gone", owner_driver_id: b.id, name: "Gone AB", org_number: "556036-0793", address: "Storgatan 1", country: "SE", city_id: "stockholm", zone_id: "Z001", status: "approved", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
      await sim.db.updateTable("drivers").set({ fleet_id: "flt_gone", fleet_linked_at: sim.clock.now }).where("driver_id", "=", a.id).execute();
      try {
        await ok(owner.post("/admin/fleets/flt_gone/review", { expectedVersion: 1, decision: "blocked", note: "papers" }));
        await losesItInFive(tripId, at);
      } finally {
        await sim.db.updateTable("drivers").set({ fleet_id: d.fleet_id, fleet_linked_at: d.fleet_linked_at, vehicle_id: d.vehicle_id }).where("driver_id", "=", a.id).execute();
        await sim.db.updateTable("vehicles").set({ driver_id: a.id }).where("vehicle_id", "=", d.vehicle_id!).execute();
        await sim.db.deleteFrom("fleets").where("fleet_id", "=", "flt_gone").execute();
      }
    });

    it("a document of his runs out", async () => {
      const { tripId, at } = await held(50);
      const paper = await sim.db.selectFrom("documents").selectAll().where("owner_id", "=", a.id).where("type", "=", "driving_license").executeTakeFirstOrThrow();
      const until = (at: Date | null) => sim.db.updateTable("documents").set({ expires_at: at }).where("document_id", "=", paper.document_id).execute();
      try {
        await until(new Date(sim.clock.now.getTime() - 1000));
        await offlineIfDocumentsExpired(sim.db, sim.clock.now, a.id);
        await tick();
        await losesItInFive(tripId, at);
      } finally {
        await until(paper.expires_at);
      }
    });
  });

  describe("his account waits for approval again (on hold): not suspended, so only the ordinary rule", () => {
    /** Through the driver app's own button; `then` runs while he is the owner of a company that waits. */
    async function startsOwnCompany(then: () => Promise<void>) {
      const d = await sim.db.selectFrom("drivers").selectAll().where("driver_id", "=", a.id).executeTakeFirstOrThrow();
      try {
        await ok(a.post("/driver/fleet/start-company", { expectedVersion: d.version, company: { name: "Own AB", orgNumber: "556036-0793", address: "Storgatan 1" } }));
        expect(await sim.db.selectFrom("drivers").select(["account_status", "online_status"]).where("driver_id", "=", a.id).executeTakeFirstOrThrow()).toEqual({ account_status: "on_hold", online_status: "offline" });
        await tick();
        await then();
      } finally {
        const own = (await sim.db.selectFrom("drivers").select("fleet_id").where("driver_id", "=", a.id).executeTakeFirstOrThrow()).fleet_id;
        await sim.db.updateTable("drivers").set({ account_type: d.account_type, fleet_id: d.fleet_id, fleet_linked_at: d.fleet_linked_at, vehicle_id: d.vehicle_id }).where("driver_id", "=", a.id).execute();
        await sim.db.updateTable("vehicles").set({ driver_id: a.id }).where("vehicle_id", "=", d.vehicle_id!).execute();
        if (own && own !== d.fleet_id) await sim.db.deleteFrom("fleets").where("fleet_id", "=", own).execute();
      }
    }

    it("he starts his own company with two booked rides: both stay his, each until its own check", async () => {
      const soon = minutes(180);
      const first = await book(soon);
      await take(a, first);
      const second = await book(minutes(3 * 24 * 60));
      await take(a, second);
      await startsOwnCompany(async () => {
        await pass(10);
        await isHis(first);
        await isHis(second);
        await passTo(soon, -56);
        await isHis(first);
        await pass(1);
        await isLost(first, soon);
        await isHis(second);
      });
    });

    it("he starts his own company 50 min before pickup: lost 5 min later, as a driver who goes offline", async () => {
      const { tripId, at } = await held(50);
      await startsOwnCompany(async () => {
        await pass(4);
        await isHis(tripId);
        await pass(1);
        await isLost(tripId, at);
      });
    });

    it("put on hold by staff 70 min before pickup: lost at the first look", async () => {
      const { tripId, at } = await held(70);
      await setStatus(a, "on_hold");
      await passTo(at, -56);
      await isHis(tripId);
      await pass(1);
      await isLost(tripId, at);
    });
  });

  describe("N5 he is on another trip with a rider on board", () => {
    let other: Rider;
    beforeAll(async () => {
      other = await sim.rider(2);
    });
    /** Another rider's live trip, on board, `before` minutes before the pickup time of the ride he holds. */
    async function busy(before: number) {
      const { tripId, at } = await held(before);
      await other.get("/rider/profile");
      const live = await bookAndAccept(sim, other, a);
      await drive(a, live.tripId, "in_trip");
      expect(await online(a)).toBe("on_trip");
      return { tripId, at, live: live.tripId };
    }

    it("active: nothing is taken because of his status", async () => {
      const { tripId } = await busy(62);
      await pass(20);
      await isHis(tripId);
    });

    it("suspended: the ride he holds is lost at once, his trip runs on", async () => {
      const { tripId, at, live } = await busy(50);
      await suspend(a);
      await tick();
      expect(await row(live)).toMatchObject({ status: "in_trip", driver_id: a.id });
      await isLost(tripId, at, 0);
      expect(await row(live)).toMatchObject({ status: "in_trip", driver_id: a.id });
    });

    it("he asks to go offline after the trip: kept while he drives, lost 5 min after its end", async () => {
      const { tripId, at, live } = await busy(50);
      await ok(a.post("/driver/availability", { expectedVersion: (await a.get("/driver/profile")).body.version, onlineStatus: "offline" }));
      await pass(6);
      await isHis(tripId);
      await ok(a.command(live, "complete", {}));
      expect(await online(a)).toBe("offline");
      await pass(4);
      await isHis(tripId);
      await pass(1);
      await isLost(tripId, at);
    });

    it("his car is blocked during the trip: offline at its end, the held ride lost 5 min later", async () => {
      const { tripId, at, live } = await busy(50);
      const car = await sim.db.selectFrom("vehicles").selectAll().where("vehicle_id", "=", (await sim.db.selectFrom("drivers").select("vehicle_id").where("driver_id", "=", a.id).executeTakeFirstOrThrow()).vehicle_id!).executeTakeFirstOrThrow();
      try {
        await ok(owner.post(`/admin/vehicles/${car.vehicle_id}/review`, { expectedVersion: car.version, decision: "blocked", note: "papers" }));
        await pass(6);
        await isHis(tripId);
        await ok(a.command(live, "complete", {}));
        await tick();
        expect(await online(a)).toBe("offline");
        await pass(4);
        await isHis(tripId);
        await pass(1);
        await isLost(tripId, at);
      } finally {
        await sim.db.updateTable("vehicles").set({ status: car.status }).where("vehicle_id", "=", car.vehicle_id).execute();
      }
    });
  });

  it("N6 suspended 3 hours before, active again 2 hours before: lost at once, not given back to him", async () => {
    const { tripId, at } = await held(180, 240);
    await suspend(a);
    await tick();
    expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
    await pass(60);
    await activate(a);
    await a.goOnline(PLACES.nearSergels);
    await pass(5);
    expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
    await isLost(tripId, at, 0);
  });

  it("N7 suspended 3 hours before and still so: lost at once", async () => {
    const { tripId, at } = await held(180, 240);
    await suspend(a);
    await tick();
    expect((await row(tripId)).driver_id).toBeNull();
    await isLost(tripId, at, 0);
  });

  describe("his account is stopped days before the pickup time", () => {
    const DAYS = 3 * 24 * 60;
    const listTimers = async (tripId: string) => (await timers(tripId)).filter((t) => !["resv_driver_reminder", "resv_go_online", "resv_offline_check", "resv_leave_check", "resv_change_ask"].includes(t.kind));
    const lastEvent = async (tripId: string) => {
      const e = await sim.db.selectFrom("trip_events").selectAll().where("trip_id", "=", tripId).orderBy("sequence", "desc").executeTakeFirstOrThrow();
      const p = e.projection as Json;
      return { kind: e.kind, status: p.status, driver: p.driver ?? null, held: p.reservation?.held ?? null };
    };

    it("suspended: back on the list in that minute with its timers, as when staff take him off", async () => {
      const own = await book(minutes(DAYS + 180));
      await take(b, own);
      await unassign(own);
      const given = await lastEvent(own);
      const at = minutes(DAYS);
      const tripId = await book(at);
      const before = await listTimers(tripId);
      await take(a, tripId);
      await suspend(a);
      await tick();
      expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
      expect(await timers(tripId)).toEqual(before);
      expect(await lastEvent(tripId)).toEqual(given);
      expect(await lostNotices(tripId)).toBe(0);
      const list = await a.get("/driver/reservations");
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).not.toContain(tripId);
      await activate(a);
      await pass(10);
      expect((await row(tripId)).driver_id).toBeNull();
      await fresh(DAYS - 200);
      await isLost(tripId, at, 0);
    });

    it("on hold: nothing is taken, and the ride is still his when he is active again", async () => {
      const at = minutes(DAYS);
      const tripId = await book(at);
      await take(a, tripId);
      const before = await timers(tripId);
      await setStatus(a, "on_hold");
      await pass(10);
      await isHis(tripId);
      expect(await timers(tripId)).toEqual(before.filter((t) => t.kind !== "resv_popup"));
      await fresh(DAYS - 200);
      await isHis(tripId);
    });

    it("while 'Keep it at the new time?' is open: back on the list with every timer of the new time", async () => {
      const { tripId, at } = await asked(240, DAYS);
      /** Each timer and how long before the pickup time it is due; the home card counts from now. */
      const fromPickup = async (id: string, pickup: string) => (await timers(id)).map((t) => [t.kind, t.kind === "resv_popup" ? t.due : Date.parse(pickup) - Date.parse(t.due)]);
      await suspend(a);
      await tick();
      expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
      const later = minutes(DAYS + 60);
      expect(await fromPickup(tripId, at)).toEqual(await fromPickup(await book(later), later));
      expect([await lostNotices(tripId), await told(a.id, tripId, "reservation_changed")]).toEqual([0, 0]);
    });

    it("he goes offline himself, or only his car is blocked: nothing is taken", async () => {
      const at = minutes(DAYS);
      const tripId = await book(at);
      await take(a, tripId);
      await goOffline(a);
      await pass(10);
      await isHis(tripId);
      await a.goOnline(PLACES.nearSergels);
      const d = await sim.db.selectFrom("drivers").select("vehicle_id").where("driver_id", "=", a.id).executeTakeFirstOrThrow();
      const car = await sim.db.selectFrom("vehicles").selectAll().where("vehicle_id", "=", d.vehicle_id!).executeTakeFirstOrThrow();
      try {
        await ok(owner.post(`/admin/vehicles/${car.vehicle_id}/review`, { expectedVersion: car.version, decision: "blocked", note: "papers" }));
        await pass(10);
        await isHis(tripId);
      } finally {
        await sim.db.updateTable("vehicles").set({ status: car.status }).where("vehicle_id", "=", car.vehicle_id).execute();
      }
    });

    it("he holds three: all are back on the list", async () => {
      const held3: string[] = [];
      for (const d of [1, 2, 3]) {
        const tripId = await book(minutes(d * 24 * 60));
        await take(a, tripId);
        held3.push(tripId);
      }
      await suspend(a);
      await tick();
      for (const tripId of held3) expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
    });
  });

  describe("N8 no server for 10 min in the last hour", () => {
    /** Nothing ran and nobody was heard for `min` minutes; the no-position job notes the moment it hears again. */
    async function outage(min: number) {
      sim.clock.now = new Date(sim.clock.now.getTime() + min * 60_000);
      await sim.db.insertInto("timers").values({ kind: "no_fix_offline", ref_id: "all", due_at: new Date(sim.clock.now.getTime() + 24 * 3600_000), payload: JSON.stringify({ heardAgainAt: sim.clock.now.toISOString() }) }).execute();
      await sweep();
      await tick();
    }
    afterEach(async () => {
      await sim.db.deleteFrom("timers").where("kind", "=", "no_fix_offline").execute();
    });

    it("he was online: he keeps it", async () => {
      const { tripId } = await held(50);
      await outage(10);
      await pass(6);
      expect(await online(a)).toBe("online");
      await isHis(tripId);
    });

    it("he was offline and comes back online right after it: he keeps it", async () => {
      const { tripId } = await held(50);
      await goOffline(a);
      await outage(10);
      await isHis(tripId);
      await a.goOnline(PLACES.nearSergels);
      await pass(10);
      await isHis(tripId);
    });

    it("he stays offline: lost when the wait after it is over", async () => {
      const { tripId, at } = await held(50);
      await goOffline(a);
      await outage(10);
      await isHis(tripId);
      await pass(10);
      await isLost(tripId, at);
    });
  });

  it("N9 he started the ride and is then suspended: not this rule, the ride stays his", async () => {
    const { tripId } = await held(50);
    await ok(a.post(`/driver/reservations/${tripId}/start`, {}));
    await suspend(a);
    await pass(10);
    expect(await row(tripId)).toMatchObject({ status: "driver_to_pickup", driver_id: a.id });
    expect(await lostNotices(tripId)).toBe(0);
  });

  it("N10 the check and his 'go online' at the same moment: one end, and the notice only when he lost it", async () => {
    for (let i = 0; i < 4; i++) {
      const { tripId } = await held(50);
      await goOffline(a);
      await pass(4);
      await a.fix(PLACES.nearSergels);
      const version = (await a.get("/driver/profile")).body.version as number;
      sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
      const [res] = await Promise.all([onceMore(() => a.post("/driver/availability", { expectedVersion: version, onlineStatus: "online" })), sim.worker.runDue()]);
      expect([200, 409]).toContain(res.status);
      await pass(6);
      const t = await row(tripId);
      expect(await lostNotices(tripId)).toBe(t.driver_id === a.id ? 0 : 1);
      if (res.status === 200 && t.driver_id === a.id) expect(t.status).toBe("accepted");
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", tripId).execute();
      await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
      open = [];
      await fresh(60);
    }
    expect(sim.timerErrors).toEqual([]);
  });

  it("N11 offline 12 min after pickup: lost at 17, past its end, over at once", async () => {
    const { tripId, at } = await held(0);
    await passTo(at, 12);
    await goOffline(a);
    await passTo(at, 16);
    await isHis(tripId);
    await pass(1);
    await tick();
    expect((await rider.trip(tripId))).toMatchObject({ status: "expired", reservation: { noDriverFound: true } });
    expect(await lostNotices(tripId)).toBe(1);
    expect(await offers(tripId)).toBe(0);
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
  });

  describe("the rider moves the ride he holds and 'Keep it at the new time?' is open", () => {
    const DAY = 24 * 60;
    /** Moved `before` minutes before the old pickup time, to `to` minutes from then. The question is open for 15 minutes. */
    async function moved(to: number, before = 62) {
      const { tripId, at: old } = await held(before);
      const at = minutes(to);
      await reschedule(tripId, at);
      return { tripId, old, at, until: (await state(tripId)).changeAsk.until as string };
    }
    const goOnlineAt = (at: string) => new Date(Date.parse(at) - 60 * 60_000).toISOString();
    /** One second before the question ends. */
    async function almostOver(until: string) {
      await passTo(until, -1);
      sim.clock.now = new Date(Date.parse(until) - 1000);
      await tick();
    }
    /** From `before` minutes before the new pickup time on, `a` is online and then goes offline: the rule of the new time. */
    async function newTimeRule(tripId: string, at: string) {
      await fresh(Math.round((Date.parse(at) - sim.clock.now.getTime()) / 60_000) - 70);
      await goOffline(a);
      await passTo(at, -56);
      await isHis(tripId);
      await pass(1);
      await isLost(tripId, at);
    }

    it("to tomorrow, offline 58 min before the old time: his until he answers, Keep holds, then the rule of the new day", async () => {
      const { tripId, old, at, until } = await moved(DAY);
      await passTo(old, -58);
      await goOffline(a);
      await passTo(old, -53);
      await isHis(tripId);
      await almostOver(until);
      await isHis(tripId);
      await answer(a, tripId, true);
      expect((await state(tripId)).mustBeOnlineAt).toBe(goOnlineAt(at));
      sim.clock.now = new Date(until); // on the whole minute again
      await tick();
      await pass(10);
      await isHis(tripId);
      await newTimeRule(tripId, at);
    });

    it("the go-online time is that of the new time at once, and again when it moves a second time", async () => {
      const { tripId, old, at } = await moved(DAY);
      expect((await state(tripId)).mustBeOnlineAt).toBe(goOnlineAt(at));
      const second = minutes(2 * DAY);
      await reschedule(tripId, second);
      expect((await state(tripId)).mustBeOnlineAt).toBe(goOnlineAt(second));
      await passTo(old, -58);
      await goOffline(a);
      await passTo(old, -50);
      await isHis(tripId);
      await answer(a, tripId, true);
      await newTimeRule(tripId, second);
    });

    it("to later the same day: his while the question is open and after Keep, lost by the rule of the new time", async () => {
      const { tripId, old, at } = await moved(300);
      await passTo(old, -58);
      await goOffline(a);
      await passTo(old, -50);
      await isHis(tripId);
      await answer(a, tripId, true);
      await passTo(old, 10);
      await isHis(tripId);
      await newTimeRule(tripId, at);
    });

    it("to a time inside the last hour: nothing while the question is open, after Keep the ordinary rule", async () => {
      const { tripId, old } = await moved(50);
      await passTo(old, -58);
      await goOffline(a);
      await passTo(old, -48);
      await isHis(tripId);
      await answer(a, tripId, true);
      await pass(1);
      expect((await row(tripId)).driver_id).not.toBe(a.id);
      expect(await lostNotices(tripId)).toBe(1);
    });

    it("no answer: back on the list when the question ends, as always", async () => {
      const { tripId, old, at, until } = await moved(DAY);
      await passTo(old, -58);
      await goOffline(a);
      await almostOver(until);
      await isHis(tripId);
      await pass(1);
      expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
      expect([await told(a.id, tripId, "reservation_changed"), await lostNotices(tripId)]).toEqual([1, 0]);
      expect((await riderTimers(tripId)).find((t) => t.kind === "resv_no_driver_stop")?.due).toBe(new Date(Date.parse(at) + STOP_AFTER * 60_000).toISOString());
    });

    it("he says No while he is offline: back on the list, as always", async () => {
      const { tripId, old } = await moved(DAY);
      await passTo(old, -58);
      await goOffline(a);
      await passTo(old, -52);
      await answer(a, tripId, false);
      expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
      expect([await told(a.id, tripId, "reservation_changed"), await lostNotices(tripId)]).toEqual([1, 0]);
    });

    it("he was offline long before it moved: his until he answers, and Keep holds", async () => {
      const { tripId, at: old } = await held(75);
      await goOffline(a);
      await passTo(old, -62);
      const at = minutes(DAY);
      await reschedule(tripId, at);
      await passTo(old, -48);
      await isHis(tripId);
      await answer(a, tripId, true);
      await pass(10);
      await isHis(tripId);
      await newTimeRule(tripId, at);
    });

    for (const before of [61, 58]) {
      it(`suspended ${before} min before the old time while the question is open: lost at once`, async () => {
        const { tripId, old, at } = await moved(300);
        await passTo(old, -before);
        await suspend(a);
        await tick();
        expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
        expect((await state(tripId)).changeAsk ?? null).toBeNull();
        await isLost(tripId, at, 0);
        await endsWithoutDriver(tripId, at);
      });
    }
  });

  describe("suspended, and Keep or a move comes before the check that follows", () => {
    const DAY = 24 * 60;
    const driverFound = (tripId: string) => told(rider.id, tripId, "reservation_driver_found");
    const assigned = (tripId: string) => told(a.id, tripId, "reservation_assigned");
    const changeAsks = (tripId: string) => told(a.id, tripId, "reservation_change_ask");
    /** Suspended, and the job that looks at his booked rides has run; the check it planned for now has not. */
    async function suspendedAndLookedAt(...trips: string[]) {
      await suspend(a);
      const job = await sim.db.selectFrom("timers").selectAll().where("kind", "=", "withdraw_driver_offers").where("ref_id", "=", a.id).executeTakeFirstOrThrow();
      await sim.db.transaction().execute((trx) => withdrawHandler(trx, { timerId: job.timer_id, kind: job.kind, refId: a.id, dueAt: job.due_at, payload: job.payload, attempts: 0, firedAt: sim.clock.now }));
      await sim.db.deleteFrom("timers").where("timer_id", "=", job.timer_id).execute();
      for (const tripId of trips) expect((await row(tripId)).driver_id).toBe(a.id);
    }
    /** In the next timer run: back on the list, no notice to him, and the rider told "driver found" once, when he took it. */
    async function goneInThisRun(tripId: string, at: string) {
      await tick();
      expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
      expect((await state(tripId)).changeAsk ?? null).toBeNull();
      expect(await driverFound(tripId)).toBe(1);
      expect((await riderTimers(tripId)).find((t) => t.kind === "resv_no_driver_stop")?.due).toBe(new Date(Date.parse(at) + STOP_AFTER * 60_000).toISOString());
      await pass(10);
      expect((await row(tripId)).driver_id).toBeNull();
      expect(await lostNotices(tripId)).toBe(0);
    }

    it("(a) he presses Keep: lost in the same run", async () => {
      const { tripId, at } = await asked(240, 2 * DAY);
      await suspendedAndLookedAt(tripId);
      await answer(a, tripId, true);
      await goneInThisRun(tripId, at);
    });

    it("(b) the rider moves the ride and he presses Keep: lost in the same run", async () => {
      const tripId = await book(minutes(240));
      await take(a, tripId);
      await suspendedAndLookedAt(tripId);
      const at = minutes(2 * DAY);
      await reschedule(tripId, at);
      await answer(a, tripId, true);
      await goneInThisRun(tripId, at);
    });

    it("(c) the rider moves the ride and nobody answers: lost in the same run", async () => {
      const tripId = await book(minutes(240));
      await take(a, tripId);
      await suspendedAndLookedAt(tripId);
      const at = minutes(2 * DAY);
      await reschedule(tripId, at);
      await goneInThisRun(tripId, at);
    });

    it("(c) the rider moves it a second time while the question is open: lost in the same run", async () => {
      const { tripId } = await asked(240, DAY);
      await suspendedAndLookedAt(tripId);
      const at = minutes(2 * DAY);
      await reschedule(tripId, at);
      await goneInThisRun(tripId, at);
    });

    /** The ride is his current trip (taken in the search, not kept for later), he is suspended, and the rider moves it. */
    async function currentTripMoved(to: number): Promise<string> {
      const zone = (min: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), dispatchBeforeMin: min, exclusiveBeforeMin: min, radarBeforeMin: min, freeChangeBeforeMin: 60 } }));
      await zone(90);
      try {
        const first = minutes(180);
        const tripId = await book(first);
        await goOffline(b);
        await passTo(first, -90);
        await tick();
        expect((await a.accept((await a.offerFor(tripId))!)).status).toBe(200);
        expect(await online(a)).toBe("on_trip");
        await suspend(a);
        await tick();
        expect(await row(tripId)).toMatchObject({ status: "accepted", driver_id: a.id });
        await reschedule(tripId, minutes(to));
        await tick();
        return tripId;
      } finally {
        await zone(30);
      }
    }

    it("the ride is his current trip and is moved to later: lost in the same run, and he is asked nothing", async () => {
      const tripId = await currentTripMoved(DAY);
      expect(await row(tripId)).toMatchObject({ status: "requested", driver_id: null });
      expect([await online(a), await lostNotices(tripId), await changeAsks(tripId)]).toEqual(["offline", 0, 0]);
    });

    it("the ride is his current trip and stays so at its new time: his to the end, so he is asked", async () => {
      const tripId = await currentTripMoved(85);
      expect(await row(tripId)).toMatchObject({ status: "accepted", driver_id: a.id });
      expect(await changeAsks(tripId)).toBe(1);
    });

    it("suspended, then Keep: he is not told the ride is his", async () => {
      const { tripId, at } = await asked(240, 2 * DAY);
      const before = await assigned(tripId);
      await suspendedAndLookedAt(tripId);
      await answer(a, tripId, true);
      await goneInThisRun(tripId, at);
      expect(await assigned(tripId)).toBe(before);
    });

    it("suspended, then the rider moves the ride: he is not asked to keep it", async () => {
      const tripId = await book(minutes(240));
      await take(a, tripId);
      await suspendedAndLookedAt(tripId);
      const at = minutes(2 * DAY);
      await reschedule(tripId, at);
      await goneInThisRun(tripId, at);
      expect(await changeAsks(tripId)).toBe(0);
    });

    for (const account of ["active", "on_hold"] as const) {
      it(`${account}: asked once when the ride moves, told once more that it is his after Keep`, async () => {
        const tripId = await book(minutes(240));
        await take(a, tripId);
        if (account === "on_hold") await setStatus(a, account);
        await tick();
        expect([await changeAsks(tripId), await assigned(tripId)]).toEqual([0, 1]);
        await reschedule(tripId, minutes(2 * DAY));
        expect([await changeAsks(tripId), await assigned(tripId)]).toEqual([1, 1]);
        await answer(a, tripId, true);
        await pass(1);
        expect([await changeAsks(tripId), await assigned(tripId)]).toEqual([1, 2]);
        await isHis(tripId);
      });
    }

    it("(d) suspended and Keep at the same instant, 40 times: gone in that run or its retry within a second", async () => {
      const kept: number[] = [];
      for (let i = 0; i < 40; i++) {
        const { tripId } = await asked(240, 2 * DAY);
        const version = (await owner.get(`/admin/drivers/${a.id}`)).body.version as number;
        const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        const keeps = () => onceMore(() => a.post(`/driver/reservations/${tripId}/keep`, { keep: true }));
        // Every second round Keep meets the check itself: the suspension and the look at his rides are already done.
        if (i % 2 === 1) await suspendedAndLookedAt(tripId);
        const [stop, keep] = await Promise.all([
          i % 2 === 1 ? { status: 200, body: {} } : onceMore(() => owner.post(`/admin/drivers/${a.id}/status`, { expectedVersion: version, accountStatus: "suspended", note: "check" })),
          later(i % 8).then(keeps),
          later(i % 2 === 1 ? i : i % 5).then(() => sim.worker.runDue()),
        ]);
        expect(stop.status, JSON.stringify(stop.body)).toBe(200);
        expect([200, 404, 409], JSON.stringify(keep.body)).toContain(keep.status);
        await tick();
        // A check that met the button lets go and is tried again within a second; the clock here only moves by hand.
        sim.clock.now = new Date(sim.clock.now.getTime() + 1000);
        await tick();
        if ((await row(tripId)).driver_id !== null) kept.push(i);
        expect(await lostNotices(tripId)).toBe(0);
        await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", tripId).execute();
        await sim.db.deleteFrom("timers").where("kind", "like", "resv_%").execute();
        open = [];
        sim.clock.now = new Date(sim.clock.now.getTime() - 1000); // on the whole minute again
        await fresh(60);
      }
      expect(kept).toEqual([]);
      expect(sim.timerErrors).toEqual([]);
    }, 90_000);

    it("(e) an active driver presses Keep: his, with the check of the new time only", async () => {
      const { tripId, at } = await asked(240, 2 * DAY);
      await answer(a, tripId, true);
      const checks = async () => (await timers(tripId)).filter((t) => t.kind === "resv_offline_check");
      const due = [{ kind: "resv_offline_check", due: new Date(Date.parse(at) - 55 * 60_000).toISOString() }];
      expect(await checks()).toEqual(due);
      await pass(10);
      await isHis(tripId);
      expect(await checks()).toEqual(due);
      expect(await driverFound(tripId)).toBe(1);
    });
  });
});
