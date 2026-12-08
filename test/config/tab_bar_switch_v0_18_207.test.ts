import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.207 (contract.json#tabBarSwitch; owner 2026-12-07 "Add switch", APPLEBAR off-switch): the per-zone
 * switch tabBar { nativeIos } in the rider document, default on. Rule 36: fails on main — GET /rider/config serves no
 * tabBar and a non-boolean nativeIos is saved.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-07T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown>;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const { tabBar: _omitted, ...old } = sample("rider_app_config");
  for (const doc of ["driver_app_config", "rider_app_config"]) {
    const document = doc === "rider_app_config" ? old : sample(doc);
    await database.db.insertInto("config_live").values({ doc: doc as never, zone_id: "Z001", version: 1, document: JSON.stringify(document), published_at: clock.now, published_by: null }).execute();
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("native iOS tab bar switch (v0.18.207)", () => {
  it("a rider document published before v0.18.207 is served with tabBar.nativeIos true; the driver app gets no tabBar", async () => {
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    const driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    expect((await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json().tabBar).toEqual({ nativeIos: true });
    expect((await call(app, "GET", "/driver/config?zoneId=Z001", driver)).json().tabBar).toBeUndefined();
  });

  it("a saved and published off is served off, and on again after switching back", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    let version = 1;
    for (const nativeIos of [false, true]) {
      const put = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: version, zoneId: "Z001", document: { ...sample("rider_app_config"), zoneId: "Z001", tabBar: { nativeIos } } });
      expect(put.statusCode, put.body).toBe(200);
      const pub = await call(app, "POST", "/admin/config/rider_app_config/publish", admin, { zoneId: "Z001", expectedVersion: put.json().version });
      expect(pub.statusCode, pub.body).toBe(200);
      version = put.json().version + 1; // the publish moves the draft one version on
      const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
      expect((await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json().tabBar).toEqual({ nativeIos });
    }
  });

  it("PUT: a tabBar that is not { nativeIos: boolean } is 400 invalid_document", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    for (const tabBar of [true, "off", [], { nativeIos: "no" }, { nativeIos: 0 }, { nativeIos: null }, { nativeIos: true, extra: 1 }, { native: false }]) {
      const res = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: 3, zoneId: "Z001", document: { ...sample("rider_app_config"), zoneId: "Z001", tabBar } });
      expect(res.statusCode, JSON.stringify(tabBar)).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_request", reason: "invalid_document" });
    }
    const unknown = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: 3, zoneId: "Z001", document: { ...sample("rider_app_config"), zoneId: "Z001", tabBar: { nativeIos: true, extra: 1 } } });
    expect(unknown.json().message).toContain("tabBar.extra is not a field");
  });

  it("the newest published country standard rider document is read with history?country= (all-zones unpublished check)", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const base = { ...sample("rider_app_config"), zoneId: "standard-SE" };
    const draft = await call(app, "GET", "/admin/config/rider_app_config?country=SE", admin);
    const expectedVersion = draft.statusCode === 200 ? draft.json().version : 1;
    const put = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion, country: "SE", document: { ...base, tabBar: { nativeIos: false } } });
    expect(put.statusCode, put.body).toBe(200);
    const pub = await call(app, "POST", "/admin/config/rider_app_config/publish", admin, { country: "SE", expectedVersion: put.json().version, note: "All zones: off" });
    expect(pub.statusCode, pub.body).toBe(200);
    const history = await call(app, "GET", "/admin/config/rider_app_config/history?country=SE&limit=1", admin);
    expect(history.statusCode, history.body).toBe(200);
    const item = history.json().items[0];
    expect(item.document.tabBar).toEqual({ nativeIos: false });
    expect(item.note).toBe("All zones: off");
    // A later unpublished draft is not in history: the admin compares the draft with this to find other changes.
    const later = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: put.json().version + 1, country: "SE", document: { ...base, tabBar: { nativeIos: false }, busyLabel: { on: false } } });
    expect(later.statusCode, later.body).toBe(200);
    const again = (await call(app, "GET", "/admin/config/rider_app_config/history?country=SE&limit=1", admin)).json().items[0];
    expect(again.document.busyLabel?.on).not.toBe(false);
  });
});
