import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TimerWorker } from "../../src/jobs/timers.js";
import { buildWorkerConfig } from "../../src/jobs/workerConfig.js";
import { EstimateRouter, type LatLng, type Router } from "../../src/maps/routing.js";
import { setLeaveRouter } from "../../src/reservations/service.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * contract.json#bookedTakeBack (owner job 4, decisions/driver-g15.md): a booked ride goes to another driver when its driver
 * is not heading to the pickup and would be too late, while there is still time. The same rule when he started the ride and
 * his phone then goes silent: the drive is counted from his latest known position.
 */
const FAR = { lat: PLACES.sergels.lat + 0.08633, lng: PLACES.sergels.lng };
let sim: Sim, rider: Rider, owner: Admin, a: Driver, b: Driver;
/** The road to the pickup in minutes, and whether the router answers; every asked start is kept. */
let driveMin = 30;
let down = false;
let asked: LatLng[] = [];
/** Whose phone sends. */
let talks: Driver[] = [];
const router: Router = {
  route: async (points) => {
    if (down) throw new Error("no answer");
    asked.push(points[0]!);
    return { distanceMeters: Math.round(driveMin * 800), durationSeconds: Math.round(driveMin * 60), source: "osrm" };
  },
};

beforeAll(async () => {
  sim = await Sim.start({ router, now: new Date("2026-11-05T05:00:00Z") });
  setLeaveRouter(router);
  // The server's own set of jobs, so the road is asked as in real life (before the transaction).
  sim.worker = new TimerWorker(sim.db, { handlers: buildWorkerConfig(router, { timerLanes: 1, dispatchLanes: 1 }).handlers, logger: { warn: () => undefined, error: (data, message) => sim.timerErrors.push({ data, message }) }, clock: () => sim.clock.now });
  rider = await sim.rider(0);
  a = await sim.driver(1, FAR);
  b = await sim.driver(2, PLACES.odenplan);
});
afterAll(async () => {
  setLeaveRouter(new EstimateRouter());
  await sim.stop();
});
beforeEach(async () => {
  owner = await sim.admin("super");
  driveMin = 30;
  down = false;
  talks = [a, b];
  await a.moveTo(FAR);
});
afterEach(async () => {
  for (const t of await sim.db.selectFrom("trips").select(["trip_id", "version"]).where("ended_at", "is", null).execute()) await ok(owner.tripCommand(t.trip_id, "cancel", { reasonCode: "admin_other", note: "test", expectedVersion: t.version }));
  await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "in", [a.id, b.id]).execute();
  sim.clock.now = new Date(sim.clock.now.getTime() + 6 * 3600_000);
  for (const d of [a, b]) await d.heartbeat();
  await sim.tick();
  expect(sim.timerErrors).toEqual([]);
});

const ok = async (p: Promise<{ status: number; body: Json }>) => {
  const res = await p;
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
};
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const cancels = async (id: string) => (await sim.db.selectFrom("driver_cancels").select("reason_code").where("trip_id", "=", id).execute()).map((c) => c.reason_code);
const told = async (who: string, id: string, kind: string) => (await sim.db.selectFrom("notifications").select("kind").where("subject_id", "=", who).where("trip_id", "=", id).where("kind", "=", kind).execute()).length;
/** Half a minute after another, as the server's own look at the road; `each` runs before the phones send. */
async function pass(min: number, each: () => void = () => undefined) {
  for (let i = 0; i < Math.round(min * 2); i++) {
    sim.clock.now = new Date(sim.clock.now.getTime() + 30_000);
    each();
    for (const d of talks) await d.heartbeat();
    await sim.tick();
  }
}
const passTo = (at: string, plus: number, each?: () => void) => pass((Date.parse(at) - sim.clock.now.getTime()) / 60_000 + plus, each);
/** He comes closer as fast as the road allows. */
const closer = () => {
  driveMin = Math.max(1, driveMin - 0.5);
};
async function book(ahead = 65) {
  const at = new Date(sim.clock.now.getTime() + ahead * 60_000).toISOString();
  const quote = (await ok(rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at }))).quotes[0];
  const { tripId } = await ok(rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" }));
  await ok(a.post(`/driver/reservations/${tripId}/accept`, {}));
  return { tripId: tripId as string, at };
}
/** `a` holds the ride and starts it `before` minutes before the pickup time, 30 minutes' drive away. */
async function started(before = 40) {
  const ride = await book();
  await passTo(ride.at, -before);
  await ok(a.post(`/driver/reservations/${ride.tripId}/start`, {}));
  expect(await row(ride.tripId)).toMatchObject({ status: "driver_to_pickup", driver_id: a.id });
  asked = [];
  return ride;
}
const silent = () => {
  talks = [b];
};
async function isHis(id: string) {
  expect(await row(id)).toMatchObject({ status: "driver_to_pickup", driver_id: a.id });
  expect(await cancels(id)).toEqual([]);
  expect(await told(a.id, id, "reservation_taken_back")).toBe(0);
}
async function isTaken(id: string) {
  const t = await row(id);
  expect(t.driver_id).not.toBe(a.id);
  expect(["searching", "offered"]).toContain(t.status);
  expect(t.cancelled_driver_ids).toContain(a.id);
  expect(await cancels(id)).toEqual(["booked_late_taken_back"]);
  expect(await told(a.id, id, "reservation_taken_back")).toBe(1);
}
/** Until he is taken off or the minute is reached: the minutes before the pickup at that moment. */
async function takenAt(id: string, at: string, until: number) {
  while (sim.clock.now.getTime() < Date.parse(at) + until * 60_000 && (await row(id)).driver_id === a.id) await pass(0.5);
  return (await row(id)).driver_id === a.id ? null : (Date.parse(at) - sim.clock.now.getTime()) / 60_000;
}

describe("a booked ride its driver started, then his phone is silent", () => {
  it("N1 far away: taken back when he would be too late, as from a driver who stands still; told once, one alert", async () => {
    const still = await started();
    const control = await takenAt(still.tripId, still.at, 120);
    expect(control, "control: he sends and stands still").not.toBeNull();
    await isTaken(still.tripId);
    await ok(owner.tripCommand(still.tripId, "cancel", { reasonCode: "admin_other", note: "test", expectedVersion: (await row(still.tripId)).version }));
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", a.id).execute();

    const { tripId, at } = await started();
    silent();
    expect(await takenAt(tripId, at, 120)).toBe(control);
    await isTaken(tripId);
    expect(asked.some((p) => Math.abs(p.lat - FAR.lat) < 1e-6 && Math.abs(p.lng - FAR.lng) < 1e-6), "the road from his latest position").toBe(true);
    await pass(3);
    await isTaken(tripId);
    const alerts = (await ok(owner.get("/admin/alerts/book?country=SE"))).alerts.filter((x: Json) => x.kind === "booked_taken_back" && JSON.stringify(x).includes(tripId));
    expect(alerts).toHaveLength(1);
  });

  it("N2 close to the pickup (within the keep drive): he keeps it", async () => {
    const until = (min: number) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), takeBackUntilMinBeforePickup: min } }));
    await until(0);
    try {
      const { tripId, at } = await started();
      driveMin = 8;
      silent();
      await passTo(at, -1);
      await isHis(tripId);
    } finally {
      await until(15);
    }
  });

  it("N3 silent for 100 seconds, then heading: he keeps it, late or not", async () => {
    const { tripId, at } = await started();
    silent();
    await pass(1.5);
    talks = [a, b];
    driveMin = 46;
    await passTo(at, -14, closer);
    await isHis(tripId);
  });

  it("N4 silent for 5 minutes, then heading: he keeps it, and the minutes of not heading start again", async () => {
    const { tripId, at } = await started();
    silent();
    await pass(5);
    const first = (await row(tripId)).heading_check as Json;
    expect(first.heading).toBe(false);
    talks = [a, b];
    await pass(1, closer);
    expect(((await row(tripId)).heading_check as Json).heading).toBe(true);
    // A longer road now: he is late, and heading.
    driveMin = 42;
    await passTo(at, -28, closer);
    expect(((await row(tripId)).heading_check as Json).heading).toBe(true);
    await isHis(tripId);
    silent();
    await pass(2);
    await isHis(tripId);
    expect(Date.parse(((await row(tripId)).heading_check as Json).notHeadingSince)).toBeGreaterThan(Date.parse(first.notHeadingSince));
    await pass(1);
    await isTaken(tripId);
  });

  it("N5 silent later than the last moment of the rule: he keeps it", async () => {
    const { tripId, at } = await started();
    driveMin = 46;
    await passTo(at, -14, closer);
    driveMin = 30;
    silent();
    await passTo(at, 12);
    await isHis(tripId);
  });

  it("N6 a live ride is never taken back", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    const { tripId } = await rider.book();
    await sim.advance(5);
    expect((await a.accept((await a.offerFor(tripId))!)).status).toBe(200);
    await ok(a.command(tripId, "head-to-pickup"));
    silent();
    await pass(45);
    await isHis(tripId);
  });

  it("N7 no position of him at all: not taken by this rule, started or not", async () => {
    for (const start of [true, false]) {
      const { tripId, at } = start ? await started() : await book();
      silent();
      await sim.db.deleteFrom("driver_locations").where("driver_id", "=", a.id).execute();
      await passTo(at, -14);
      expect((await row(tripId)).driver_id).toBe(a.id);
      expect(await cancels(tripId)).toEqual([]);
      await ok(owner.tripCommand(tripId, "cancel", { reasonCode: "admin_other", note: "test", expectedVersion: (await row(tripId)).version }));
      await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", a.id).execute();
      talks = [a, b];
      await pass(0.5);
    }
  });

  it("N8 the router does not answer: the server's own estimate, as for a driver who sends and for one who has not started", async () => {
    const when: Record<string, number | null> = {};
    for (const who of ["sends", "silent", "not started"]) {
      const { tripId, at } = who === "not started" ? await book() : await started();
      down = true;
      if (who !== "sends") silent();
      when[who] = await takenAt(tripId, at, -10);
      await ok(owner.tripCommand(tripId, "cancel", { reasonCode: "admin_other", note: "test", expectedVersion: (await row(tripId)).version }));
      await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", a.id).execute();
      down = false;
      talks = [a, b];
      await pass(0.5);
    }
    expect(when["sends"]).not.toBeNull();
    expect(when["silent"]).toBe(when["sends"]);
    expect(when["not started"]).not.toBeNull();
  });

  it("N9 his phone comes back after it: the ride is not his, his next button is refused", async () => {
    const { tripId, at } = await started();
    silent();
    await takenAt(tripId, at, 0);
    await isTaken(tripId);
    talks = [a, b];
    await pass(1);
    const arrive = await a.post(`/driver/trips/${tripId}/arrive`, { expectedVersion: (await row(tripId)).version });
    expect(arrive.status).toBe(404);
    const current = await a.get("/driver/trips/current");
    expect(JSON.stringify(current.body)).not.toContain(tripId);
    await isTaken(tripId);
  });

  it("N10 two looks at the same moment: taken back once", async () => {
    const { tripId, at } = await started();
    silent();
    await passTo(at, -25);
    await isHis(tripId);
    sim.clock.now = new Date(sim.clock.now.getTime() + 30_000);
    await Promise.all([sim.worker.runDue(), sim.worker.runDue(), sim.worker.runDue()]);
    await sim.tick();
    await isTaken(tripId);
  });

  it("N11 no money moves; her own cancel afterwards costs the booked fee as with no driver: nothing of it is his", async () => {
    const count = async () => (await Promise.all((["earnings_entries", "rider_card_debts", "wallet_entries"] as const).map((t) => sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(t)}`.execute(sim.db)))).map((x) => x.rows[0]!.n);
    const { tripId, at } = await started();
    const before = await count();
    silent();
    await takenAt(tripId, at, 0);
    await isTaken(tripId);
    expect(await count()).toEqual(before);
    const cancelled = await ok(rider.command(tripId, "cancel", { reasonCode: "plans_changed" }));
    // Owner (decisions/driver-g15.md, fix-plan Q3 and Q5): under an hour before the pickup the fee counts also without a driver, and is Movera's.
    expect(cancelled.cancellation.fee).toMatchObject({ amountMinor: 5000 });
    expect(await sim.db.selectFrom("earnings_entries").select("kind").where("trip_id", "=", tripId).execute()).toEqual([]);
  });

  it("N12 nobody else takes it: it still ends at its own end, and she is told", async () => {
    const { tripId, at } = await started();
    silent();
    await takenAt(tripId, at, 0);
    await isTaken(tripId);
    await passTo(at, 16);
    expect((await row(tripId)).status).toBe("expired");
    expect(await told(rider.id, tripId, "reservation_no_driver_found")).toBe(1);
  });

  // His phone was already silent when he tapped Start, or it sends only positions that are an hour old.
  const old = (at: LatLng, n: number) => a.post("/driver/location", { fixes: [{ lat: at.lat, lng: at.lng, accuracy: 5, measuredAt: new Date(oldFrom + n * 1000).toISOString() }] });
  let oldFrom = 0;
  async function silentBeforeStart() {
    const ride = await book();
    await passTo(ride.at, -45);
    silent();
    await pass(5);
    await ok(a.post(`/driver/reservations/${ride.tripId}/start`, {}));
    return ride;
  }
  /** What her fee, the apps and the notices read: never the take-back's own reading. */
  async function readsNothing(id: string, heading: boolean | null) {
    const t = await row(id);
    expect((t.heading_check as Json | null)?.heading ?? null).toBe(heading);
    expect(await told(a.id, id, "heading_not_to_rider")).toBe(0);
    for (const who of [rider, a]) {
      const p = await ok(who.get(`/trips/${id}`));
      expect(p.headingCheck?.heading ?? null).toBe(heading);
      expect(p.headingCheck?.freeCancel ?? false).toBe(false);
      expect(JSON.stringify(p)).not.toContain("silentCheck");
      if (who === rider) expect(p.cancelPreview).toMatchObject({ feeNow: { amountMinor: 5000 } });
    }
  }

  it("N13 silent already when he starts: taken back at the same moment as one who stands still; her fee, the apps and his notices as before", async () => {
    const { tripId, at } = await silentBeforeStart();
    await passTo(at, -26);
    await isHis(tripId);
    await readsNothing(tripId, null);
    // The same half minute as in N10.
    expect(await takenAt(tripId, at, 0)).toBe(24.5);
    await isTaken(tripId);
    expect(JSON.stringify((await row(tripId)).reservation)).not.toContain("silentCheck");
  });

  it("N14 only old positions of one place: taken back, and until then nothing else changes", async () => {
    const { tripId, at } = await started();
    await pass(1, closer);
    oldFrom = sim.clock.now.getTime();
    silent();
    await pass(2.5, closer);
    let n = 0;
    const until = async (minutes: number) => {
      while ((Date.parse(at) - sim.clock.now.getTime()) / 60_000 > minutes && (await row(tripId)).driver_id === a.id) {
        expect((await old(FAR, ++n)).status).toBe(200);
        await pass(0.5);
      }
    };
    await until(26);
    await isHis(tripId);
    await readsNothing(tripId, true);
    await until(0);
    await isTaken(tripId);
  });

  it("N15 old positions that come closer as fast as the road allows: he keeps it, late or not", async () => {
    const { tripId, at } = await started();
    driveMin = 46;
    await pass(1, closer);
    oldFrom = sim.clock.now.getTime();
    silent();
    await pass(2.5, closer);
    let n = 0;
    while (sim.clock.now.getTime() < Date.parse(at) - 14 * 60_000) {
      expect((await old({ lat: FAR.lat - 0.0005 * ++n, lng: FAR.lng }, n)).status).toBe(200);
      await pass(0.5, closer);
    }
    await isHis(tripId);
  });

  it("N16 silent when he starts, then he sends and comes closer: he keeps it; silent again, the minutes start again", async () => {
    const { tripId, at } = await silentBeforeStart();
    await pass(6);
    talks = [a, b];
    driveMin = 46;
    await passTo(at, -25, closer);
    await isHis(tripId);
    silent();
    await pass(2);
    await isHis(tripId);
    await pass(1);
    await isTaken(tripId);
  });

  it("N17 a live ride whose driver sends only old positions stays his, and his notices stay as they are", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    const { tripId } = await rider.book();
    await sim.advance(5);
    expect((await a.accept((await a.offerFor(tripId))!)).status).toBe(200);
    await ok(a.command(tripId, "head-to-pickup"));
    await pass(1, closer);
    oldFrom = sim.clock.now.getTime();
    silent();
    await pass(2.5, closer);
    for (let n = 1; n <= 60; n++) {
      await old(FAR, n);
      await pass(0.5);
    }
    await isHis(tripId);
    expect(((await row(tripId)).heading_check as Json).heading).toBe(true);
    expect(await told(a.id, tripId, "heading_not_to_rider")).toBe(0);
  });
});
