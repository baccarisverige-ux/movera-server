import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLACES, Sim, drive, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * A booked ride is either kept for later by its driver or his current trip (contract.json#bookLater.driver). What he may
 * do with it, what the server's timers may do with it and whether he is free afterwards follow from what it is.
 */
let sim: Sim;
let rider: Rider;
let other: Rider;
let a: Driver;
let b: Driver;
let owner: Admin;
const OVER = ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"] as const;
const DAY = 24 * 60;

beforeAll(async () => {
  sim = await Sim.start({ now: new Date("2026-11-05T05:00:00Z") });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, PLACES.odenplan);
});
afterAll(() => sim.stop());
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", [...OVER]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await sim.db.deleteFrom("timers").where((eb) => eb.or([eb("kind", "like", "resv_%"), eb("kind", "=", "trip_eta")])).execute();
  sim.clock.now = new Date(sim.clock.now.getTime() + 6 * 3600_000);
  await sim.db.updateTable("drivers").set({ account_status: "active", online_status: "online", offline_after_trip: false }).where("driver_id", "in", [a.id, b.id]).execute();
  await a.moveTo(PLACES.nearSergels);
  await b.moveTo(PLACES.odenplan);
  await sim.tick();
  for (const r of [rider, other]) await r.get("/rider/profile");
  owner = await sim.admin("super");
  await zone(30);
});

const zone = (search: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), dispatchBeforeMin: search, exclusiveBeforeMin: search, radarBeforeMin: search, freeChangeBeforeMin: 60 } }));
const minutes = (m: number) => new Date(sim.clock.now.getTime() + m * 60_000).toISOString();
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const state = async (tripId: string) => (await row(tripId)).reservation as Json;
const timers = async (tripId: string) => (await sim.db.selectFrom("timers").select(["kind", "ref_id"]).where("ref_id", "like", `${tripId}%`).execute()).map((t) => `${t.kind}${t.ref_id.slice(tripId.length)}`).sort();
const online = async (d: Driver) => (await sim.db.selectFrom("drivers").select("online_status").where("driver_id", "=", d.id).executeTakeFirstOrThrow()).online_status;
const told = async (id: string, tripId: string, kind: string) => (await sim.db.selectFrom("notifications").select("kind").where("subject_id", "=", id).where("trip_id", "=", tripId).where("kind", "=", kind).execute()).length;
const isHis = async (tripId: string) => expect(await row(tripId)).toMatchObject({ status: "accepted", driver_id: a.id });
const isGone = async (tripId: string) => expect((await row(tripId)).driver_id).toBeNull();

async function ok(res: Promise<{ status: number; body: Json }>) {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body;
}
async function pass(min: number) {
  for (let i = 0; i < min; i++) {
    sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
    await a.heartbeat();
    await b.heartbeat();
    await sim.tick();
  }
}
const passTo = (at: string, plus: number) => pass(Math.round((Date.parse(at) - sim.clock.now.getTime()) / 60_000) + plus);
async function quote(at: string) {
  const q = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at });
  expect(q.status, JSON.stringify(q.body)).toBe(201);
  return q.body.quotes[0].quoteId as string;
}
async function book(at: string): Promise<string> {
  const body = await ok(rider.post("/trips", { quoteId: await quote(at), categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" }));
  return body.tripId as string;
}
const reschedule = async (tripId: string, at: string) => ok(rider.post(`/trips/${tripId}/reschedule`, { quoteId: await quote(at), expectedVersion: (await row(tripId)).version }));
const take = (d: Driver, tripId: string) => ok(d.post(`/driver/reservations/${tripId}/accept`, {}));
const keep = (d: Driver, tripId: string) => ok(d.post(`/driver/reservations/${tripId}/keep`, { keep: true }));
const unassign = async (tripId: string) => ok(owner.tripCommand(tripId, "reservation/unassign", { expectedVersion: (await row(tripId)).version, reason: "check" }));
const setOnline = async (d: Driver, onlineStatus: "online" | "offline") => d.post("/driver/availability", { expectedVersion: (await sim.db.selectFrom("drivers").select("version").where("driver_id", "=", d.id).executeTakeFirstOrThrow()).version, onlineStatus });
const setStatus = async (d: Driver, accountStatus: "suspended" | "on_hold") => ok(owner.post(`/admin/drivers/${d.id}/status`, { expectedVersion: (await owner.get(`/admin/drivers/${d.id}`)).body.version, accountStatus, note: "check" }));
const DOORS = {
  "the trip's own door": async (tripId: string) => a.command(tripId, "head-to-pickup"),
  "the booked ride's door": (tripId: string) => a.post(`/driver/reservations/${tripId}/start`, {}),
};
/** He starts the ride, hands it back on the way and is free. */
async function startsAndHandsBack(tripId: string, door: keyof typeof DOORS) {
  const started = await DOORS[door](tripId);
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  expect(started.body).toMatchObject({ status: "driver_to_pickup" });
  expect([await online(a), (await state(tripId)).held === true]).toEqual(["on_trip", false]);
  expect(await timers(tripId)).toContain("trip_eta");
  await ok(a.command(tripId, "cancel", { reasonCode: "scheduled_vehicle_issue" }));
  expect(await online(a)).toBe("online");
}

/** `a` took the ride in its search: his current trip, with more than an hour left. */
async function current(): Promise<string> {
  await zone(90);
  const at = minutes(180);
  const tripId = await book(at);
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
  await passTo(at, -90);
  await sim.tick();
  expect((await a.accept((await a.offerFor(tripId))!)).status).toBe(200);
  await sim.tick();
  expect([await online(a), (await state(tripId)).held === true]).toEqual(["on_trip", false]);
  return tripId;
}
/** As `current`, then moved by a few minutes: still his current trip, and the question is open. */
async function currentAndAsked(): Promise<string> {
  const tripId = await current();
  await reschedule(tripId, minutes(85));
  expect((await state(tripId)).changeAsk).toBeTruthy();
  return tripId;
}

/** His current trip as an older version wrote it after his Yes: marked as kept, with the timers of a kept ride. */
async function markedWrongly(): Promise<string> {
  const tripId = await currentAndAsked();
  const t = await row(tripId);
  const at = t.scheduled_at!.getTime();
  await sim.db.updateTable("trips").set({ reservation: JSON.stringify({ ...(t.reservation as Json), changeAsk: null, held: true, rideType: "normal", mustBeOnlineAt: new Date(at - 60 * 60_000).toISOString() }) }).where("trip_id", "=", tripId).execute();
  await sim.db.deleteFrom("timers").where("ref_id", "=", tripId).where("kind", "=", "resv_change_ask").execute();
  const due = { resv_go_online: at - 60 * 60_000, resv_offline_check: at - 55 * 60_000, resv_leave_check: sim.clock.now.getTime() };
  for (const [kind, when] of Object.entries(due)) await sim.db.insertInto("timers").values({ kind, ref_id: tripId, due_at: new Date(when), payload: JSON.stringify({ driverId: a.id }) }).execute();
  return tripId;
}

describe("the ride is his current trip and he keeps it at the new time", () => {
  const OWN = ["resv_dispatch", "resv_no_driver", "resv_no_driver_stop", "resv_overdue", "resv_rider_reminder", "trip_eta"];

  it("it has the same timers before the move and after his Yes: the rider's and the ETA, none of a kept ride", async () => {
    const tripId = await current();
    const before = await timers(tripId);
    expect(before).toContain("trip_eta");
    await reschedule(tripId, minutes(85));
    expect(await timers(tripId)).toEqual([...OWN, "resv_change_ask"].sort());
    await keep(a, tripId);
    expect(await timers(tripId)).toEqual(OWN);
    expect(before.filter((t) => !OWN.includes(t)), "a timer of the ride before the move that is gone").toEqual([]);
    await pass(2);
    expect((await row(tripId)).eta).toMatchObject({ target: "pickup" });
    expect(await told(a.id, tripId, "reservation_assigned")).toBe(1);
  });

  for (const door of Object.keys(DOORS) as (keyof typeof DOORS)[]) {
    it(`he starts it through ${door}`, async () => {
      const tripId = await currentAndAsked();
      await keep(a, tripId);
      await pass(1);
      expect([await online(a), (await a.get("/driver/profile")).body.activeTripId]).toEqual(["on_trip", tripId]);
      await startsAndHandsBack(tripId, door);
    });
  }

  it("his account is suspended before or after his Yes: no timer takes it, and staff taking it off leaves him free", async () => {
    for (const when of ["before", "after"] as const) {
      const tripId = await currentAndAsked();
      if (when === "before") await setStatus(a, "suspended");
      await pass(1);
      await isHis(tripId);
      await keep(a, tripId);
      if (when === "after") await setStatus(a, "suspended");
      await pass(20);
      await isHis(tripId);
      expect(await online(a)).toBe("on_trip");
      await unassign(tripId);
      expect(await online(a), when).toBe("offline");
      await ok(rider.command(tripId, "cancel", { reasonCode: "plans_changed" }));
      await sim.db.updateTable("drivers").set({ account_status: "active", online_status: "online" }).where("driver_id", "=", a.id).execute();
    }
  });

  it("staff take it off after his Yes: he is free", async () => {
    const tripId = await currentAndAsked();
    await keep(a, tripId);
    await unassign(tripId);
    expect([(await row(tripId)).driver_id, await online(a)]).toEqual([null, "online"]);
  });
});

describe("the zone's usual numbers: a kept ride stays a kept ride", () => {
  it("moved and kept: its timers, its start rule, and he is free as he was", async () => {
    const tripId = await book(minutes(240));
    await take(a, tripId);
    await reschedule(tripId, minutes(2 * DAY));
    await keep(a, tripId);
    expect((await state(tripId)).held).toBe(true);
    expect(await timers(tripId)).toEqual(["resv_dispatch", "resv_driver_reminder:0", "resv_go_online", "resv_leave_check", "resv_no_driver", "resv_no_driver_stop", "resv_offline_check", "resv_overdue", "resv_rider_reminder"]);
    for (const door of Object.values(DOORS)) expect((await door(tripId)).body).toMatchObject({ reason: "reservation_too_early" });
    expect(await online(a)).toBe("online");
    await unassign(tripId);
    expect(await online(a)).toBe("online");
  });

  it("the ride he keeps is taken while he drives another one: he stays on that one", async () => {
    const kept = await book(minutes(600));
    await take(a, kept);
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    const live = (await rider.book()) as Json;
    await sim.tick();
    expect((await a.accept((await a.offerFor(live.tripId))!)).status).toBe(200);
    await unassign(kept);
    expect([(await row(kept)).driver_id, await online(a)]).toEqual([null, "on_trip"]);
    expect((await a.get("/driver/profile")).body.activeTripId).toBe(live.tripId);
  });
});

describe("rows an older version left", () => {
  for (const door of Object.keys(DOORS) as (keyof typeof DOORS)[]) {
    it(`his current trip marked as kept: he starts it through ${door}`, async () => {
      await startsAndHandsBack(await markedWrongly(), door);
    });
  }

  it("his current trip marked as kept, his account suspended: no timer takes it; taken off by staff he is free", async () => {
    const tripId = await markedWrongly();
    await setStatus(a, "suspended");
    await pass(40);
    await isHis(tripId);
    await unassign(tripId);
    expect(await online(a)).toBe("offline");
  });

  it("his current trip marked as kept: staff take it off, and he is free", async () => {
    const tripId = await markedWrongly();
    await unassign(tripId);
    expect(await online(a)).toBe("online");
  });

  it("his current trip marked as kept, and the rider moves it to tomorrow: kept for later, he is free, no ETA", async () => {
    const tripId = await markedWrongly();
    await reschedule(tripId, minutes(DAY));
    expect([(await state(tripId)).held, await online(a)]).toEqual([true, "online"]);
    expect(await timers(tripId)).not.toContain("trip_eta");
  });

  const onTripWithNothing = () => sim.db.updateTable("drivers").set({ online_status: "on_trip" }).where("driver_id", "=", a.id).execute();
  const look: Record<string, () => Promise<unknown>> = {
    "he opens the app": () => ok(a.get("/driver/profile")),
    "he taps Go online": () => ok(setOnline(a, "online")),
  };
  for (const [what, act] of Object.entries(look)) {
    it(`on a trip that is not there: free when ${what}`, async () => {
      await onTripWithNothing();
      await act();
      expect(await online(a)).toBe("online");
      expect((await a.get("/driver/profile")).body).toMatchObject({ onlineStatus: "online" });
    });
  }

  it("on a trip that is not there: he taps Go offline and is offline", async () => {
    await onTripWithNothing();
    expect((await ok(setOnline(a, "offline"))).onlineStatus).toBe("offline");
    expect(await online(a)).toBe("offline");
  });

  it("on a trip that is not there, his account suspended: offline when he opens the app", async () => {
    await onTripWithNothing();
    await sim.db.updateTable("drivers").set({ account_status: "suspended" }).where("driver_id", "=", a.id).execute();
    await a.get("/driver/profile");
    expect(await online(a)).toBe("offline");
  });

  it("on a trip that is not there, and the ride he keeps is taken off him: free", async () => {
    const kept = await book(minutes(600));
    await take(a, kept);
    await onTripWithNothing();
    await unassign(kept);
    expect(await online(a)).toBe("online");
  });

  it("a driver who is on a trip stays on it when he opens the app or taps Go online", async () => {
    const tripId = await current();
    for (const act of Object.values(look)) await act();
    expect([await online(a), (await row(tripId)).driver_id]).toEqual(["on_trip", a.id]);
  });
});

describe("the one look at every kept ride when the server starts", () => {
  const start = async () => (await import("../../src/reservations/startLook.js")).lookAtKeptRides(sim.db, sim.clock.now);
  /** `a` keeps the ride, 40 minutes before its pickup, and its one check has run already (an older version). */
  async function kept(ahead = 40): Promise<string> {
    const at = minutes(120);
    const tripId = await book(at);
    await take(a, tripId);
    await passTo(at, -ahead);
    await sim.db.deleteFrom("timers").where("kind", "=", "resv_offline_check").where("ref_id", "=", tripId).execute();
    return tripId;
  }
  /** His row as it was written at `since` (the database stamps when he went offline). */
  const set = (values: { account_status?: "suspended" | "on_hold"; online_status?: "offline" | "online"; since?: Date }) => sim.db.updateTable("drivers").set({ account_status: values.account_status ?? "active", online_status: values.online_status ?? "online", updated_at: values.since ?? sim.clock.now }).where("driver_id", "=", a.id).execute();
  const ago = (min: number) => new Date(sim.clock.now.getTime() - min * 60_000);
  /** Twice, and from two servers at the same moment. */
  async function started() {
    await start();
    await Promise.all([start(), start()]);
    await sim.tick();
    await start();
    await sim.tick();
  }

  const CASES: { name: string; values: Parameters<typeof set>[0]; lost: boolean; notices: number }[] = [
    { name: "suspended", values: { account_status: "suspended", online_status: "offline" }, lost: true, notices: 0 },
    { name: "offline for 20 minutes", values: { online_status: "offline" }, lost: true, notices: 1 },
    { name: "online, his account on hold", values: { account_status: "on_hold" }, lost: false, notices: 0 },
    { name: "online and active", values: {}, lost: false, notices: 0 },
  ];
  it.each(CASES)("$name: lost $lost, told $notices time(s)", async ({ values, lost, notices }) => {
    const tripId = await kept();
    await set({ ...values, ...(values.online_status === "offline" ? { since: ago(20) } : {}) });
    await started();
    if (lost) await isGone(tripId);
    else await isHis(tripId);
    await pass(8);
    expect(await told(a.id, tripId, "reservation_lost")).toBe(notices);
    if (!lost) await isHis(tripId);
    expect(await online(a)).toBe(values.online_status ?? "online");
  });

  it("offline for 2 minutes: lost when his own 5 minutes are over, not at the start", async () => {
    const tripId = await kept();
    await set({ online_status: "offline", since: ago(2) });
    await started();
    await isHis(tripId);
    await pass(3);
    await isGone(tripId);
  });

  it("offline a day before the pickup: his, and its own check stands as it was", async () => {
    const at = minutes(DAY);
    const tripId = await book(at);
    await take(a, tripId);
    const due = async () => (await sim.db.selectFrom("timers").select("due_at").where("kind", "=", "resv_offline_check").where("ref_id", "=", tripId).executeTakeFirstOrThrow()).due_at.toISOString();
    const before = await due();
    await set({ online_status: "offline", since: ago(30) });
    await started();
    await isHis(tripId);
    expect(await due()).toBe(before);
  });

  it("a started ride, and a current trip: not touched", async () => {
    const tripId = await kept();
    await ok(DOORS["the booked ride's door"](tripId));
    await set({ account_status: "suspended" });
    await started();
    expect(await row(tripId)).toMatchObject({ status: "driver_to_pickup", driver_id: a.id });
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", tripId).execute();
    await sim.db.updateTable("drivers").set({ account_status: "active", online_status: "online" }).where("driver_id", "=", a.id).execute();
    const now = await current();
    await set({ account_status: "suspended" });
    await started();
    await isHis(now);
  });

  it("the rider's question is open and he is offline: his until he answers", async () => {
    const tripId = await book(minutes(120));
    await take(a, tripId);
    await reschedule(tripId, minutes(200));
    await set({ online_status: "offline", since: ago(20) });
    await started();
    await isHis(tripId);
    expect((await state(tripId)).changeAsk).toBeTruthy();
  });
});

const KEPT = ["resv_driver_reminder:0", "resv_go_online", "resv_leave_check", "resv_offline_check"];
/** His current trip, moved a little and kept, then moved to tomorrow and kept: as an older version wrote it. */
async function keptForTomorrow(): Promise<string> {
  const tripId = await markedWrongly();
  const at = sim.clock.now.getTime() + DAY * 60_000;
  const before = (min: number) => new Date(at - min * 60_000);
  await sim.db.updateTable("trips").set({ scheduled_at: new Date(at), reservation: JSON.stringify({ ...(await state(tripId)), mode: "list", dispatchAt: before(90).toISOString(), mustBeOnlineAt: before(60).toISOString(), freeChangeUntil: before(60).toISOString(), listHeld: false }) }).where("trip_id", "=", tripId).execute();
  await sim.db.insertInto("timers").values({ kind: "resv_driver_reminder", ref_id: `${tripId}:0`, due_at: before(120), payload: JSON.stringify({ tripId, driverId: a.id }) }).execute();
  for (const [kind, min] of Object.entries({ resv_go_online: 60, resv_offline_check: 55, resv_leave_check: 180, resv_dispatch: 90, resv_no_driver: 10, resv_overdue: 0, resv_no_driver_stop: -15, resv_rider_reminder: 60 })) await sim.db.updateTable("timers").set({ due_at: before(min) }).where("kind", "=", kind).where("ref_id", "=", tripId).execute();
  expect([await online(a), (await state(tripId)).held]).toEqual(["on_trip", true]);
  expect(await timers(tripId)).toEqual(expect.arrayContaining([...KEPT, "trip_eta"]));
  return tripId;
}
async function staysKept(tripId: string, his: string) {
  await isHis(tripId);
  expect([(await state(tripId)).held, await online(a)]).toEqual([true, his]);
  const now = await timers(tripId);
  expect(now).toEqual(expect.arrayContaining(KEPT));
  expect(now).not.toContain("trip_eta");
  expect((await row(tripId)).eta).toBeNull();
  expect((await a.get("/driver/profile")).body.activeTripId ?? null).toBeNull();
}
const startLook = async () => (await import("../../src/reservations/startLook.js")).lookAtKeptRides(sim.db, sim.clock.now);
const FIRST: Record<string, () => Promise<unknown>> = {
  "he opens the app": () => ok(a.get("/driver/profile")),
  "the app asks for his badges": () => ok(a.get("/driver/home-badges")),
  "he taps Go online": () => ok(setOnline(a, "online")),
  "the server starts": startLook,
  "the server starts twice, on two copies": () => Promise.all([startLook(), startLook()]),
};

describe("an older version's row of a ride moved to tomorrow: kept for later, though he counts as on a trip and its ETA runs", () => {
  for (const [what, act] of Object.entries(FIRST)) {
    it(`first touched when ${what}: it stays kept, he is free, live rides reach him and it cannot be started a day early`, async () => {
      const tripId = await keptForTomorrow();
      await act();
      await staysKept(tripId, "online");
      const live = (await other.book()).tripId as string;
      await sim.tick();
      expect(await a.offerFor(live), "a live ride is offered to him").toBeTruthy();
      await ok(other.command(live, "cancel", { reasonCode: "plans_changed" }));
      for (const door of Object.values(DOORS)) expect((await door(tripId)).body).toMatchObject({ reason: "reservation_too_early" });
      expect((await ok(setOnline(a, "offline"))).onlineStatus).toBe("offline");
      await staysKept(tripId, "offline");
    });
  }

  it("he taps Go offline first: offline, and it stays kept", async () => {
    const tripId = await keptForTomorrow();
    expect((await ok(setOnline(a, "offline"))).onlineStatus).toBe("offline");
    await staysKept(tripId, "offline");
  });

  it("his account is suspended: he loses it at once, as any kept ride, and is offline", async () => {
    const tripId = await keptForTomorrow();
    await sim.db.updateTable("drivers").set({ account_status: "suspended" }).where("driver_id", "=", a.id).execute();
    await startLook();
    await sim.tick();
    await isGone(tripId);
    expect(await online(a)).toBe("offline");
  });

  it("offline after its go-online time: he loses it, as any kept ride", async () => {
    const tripId = await keptForTomorrow();
    await ok(setOnline(a, "offline"));
    sim.clock.now = new Date(sim.clock.now.getTime() + (DAY - 54) * 60_000);
    await sim.tick();
    await isGone(tripId);
    expect(await told(a.id, tripId, "reservation_lost")).toBe(1);
  });

  it("staff take it off: he is free", async () => {
    const tripId = await keptForTomorrow();
    await unassign(tripId);
    expect([(await row(tripId)).driver_id, await online(a)]).toEqual([null, "online"]);
  });

  it("his real current trip is marked as kept too: that one stays his current trip, this one stays kept", async () => {
    const tomorrow = await keptForTomorrow();
    const t = await row(tomorrow);
    const today = await book(minutes(85));
    await sim.db.updateTable("trips").set({ status: "accepted", driver_id: a.id, vehicle_id: t.vehicle_id, accepted_at: sim.clock.now, driver_summary: JSON.stringify(t.driver_summary), rider_summary: JSON.stringify(t.rider_summary), reservation: JSON.stringify({ ...(await state(today)), held: true }) }).where("trip_id", "=", today).execute();
    await sim.db.insertInto("timers").values({ kind: "trip_eta", ref_id: today, due_at: sim.clock.now, payload: "{}" }).execute();
    await startLook();
    await ok(a.get("/driver/profile"));
    expect([(await state(tomorrow)).held, (await state(today)).held, await online(a)]).toEqual([true, false, "on_trip"]);
    expect((await a.get("/driver/profile")).body.activeTripId).toBe(today);
    expect(await timers(tomorrow)).toEqual(expect.arrayContaining(KEPT));
  });
});

describe("the same row with what belonged to its first new time still on it: settled, it is a kept ride as any other", () => {
  const ROUTE = { target: "pickup", polyline: "_p~iF~ps|U_ulLnnqC", meters: 900, seconds: 120, offSince: null, calls: 1 };
  /** Moved a little and kept long ago: "leave now" of that first time has come, was told, and his road is stored. */
  async function withTheOldTime(): Promise<string> {
    const tripId = await keptForTomorrow();
    const now = sim.clock.now;
    const old = { leaveAt: new Date(now.getTime() - 5 * 60_000).toISOString(), driveSeconds: 60, leaveNotified: true, atRisk: true };
    await sim.db.updateTable("trips").set({ reservation: JSON.stringify({ ...(await state(tripId)), ...old }), eta_route: JSON.stringify({ ...ROUTE, at: now.toISOString() }) }).where("trip_id", "=", tripId).execute();
    expect((await rider.get(`/trips/${tripId}`)).body.leg, "before: the rider gets his road").toBeTruthy();
    return tripId;
  }
  /** The ride that went the same way on this version, from its first move on. */
  async function theNormalWay(): Promise<string> {
    const tripId = await currentAndAsked();
    await keep(a, tripId);
    await reschedule(tripId, minutes(DAY));
    await keep(a, tripId);
    return tripId;
  }
  const events = async (tripId: string) => Number((await row(tripId)).sequence);
  const shape = async (tripId: string) => {
    const t = await row(tripId);
    const { mode, held, listHeld, leaveAt, driveSeconds, leaveNotified, atRisk, notStarted, startFailedAt, changeAsk } = await state(tripId);
    const seen = (await rider.get(`/trips/${tripId}`)).body;
    return { mode, held, listHeld, leaveAt, driveSeconds, leaveNotified, atRisk, notStarted, startFailedAt, changeAsk, eta: t.eta, route: t.eta_route, heading: t.heading_check, meters: t.accept_pickup_meters, riderNotStarted: seen.reservation.notStarted, leg: seen.leg, legRoute: seen.legRoute, riderSeesDriver: seen.driver?.driverId, timers: await timers(tripId) };
  };

  for (const what of ["he opens the app", "the server starts", "he taps Go online"]) {
    it(`first touched when ${what}: nothing of the old time is left, and the rider's page hears of it once`, async () => {
      const normal = await shape(await theNormalWay());
      await ok(rider.command((await sim.db.selectFrom("trips").select("trip_id").where("status", "=", "accepted").executeTakeFirstOrThrow()).trip_id, "cancel", { reasonCode: "plans_changed" }));
      const tripId = await withTheOldTime();
      const [version, sequence] = [(await row(tripId)).version, await events(tripId)];
      const stream = await sim.stream(`/trips/${tripId}/events`, rider.token);
      await new Promise((r) => setTimeout(r, 300));
      const heard = stream.events.length;
      await FIRST[what]!();
      await staysKept(tripId, "online");
      expect(await shape(tripId)).toEqual(normal);
      expect([(await row(tripId)).version, await events(tripId)]).toEqual([version + 1, sequence + 1]);
      await new Promise((r) => setTimeout(r, 500));
      expect(stream.events.length - heard).toBe(1);
      stream.close();
      await reschedule(tripId, minutes(DAY + 60));
      await keep(a, tripId);
      expect(await timers(tripId)).toContain("resv_overdue");
      expect((await shape(tripId)).riderNotStarted).toBe(false);
    });
  }

  it("its settling is no change the caller has to know of: staff and the rider act with the version they see", async () => {
    await unassign(await withTheOldTime());
    expect(await online(a)).toBe("online");
    const tripId = await withTheOldTime();
    await reschedule(tripId, minutes(DAY + 60));
    expect([(await state(tripId)).held, await online(a)]).toEqual([true, "online"]);
  });

  it("an older version than the one they see is still refused, and nothing is settled", async () => {
    const tripId = await withTheOldTime();
    const { version } = await row(tripId);
    const stale = await owner.tripCommand(tripId, "reservation/unassign", { expectedVersion: version - 1, reason: "check" });
    expect([stale.status, stale.body.projection.version]).toEqual([409, version]);
    expect((await a.post(`/driver/reservations/${tripId}/start`, { expectedVersion: version - 1 })).body).toMatchObject({ code: "version_mismatch", projection: { version } });
    expect((await row(tripId)).version).toBe(version);
  });
});

describe("a door that refuses such a row shows the ride as it is stored, and the next press gets the door's normal answer", () => {
  type Refused = { status: number; body: Json };
  const driverRow = () => sim.db.selectFrom("drivers").select("version").where("driver_id", "=", a.id).executeTakeFirstOrThrow();
  const ofRider = (tripId: string) => rider.get(`/trips/${tripId}`);
  const ofDriver = (tripId: string) => a.get(`/trips/${tripId}`);
  const ofStaff = (tripId: string) => owner.get(`/admin/trips/${tripId}`);
  /** Before its search, and less than an hour before its pickup. */
  async function tooLateToMove(): Promise<string> {
    const tripId = await keptForTomorrow();
    await zone(30);
    await sim.db.updateTable("trips").set({ scheduled_at: new Date(minutes(45)) }).where("trip_id", "=", tripId).execute();
    return tripId;
  }
  const REFUSING: Record<string, { ride?: () => Promise<string>; press: (tripId: string, expectedVersion: number) => Promise<Refused>; read: (tripId: string) => Promise<Refused>; answer: Json }> = {
    "he starts it through the trip's own door": { press: (id, expectedVersion) => a.post(`/trips/${id}/head-to-pickup`, { expectedVersion }), read: ofDriver, answer: { code: "conflict", reason: "reservation_too_early" } },
    "he starts it through the booked ride's door": { press: (id, expectedVersion) => a.post(`/driver/reservations/${id}/start`, { expectedVersion }), read: ofDriver, answer: { code: "conflict", reason: "reservation_too_early" } },
    "he answers Keep and nothing is asked": { press: (id) => a.post(`/driver/reservations/${id}/keep`, { keep: true }), read: ofDriver, answer: { code: "invalid_transition" } },
    "the rider moves it too late": { ride: tooLateToMove, press: async (id, expectedVersion) => rider.post(`/trips/${id}/reschedule`, { quoteId: await quote(minutes(DAY)), expectedVersion }), read: ofRider, answer: { code: "conflict", reason: "change_too_late" } },
    "staff tap Send now": { press: (id, expectedVersion) => owner.tripCommand(id, "reservation/dispatch-now", { expectedVersion, reason: "check" }), read: ofStaff, answer: { code: "invalid_transition" } },
  };
  for (const [what, door] of Object.entries(REFUSING)) {
    it(what, async () => {
      const tripId = await (door.ride ?? keptForTomorrow)();
      const before = (await door.read(tripId)).body;
      let version = before.version as number;
      for (const press of ["first press", "second press, with the version the first one showed"]) {
        const refused = await door.press(tripId, version);
        expect([refused.status, refused.body], press).toMatchObject([409, door.answer]);
        const shown = refused.body.projection;
        const now = (await door.read(tripId)).body;
        expect([shown.version, shown.sequence], press).toEqual([now.version, now.sequence]);
        version = shown.version;
      }
    });
  }

  it("staff tap Send now with an older version: refused for the version, and nothing is settled", async () => {
    const tripId = await keptForTomorrow();
    const { version } = await row(tripId);
    expect((await owner.tripCommand(tripId, "reservation/dispatch-now", { expectedVersion: version - 1, reason: "check" })).body).toMatchObject({ code: "version_mismatch", projection: { version } });
    expect((await row(tripId)).version).toBe(version);
  });

  it("he taps Go online and his account is on hold: the version of his own row, as it is stored", async () => {
    await keptForTomorrow();
    await sim.db.updateTable("drivers").set({ account_status: "on_hold" }).where("driver_id", "=", a.id).execute();
    let expectedVersion = (await driverRow()).version;
    for (const press of ["first press", "second press"]) {
      const refused = await a.post("/driver/availability", { expectedVersion, onlineStatus: "online" });
      expect([refused.status, refused.body], press).toMatchObject([409, { code: "invalid_transition", reason: "account_not_active" }]);
      expectedVersion = refused.body.projection.version;
      expect(expectedVersion, press).toBe((await driverRow()).version);
    }
  });
});

describe("a timer of a kept ride is the first to touch a current trip marked as kept", () => {
  for (const [kind, notice] of [["resv_go_online", "reservation_go_online"], ["resv_driver_reminder", "reservation_reminder"]] as const) {
    it(`${kind}: nothing is sent, and it is his current trip`, async () => {
      const tripId = await markedWrongly();
      await sim.db.deleteFrom("timers").where("ref_id", "like", `${tripId}%`).where("kind", "like", "resv_%").execute();
      await sim.db.insertInto("timers").values({ kind, ref_id: kind === "resv_driver_reminder" ? `${tripId}:0` : tripId, due_at: sim.clock.now, payload: JSON.stringify({ tripId, driverId: a.id }) }).execute();
      await sim.tick();
      expect([await told(a.id, tripId, notice), (await state(tripId)).held, await online(a)]).toEqual([0, false, "on_trip"]);
    });
  }
});

describe("the app is opened while a ride of his ends: every road takes the trip first, then the driver", () => {
  const ROUNDS = 40;
  const answers = (all: { status: number; body: Json }[]) => all.map((r) => r.status).filter((s) => s >= 500);
  beforeEach(() => sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute());
  async function live(): Promise<string> {
    const tripId = (await other.book()).tripId as string;
    await sim.tick();
    await ok(a.accept((await a.offerFor(tripId))!));
    await sim.tick();
    return tripId;
  }
  /** On a trip that is not there, with a next trip queued behind one that is over. */
  async function stuckWithANextTrip(): Promise<string> {
    const tripId = await live();
    const over = await sim.db.selectFrom("trips").select("trip_id").where("status", "in", [...OVER]).executeTakeFirstOrThrow();
    await sim.db.updateTable("trips").set({ next_after_trip_id: over.trip_id }).where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("timers").where("kind", "=", "trip_eta").where("ref_id", "=", tripId).execute();
    return tripId;
  }
  async function next() {
    sim.clock.now = new Date(sim.clock.now.getTime() + 60_000);
    await a.heartbeat();
    await sim.tick();
  }
  const READS: Record<string, () => Promise<{ status: number; body: Json }>[]> = {
    "reads his profile and badges": () => [a.get("/driver/profile"), a.get("/driver/home-badges")],
    "taps Go online and reads his profile": () => [setOnline(a, "online"), a.get("/driver/profile")],
  };
  const cancel = async (tripId: string) => other.post(`/trips/${tripId}/cancel`, { reasonCode: "plans_changed", expectedVersion: (await row(tripId)).version });

  beforeEach(async () => {
    await ok(other.command(await live(), "cancel", { reasonCode: "plans_changed" }));
    await next();
  });

  it("on a trip that is not there, with a next trip queued: one look starts that trip", async () => {
    const tripId = await stuckWithANextTrip();
    await ok(a.get("/driver/profile"));
    expect([(await row(tripId)).next_after_trip_id, await online(a)]).toEqual([null, "on_trip"]);
    expect(await timers(tripId)).toContain("trip_eta");
  });

  for (const [what, reads] of Object.entries(READS)) {
    it(`the rider cancels the next trip while he ${what}: nobody gets an error, ${ROUNDS} times`, async () => {
      const errors: number[] = [];
      for (let i = 0; i < ROUNDS; i++) {
        const tripId = await stuckWithANextTrip();
        errors.push(...answers(await Promise.all([cancel(tripId), ...reads()])));
        if ((await row(tripId)).status !== "cancelled_by_rider") await ok(other.command(tripId, "cancel", { reasonCode: "plans_changed" }));
        await ok(a.get("/driver/profile"));
        expect(await online(a), `round ${i}`).toBe("online");
        await next();
      }
      expect(errors).toEqual([]);
    }, 120_000);
  }

  it("his trip ends the normal way while he reads his profile and badges: nobody gets an error, and he is free", async () => {
    const errors: number[] = [];
    for (let i = 0; i < 20; i++) {
      const tripId = await live();
      await drive(a, tripId, "in_trip");
      await a.moveTo(PLACES.medborgar);
      errors.push(...answers(await Promise.all([a.command(tripId, "complete"), a.get("/driver/profile"), a.get("/driver/home-badges")])));
      expect([(await row(tripId)).status, await online(a)], `round ${i}`).toEqual(["completed", "online"]);
      await a.moveTo(PLACES.nearSergels);
      await next();
    }
    expect(errors).toEqual([]);
  }, 120_000);
});
