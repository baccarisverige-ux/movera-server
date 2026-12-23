import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.257 (owner decision 180): GET /trips/{tripId}/pickup-walk?lat=&lng= — the walking route from the
 * rider's point to the trip's pickup, asked by the server from Google Routes (travel mode WALK); no key in the app.
 * 200 PickupWalk { polyline, distanceMeters, durationSeconds }. The trip's rider only (anyone else: 404).
 * Refusals: 409 conflict walk_to_pickup_off (the zone's walkToPickup.on is false); 409 conflict walk_too_far (straight
 * distance over walkToPickup.maxMeters); 409 invalid_transition trip_not_live (not between accept and pickup);
 * 429 rate_limited walk_too_soon with Retry-After (one per 30 s per trip); 503 unavailable walk_route_unavailable (no Google answer:
 * never a straight-line guess). Google is a stub here: no real key in tests.
 * Rule 36: fails on main — the route does not exist (404).
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-23T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown>;

type Point = { lat: number; lng: number };
type Leg = { polyline: string; distanceMeters: number; durationSeconds: number };
const asked: Array<{ from: Point; to: Point }> = [];
let answer: Leg | null = { polyline: "_p~iF~ps|U_ulLnnqC", distanceMeters: 340, durationSeconds: 260 };
const walk = {
  async walk(from: Point, to: Point): Promise<Leg | null> {
    asked.push({ from, to });
    return answer;
  },
};

const PICKUP = { lat: 59.33, lng: 18.06 };
const NEAR = { lat: 59.3327, lng: 18.06 }; // about 300 m north of the pickup
const FAR = { lat: 59.3372, lng: 18.06 }; // about 800 m north of the pickup

let rider: Record<string, string>;
let riderId: string;

async function setRider(extra: Record<string, unknown>) {
  await database.db.deleteFrom("config_live").where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").execute();
  await database.db.insertInto("config_live").values({ doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify({ ...sample("rider_app_config"), ...extra }), published_at: clock.now, published_by: null }).execute();
}
async function trip(status: string, owner = riderId): Promise<string> {
  // One live trip per rider (trips_one_live_per_rider): the rider's earlier trips end first.
  await database.db.updateTable("trips").set({ status: "completed" }).where("rider_id", "=", owner).where("status", "not in", ["completed", "cancelled_by_rider", "cancelled_by_driver", "cancelled_by_admin", "no_show", "expired"]).execute();
  const id = await insertTrip(database.db, owner, { status });
  await database.db.updateTable("trips").set({ zone_id: "Z001", pickup: JSON.stringify({ ...PICKUP, address: "Pickup" }) }).where("trip_id", "=", id).execute();
  return id;
}
const ask = (tripId: string, at: Point | Record<string, unknown>, headers = rider) => call(app, "GET", `/trips/${tripId}/pickup-walk?${new URLSearchParams(Object.entries(at).map(([k, v]): [string, string] => [k, String(v)])).toString()}`, headers);

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock, { walk });
  await database.db.insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("driver_app_config")), published_at: clock.now, published_by: null }).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  asked.length = 0;
  answer = { polyline: "_p~iF~ps|U_ulLnnqC", distanceMeters: 340, durationSeconds: 260 };
  await setRider({});
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  riderId = (await call(app, "GET", "/rider/profile", rider)).json().riderId;
});

describe("GET /trips/{tripId}/pickup-walk (v0.18.257)", () => {
  it("between accept and pickup: the Google walking route from the rider's point to the pickup", async () => {
    for (const status of ["accepted", "driver_to_pickup", "arrived"]) {
      clock.now = new Date(clock.now.getTime() + 60_000);
      const id = await trip(status);
      const res = await ask(id, NEAR);
      expect(res.statusCode, `${status} ${res.body}`).toBe(200);
      expect(res.json()).toEqual({ polyline: "_p~iF~ps|U_ulLnnqC", distanceMeters: 340, durationSeconds: 260 });
    }
    expect(asked).toHaveLength(3);
    expect(asked[0]).toEqual({ from: NEAR, to: PICKUP });
  });

  it("the zone's switch off: 409 walk_to_pickup_off, Google is not asked", async () => {
    await setRider({ walkToPickup: { on: false, maxMeters: 2000 } });
    const res = await ask(await trip("driver_to_pickup"), NEAR);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "conflict", reason: "walk_to_pickup_off" });
    expect(asked).toHaveLength(0);
  });

  it("farther than maxMeters in a straight line: 409 walk_too_far, Google is not asked; within the default 2 km it is", async () => {
    await setRider({ walkToPickup: { on: true, maxMeters: 500 } });
    const id = await trip("driver_to_pickup");
    const far = await ask(id, FAR);
    expect(far.statusCode).toBe(409);
    expect(far.json()).toMatchObject({ code: "conflict", reason: "walk_too_far" });
    expect(asked).toHaveLength(0);
    await setRider({});
    const ok = await ask(id, FAR);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(asked).toHaveLength(1);
  });

  it("before accept or after pickup: 409 invalid_transition trip_not_live", async () => {
    for (const status of ["searching", "in_trip", "completed", "cancelled_by_rider"]) {
      const res = await ask(await trip(status), NEAR);
      expect(res.statusCode, status).toBe(409);
      expect(res.json(), status).toMatchObject({ code: "invalid_transition", reason: "trip_not_live" });
    }
    expect(asked).toHaveLength(0);
  });

  it("one per 30 s per trip: the second ask is 429 walk_too_soon with Retry-After; after 30 s it answers again", async () => {
    const id = await trip("driver_to_pickup");
    expect((await ask(id, NEAR)).statusCode).toBe(200);
    clock.now = new Date(clock.now.getTime() + 10_000);
    const soon = await ask(id, NEAR);
    expect(soon.statusCode).toBe(429);
    expect(soon.json()).toMatchObject({ code: "rate_limited", reason: "walk_too_soon", retryable: true });
    expect(soon.headers["retry-after"]).toBe("20");
    // Another rider's trip is not held back.
    const second = (await signIn(app, TEST_PHONES[3]!, "rider")).headers;
    const secondId = (await call(app, "GET", "/rider/profile", second)).json().riderId as string;
    expect((await ask(await trip("arrived", secondId), NEAR, second)).statusCode).toBe(200);
    clock.now = new Date(clock.now.getTime() + 20_000);
    expect((await ask(id, NEAR)).statusCode).toBe(200);
    expect(asked).toHaveLength(3);
  });

  it("Google gives no route: 503 unavailable walk_route_unavailable (never a straight-line guess)", async () => {
    answer = null;
    const res = await ask(await trip("driver_to_pickup"), NEAR);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: "unavailable", reason: "walk_route_unavailable" });
  });

  it("another rider's trip is 404; a bad or missing point is 400 invalid_request", async () => {
    const other = (await signIn(app, TEST_PHONES[3]!, "rider")).headers;
    const id = await trip("driver_to_pickup");
    expect((await ask(id, NEAR, other)).statusCode).toBe(404);
    // Ownership first: another rider with no point is 404 too, never a body error.
    expect((await ask(id, {}, other)).statusCode).toBe(404);
    for (const at of [{}, { lat: 59.3 }, { lat: 91, lng: 18 }, { lat: 59.3, lng: 181 }, { lat: "x", lng: 18 }]) {
      const res = await ask(id, at);
      expect(res.statusCode, JSON.stringify(at)).toBe(400);
      expect(res.json().code).toBe("invalid_request");
    }
    expect(asked).toHaveLength(0);
  });
});
