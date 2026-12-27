import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";

/**
 * LOC-9 (contract.json#sendAge.field): the age of a place is worked out again for every send, so a retry whose first answer
 * was lost carries the same Idempotency-Key and the same place with a larger ageAtSendMs. It is the same request: the
 * stored answer comes back. Anything else that differs is still refused.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
});
afterAll(async () => sim?.stop());

describe("a retry with the same key and a newer age", () => {
  it("Arrived: the same place with a larger age replays the first answer; another place, or another field, is 409", async () => {
    const { tripId } = await bookAndAccept(sim, rider, driver);
    await drive(driver, tripId, "driver_to_pickup");
    const key = "retry-arrive-0123456789";
    const place = { ...PLACES.sergels, accuracy: 8, measuredAt: sim.clock.now.toISOString() };
    const body = { expectedVersion: (await driver.trip(tripId))["version"], location: { lat: place.lat, lng: place.lng, accuracy: 8, measuredAt: place.measuredAt, ageAtSendMs: 200 } };
    const send = (location: object, more: object = {}) => driver.post(`/trips/${tripId}/arrive`, { ...body, ...more, location }, key);
    const first = await send(body.location);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const again = await send({ ...body.location, ageAtSendMs: 9_500 });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toEqual(first.body);
    for (const other of [await send({ ...body.location, lat: body.location.lat + 0.001 }), await send({ ...body.location, accuracy: 9 }), await send(body.location, { expectedVersion: body.expectedVersion + 1 })]) {
      expect([other.status, other.body["reason"]]).toEqual([409, "idempotency_key_reused"]);
    }
  });

  it("go online: the same", async () => {
    await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).execute();
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
    const key = "retry-online-0123456789";
    const location = { lat: PLACES.nearSergels.lat, lng: PLACES.nearSergels.lng, accuracy: 8, measuredAt: sim.clock.now.toISOString(), ageAtSendMs: 100 };
    const expectedVersion = (await driver.get("/driver/profile")).body["version"];
    const send = (l: object) => driver.post("/driver/availability", { expectedVersion, onlineStatus: "online", location: l }, key);
    expect((await send(location)).status).toBe(200);
    expect((await send({ ...location, ageAtSendMs: 12_000 })).status).toBe(200);
    expect((await send({ ...location, lng: location.lng + 0.001, ageAtSendMs: 12_000 })).status).toBe(409);
  });
});
