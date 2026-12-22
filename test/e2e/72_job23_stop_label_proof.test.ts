import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Driver, type Json, type Rider } from "./harness.js";

/**
 * JOB 23, PROOF ONLY (red on purpose, never merged): a label made up by the app on a STOP at booking. Only the server
 * names a terminal (contract.json#airportPickup.trip); quotes and trips clean the pickup and the drop-off, not the stops.
 */
const FAKE = "ARN · Terminal 5";
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let onOffer: Json;
let onTrip: Json;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  const fake = (place: Json) => ({ ...place, airportLabel: FAKE });
  const route = { pickup: fake(PLACES.sergels), dropoff: fake(PLACES.medborgar), stops: [fake({ ...PLACES.odenplan, address: "Odenplan" })] };
  const quotes = await rider.quote({ ...route, categoryIds: ["economy"] });
  if (quotes.status !== 201) throw new Error(`quote ${quotes.status} ${JSON.stringify(quotes.body)}`);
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
  it("S1: it does not reach the driver's offer on a stop", () => {
    expect(onOffer["stops"][0]).not.toHaveProperty("airportLabel");
  });
  it("S2: it does not reach the driver's trip on a stop", () => {
    expect(onTrip["stops"][0]).not.toHaveProperty("airportLabel");
  });
});
