import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drive, fakeOsrm, PLACES, Sim, type Driver, type Json, type Rider } from "./harness.js";

/** contract.json#driverOffers.closedOffer: the places of a ride are for the driver who decides on it or drives it. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let no: Driver;
let yes: Driver;
let tripId = "";
let offerId = "";
const NEW_PLACE = { address: "Hemliga gatan 9, Stockholm", lat: 59.3221, lng: 18.0712 };
beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  no = await sim.driver(1, PLACES.nearSergels);
  yes = await sim.driver(2, null);
  ({ tripId } = await rider.book());
  let first: Json | undefined;
  for (let i = 0; i < 6 && !first; i++) {
    await sim.tick();
    first = await no.offerFor(tripId);
    if (!first) await sim.advance(5);
  }
  offerId = first!["offerId"];
  await yes.goOnline(PLACES.nearSergels);
  const declined = await no.decline(first!);
  expect(declined.status, JSON.stringify(declined.body)).toBe(200);
  let o: Json | undefined;
  for (let i = 0; i < 12 && !o; i++) {
    await sim.tick();
    o = await yes.offerFor(tripId);
    if (!o) await sim.advance(5);
  }
  const got = await yes.accept(o!);
  expect(got.status, JSON.stringify(got.body)).toBe(200);
  await drive(yes, tripId, "in_trip");
  // The rider changes the destination during the ride with the other driver, through the app's own route change.
  const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: (await rider.trip(tripId))["version"], stops: [], dropoff: NEW_PLACE });
  expect(quote.status, JSON.stringify(quote.body)).toBe(201);
  const patched = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], routeQuoteId: quote.body["routeQuoteId"] });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  const asked = { body: await yes.trip(tripId) };
  const agreed = await yes.post(`/trips/${tripId}/route-change/accept`, { expectedVersion: asked.body["version"], changeId: asked.body["routeChange"].changeId });
  expect(agreed.status, JSON.stringify(agreed.body)).toBe(200);
}, 90_000);
afterAll(async () => {
  await sim?.stop();
  await osrm?.close();
});
describe("a driver who declined the ride", () => {
  it("control: the ride itself is closed to him", async () => {
    expect((await no.get(`/trips/${tripId}`)).status).toBe(404);
  });
  it("his old offer never shows the NEW destination the rider chose after he declined", async () => {
    const one = await no.get(`/driver/offers/${offerId}`);
    expect(JSON.stringify(one.body)).not.toContain(NEW_PLACE.address);
  });
  it("40 days later his old offer does not give the rider's exact addresses", async () => {
    sim.clock.now = new Date(sim.clock.now.getTime() + 40 * 86_400_000);
    const again = await sim.signIn((await sim.db.selectFrom("drivers").select("phone").where("driver_id", "=", no.id).executeTakeFirstOrThrow()).phone!, "driver");
    const list = await sim.request("GET", "/driver/offers?status=declined", again.accessToken);
    const items = (list.body["items"] ?? []) as Json[];
    expect(items.map((o) => o["pickup"]?.address)).not.toContain(PLACES.sergels.address);
  });
});
