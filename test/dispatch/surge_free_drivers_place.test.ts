import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { demandRatio, freeDriversIn } from "../../src/pricing/surge.js";
import { PLACES, Sim, type Driver } from "../e2e/harness.js";

/**
 * Smart surge's free drivers and the stored place (contract.json#smartSurge.ratio: "the same drivers Dispatch counts as
 * free"): a driver counts by a good place in the zone, not older than dispatch lets it be (drivers/fixAge.ts). The 120 s
 * of smartSurge.freshFixSeconds and everything else in the count stay.
 */
let sim: Sim;
let a: Driver;
let b: Driver;
beforeAll(async () => {
  sim = await Sim.start();
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, PLACES.nearSergels);
  sim.driverApps.delete(a);
  sim.driverApps.delete(b);
});
afterAll(async () => sim?.stop());
const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};
async function send(driver: Driver, accuracy: number, more: object = {}): Promise<void> {
  const res = await driver.post("/driver/location", { fixes: [{ ...PLACES.nearSergels, accuracy, measuredAt: sim.clock.now.toISOString(), ageAtSendMs: 0, ...more }] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const free = () => freeDriversIn(sim.db, "Z001", sim.clock.now);
beforeEach(async () => {
  pass(600);
  await sim.db.deleteFrom("driver_locations").execute();
  await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "in", [a.id, b.id]).execute();
  await send(a, 5);
});

describe("smart surge: who counts as a free driver", () => {
  it("only wide places were ever heard: not counted", async () => {
    await send(b, 3000);
    expect(await free()).toBe(1);
  });

  it("a good place, then wide ones: counted until the good place is 300 s old, then not", async () => {
    await send(b, 5);
    for (let s = 0; s < 240; s += 60) {
      pass(60);
      await send(a, 5);
      await send(b, 3000);
    }
    expect(await free()).toBe(2);
    pass(61);
    await send(a, 5);
    await send(b, 3000);
    expect(await free()).toBe(1);
  });

  it("a still car whose phone sends the same good place again after 300 s: counted, as in dispatch", async () => {
    await send(b, 5);
    const measuredAt = sim.clock.now.toISOString();
    pass(360);
    await send(a, 5);
    await send(b, 5, { measuredAt, resentAt: sim.clock.now.toISOString(), ageAtSendMs: 360_000, moving: false });
    expect(await free()).toBe(2);
  });

  it("nothing else changes: heard 119 s ago counts, 120 s ago not; offline and on a trip not", async () => {
    await send(b, 5);
    expect(await free()).toBe(2);
    pass(119);
    expect(await free()).toBe(2);
    pass(1);
    expect(await free()).toBe(0);
    await send(a, 5);
    await send(b, 5);
    for (const status of ["offline", "on_trip"] as const) {
      await sim.db.updateTable("drivers").set({ online_status: status }).where("driver_id", "=", b.id).execute();
      expect(await free()).toBe(1);
    }
  });

  it("the ratio with 2 requests: 1 with two good drivers, 2 when one of them has only a wide place", async () => {
    const rider = await sim.rider(0);
    await send(b, 5);
    await rider.book();
    const first = await sim.db.selectFrom("trips").selectAll().executeTakeFirstOrThrow();
    await sim.db.updateTable("trips").set({ status: "cancelled_by_rider" }).where("trip_id", "=", first.trip_id).execute();
    await rider.book();
    expect(await demandRatio(sim.db, "Z001", 1, sim.clock.now)).toBe(1);
    await sim.db.deleteFrom("driver_locations").where("driver_id", "=", b.id).execute();
    await send(b, 3000);
    expect(await demandRatio(sim.db, "Z001", 1, sim.clock.now)).toBe(2);
  });
});
