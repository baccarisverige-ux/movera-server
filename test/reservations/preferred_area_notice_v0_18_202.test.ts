import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedAreas } from "../../src/areas/seed.js";
import { wantsBookedNotice } from "../../src/reservations/service.js";
import { reservationSettings } from "../../src/reservations/plan.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * v0.18.202 step 4a (contract.json#driverNoticeGroups.preferredAreaNotice; Fable 2026-12-05): reservation_new /
 * reservation_popup only to drivers whose preferred areas contain the pickup; no areas = the zone setting
 * DriverAppConfig.reservations.noticeWithoutPreferredAreas (default true = notified, as before; Fable 2026-12-05).
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let none: Driver; // no preferred areas
let inside: Driver; // Stockholm kommun (contains Sergels torg)
let outside: Driver; // Södermalm only (does not)
let owner: Admin;
const ENDED = ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"];

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  await seedAreas(sim.db);
  rider = await sim.rider(0);
  none = await sim.driver(0, PLACES.nearSergels);
  inside = await sim.driver(1, PLACES.nearSergels);
  outside = await sim.driver(2, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), listTo: "all", noticeOn: true, noticeMaxDrivers: 50 } }));
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ENDED).execute();
  await sim.db.deleteFrom("notifications").execute();
  await sim.db.updateTable("drivers").set({ preferred_area_ids: [] }).execute();
  expect((await inside.put("/driver/preferred-areas", { areaIds: ["SE-K-0180"] })).status).toBe(200);
  expect((await outside.put("/driver/preferred-areas", { areaIds: ["SE-SDO-SODERMALM"] })).status).toBe(200);
});

async function book(): Promise<string> {
  const at = new Date(sim.clock.now.getTime() + 4 * 3600_000).toISOString();
  const quotes = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at });
  const res = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["tripId"];
}
const kinds = async (d: Driver) => (await sim.db.selectFrom("notifications").select("kind").where("subject_id", "=", d.id).execute()).map((r) => r.kind);

describe("booked-ride notice only for preferred areas", () => {
  it("default setting (true): inside his areas: notice; outside: neither; no areas: notified as before", async () => {
    await book();
    expect(await kinds(inside)).toContain("reservation_new");
    expect(await kinds(outside)).not.toContain("reservation_new");
    expect(await kinds(none)).toContain("reservation_new");
  });
  it("setting false (owner's answer): a driver with no areas gets no notice but still sees the ride", async () => {
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), noticeWithoutPreferredAreas: false } }));
    await book();
    expect(await kinds(inside)).toContain("reservation_new");
    expect(await kinds(none)).not.toContain("reservation_new");
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), noticeWithoutPreferredAreas: true } }));
    // He still sees the ride in his list.
    expect(((await none.get("/driver/reservations?scope=open")).body["items"] as Json[]).length).toBeGreaterThan(0);
  });
  it("the filtered-out driver still sees the ride in his list and can accept it", async () => {
    const id = await book();
    const open = (await outside.get("/driver/reservations?scope=open")).body["items"] as Json[];
    expect(open.map((i) => i["tripId"])).toContain(id);
    expect((await outside.post(`/driver/reservations/${id}/accept`, {})).status).toBe(200);
  });
  it("other reservation kinds are sent as before (admin unassign tells the filtered-out driver)", async () => {
    const id = await book();
    expect((await outside.post(`/driver/reservations/${id}/accept`, {})).status).toBe(200);
    const res = await owner.tripCommand(id, "reservation/unassign", { expectedVersion: (await owner.get(`/admin/trips/${id}`)).body.version, reason: "Driver called in sick" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await kinds(outside)).toContain("reservation_unassigned");
  });
  it("the order by preferred area is unchanged (his area's ride first)", async () => {
    const id = await book();
    const items = (await inside.get("/driver/reservations?scope=open")).body["items"] as Json[];
    expect(items.find((i) => i["tripId"] === id)!["inPreferredArea"]).toBe(true);
  });
  it("a deleted preferred area does not crash; only deleted areas = no areas (the setting: default notified)", async () => {
    await sim.db.updateTable("drivers").set({ preferred_area_ids: ["SE-GONE-0001"] }).where("driver_id", "=", outside.id).execute();
    await book();
    expect(await kinds(outside)).toContain("reservation_new");
    expect(await kinds(inside)).toContain("reservation_new");
  });
});

describe("the rule as one function", () => {
  it("in area: yes; outside every area: no; no areas: the zone setting (both values); default true", () => {
    expect(reservationSettings({}).noticeWithoutPreferredAreas).toBe(true);
    expect(reservationSettings({ noticeWithoutPreferredAreas: false }).noticeWithoutPreferredAreas).toBe(false);
    expect(reservationSettings({ noticeWithoutPreferredAreas: "no" }).noticeWithoutPreferredAreas).toBe(true);
    for (const w of [true, false]) {
      expect(wantsBookedNotice({ hasAreas: true, inArea: true }, w)).toBe(true);
      expect(wantsBookedNotice({ hasAreas: true, inArea: false }, w)).toBe(false);
      expect(wantsBookedNotice({ hasAreas: false, inArea: false }, w)).toBe(w);
    }
  });

});
