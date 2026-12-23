import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { airportSeed } from "../../src/airports/service.js";
import { fakeOsrm, PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * L-MOVED-PICKUP-TERMINAL: a moved pickup names its terminal exactly as a booking does (contract.json#airportPickup):
 * a terminal point within 30 m gets the server's label (a label the app made up never stays), a label without a point is
 * dropped, an unknown or far point is refused and nothing moves. Before, the moved pickup was stored as the app sent it.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let owner: Admin;

const ARN = airportSeed().airports.find((a) => a.airportId === "ARN")!;
const T5 = ARN.points.find((p) => p.pointId === "arn_t5")!;
const atT5 = { address: "Arlanda T5", lat: T5.lat, lng: T5.lng, airportPointId: "arn_t5" };
/** About 11 m north of the terminal point: inside its 30 m. */
const near = { address: "Arlanda T5, door 2", lat: T5.lat + 0.0001, lng: T5.lng };
const odenplan = { ...PLACES.odenplan, address: "Odenplan" };

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  owner = await sim.owner();
  const { airportId: _a, code: _c, version, updatedAt: _u, ...doc } = (await owner.get("/admin/airports/ARN")).body;
  void _a; void _c; void _u;
  expect((await owner.put("/admin/airports/ARN", { ...doc, enabled: true, expectedVersion: version })).status).toBe(200);
}, 90_000);
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
let tripId: string;
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  tripId = (await rider.book({ pickup: atT5, dropoff: odenplan })).tripId;
  expect((await rider.trip(tripId))["pickup"]).toMatchObject({ airportPointId: "arn_t5", airportLabel: "ARN · Terminal 5" });
});
const move = async (pickup: Json) => rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], pickup });
const pickupNow = async () => (await sim.db.selectFrom("trips").select("pickup").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).pickup as Json;

describe("a small pickup move at a terminal", () => {
  it("keeps the terminal with its point: the server's label, never the app's", async () => {
    const res = await move({ ...near, airportPointId: "arn_t5", airportLabel: "Gate 99, made up" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await pickupNow()).toMatchObject({ lat: near.lat, airportPointId: "arn_t5", airportLabel: "ARN · Terminal 5" });
  });

  it("a label without a point is dropped: only the server names a terminal", async () => {
    const res = await move({ ...near, airportLabel: "ARN · Terminal 5" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await pickupNow()).not.toHaveProperty("airportLabel");
  });

  it("an unknown point, or one more than 30 m away: refused, the pickup stays", async () => {
    const before = await pickupNow();
    for (const pickup of [{ ...near, airportPointId: "arn_t9" }, { ...near, lat: T5.lat + 0.001, airportPointId: "arn_t5" }]) {
      const res = await move(pickup);
      expect([res.status, res.body["reason"]], JSON.stringify(pickup)).toEqual([400, "airport_point_invalid"]);
    }
    expect(await pickupNow()).toEqual(before);
  });
});
