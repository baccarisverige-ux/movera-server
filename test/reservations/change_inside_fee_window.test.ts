import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Json, type Rider } from "../e2e/harness.js";

/**
 * A booked ride's change of time: allowed only while a cancel would still be free. Inside the category's cancel-fee
 * minutes (premium: 120 min before pickup, longer than the 60-minute change window) the change is refused.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  rider = await sim.rider(0);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

const minutes = (m: number) => new Date(sim.clock.now.getTime() + m * 60_000).toISOString();
async function jumpTo(trip: Json, m: number) {
  sim.clock.now = new Date(Date.parse(trip.scheduledAt as string) - m * 60_000);
  await sim.tick();
  await rider.get("/rider/profile");
}
async function book(at: string): Promise<Json> {
  const quote = (await rider.quote({ categoryIds: ["premium"], kind: "scheduled", scheduledAt: at })).body.quotes[0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "premium", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
async function reschedule(tripId: string, at: string) {
  const quote = (await rider.quote({ categoryIds: ["premium"], kind: "scheduled", scheduledAt: at })).body.quotes[0];
  const version = (await sim.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).version;
  return rider.post(`/trips/${tripId}/reschedule`, { quoteId: quote.quoteId, expectedVersion: version });
}

describe("a booked ride's change inside the cancel-fee minutes", () => {
  it("90 min before a premium pickup (fee from 120 min): refused", async () => {
    const trip = await book(minutes(300));
    await jumpTo(trip, 90);
    const res = await reschedule(trip.tripId as string, minutes(26 * 60));
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.reason).toBe("change_too_late");
  });

  it("150 min before: still free, the change is made", async () => {
    const trip = await book(minutes(400));
    await jumpTo(trip, 150);
    const res = await reschedule(trip.tripId as string, minutes(26 * 60));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
