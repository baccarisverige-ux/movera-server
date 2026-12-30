import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";

/**
 * contract.json#onTrip.routeChange.rebookedPrice (v0.18.343): the early-end cap is booked_fare_minor + route_delta_minor.
 * An upgrade (or a new time for a booked ride) sets booked_fare_minor to a fresh price of the route as it is now, so the
 * route changes made before it are inside that price: route_delta_minor starts again at 0.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const SHORT = { distance: 8000, duration: 1080 };
const LONG = { distance: 13000, duration: 1500 };
const BROMMA = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const version = async (id: string) => (await owner.trip(id))["version"] as number;

beforeEach(async () => {
  osrm = await fakeOsrm(SHORT);
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterEach(async () => {
  await sim.stop();
  await osrm.close();
});

async function ride(changeFirst: boolean) {
  await driver.moveTo(PLACES.nearSergels);
  osrm.set(changeFirst ? LONG : SHORT);
  const { tripId: id } = await rider.book({ categoryId: "economy", dropoff: changeFirst ? BROMMA : PLACES.medborgar });
  if (changeFirst) {
    // Still searching: the rider changes to the short, cheaper route (applies at once).
    osrm.set(SHORT);
    const rq = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: await version(id), dropoff: PLACES.medborgar, stops: [] });
    expect(rq.status, JSON.stringify(rq.body)).toBe(201);
    const asked = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: await version(id), routeQuoteId: rq.body["routeQuoteId"] });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  }
  const q = await rider.post(`/trips/${id}/upgrade-quote`, { context: "cancel_sheet" });
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  expect(q.body["kind"]).toBe("category");
  const up = await rider.command(id, "upgrade", { upgradeQuoteId: q.body["upgradeQuoteId"] });
  expect(up.status, JSON.stringify(up.body)).toBe(200);
  const after = await row(id);
  await sim.tick();
  const offer = await driver.offerFor(id);
  expect(offer, "setup: the driver is offered the upgraded ride").toBeDefined();
  expect((await driver.accept(offer!)).status).toBe(200);
  await drive(driver, id, "in_trip");
  // A slow ride (50 minutes on board), then the rider ends it just before the drop-off.
  await sim.advance(50 * 60);
  await driver.moveTo({ lat: 59.3160, lng: 18.0730 });
  const ended = await rider.command(id, "end-early", { reasonCode: "plans_changed" });
  expect(ended.status, JSON.stringify(ended.body)).toBe(200);
  const t = await row(id);
  return { category: t.category_id, fareAfterUpgrade: Number(after.fare_minor), booked: Number(after.booked_fare_minor), routeDelta: Number(after.route_delta_minor ?? 0), paidAtEarlyEnd: Number(t.fare_minor), driver: Number(t.driver_earnings_minor) };
}

describe("upgrade after a route change while searching", () => {
  it("the early end costs the same as on the same ride booked short from the start", async () => {
    const control = await ride(false);
    const changed = await ride(true);
    console.log(JSON.stringify({ control, changed }));
    expect(changed.fareAfterUpgrade, "setup: the same ride and price after the upgrade").toBe(control.fareAfterUpgrade);
    expect(changed.paidAtEarlyEnd).toBe(control.paidAtEarlyEnd);
  });
});

describe("a booked ride's new time after a route change", () => {
  it("the new time's price is the booked price; no older route difference stays", async () => {
    const at = new Date(sim.clock.now.getTime() + 5 * 3600_000).toISOString();
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body.quotes[0];
    const booked = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const id = booked.body["tripId"] as string;
    // An older route change left a difference on the ride.
    await sim.db.updateTable("trips").set({ route_delta_minor: -9_700 }).where("trip_id", "=", id).execute();
    const later = new Date(sim.clock.now.getTime() + 6 * 3600_000).toISOString();
    const q2 = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: later })).body.quotes[0];
    const res = await rider.post(`/trips/${id}/reschedule`, { quoteId: q2.quoteId, expectedVersion: (await row(id)).version });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const t = await row(id);
    expect(Number(t.booked_fare_minor)).toBe(Number(q2.total.amountMinor));
    expect(Number(t.route_delta_minor ?? 0)).toBe(0);
  });
});
