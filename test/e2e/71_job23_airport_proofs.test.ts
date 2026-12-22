import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { airportSeed } from "../../src/airports/service.js";
import { schemaProblem } from "../../src/contract/schemas.js";
import { haversineKm } from "../../src/maps/routing.js";
import { inAirportZone } from "../../src/pricing/airport.js";
import { bookAndAccept, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * JOB 23, PROOF ONLY (red on purpose, never merged): airport pickup against the owner's answers of 2026-12-14/15 and
 * contract.json#airportPickup / #pricing.requestExtras.airport. GUARD tests are green on purpose.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;

const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const ARN = airportSeed().airports.find((a) => a.airportId === "ARN")!;
const T5 = ARN.points.find((p) => p.pointId === "arn_t5")!;
const toT5 = { address: "Arlanda", lat: T5.lat, lng: T5.lng, airportPointId: "arn_t5" };
const airportLine = (fare: Json) => (fare["fareLines"] as Json[]).find((l) => l["code"] === "airport");

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "pricing", "Z001", (doc) => ({ ...doc, fees: { ...doc["fees"], airportDropoff: sek(3000) } }));
  const { airportId: _id, code: _code, ...doc } = ARN;
  void _id; void _code;
  const on = await owner.put("/admin/airports/ARN", { ...doc, enabled: true, expectedVersion: 0 });
  if (on.status !== 200) throw new Error(`enable ARN ${on.status} ${JSON.stringify(on.body)}`);
}, 90_000);
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

/** A ride to Medborgarplatsen with a driver; the rider then asks the price of another destination; the ride is ended. */
async function changeTo(dropoff: Json, booked: Json = {}): Promise<Json> {
  const { tripId, accepted } = await bookAndAccept(sim, rider, driver, booked);
  try {
    const res = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: accepted["version"], dropoff, stops: [] });
    if (res.status !== 201) return { status: res.status, ...res.body };
    const version = (await rider.trip(tripId))["version"];
    const patched = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: version, routeQuoteId: res.body["routeQuoteId"] });
    if (patched.status !== 200) throw new Error(`patch ${patched.status} ${JSON.stringify(patched.body)}`);
    return { status: 201, quote: res.body, driverSees: (await driver.trip(tripId))["routeChange"] };
  } finally {
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    await sim.advance(5);
    await driver.moveTo(PLACES.nearSergels);
  }
}

describe("job 23: booking to a terminal (what works)", () => {
  it("GUARD: a booking to Arlanda T5 has the server's label and the airport drop-off fee", async () => {
    const quote = (await rider.quote({ dropoff: toT5, categoryIds: ["economy"] })).body["quotes"][0];
    expect(airportLine(quote)).toEqual({ code: "airport", amount: sek(3000) });
    const { tripId, trip } = await rider.book({ dropoff: toT5 });
    expect(trip["dropoff"]).toMatchObject({ airportLabel: "ARN · Terminal 5" });
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
  });
});

describe("job 23: the destination is changed to the airport during the ride", () => {
  it("A1: the driver sees the terminal's label, as on a booking", async () => {
    const out = await changeTo(toT5);
    expect(out["status"], JSON.stringify(out)).toBe(201);
    expect(out["driverSees"]["dropoff"]).toMatchObject({ airportPointId: "arn_t5", airportLabel: "ARN · Terminal 5" });
  });

  it("A2: the airport drop-off fee is in the new price, as on a booking", async () => {
    const out = await changeTo(toT5);
    expect(out["status"], JSON.stringify(out)).toBe(201);
    expect(airportLine(out["quote"])).toEqual({ code: "airport", amount: sek(3000) });
  });

  it("A2b: the airport drop-off fee leaves the price when the ride no longer goes to the airport", async () => {
    const out = await changeTo(PLACES.odenplan, { dropoff: toT5 });
    expect(out["status"], JSON.stringify(out)).toBe(201);
    expect(airportLine(out["quote"])).toBeUndefined();
  });

  it("A3: an unknown terminal is refused (400 airport_point_invalid), as on a booking", async () => {
    const wrong = { ...PLACES.odenplan, address: "Odenplan", airportPointId: "arn_t9" };
    expect((await rider.quote({ dropoff: wrong })).body["reason"]).toBe("airport_point_invalid"); // guard: the booking refuses it
    const out = await changeTo(wrong);
    expect(out["reason"] ?? `accepted with ${out["status"]}`).toBe("airport_point_invalid");
  });

  it("A4: a label made up by the app never reaches the driver (only the server names a terminal)", async () => {
    const out = await changeTo({ ...PLACES.odenplan, address: "Odenplan", airportLabel: "ARN · Terminal 5" });
    expect(out["status"], JSON.stringify(out)).toBe(201);
    expect(out["driverSees"]["dropoff"]).not.toHaveProperty("airportLabel");
  });
});

describe("job 23: the airports' own data", () => {
  it.each(airportSeed().airports.flatMap((a) => a.points.map((p) => [a.airportId, p.pointId, p.lat, p.lng] as const)))("A5: %s %s lies in an airport zone (else no airport fee and no airport queue)", async (_airport, _point, lat, lng) => {
    expect(await inAirportZone(sim.db, { lat, lng })).toBe(true);
  });

  it("A6: CDG Terminal 3's point is at Terminal 3 (public map: 49.0125, 2.5589), within 500 m", () => {
    const t3 = airportSeed().airports.find((a) => a.airportId === "CDG")!.points.find((p) => p.pointId === "cdg_t3")!;
    expect(Math.round(haversineKm(t3, { lat: 49.0125, lng: 2.5589 }) * 1000)).toBeLessThan(500);
  });

  it("A7: a point whose text sends the rider to another terminal does not stand at its own (Arlanda T4: 'Pickup at Terminal 5 side')", () => {
    const t4 = ARN.points.find((p) => p.pointId === "arn_t4")!;
    expect(t4.walkNote).toContain("Terminal 5 side"); // guard: the text is still there
    expect(Math.round(haversineKm(t4, T5) * 1000)).toBeLessThan(100);
  });

  it("A8: the admin's read of an airport never saved follows the contract's AirportPickup schema", async () => {
    const res = await owner.get("/admin/airports/CDG");
    expect(res.status).toBe(200);
    expect(schemaProblem("AirportPickup", res.body)).toBeNull();
  });
});

describe("job 23: the pickup text", () => {
  it("A9: the driver gets the terminal's meeting text (walkNote, e.g. the door) with an airport pickup", async () => {
    // Moved into the city so the test driver is near; the text is the seed's own.
    const cur = (await owner.get("/admin/airports/ARN")).body;
    const points = (cur["points"] as Json[]).map((p) => (p["pointId"] === "arn_t5" ? { ...p, lat: PLACES.sergels.lat, lng: PLACES.sergels.lng } : p));
    const { airportId: _a, code: _c, version, updatedAt: _u, ...doc } = cur;
    void _a; void _c; void _u;
    expect((await owner.put("/admin/airports/ARN", { ...doc, points, expectedVersion: version })).status).toBe(200);
    const { tripId, accepted } = await bookAndAccept(sim, rider, driver, { pickup: { ...PLACES.sergels, airportPointId: "arn_t5" } });
    expect(accepted["pickup"]).toMatchObject({ airportLabel: "ARN · Terminal 5" }); // guard: the label does arrive
    const seen = JSON.stringify(await driver.trip(tripId));
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    expect(seen).toContain("sign across the car park");
  });
});
