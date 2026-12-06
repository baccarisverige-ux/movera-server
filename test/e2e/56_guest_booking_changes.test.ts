import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "./harness.js";

/**
 * v0.18.205 (contract.json#guestBooking.immutable; Fable review of #373): the guest name survives a route change and a
 * category upgrade while searching; no change writes it.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let owner: Admin;
let a: Driver;
const GUEST = "Åsa Lindqvist-Berg";
const FAR = { ...PLACES.medborgar, address: "Far pickup", lat: PLACES.medborgar.lat + 0.02 };

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
afterEach(async () => {
  const active = await rider.get("/rider/trips/active");
  if (active.status === 200) await rider.command(active.body.tripId, "cancel", { reasonCode: "plans_changed" });
  await sim.advance(5);
});

async function bookGuest(): Promise<string> {
  const quotes = await rider.quote({ pickup: PLACES.sergels, dropoff: PLACES.medborgar, categoryIds: ["economy"] });
  const quote = quotes.body["quotes"][0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash", guestName: GUEST });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["tripId"];
}
const stored = async (tripId: string) => (await sim.database.db.selectFrom("trips").select("guest_name").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).guest_name;

describe("v0.18.205 guest name through changes", () => {
  it("a route change while searching keeps it", async () => {
    const tripId = await bookGuest();
    const before = await rider.trip(tripId);
    const q = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: before["version"], pickup: FAR, stops: [] });
    expect(q.status, JSON.stringify(q.body)).toBe(201);
    const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: before["version"], routeQuoteId: q.body["routeQuoteId"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["pickup"]).toMatchObject({ lat: FAR.lat });
    expect(res.body["guestName"]).toBe(GUEST);
    expect(await stored(tripId)).toBe(GUEST);
    expect((await owner.trip(tripId))["guestName"]).toBe(GUEST);
  });

  it("a category upgrade while searching keeps it", async () => {
    const tripId = await bookGuest();
    await sim.advance(121);
    const q = await rider.post(`/trips/${tripId}/upgrade-quote`, {});
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const res = await rider.command(tripId, "upgrade", { upgradeQuoteId: q.body.upgradeQuoteId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ categoryId: "priority", guestName: GUEST });
    expect(await stored(tripId)).toBe(GUEST);
    void a;
  });
});
