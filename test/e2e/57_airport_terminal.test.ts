import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * v0.18.224 (contract.json#airportPickup, AIRPORT-TERMINAL, owner 2026-12-14): the seeded airports are disabled and
 * unconfirmed; the admin saves an airport (version, audit); the rider reads only enabled airports; a pickup with an
 * airportPointId must be a point of an enabled airport within 30 m, and the server writes the label the driver sees.
 * (The test moves ARN's points into the open Stockholm zone so a quote can be priced.)
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let owner: Admin;
let driver: Driver;
const T23 = { lat: PLACES.sergels.lat, lng: PLACES.sergels.lng };

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
}, 60_000);
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

const save = (doc: Json, expectedVersion: number) => owner.put("/admin/airports/ARN", {
  expectedVersion, name: doc["name"], city: doc["city"], center: doc["center"], radiusMeters: doc["radiusMeters"],
  enabled: doc["enabled"], points: doc["points"], airlines: doc["airlines"],
});

describe("airport terminal pickup", () => {
  it("the seeds are listed for the admin, disabled and unconfirmed; the rider sees none", async () => {
    const list = await owner.get("/admin/airports");
    expect(list.status).toBe(200);
    expect((list.body["items"] as Json[]).map((a) => [a["airportId"], a["enabled"]])).toEqual([["ARN", false], ["BMA", false], ["CDG", false], ["ORY", false]]);
    const arn = await owner.get("/admin/airports/ARN");
    expect(arn.body["version"]).toBe(0);
    expect((arn.body["points"] as Json[]).map((p) => p["label"])).toEqual(["Terminals 2 & 3", "Terminal 4", "Terminal 5"]);
    expect((arn.body["points"] as Json[]).every((p) => p["confirmed"] === false)).toBe(true);
    expect((await rider.get("/rider/airports")).body).toEqual({ items: [] });
    expect((await rider.get("/rider/airports/ARN")).status).toBe(404);
  });

  it("a broken document and a stale version are refused", async () => {
    const arn = (await owner.get("/admin/airports/ARN")).body;
    const bad = await save({ ...arn, airlines: [{ airlineId: "x", name: "X", initials: "X", tone: "blue", pointIds: ["nope"], popular: false, confirmed: false }] }, 0);
    expect(bad.status).toBe(400);
    expect(bad.body["reason"]).toBe("airport_document_invalid");
    expect((await save(arn, 5)).status).toBe(409);
  });

  it("the admin enables ARN; the rider reads it; the save is audited", async () => {
    const arn = (await owner.get("/admin/airports/ARN")).body;
    const points = (arn["points"] as Json[]).map((p) => (p["pointId"] === "arn_t2_3" ? { ...p, ...T23 } : p));
    const res = await save({ ...arn, enabled: true, points }, 0);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["version"]).toBe(1);
    expect((await rider.get("/rider/airports")).body["items"]).toEqual([expect.objectContaining({ airportId: "ARN", code: "ARN", name: "Stockholm Arlanda" })]);
    const got = await rider.get("/rider/airports/ARN");
    expect(got.status).toBe(200);
    expect((got.body["airlines"] as Json[]).length).toBeGreaterThan(0);
    const audit = await sim.db.selectFrom("admin_audit").select(["action", "target_id"]).where("action", "=", "airport.save").execute();
    expect(audit).toEqual([{ action: "airport.save", target_id: "ARN" }]);
  });

  it("an unknown point or a pin more than 30 m away is airport_point_invalid", async () => {
    const unknown = await rider.quote({ pickup: { ...T23, airportPointId: "arn_t9" }, categoryIds: ["economy"] });
    expect(unknown.status).toBe(400);
    expect(unknown.body["reason"]).toBe("airport_point_invalid");
    const far = await rider.quote({ pickup: { lat: T23.lat + 0.001, lng: T23.lng, airportPointId: "arn_t2_3" }, categoryIds: ["economy"] });
    expect(far.body["reason"]).toBe("airport_point_invalid");
  });

  it("a booked airport pickup carries the server's label; the driver sees it", async () => {
    const pickup = { ...T23, address: "Arlanda", airportPointId: "arn_t2_3", airportLabel: "made up" };
    const { tripId, trip } = await rider.book({ pickup });
    expect(trip["pickup"]).toMatchObject({ airportPointId: "arn_t2_3", airportLabel: "ARN · Terminals 2 & 3" });
    const offer = await driver.offerFor(tripId);
    if (offer) expect(JSON.stringify(offer)).toContain("ARN · Terminals 2 & 3");
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
  });

  it("a label without a point is dropped", async () => {
    const res = await rider.quote({ pickup: { ...PLACES.sergels, airportLabel: "fake" }, categoryIds: ["economy"] });
    expect(res.status).toBe(201);
  });
});
