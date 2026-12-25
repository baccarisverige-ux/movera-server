import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as pause from "../../src/reservations/latePause.js";
import { fakeOsrm, PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * contract.json#bookLater.driver.latePause.effect: while a driver's late give-back pause runs, dispatch sends him no offer of
 * a booked ride (Exclusive or Radar): his app would hide it and the rider's search would lose that time. A live ride is
 * offered to him as before; with the setting off nothing changes.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let near: Driver;
let next: Driver;
const DAY_MS = 24 * 3_600_000;
const ENDED = ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"];

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  rider = await sim.rider(0);
  near = await sim.driver(1, PLACES.nearSergels);
  next = await sim.driver(2, PLACES.odenplan);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await clear();
  await sim.db.deleteFrom("driver_cancels").execute();
  await rules({ latePause: true, driverLateCancelHours: 1, lateCancelLimit: 2, lateCancelPeriodDays: 7, pauseDays: 7 });
});

async function clear(): Promise<void> {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ENDED).execute();
  await sim.db.deleteFrom("timers").execute();
  await sim.db.deleteFrom("offers").execute();
}
async function rules(reservations: Json): Promise<void> {
  await sim.publish(await sim.admin("super"), "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), ...reservations } }));
}
async function at(time: number): Promise<void> {
  sim.clock.now = new Date(time);
  await near.heartbeat();
  await next.heartbeat();
}
async function book(minutes: number): Promise<string> {
  const scheduledAt = new Date(sim.clock.now.getTime() + minutes * 60_000).toISOString();
  const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt })).body["quotes"][0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt, paymentMethod: "cash" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["tripId"] as string;
}
/** Takes a booked ride and gives it back 45 minutes before the pickup: late. */
async function giveBackLate(driver: Driver): Promise<void> {
  const tripId = await book(90);
  expect((await driver.post(`/driver/reservations/${tripId}/accept`, {})).status).toBe(200);
  sim.clock.now = new Date(sim.clock.now.getTime() + 45 * 60_000);
  expect((await driver.post(`/driver/reservations/${tripId}/release`, { reasonCode: "scheduled_other" })).status).toBe(204);
  await clear();
}
/** A booked ride that nobody took goes to dispatch: who is asked first? */
async function firstAsked(): Promise<{ tripId: string; asked: string[] }> {
  const tripId = await book(300);
  const { reservation } = await sim.db.selectFrom("trips").select("reservation").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  await at(Date.parse((reservation as { dispatchAt: string }).dispatchAt) + 1000);
  await sim.tick();
  return { tripId, asked: await askedFor(tripId) };
}
const askedFor = async (tripId: string) => (await sim.db.selectFrom("offers").select("driver_id").where("trip_id", "=", tripId).execute()).map((o) => o.driver_id);

describe("a driver paused after late give-backs and the offers of dispatch", () => {
  it("setup: without a late give-back the near driver is asked first", async () => {
    expect((await firstAsked()).asked).toEqual([near.id]);
  });

  it("two late give-backs: a booked ride goes to the next driver, never to the paused one", async () => {
    await giveBackLate(near);
    await giveBackLate(near);
    const { tripId, asked } = await firstAsked();
    expect(asked).toEqual([next.id]);
    // He says no: the rounds after it (Radar too) do not ask the paused driver either.
    expect((await next.decline((await next.offerFor(tripId))!)).status).toBe(200);
    await sim.advance(120);
    expect(await askedFor(tripId)).not.toContain(near.id);
  });

  it("the admin's money send to the nearby drivers leaves the paused driver out too; with the setting off he gets it", async () => {
    await giveBackLate(near);
    await giveBackLate(near);
    const send = async (tripId: string) => {
      const { version } = await sim.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      const res = await (await sim.admin("super")).tripCommand(tripId, "driver-bonus", { expectedVersion: Number(version), amount: { amountMinor: 1000, currency: "SEK" }, applyTo: "both" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const { tripId } = await firstAsked();
    await send(tripId);
    expect(await askedFor(tripId)).toEqual([next.id]);
    await rules({ latePause: false });
    await send(tripId);
    expect((await askedFor(tripId)).sort()).toEqual([near.id, next.id].sort());
  });

  it("a live ride is still offered to the paused driver", async () => {
    await giveBackLate(near);
    await giveBackLate(near);
    await at(sim.clock.now.getTime() + 1000);
    const { tripId } = await rider.book({ pickup: PLACES.sergels, dropoff: PLACES.medborgar });
    await sim.tick();
    expect(await askedFor(tripId)).toEqual([near.id]);
  });

  it("the setting off: as before, he is asked", async () => {
    await giveBackLate(near);
    await giveBackLate(near);
    await rules({ latePause: false });
    expect((await firstAsked()).asked).toEqual([near.id]);
  });

  it("an offer sent just before the pause began: he may still take it", async () => {
    await giveBackLate(near);
    const { tripId, asked } = await firstAsked();
    expect(asked).toEqual([near.id]);
    // The second late give-back lands now (another booked ride of his): the pause runs.
    const other = await sim.db.selectFrom("driver_cancels").selectAll().where("driver_id", "=", near.id).executeTakeFirstOrThrow();
    await sim.db.updateTable("trips").set({ scheduled_at: sim.clock.now }).where("trip_id", "=", other.trip_id).execute();
    await sim.db.insertInto("driver_cancels").values({ ...other, at: sim.clock.now }).execute();
    expect((await near.get("/driver/reservations?scope=open")).body).toHaveProperty("pausedUntil");
    expect((await near.accept((await near.offerFor(tripId))!)).status).toBe(200);
  });
});

describe("the read for all drivers of a round", () => {
  const of = (driver: Driver) => ({ driver_id: driver.id, zone_ids: ["Z001"] });
  it("gives the same answer as the read of one driver, for every number of late cancels and time", async () => {
    const rows: Array<{ trip_id: string; driver_id: string; at: Date; from_status: string; reason_code: string; note: null }> = [];
    const trip = await book(90);
    // A minute after the booking: its own trip event (with the pickup time of then) is not one of these cancels.
    const start = sim.clock.now.getTime() + 60_000;
    await sim.db.updateTable("trips").set({ scheduled_at: new Date(start) }).where("trip_id", "=", trip).execute();
    // near: two late ones 6 days apart, then one 9 days later; next: two 8 days apart, and two that do not count.
    for (const day of [0, 6, 15]) rows.push({ trip_id: trip, driver_id: near.id, at: new Date(start + day * DAY_MS), from_status: "accepted", reason_code: "other", note: null });
    for (const day of [0, 8]) rows.push({ trip_id: trip, driver_id: next.id, at: new Date(start + day * DAY_MS), from_status: "driver_to_pickup", reason_code: "other", note: null });
    rows.push({ trip_id: trip, driver_id: next.id, at: new Date(start + DAY_MS), from_status: "in_trip", reason_code: "other", note: null });
    rows.push({ trip_id: trip, driver_id: next.id, at: new Date(start - DAY_MS), from_status: "accepted", reason_code: "other", note: null });
    await sim.db.insertInto("driver_cancels").values(rows).execute();
    const seen = new Set<string>();
    for (let day = 0; day <= 24; day += 1) {
      const now = new Date(start + day * DAY_MS + 60_000);
      const many = await pause.driversLatePaused(sim.db, [of(near), of(next), { driver_id: "drv_no_zone", zone_ids: [] }], now);
      for (const driver of [near, next]) {
        const one = (await pause.latePauseOf(sim.db, of(driver), now))?.pausedUntil ?? null;
        expect([day, many.has(driver.id)]).toEqual([day, one !== null]);
        seen.add(`${driver === near ? "near" : "next"} ${one !== null}`);
      }
    }
    expect([...seen].sort()).toEqual(["near false", "near true", "next false"]);
  });
});
