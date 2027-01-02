import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";

/**
 * L-CLASH-WORDS (release session 2026-12-23): an admin's hand-made offer of a live ride to a driver whose held booked
 * ride clashes with it is refused to the admin with the reason (reservation_clash), as the automatic search leaves him
 * out; nothing is sent to him. A radar group skips him with that reason and still reaches the others.
 */
let sim: Sim;
let rider: Rider;
let other: Rider;
let third: Rider;
let held: string;
let owner: Admin;
let a: Driver;
let b: Driver;
const db = () => sim.db;
/** Only three test riders: cancel what a rider has open so she can book again. */
async function freshBook(r: Rider): Promise<string> {
  for (const t of await db().selectFrom("trips").select("trip_id").where("rider_id", "=", r.id).where("kind", "=", "live").where("status", "not in", ["completed", "cancelled", "expired"]).execute()) {
    await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
  }
  return (await r.book()).tripId;
}

beforeAll(async () => {
  sim = await Sim.start({});
  rider = await sim.rider(0);
  other = await sim.rider(1);
  third = await sim.rider(2);
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, PLACES.nearSergels);
  owner = await sim.owner();
  // No automatic offers: the admin hands the ride out.
  await sim.publish(owner, "dispatch", "Z001", (doc) => ({ ...doc, radar: { ...(doc["radar"] as Json), on: false }, exclusive: { ...(doc["exclusive"] as Json), on: false } }));
  held = await insertTrip(db(), other.id, { status: "accepted" });
  await db().updateTable("trips").set({ kind: "scheduled", driver_id: a.id, scheduled_at: new Date(sim.clock.now.getTime() + 15 * 60_000), duration_seconds: 1200, reservation: JSON.stringify({ held: true }) }).where("trip_id", "=", held).execute();
});
afterAll(async () => {
  await sim.stop();
});

describe("an admin's hand-made offer to a driver whose booked ride clashes", () => {
  it("assign to him alone: 409 reservation_clash with the admin's words; nothing is sent to him", async () => {
    const tripId = (await rider.book()).tripId;
    const version = (await owner.trip(tripId))["version"];
    const res = await owner.post(`/admin/trips/${tripId}/assign`, { expectedVersion: version, driverId: a.id });
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "reservation_clash"]);
    expect(res.body["message"]).toMatch(/has a booked ride that clashes with this ride\.$/);
    expect(await db().selectFrom("offers").select("offer_id").where("trip_id", "=", tripId).where("driver_id", "=", a.id).execute()).toEqual([]);
  });

  it("a radar group: he is skipped with reservation_clash, the other driver gets it", async () => {
    const tripId = (await third.book()).tripId;
    const version = (await owner.trip(tripId))["version"];
    const res = await owner.post(`/admin/trips/${tripId}/radar-group`, { expectedVersion: version, driverIds: [a.id, b.id] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["skipped"]).toEqual([{ driverId: a.id, reason: "reservation_clash" }]);
    expect((await db().selectFrom("offers").select("driver_id").where("trip_id", "=", tripId).execute()).map((o) => o.driver_id)).toEqual([b.id]);
  });

  it("a BOOKED ride in its search, sent by hand to him: refused (its time overlaps the booked ride he holds)", async () => {
    const tripId = await freshBook(rider);
    await db().updateTable("trips").set({ kind: "scheduled", scheduled_at: new Date(sim.clock.now.getTime() + 25 * 60_000), duration_seconds: 1200 }).where("trip_id", "=", tripId).execute();
    const version = (await owner.trip(tripId))["version"];
    const res = await owner.post(`/admin/trips/${tripId}/assign`, { expectedVersion: version, driverId: a.id });
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "reservation_clash"]);
    expect(await db().selectFrom("offers").select("offer_id").where("trip_id", "=", tripId).where("driver_id", "=", a.id).execute()).toEqual([]);
  });

  it("a Radar offer he already has open is not kept when his booked ride clashes: skipped with the reason", async () => {
    const tripId = await freshBook(third);
    await db().updateTable("trips").set({ driver_id: null }).where("trip_id", "=", held).execute();
    const first = await owner.post(`/admin/trips/${tripId}/radar-group`, { expectedVersion: (await owner.trip(tripId))["version"], driverIds: [a.id] });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await db().updateTable("trips").set({ driver_id: a.id }).where("trip_id", "=", held).execute();
    const res = await owner.post(`/admin/trips/${tripId}/radar-group`, { expectedVersion: (await owner.trip(tripId))["version"], driverIds: [a.id, b.id] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["skipped"]).toEqual([{ driverId: a.id, reason: "reservation_clash" }]);
  });
});
