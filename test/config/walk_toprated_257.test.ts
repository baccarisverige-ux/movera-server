import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.257 (owner decision 180): two zone switches in the zone's rider document (rider_app_config).
 *   RiderAppConfig.walkToPickup { on: boolean, maxMeters: whole number 100-5000 } (defaults on, 2000).
 *   RiderAppConfig.topRatedRow { on: boolean } (default on; no rating rule, decision 152).
 * Stored as the admin publishes them; always served (missing = the default). A wrong shape is 400 invalid_document.
 * Rule 36: fails on main — GET /rider/config serves neither field and a wrong shape is saved.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-23T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown>;
const riderDoc = (zoneId: string, extra: Record<string, unknown>) => ({ ...sample("rider_app_config"), zoneId, ...extra });

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  for (const doc of ["driver_app_config", "rider_app_config"]) {
    await database.db.insertInto("config_live").values({ doc: doc as never, zone_id: "Z001", version: 1, document: JSON.stringify(sample(doc)), published_at: clock.now, published_by: null }).execute();
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

async function publishRider(extra: Record<string, unknown>) {
  const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  const draft = (await call(app, "GET", "/admin/config/rider_app_config?zoneId=Z001", admin)).json();
  const saved = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: draft.version, zoneId: "Z001", document: riderDoc("Z001", extra) });
  expect(saved.statusCode, saved.body).toBe(200);
  const published = await call(app, "POST", "/admin/config/rider_app_config/publish", admin, { expectedVersion: saved.json().version, zoneId: "Z001" });
  expect(published.statusCode, published.body).toBe(200);
  return saved;
}

describe("way to walk and top-rated row switches (v0.18.257)", () => {
  it("a rider document without the fields is served with walkToPickup { on: true, maxMeters: 2000 } and topRatedRow { on: true }", async () => {
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    const res = await call(app, "GET", "/rider/config?zoneId=Z001", rider);
    expect(res.statusCode).toBe(200);
    expect(res.json().walkToPickup).toEqual({ on: true, maxMeters: 2000 });
    expect(res.json().topRatedRow).toEqual({ on: true });
  });

  it("the driver document gets neither field (the driver app is not changed)", async () => {
    const driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    const res = await call(app, "GET", "/driver/config?zoneId=Z001", driver);
    expect(res.statusCode).toBe(200);
    expect(res.json().walkToPickup).toBeUndefined();
    expect(res.json().topRatedRow).toBeUndefined();
  });

  it("PUT rider_app_config: a walkToPickup or topRatedRow of the wrong shape is 400 invalid_document", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const wrong: Record<string, unknown>[] = [
      { walkToPickup: true },
      { walkToPickup: { on: "yes", maxMeters: 2000 } },
      { walkToPickup: { on: true, maxMeters: 99 } },
      { walkToPickup: { on: true, maxMeters: 5001 } },
      { walkToPickup: { on: true, maxMeters: 1500.5 } },
      { walkToPickup: { on: true, maxMeters: "2000" } },
      { walkToPickup: { on: true, maxMeters: 2000, extra: 1 } },
      { topRatedRow: "on" },
      { topRatedRow: { on: 1 } },
      { topRatedRow: { on: true, minRating: 4.8 } },
    ];
    for (const extra of wrong) {
      const res = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: 1, zoneId: "Z001", document: riderDoc("Z001", extra) });
      expect(res.statusCode, JSON.stringify(extra)).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_request", reason: "invalid_document" });
    }
  });

  it("the edges 100 and 5000 are kept; the admin's values are published and served; back on again", async () => {
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    const low = await publishRider({ walkToPickup: { on: true, maxMeters: 100 } });
    expect(low.json().document.walkToPickup).toEqual({ on: true, maxMeters: 100 });
    await publishRider({ walkToPickup: { on: false, maxMeters: 5000 }, topRatedRow: { on: false } });
    const stored = await database.db.selectFrom("config_live").select("document").where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").executeTakeFirstOrThrow();
    expect((stored.document as Record<string, unknown>)["walkToPickup"]).toEqual({ on: false, maxMeters: 5000 });
    expect((stored.document as Record<string, unknown>)["topRatedRow"]).toEqual({ on: false });
    const off = (await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json();
    expect(off.walkToPickup).toEqual({ on: false, maxMeters: 5000 });
    expect(off.topRatedRow).toEqual({ on: false });

    // Only `on` saved: maxMeters is served as the default.
    await publishRider({ walkToPickup: { on: true }, topRatedRow: { on: true } });
    const on = (await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json();
    expect(on.walkToPickup).toEqual({ on: true, maxMeters: 2000 });
    expect(on.topRatedRow).toEqual({ on: true });
  });
});
