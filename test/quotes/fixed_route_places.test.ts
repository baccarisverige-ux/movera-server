import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * contract.json#pricing.fixedRoutePlaces (v0.18.343): a fixed route has two places on the map (fromPlace, toPlace: a
 * point and a radius). The server decides which ride gets a fixed price: only one whose pickup is inside fromPlace and
 * whose drop-off is inside toPlace. The fixedRouteId a rider sends is never trusted; a route without places is never used.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let owner: Admin;
const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
const total = (q: Json) => (q["total"] as Json)["amountMinor"] as number;
const fixedLine = (q: Json) => ((q["fareLines"] as Json[]).find((l) => l["code"] === "fixed_route")?.["amount"] as Json | undefined)?.["amountMinor"] ?? null;
const economy = (res: { body: Json }) => (res.body["quotes"] as Json[]).find((q) => q["categoryId"] === "economy")!;

beforeEach(async () => {
  osrm = await fakeOsrm({ distance: 60000, duration: 3600 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  owner = await sim.owner();
});
afterEach(async () => {
  await sim.stop();
  await osrm.close();
});

const route = (places: boolean) => ({
  id: "fr_short", from: "Sergels torg", to: "Medborgarplatsen", categoryId: "economy", price: { amountMinor: 9900, currency: "SEK" },
  ...(places ? { fromPlace: { lat: PLACES.sergels.lat, lng: PLACES.sergels.lng, radiusMeters: 300 }, toPlace: { lat: PLACES.medborgar.lat, lng: PLACES.medborgar.lng, radiusMeters: 300 } } : {}),
});

describe("fixed routes are decided by the server", () => {
  it("a ride between two other places is never sold at the fixed price, whatever id it sends", async () => {
    await sim.publish(owner, "pricing", "Z001", (doc) => ({ ...doc, fixedRoutes: [route(true)] }));
    const body = { pickup: FAR, dropoff: PLACES.odenplan, stops: [], categoryIds: ["economy"] };
    const normal = economy(await rider.post("/quotes", body));
    const asked = await rider.post("/quotes", { ...body, fixedRouteId: "fr_short" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(fixedLine(economy(asked))).toBeNull();
    expect(total(economy(asked))).toBe(total(normal));
  });

  it("a route without places is never used, also when its id is sent", async () => {
    await sim.publish(owner, "pricing", "Z001", (doc) => ({ ...doc, fixedRoutes: [route(false)] }));
    const body = { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] };
    const res = await rider.post("/quotes", { ...body, fixedRouteId: "fr_short" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(fixedLine(economy(res))).toBeNull();
  });

  it("a ride from the route's place to its other place gets the fixed price without sending an id, and books at it", async () => {
    await sim.publish(owner, "pricing", "Z001", (doc) => ({ ...doc, fixedRoutes: [route(true)] }));
    const body = { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] };
    const quote = economy(await rider.post("/quotes", body));
    expect(fixedLine(quote)).toBe(9900);
    const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", ...body, kind: "live", paymentMethod: "cash" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
  });
});
