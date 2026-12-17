import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Driver, type Rider } from "./harness.js";

/**
 * Contract v0.18.226 P1b step 2D (owner 2026-12-16, the rider's trip details page with "Rate your ride" / "Your
 * rating"): a rider's SKIPPED rating may still be submitted ONCE later; a submitted rating stays final (409
 * already_rated); the driver's side is unchanged. Receipt.myRating { stars } for the rider only. The rider's trip data
 * says pickedUp for every ended trip (a ride cancelled before pickup: false; the app hides lost items then) and keeps
 * the cancellation facts it already had.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let near: Driver;

async function rideDone(): Promise<string> {
  const { tripId } = await rider.book();
  await sim.tick();
  const offer = await near.offerFor(tripId);
  expect((await near.accept(offer!)).status).toBe(200);
  for (const path of ["head-to-pickup", "arrive", "board", "start"]) {
    if (path === "arrive") await near.moveTo(PLACES.sergels);
    expect((await near.command(tripId, path)).status, path).toBe(200);
  }
  await sim.advance(60);
  await near.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await near.moveTo(PLACES.medborgar);
  expect((await near.command(tripId, "complete")).status).toBe(200);
  return tripId;
}
const rate = (who: Rider | Driver, tripId: string, body: Record<string, unknown>) => who.post(`/trips/${tripId}/rating`, body);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  near = await sim.driver(1, PLACES.nearSergels);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("v0.18.226 rating after a skip, myRating, pickedUp", () => {
  it("a skipped rating is submitted once later; then it is final; myRating shows his stars to him only", async () => {
    const tripId = await rideDone();
    const before = (await rider.get(`/trips/${tripId}/receipt`)).body;
    expect(before.myRating).toBeUndefined();
    expect((await rate(rider, tripId, { skip: true })).status).toBe(204);
    expect((await rider.trip(tripId))["ratingStatus"]).toBe("skipped");
    // A second skip is not a rating: refused as before.
    expect((await rate(rider, tripId, { skip: true })).body).toMatchObject({ reason: "already_rated" });
    const later = await rate(rider, tripId, { stars: 4, tags: ["friendly"] });
    expect(later.status, JSON.stringify(later.body)).toBe(201);
    expect((await rider.trip(tripId))["ratingStatus"]).toBe("submitted");
    expect((await rate(rider, tripId, { stars: 5 })).body).toMatchObject({ reason: "already_rated" });
    expect((await rider.get(`/trips/${tripId}/receipt`)).body.myRating).toEqual({ stars: 4 });
    // The driver's copy of the receipt never carries the rider's own stars.
    expect((await near.get(`/driver/trips/${tripId}/receipt`)).body.myRating).toBeUndefined();
    // Counted once in the driver's average.
    const d = await sim.db.selectFrom("drivers").select(["rating_count"]).where("driver_id", "=", near.id).executeTakeFirstOrThrow();
    expect(Number(d.rating_count)).toBe(1);
  });

  it("the driver's side is unchanged: after his skip he cannot rate later", async () => {
    const tripId = await rideDone();
    expect((await rate(near, tripId, { skip: true })).status).toBe(204);
    expect((await rate(near, tripId, { stars: 4 })).body).toMatchObject({ reason: "already_rated" });
  });

  it("pickedUp on the rider's trip: true after a ride, false for a ride cancelled before pickup (with its cancellation facts)", async () => {
    const done = await rideDone();
    expect((await rider.trip(done))["pickedUp"]).toBe(true);
    const { tripId } = await rider.book();
    const cancelled = await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const view = await rider.trip(tripId);
    expect(view).toMatchObject({ status: "cancelled_by_rider", pickedUp: false, cancellation: { actor: "rider" } });
    // A live trip has no pickedUp yet.
    const { tripId: live } = await rider.book();
    expect((await rider.trip(live))["pickedUp"]).toBeUndefined();
    await rider.command(live, "cancel", { reasonCode: "plans_changed" });
  });
});
