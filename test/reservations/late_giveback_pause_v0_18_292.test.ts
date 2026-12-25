import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * v0.18.292 (contract.json#bookLater.driver.latePause; job W1-11): too many late give-backs of booked rides pause new ones
 * for the driver on the server. Before, only the driver app worked it out in its own memory: a restart emptied it, and
 * the server let him take the next ride.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let riders: Rider[];
let driver: Driver;
let other: Driver;
const DAY = 24 * 60;
const ENDED = ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"];

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  riders = [await sim.rider(0), await sim.rider(1)];
  driver = await sim.driver(1, PLACES.nearSergels);
  other = await sim.driver(2, PLACES.odenplan);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await clearTrips();
  await sim.db.deleteFrom("driver_cancels").execute();
  await rules({ latePause: true, driverLateCancelHours: 1, lateCancelLimit: 2, lateCancelPeriodDays: 7, pauseDays: 7 });
});

const clearTrips = () => sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ENDED).execute();
/** Time passes; the timers of rides that are over do not matter here. */
const wait = (minutes: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + minutes * 60_000);
};
async function rules(reservations: Json) {
  // An admin session does not last the days these cases jump; sign one in for each change.
  const admin: Admin = await sim.admin("super");
  await sim.publish(admin, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), ...reservations } }));
}
async function book(minutes: number, rider = riders[0]!): Promise<string> {
  const at = new Date(sim.clock.now.getTime() + minutes * 60_000).toISOString();
  const quotes = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at });
  expect(quotes.status, JSON.stringify(quotes.body)).toBe(201);
  const res = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["tripId"] as string;
}
const accept = (tripId: string, who = driver) => who.post(`/driver/reservations/${tripId}/accept`, {});
const page = async (scope: "open" | "accepted", who = driver) => (await who.get(`/driver/reservations?scope=${scope}`)).body as Json & { items: Json[] };
/** Books `ahead` minutes before the pickup, takes it and gives it back `before` minutes before the pickup. */
async function giveBack(before: number, ahead = 90, reasonCode = "scheduled_other"): Promise<{ tripId: string; at: Date }> {
  const tripId = await book(ahead);
  const taken = await accept(tripId);
  expect(taken.status, JSON.stringify(taken.body)).toBe(200);
  wait(ahead - before);
  const at = sim.clock.now;
  expect((await driver.post(`/driver/reservations/${tripId}/release`, { reasonCode })).status).toBe(204);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", tripId).execute();
  return { tripId, at };
}
const plusDays = (at: Date, days: number) => new Date(at.getTime() + days * DAY * 60_000).toISOString();

describe("late give-backs pause booked rides (v0.18.292)", () => {
  it("two late give-backs: the next accept is refused with the reason and the date, the list is empty, another driver is not touched", async () => {
    await giveBack(45);
    expect(await page("open")).toMatchObject({ lateCancels: 1 });
    expect(await page("open")).not.toHaveProperty("pausedUntil");
    const { at } = await giveBack(40, 90, "scheduled_vehicle_issue"); // every reason counts
    const until = plusDays(at, 7);

    const next = await book(180);
    const refused = await accept(next);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body).toMatchObject({ code: "conflict", reason: "reservations_paused", details: [`pausedUntil:${until}`] });
    expect(await page("open")).toMatchObject({ items: [], pausedUntil: until, lateCancels: 2 });
    expect(await page("accepted")).toMatchObject({ pausedUntil: until, lateCancels: 2 });
    expect((await page("open", other)).items.map((i) => i["tripId"])).toEqual([next]);
    expect((await accept(next, other)).status).toBe(200);
  });

  it("the pause ends by itself after pauseDays", async () => {
    await giveBack(45);
    await giveBack(45);
    wait(7 * DAY - 200);
    expect((await accept(await book(120))).body).toMatchObject({ reason: "reservations_paused" });
    wait(201);
    await clearTrips();
    expect(await page("open")).not.toHaveProperty("pausedUntil");
    expect((await accept(await book(120))).status).toBe(200);
  });

  it("a give-back in good time does not count", async () => {
    await giveBack(45);
    await giveBack(75);
    await giveBack(61);
    expect(await page("open")).toMatchObject({ lateCancels: 1 });
    expect((await accept(await book(120))).status).toBe(200);
  });

  it("given back in good time, then the rider moves the ride earlier: still not late", async () => {
    await giveBack(45);
    const early = await giveBack(120, 180);
    await sim.db.updateTable("trips").set({ scheduled_at: new Date(early.at.getTime() + 30 * 60_000) }).where("trip_id", "=", early.tripId).execute();
    expect(await page("open")).toMatchObject({ lateCancels: 1 });
    expect((await accept(await book(120))).status).toBe(200);
  });

  it("late give-backs further apart than the period do not make a pause", async () => {
    await giveBack(45);
    wait(7 * DAY);
    await giveBack(45);
    expect(await page("open")).toMatchObject({ lateCancels: 1 });
    expect((await accept(await book(120))).status).toBe(200);
  });

  it("the setting off, or never sent: as before, nothing counted and nothing refused", async () => {
    await giveBack(45);
    await giveBack(45);
    for (const latePause of [false, undefined]) {
      await rules({ latePause });
      const open = await page("open");
      expect(open).not.toHaveProperty("pausedUntil");
      expect(open).not.toHaveProperty("lateCancels");
      const tripId = await book(120);
      expect((await accept(tripId)).status).toBe(200);
      await clearTrips();
    }
  });

  it("a ride he already holds stays his while the pause runs", async () => {
    const held = await book(300, riders[1]);
    expect((await accept(held)).status).toBe(200);
    await giveBack(45);
    await giveBack(45);
    const mine = await page("accepted");
    expect(mine).toHaveProperty("pausedUntil");
    expect(mine.items.map((i) => i["tripId"])).toEqual([held]);
    wait(150); // 60 minutes before its pickup
    await driver.heartbeat();
    const started = await driver.post(`/driver/reservations/${held}/start`, {});
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    // Left on the way, still before the rider is on board: that is a late cancel too.
    expect((await driver.command(held, "cancel", { reasonCode: "scheduled_other" })).status).toBe(200);
    expect(await page("open")).toMatchObject({ lateCancels: 3 });
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", driver.id).execute();
  });

  it("a take-back by the server's late rule counts (owner 2026-11-04); a live ride does not", async () => {
    await giveBack(45);
    const tripId = await book(50);
    const row = { trip_id: tripId, driver_id: driver.id, at: sim.clock.now, from_status: "accepted", note: null };
    await sim.db.insertInto("driver_cancels").values({ ...row, reason_code: "booked_late_taken_back" }).execute();
    expect(await page("open")).toMatchObject({ lateCancels: 2, pausedUntil: plusDays(sim.clock.now, 7) });
    await sim.db.updateTable("trips").set({ kind: "live", scheduled_at: null }).where("trip_id", "=", tripId).execute();
    expect(await page("open")).toMatchObject({ lateCancels: 1 });
  });
});
