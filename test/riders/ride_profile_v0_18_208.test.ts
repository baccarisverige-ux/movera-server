import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/** v0.18.208 (contract.json#rideProfile, JOB1-STEPS-S1 J.2): Rider.rideProfile personal | business on GET / PATCH /rider/profile. */
let database: TestDatabase;
let app: FastifyInstance;
let rider: Record<string, string>;
const clock = { now: new Date("2026-12-09T12:00:00Z") };
beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  rider = (await signIn(app, TEST_PHONES[1]!, "rider")).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
const profile = async () => (await call(app, "GET", "/rider/profile", rider)).json();

describe("ride profile", () => {
  it("ride_profile_default_personal", async () => {
    expect((await profile()).rideProfile).toBe("personal");
  });
  it("ride_profile_patch_roundtrip (version bumps, audit row)", async () => {
    const p = await profile();
    const res = await call(app, "PATCH", "/rider/profile", rider, { expectedVersion: p.version, rideProfile: "business" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ rideProfile: "business", version: p.version + 1 });
    expect((await profile()).rideProfile).toBe("business");
    const rows = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "rider.ride_profile_changed").where("target_id", "=", p.riderId).execute();
    expect(rows.map((r) => r.detail)).toEqual([{ rideProfile: { from: "personal", to: "business" } }]);
  });
  it("patch_without_ride_profile_keeps_it", async () => {
    const p = await profile();
    const res = await call(app, "PATCH", "/rider/profile", rider, { expectedVersion: p.version, firstName: "Ali" });
    expect(res.json().rideProfile).toBe("business");
  });
  it("ride_profile_bad_value_400", async () => {
    const p = await profile();
    const res = await call(app, "PATCH", "/rider/profile", rider, { expectedVersion: p.version, rideProfile: "company" });
    expect([res.statusCode, res.json().code, res.json().reason]).toEqual([400, "invalid_request", "invalid_ride_profile"]);
    expect((await profile()).version).toBe(p.version);
  });
  it("ride_profile_stale_version_409", async () => {
    const p = await profile();
    const res = await call(app, "PATCH", "/rider/profile", rider, { expectedVersion: p.version - 1, rideProfile: "personal" });
    expect([res.statusCode, res.json().code]).toEqual([409, "version_mismatch"]);
    expect((await profile()).rideProfile).toBe("business");
  });
});
