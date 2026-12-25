import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider, type Stream } from "../e2e/harness.js";

/**
 * The booked ride pop-up on the driver's Home (contract.json#bookLater.plan, homePopupAfterMin): when it comes, the
 * zone's driver streams get driver_reservations_changed, so an app that got no push reads its list again and sees
 * `popup: true`. Before, the moment was saved and only pushed to the drivers picked for the notice.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let told: Driver; // his preferred area holds the pickup: he gets the push
let quiet: Driver; // his preferred area does not: no push, but the ride is in his list
let owner: Admin;
const ENDED = ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"];

const setReservations = (part: Json) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), ...part } }));

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  const { seedAreas } = await import("../../src/areas/seed.js");
  await seedAreas(sim.db);
  rider = await sim.rider(0);
  told = await sim.driver(1, PLACES.nearSergels);
  quiet = await sim.driver(2, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ENDED).execute();
  await sim.db.deleteFrom("notifications").execute();
  await setReservations({ listTo: "all", noticeOn: true, noticeMaxDrivers: 50, homePopup: true, homePopupAfterMin: 10, listOpenAll: false });
  expect((await told.put("/driver/preferred-areas", { areaIds: ["SE-K-0180"] })).status).toBe(200);
  expect((await quiet.put("/driver/preferred-areas", { areaIds: ["SE-SDO-SODERMALM"] })).status).toBe(200);
});

const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const hints = (s: Stream, tripId: string) => s.events.filter((e) => e.data.kind === "driver_reservations_changed" && e.data.tripId === tripId).length;
const kinds = async (d: Driver) => (await sim.db.selectFrom("notifications").select("kind").where("subject_id", "=", d.id).execute()).map((r) => r.kind);
const popupOf = async (d: Driver, tripId: string) => ((await d.get("/driver/reservations?scope=open")).body["items"] as Json[]).find((i) => i["tripId"] === tripId)?.["popup"];
const row = (tripId: string) => sim.db.selectFrom("trips").select(["version", "status"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
async function book(): Promise<string> {
  const at = new Date(sim.clock.now.getTime() + 4 * 3600_000).toISOString();
  const quotes = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at });
  const res = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["tripId"];
}

describe("the booked ride pop-up reaches every open driver app live", () => {
  it("a driver without the push gets one live signal when the pop-up comes, and his list then says popup", async () => {
    const stream = await sim.stream("/driver/config/stream?zoneId=Z001", quiet.token);
    const tripId = await book();
    await settle();
    const before = hints(stream, tripId);
    const was = await row(tripId);
    expect(await popupOf(quiet, tripId)).toBe(false);
    await sim.advance(10 * 60 + 5);
    await settle();
    expect(await popupOf(quiet, tripId), "the pop-up is saved").toBe(true);
    expect(await kinds(told)).toContain("reservation_popup");
    expect(await kinds(quiet)).not.toContain("reservation_popup");
    expect(hints(stream, tripId) - before, "live signals at the pop-up").toBe(1);
    // Additive: the ride itself is as it was, so an app holding its version can still act on it.
    expect(await row(tripId)).toEqual(was);
    expect((await quiet.post(`/driver/reservations/${tripId}/accept`, {})).status).toBe(200);
    stream.close();
  });

  it("no pop-up, no signal: the switch is off", async () => {
    await setReservations({ homePopup: false });
    const stream = await sim.stream("/driver/config/stream?zoneId=Z001", quiet.token);
    const tripId = await book();
    await settle();
    const before = hints(stream, tripId);
    await sim.advance(10 * 60 + 5);
    await settle();
    expect(hints(stream, tripId) - before).toBe(0);
    stream.close();
  });

  it("switched off after the booking: the due pop-up sends nothing", async () => {
    const tripId = await book();
    await setReservations({ homePopup: false });
    const stream = await sim.stream("/driver/config/stream?zoneId=Z001", quiet.token);
    await settle();
    const before = hints(stream, tripId);
    await sim.advance(10 * 60 + 5);
    await settle();
    expect(hints(stream, tripId) - before).toBe(0);
    expect(await popupOf(quiet, tripId)).toBe(false);
    stream.close();
  });

  it("a ride already taken gets no pop-up and no signal", async () => {
    const tripId = await book();
    expect((await told.post(`/driver/reservations/${tripId}/accept`, {})).status).toBe(200);
    const stream = await sim.stream("/driver/config/stream?zoneId=Z001", quiet.token);
    await settle();
    const before = hints(stream, tripId);
    await sim.advance(10 * 60 + 5);
    await settle();
    expect(hints(stream, tripId) - before).toBe(0);
    stream.close();
  });
});

describe("a booked ride opened to all drivers reaches every open driver app live", () => {
  // listTo rating with a floor of 5: the driver below it does not see the ride until it is opened to all.
  const rated = async () => {
    await sim.db.updateTable("drivers").set({ rating_sum: 40, rating_count: 10 }).where("driver_id", "=", quiet.id).execute();
    await sim.db.updateTable("drivers").set({ rating_sum: 50, rating_count: 10 }).where("driver_id", "=", told.id).execute();
  };
  for (const noticeOn of [true, false]) {
    it(`a driver who did not see the ride gets one live signal and then sees it (notice ${noticeOn ? "on" : "off"})`, async () => {
      await rated();
      await setReservations({ listTo: "rating", listMinRating: 5, listOpenAll: true, listOpenAllAfterMin: 15, homePopup: false, noticeOn });
      const stream = await sim.stream("/driver/config/stream?zoneId=Z001", quiet.token);
      const tripId = await book();
      await settle();
      const before = hints(stream, tripId);
      const was = await row(tripId);
      expect(await popupOf(quiet, tripId), "not in his list yet").toBeUndefined();
      await sim.advance(15 * 60 + 5);
      await settle();
      expect(await popupOf(quiet, tripId), "in his list now").toBe(false);
      expect(hints(stream, tripId) - before, "live signals when it is opened").toBe(1);
      expect(await row(tripId)).toEqual(was);
      stream.close();
    });
  }

  it("a ride already taken is not opened and sends no signal", async () => {
    await rated();
    await setReservations({ listTo: "rating", listMinRating: 5, listOpenAll: true, listOpenAllAfterMin: 15, homePopup: false });
    const tripId = await book();
    expect((await told.post(`/driver/reservations/${tripId}/accept`, {})).status).toBe(200);
    const stream = await sim.stream("/driver/config/stream?zoneId=Z001", quiet.token);
    await settle();
    const before = hints(stream, tripId);
    await sim.advance(15 * 60 + 5);
    await settle();
    expect(hints(stream, tripId) - before).toBe(0);
    stream.close();
  });
});
