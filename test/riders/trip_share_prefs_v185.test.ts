import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.185 (contract.json#shareTripV3.preferences; owner 2026-11-29 "Dela resestatus switches cannot stay on"):
 * the rider's Säkerhet › Dela resestatus switches are kept on the server as Rider.safety.tripShare / tripShareAuto.
 * PATCH /rider/profile safety takes any of pinAlways / tripShare / tripShareAuto; a field left out is kept; audited.
 */
type Doc = Record<string, unknown>;
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-29T10:00:00Z") };
let rider: Record<string, string>;
const profile = async () => (await call(app, "GET", "/rider/profile", rider)).json() as Doc;
const patchSafety = async (safety: unknown) => call(app, "PATCH", "/rider/profile", rider, { expectedVersion: (await profile())["version"], safety });

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 60_000);
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  await database.db.updateTable("riders").set({ pin_always: false, trip_share_on: false, trip_share_auto: false } as never).execute();
});

describe("v0.18.185 Rider.safety tripShare / tripShareAuto (Dela resestatus)", () => {
  it("GET /rider/profile always sends tripShare and tripShareAuto, false by default", async () => {
    expect((await profile())["safety"]).toEqual({ pinAlways: false, tripShare: false, tripShareAuto: false });
  });

  it("PATCH safety { tripShare: true } is saved (version + 1) and stays on at the next read; pinAlways is kept", async () => {
    const before = await profile();
    const res = await patchSafety({ tripShare: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ safety: { pinAlways: false, tripShare: true, tripShareAuto: false }, version: (before["version"] as number) + 1 });
    expect((await profile())["safety"]).toEqual({ pinAlways: false, tripShare: true, tripShareAuto: false });
    const auto = await patchSafety({ tripShareAuto: true });
    expect(auto.statusCode, auto.body).toBe(200);
    expect((await profile())["safety"]).toEqual({ pinAlways: false, tripShare: true, tripShareAuto: true });
  });

  it("each changed field is audited (rider.safety_changed, adminId null, { from, to })", async () => {
    const riderId = (await profile())["riderId"] as string;
    expect((await patchSafety({ tripShare: true, tripShareAuto: true, pinAlways: false })).statusCode).toBe(200);
    const line = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "rider.safety_changed").where("target_id", "=", riderId).orderBy("at", "desc").executeTakeFirstOrThrow();
    expect(line.admin_id).toBeNull();
    expect(line.detail).toEqual({ tripShare: { from: false, to: true }, tripShareAuto: { from: false, to: true } });
  });

  it("a non-boolean, an unknown field or an empty safety is 400 invalid_body and nothing is saved", async () => {
    for (const bad of [{ tripShare: "yes" }, { tripShareAuto: 1 }, { other: true }, {}]) {
      const res = await patchSafety(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json()["reason"]).toBe("invalid_body");
    }
    expect((await profile())["safety"]).toEqual({ pinAlways: false, tripShare: false, tripShareAuto: false });
  });

  it("an older app's safety { pinAlways } alone still works and keeps the trip share switches", async () => {
    expect((await patchSafety({ tripShare: true })).statusCode).toBe(200);
    expect((await patchSafety({ pinAlways: true })).statusCode).toBe(200);
    expect((await profile())["safety"]).toEqual({ pinAlways: true, tripShare: true, tripShareAuto: false });
  });
});
