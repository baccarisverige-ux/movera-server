import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AIRPORT_QUEUE_CHANNEL } from "../../src/airportQueue/service.js";
import { blockPair } from "../../src/blockedPairs/service.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { NotificationHub } from "../../src/realtime/hub.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * contract.json#airportQueue.decline with keepPlaceAfterDecline false: a driver who declines or misses a queue offer goes
 * to the back, whichever offer of the ride it was and whatever happens to the ride after it. With true he keeps his place
 * (owner job 9 Q4).
 */
// Bromma airport (BMA) is laid over the test spots, with a queue area around them; A stands nearest the pickup, C farthest.
const AIRPORT = [[59.325, 18.05], [59.325, 18.09], [59.345, 18.09], [59.345, 18.05]];
const AREA = [[59.33, 18.06], [59.33, 18.08], [59.342, 18.08], [59.342, 18.06]];
const SPOTS = { A: { lat: 59.3335, lng: 18.0655 }, B: { lat: 59.336, lng: 18.07 }, C: { lat: 59.34, lng: 18.075 } };
const OUTSIDE = { lat: 59.36, lng: 18.2 };
const KEYS = ["A", "B", "C"] as const;
type Key = (typeof KEYS)[number];

let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let sim: Sim;
let rider: Rider;
let owner: Admin;
let drivers: Record<Key, Driver>;

beforeEach(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  await sim.db.updateTable("zones").set({ polygon: JSON.stringify(AIRPORT), south: 59.325, west: 18.05, north: 59.345, east: 18.09 }).where("zone_id", "=", "BMA").execute();
  rider = await sim.rider(0);
  owner = await sim.owner();
  drivers = { A: await sim.driver(0, null), B: await sim.driver(1, null), C: await sim.driver(2, null) };
});
afterEach(async () => {
  expect(sim.timerErrors).toEqual([]);
  await sim.stop();
  await osrm.close();
});

async function settings(keepPlaceAfterDecline: boolean, maxQueueOffers: number) {
  const put = await owner.put("/admin/zones/BMA/queue-area", { polygon: AREA, on: true, keepPlaceAfterDecline, maxQueueOffers });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
}
/** The line: C first, then B, then A. */
async function line(keepPlaceAfterDecline: boolean, maxQueueOffers: number) {
  await settings(keepPlaceAfterDecline, maxQueueOffers);
  for (const k of ["C", "B", "A"] as const) {
    await sim.advance(60);
    await drivers[k].goOnline(SPOTS[k]);
    await drivers[k].moveTo(SPOTS[k]);
  }
  expect(await order()).toBe("C B A");
}
const place = async (k: Key) => (await drivers[k].get("/driver/airport-queue")).body;
/** The line as the drivers read it, first in line first. */
async function order(): Promise<string> {
  const at = await Promise.all(KEYS.map(async (k) => [k, (await place(k))["position"] as number | undefined] as const));
  return at.filter(([, p]) => p !== undefined).sort((x, y) => x[1]! - y[1]!).map(([k]) => k).join(" ");
}
const keyOf = (id: string) => KEYS.find((k) => drivers[k].id === id)!;
const open = async (tripId: string) => {
  const o = await sim.db.selectFrom("offers").select(["driver_id", "reason_code", "offer_id"]).where("trip_id", "=", tripId).where("status", "=", "open").executeTakeFirst();
  return o ? { to: keyOf(o.driver_id), queue: o.reason_code === "airport-queue" } : null;
};
async function ride(): Promise<string> {
  const { tripId } = await rider.book();
  await sim.tick();
  return tripId;
}
async function declines(k: Key, tripId: string, round = true) {
  const offer = (await drivers[k].offerFor(tripId))!;
  expect(offer, `${k} has an offer`).toBeDefined();
  await sim.advance(2);
  expect((await drivers[k].decline(offer)).status).toBe(200);
  if (round) await sim.tick();
}
const cancel = async (tripId: string) => expect((await rider.command(tripId, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);

describe("setting off: a declined or missed queue offer sends him to the back", () => {
  it("N1, N12: the ride's only allowed queue offer is declined: he is last, and the next ride goes to the next in line", async () => {
    await line(false, 1);
    const first = await ride();
    expect(await open(first)).toEqual({ to: "C", queue: true });
    await declines("C", first);
    expect(await order()).toBe("B A C");
    expect(await place("C")).toMatchObject({ status: "in_queue", position: 3, ahead: 2, joinedAt: sim.clock.now.toISOString() });
    await cancel(first);
    await sim.advance(10);
    expect(await open(await ride())).toEqual({ to: "B", queue: true });
  });

  it("N2: the same when the offer runs out", async () => {
    await line(false, 1);
    await ride();
    await sim.advance(35);
    expect(await order()).toBe("B A C");
  });

  it("N3: two allowed, the first declines, the second accepts", async () => {
    await line(false, 2);
    const tripId = await ride();
    await declines("C", tripId);
    expect(await open(tripId)).toEqual({ to: "B", queue: true });
    expect((await drivers.B.accept((await drivers.B.offerFor(tripId))!)).status).toBe(200);
    expect(await order()).toBe("A C");
  });

  it("N4: two allowed, both decline: both at the back, in the order of their answers", async () => {
    await line(false, 2);
    const tripId = await ride();
    await declines("C", tripId);
    await declines("B", tripId);
    expect(await order()).toBe("A C B");
  });

  it("N5: he declines and the rider cancels at once, no later round", async () => {
    await line(false, 3);
    const tripId = await ride();
    await declines("C", tripId, false);
    await cancel(tripId);
    await sim.tick();
    expect(await order()).toBe("B A C");
  });

  it("N6: he declines, leaves the area past the grace and comes back: at the back, never better", async () => {
    await line(false, 1);
    await declines("C", await ride());
    await drivers.C.moveTo(OUTSIDE);
    await sim.advance(200);
    await drivers.C.moveTo(OUTSIDE);
    expect(await order()).toBe("B A");
    await drivers.C.moveTo(SPOTS.C);
    expect(await order()).toBe("B A C");
  });

  it("N10: an offer taken back (the rider cancels; the pair is blocked) is no decline: he keeps his place", async () => {
    await line(false, 1);
    const first = await ride();
    await cancel(first);
    await sim.tick();
    expect(await order()).toBe("C B A");
    await sim.advance(5);
    const second = await ride();
    expect(await open(second)).toEqual({ to: "C", queue: true });
    await sim.db.transaction().execute((trx) => blockPair(trx, { riderId: rider.id, driverId: drivers.C.id, by: "admin" }, sim.clock.now));
    await sim.tick();
    expect(await sim.db.selectFrom("offers").select("status").where("trip_id", "=", second).where("driver_id", "=", drivers.C.id).executeTakeFirst()).toEqual({ status: "withdrawn" });
    expect(await order()).toBe("C B A");
  });

  it("N11: a declined offer that was no queue offer moves nobody", async () => {
    await line(false, 1);
    const tripId = await ride();
    await declines("C", tripId);
    const next = (await open(tripId))!;
    expect(next.queue).toBe(false);
    const before = await order();
    await declines(next.to, tripId, false);
    expect(await order()).toBe(before);
  });
});

describe("the setting counts at the moment of his answer", () => {
  it("N7: on: he keeps his place, declined or missed (owner 'Keeps his place')", async () => {
    await line(true, 1);
    const first = await ride();
    await declines("C", first);
    expect(await order()).toBe("C B A");
    await cancel(first);
    await sim.advance(5);
    await ride();
    await sim.advance(35);
    expect(await order()).toBe("C B A");
  });

  it("N8: switched off after his decline: the old decline is not moved later, a new one is", async () => {
    await line(true, 2);
    const tripId = await ride();
    await declines("C", tripId);
    await settings(false, 2);
    expect(await open(tripId)).toEqual({ to: "B", queue: true });
    await declines("B", tripId);
    expect(await order()).toBe("C A B");
  });
});

describe("N9: two server copies at once: moved once, told once", () => {
  const told: string[] = [];
  let hub: NotificationHub;
  beforeEach(async () => {
    hub = new NotificationHub(sim.database.url, [AIRPORT_QUEUE_CHANNEL]);
    await hub.start();
    hub.subscribe(AIRPORT_QUEUE_CHANNEL, (payload) => void (payload && told.push(keyOf(String((payload as Json)["driverId"])))));
  });
  afterEach(async () => {
    await hub.stop();
  });
  const heard = async () => {
    await new Promise((r) => setTimeout(r, 400));
    return told.splice(0).sort();
  };

  it("the same decline twice at the same moment", async () => {
    await line(false, 1);
    const offer = (await drivers.C.offerFor(await ride()))!;
    await heard();
    await sim.advance(2);
    expect((await Promise.all([drivers.C.decline(offer), drivers.C.decline(offer)])).map((r) => r.status)).toEqual([200, 200]);
    expect(await heard()).toEqual(["A", "B", "C"]);
    expect(await order()).toBe("B A C");
  });

  it("two workers find the same offer run out", async () => {
    await line(false, 1);
    await ride();
    await heard();
    const second = new TimerWorker(sim.db, { handlers: dispatchHandlers, logger: { warn: () => undefined, error: (data, message) => sim.timerErrors.push({ data, message }) }, clock: () => sim.clock.now });
    sim.clock.now = new Date(sim.clock.now.getTime() + 31_000);
    await Promise.all([sim.worker.runDue(), second.runDue()]);
    await sim.tick();
    expect(await heard()).toEqual(["A", "B", "C"]);
    expect(await order()).toBe("B A C");
  });

  it("two declines, a third ride's round on two workers and a position post at the same moment, 15 times: nobody fails", async () => {
    await line(false, 1);
    const riders = [rider, await sim.rider(1), await sim.rider(2)];
    const second = new TimerWorker(sim.db, { handlers: dispatchHandlers, logger: { warn: () => undefined, error: (data, message) => sim.timerErrors.push({ data, message }) }, clock: () => sim.clock.now });
    for (let i = 0; i < 15; i++) {
      const [k1, k2, k3] = (await order()).split(" ") as [Key, Key, Key];
      const t1 = (await riders[0]!.book()).tripId;
      await sim.tick();
      const t2 = (await riders[1]!.book()).tripId;
      await sim.tick();
      expect([await open(t1), await open(t2)]).toEqual([{ to: k1, queue: true }, { to: k2, queue: true }]);
      const [o1, o2] = [(await drivers[k1].offerFor(t1))!, (await drivers[k2].offerFor(t2))!];
      await sim.advance(2);
      const t3 = (await riders[2]!.book()).tripId;
      const done = await Promise.all([drivers[k1].decline(o1), drivers[k2].decline(o2), sim.worker.runDue(), second.runDue(), drivers[k1].moveTo(SPOTS[k1])]);
      expect([done[0].status, done[1].status]).toEqual([200, 200]);
      const now = (await order()).split(" ");
      expect(now[0], `round ${i}`).toBe(k3);
      expect(now.slice(1).sort()).toEqual([k1, k2].sort());
      await sim.tick();
      for (const [n, t] of [t1, t2, t3].entries()) expect((await riders[n]!.command(t, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
      await sim.advance(10);
      for (const k of KEYS) await drivers[k].moveTo(SPOTS[k]);
    }
  }, 120_000);
});

describe("lock order: a driver's place in the line, then his driver row", () => {
  /** Holds C's place, lets `run` start and wait for it, then needs C's driver row, as a position post that counts for a bonus does. */
  async function against(run: () => Promise<{ status: number }>) {
    let answer!: Promise<{ status: number }>;
    await sim.db.transaction().execute(async (trx) => {
      await trx.selectFrom("airport_queue_entries").select("entry_id").where("driver_id", "=", drivers.C.id).where("left_at", "is", null).forUpdate().execute();
      answer = run();
      await new Promise((r) => setTimeout(r, 300));
      await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", drivers.C.id).forKeyShare().execute();
    });
    return (await answer).status;
  }
  it("a decline", async () => {
    await line(false, 1);
    const offer = (await drivers.C.offerFor(await ride()))!;
    await sim.advance(2);
    expect(await against(() => drivers.C.decline(offer))).toBe(200);
    expect(await order()).toBe("B A C");
  });
  it("an accept", async () => {
    await line(false, 1);
    const offer = (await drivers.C.offerFor(await ride()))!;
    expect(await against(() => drivers.C.accept(offer))).toBe(200);
    expect(await order()).toBe("B A");
  });
  it("an area turned off while a round closes a lost place and moves another to the back", async () => {
    await line(false, 2);
    await ride();
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers.A.id).execute();
    sim.clock.now = new Date(sim.clock.now.getTime() + 31_000);
    const [, put] = await Promise.all([sim.worker.runDue(), owner.put("/admin/zones/BMA/queue-area", { polygon: AREA, on: false, keepPlaceAfterDecline: false, maxQueueOffers: 2 })]);
    expect(put.status).toBe(200);
    await sim.tick();
    expect(await order()).toBe("");
  });
});
