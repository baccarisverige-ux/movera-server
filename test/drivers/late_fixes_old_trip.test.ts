import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";

/**
 * Old-trip race on the server (leading session 10:16; the release session and the boss, ANSWERS-H 11:02 + 11:05): a
 * location batch measured during the driver's PREVIOUS trip that reaches the server only after he accepted a NEW one (a
 * bad connection, the phone sends its queue late) wrote those fixes into the NEW trip's trace (trip_locations): the
 * admin's trace of the ride, the ride check's stop window and the automatic arrival's counting fixes. The app sends its
 * kept old fixes and the new one in ONE batch, and its clock can be minutes off. So the server compares each fix's time,
 * moved by the phone's lag (the smallest received - measured it has: the stored position's and this batch's newest), with
 * the accept. When in doubt a fix is KEPT; only a fix clearly measured before the accept is left out of the trace.
 * Not here, older than this change (they fail on main 137b3d9a too, reported to session A 2026-12-24): a phone more than
 * 60 s FAST has its fixes dropped at intake (MAX_FIX_AHEAD_MS), and the automatic arrival counts a position only while the
 * phone's time says it is at most positionMaxAgeSeconds old (contract arrivedWaiting.positionMaxAge, default 60 s).
 */
let sim: Sim;
let rider: Rider;
beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
});
afterAll(async () => sim?.stop());
// Only three test drivers: each test's trip ends here (as if completed), so the next test can use a driver again.
afterEach(async () => {
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).where("status", "not in", ["completed", "cancelled"]).execute();
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
});

type Fix = { lat: number; lng: number; accuracy: number; measuredAt: string };
/** A phone whose clock is `skewMs` off the server's (negative = slow). */
const fixAt = (at: { lat: number; lng: number }, serverTime: Date, skewMs = 0): Fix => ({ lat: at.lat, lng: at.lng, accuracy: 5, measuredAt: new Date(serverTime.getTime() + skewMs).toISOString() });
const OLD_DROP = { lat: 59.3101, lng: 18.0802 };
const NEAR = { lat: 59.3301, lng: 18.0702 };
const traceOf = async (tripId: string) => (await sim.db.selectFrom("trip_locations").select("measured_at").where("trip_id", "=", tripId).execute()).map((r) => r.measured_at.getTime());
const pass = (ms: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + ms));
const acceptedAt = async (tripId: string) => (await sim.db.selectFrom("trips").select("accepted_at").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).accepted_at!;

/** A free driver whose phone clock is `skewMs` off; it has sent fresh fixes (so the server knows its lag), then a trip is accepted. */
async function driverWithTrip(index: 0 | 1 | 2, skewMs: number, riderIndex: number): Promise<{ driver: Driver; tripId: string; accepted: Date }> {
  const driver = await sim.driver(index);
  sim.driverApps.delete(driver);
  pass(60_000);
  await driver.goOnline(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, riderIndex === 0 ? rider : rider, driver);
  // The phone's clock is off by skewMs all along: its stored position carries that offset (measured = received + skew).
  await sim.db.updateTable("driver_locations").set((eb) => ({ measured_at: sql`${eb.ref("received_at")} + make_interval(secs => ${skewMs / 1000})` })).where("driver_id", "=", driver.id).execute();
  return { driver, tripId, accepted: await acceptedAt(tripId) };
}

describe("old-trip race: the trace of the new trip", () => {
  it("1. the old trip's late batch (only fixes measured before the accept) stays out of the new trip's trace", async () => {
    const { driver, tripId, accepted } = await driverWithTrip(1, 0, 0);
    pass(20_000);
    const old1 = fixAt(OLD_DROP, new Date(accepted.getTime() - 50_000));
    const old2 = fixAt(OLD_DROP, new Date(accepted.getTime() - 40_000));
    expect((await driver.post("/driver/location", { fixes: [old1, old2] })).status).toBe(200);
    const trace = await traceOf(tripId);
    expect(trace).not.toContain(Date.parse(old1.measuredAt));
    expect(trace).not.toContain(Date.parse(old2.measuredAt));
  });

  it("3. a mixed batch (kept old fixes + the new one): the old ones out, the new one in", async () => {
    const { driver, tripId, accepted } = await driverWithTrip(2, 0, 1);
    pass(20_000);
    const old = fixAt(OLD_DROP, new Date(accepted.getTime() - 60_000));
    const now = fixAt(NEAR, sim.clock.now);
    expect((await driver.post("/driver/location", { fixes: [old, now] })).status).toBe(200);
    const trace = await traceOf(tripId);
    expect(trace).not.toContain(Date.parse(old.measuredAt));
    expect(trace).toContain(Date.parse(now.measuredAt));
    // His position is the newest fix, as before.
    const pos = await sim.db.selectFrom("driver_locations").select("measured_at").where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
    expect(pos.measured_at.getTime()).toBe(Date.parse(now.measuredAt));
  });

  for (const [name, skew, index, riderIndex] of [["2 min SLOW", -120_000, 0, 0]] as const) {
    it(`2. a phone ${name}: the trace keeps the ride from its first position`, async () => {
      const { driver, tripId } = await driverWithTrip(index, skew, riderIndex);
      pass(3_000);
      const first = fixAt(NEAR, sim.clock.now, skew);
      expect((await driver.post("/driver/location", { fixes: [first] })).status).toBe(200);
      pass(10_000);
      const second = fixAt(NEAR, sim.clock.now, skew);
      expect((await driver.post("/driver/location", { fixes: [second] })).status).toBe(200);
      const trace = await traceOf(tripId);
      expect(trace).toContain(Date.parse(first.measuredAt));
      expect(trace).toContain(Date.parse(second.measuredAt));
    });
  }

});
