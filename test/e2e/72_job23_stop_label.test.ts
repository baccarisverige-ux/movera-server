import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Driver, type Json, type Rider } from "./harness.js";

/**
 * Job 23: only the server names a terminal, and only on a pickup or a drop-off (contract.json#airportPickup.trip). A label
 * or a terminal id sent with a STOP is dropped at booking and on a route change; the stop itself stays.
 */
const FAKE = "ARN · Terminal 5";
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let quoted: Json;
let onOffer: Json;
let onTrip: Json;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  const fake = (place: Json) => ({ ...place, airportLabel: FAKE });
  const stop = { ...fake({ ...PLACES.odenplan, address: "Odenplan" }), airportPointId: "arn_t5" };
  const route = { pickup: fake(PLACES.sergels), dropoff: fake(PLACES.medborgar), stops: [stop] };
  const quotes = await rider.quote({ ...route, categoryIds: ["economy"] });
  if (quotes.status !== 201) throw new Error(`quote ${quotes.status} ${JSON.stringify(quotes.body)}`);
  quoted = quotes.body["quotes"][0] as Json;
  const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", ...route, kind: "live", paymentMethod: "cash" });
  if (booked.status !== 201) throw new Error(`book ${booked.status} ${JSON.stringify(booked.body)}`);
  await sim.tick();
  const offer = await driver.offerFor(booked.body["tripId"]);
  if (!offer) throw new Error("no offer");
  onOffer = offer as Json;
  const yes = await driver.accept(offer);
  if (yes.status !== 200) throw new Error(`accept ${yes.status} ${JSON.stringify(yes.body)}`);
  onTrip = await driver.trip(booked.body["tripId"]);
}, 90_000);
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("job 23: a made-up label at booking", () => {
  it("GUARD: the stop itself reaches the driver, on the offer and on the trip", () => {
    expect(onOffer["stops"]).toHaveLength(1);
    expect(onTrip["stops"]).toHaveLength(1);
  });
  it("GUARD: it is dropped from the pickup and the drop-off", () => {
    for (const seen of [onOffer, onTrip]) for (const key of ["pickup", "dropoff"]) expect(seen[key]).not.toHaveProperty("airportLabel");
  });
  it("the quote, the driver's offer and his trip have the stop without label or terminal id", () => {
    for (const seen of [quoted, onOffer, onTrip]) {
      expect(seen["stops"][0]).toMatchObject({ lat: PLACES.odenplan.lat, lng: PLACES.odenplan.lng });
      expect(seen["stops"][0]).not.toHaveProperty("airportLabel");
      expect(seen["stops"][0]).not.toHaveProperty("airportPointId");
    }
    expect(onTrip["stops"][0]).toMatchObject({ address: "Odenplan" });
  });
  it("a route change drops both from a stop, too", async () => {
    const res = await rider.post(`/trips/${onTrip["tripId"]}/route-quote`, { expectedVersion: onTrip["version"], stops: [{ ...PLACES.odenplan, address: "Odenplan", airportLabel: FAKE, airportPointId: "arn_t9" }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body["stops"][0]).toMatchObject({ address: "Odenplan" });
    expect(res.body["stops"][0]).not.toHaveProperty("airportLabel");
    expect(res.body["stops"][0]).not.toHaveProperty("airportPointId");
  });
});
