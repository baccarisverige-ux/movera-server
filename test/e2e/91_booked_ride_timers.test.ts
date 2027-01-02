import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { OsrmRouter } from "../../src/maps/routing.js";
import { pricingHandlers } from "../../src/pricing/surge.js";
import { rideHandlers, takeBackNotHeading } from "../../src/trips/ride.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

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

  // Its own time limit: it walks 300 minutes one by one (booked an hour ahead, not three), still many seconds on GitHub.
  it("the zone ends a ride after 240 min: dropped at 20 min, searched until then", async () => {
    const zone = (min: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), noDriverStopAfterMin: min } }));
    await zone(240);
    STOP_AFTER = 240;
    try {
      const { tripId, at } = await started(20, 60);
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
