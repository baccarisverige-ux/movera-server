import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { DEFAULT_TOP_RATED_ROW_ON, topRatedRowProblem, withTopRatedRow } from "../../src/config/topRatedRow.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.257 (contract.json#topRatedRow; RULE0 point 22, job J22, owner decision 180; no rating rule, decision
 * 152 stays): RiderAppConfig.topRatedRow { on }, per zone in the zone's rider document, saved and published like the
 * other rider switches; missing = configDefaults.topRatedRowOn. Off: the rider app hides the top-rated drivers row.
 * Red first on main 137b3d9a: GET /rider/config serves no topRatedRow. The default is open (Q113); the tests hold
 * for both values of DEFAULT_TOP_RATED_ROW_ON.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-24T08:00:00Z") };
// The served default is ONE constant (open question Q113: the contract says on, the order says off).
const DEFAULT_ON = DEFAULT_TOP_RATED_ROW_ON;
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown>;
const riderDoc = (zoneId: string, extra: Record<string, unknown>) => ({ ...sample("rider_app_config"), zoneId, ...extra });

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  for (const doc of ["driver_app_config", "rider_app_config"]) {
    const { topRatedRow: _none, ...document } = sample(doc);
    await database.db.insertInto("config_live").values({ doc: doc as never, zone_id: "Z001", version: 1, document: JSON.stringify(document), published_at: clock.now, published_by: null }).execute();
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("top-rated drivers row switch (v0.18.257, J22)", () => {
  it("the served default is one boolean constant", () => {
    expect(typeof DEFAULT_ON).toBe("boolean");
  });

  it.each([true, false])("with the default %s: a document without the field gets it; a stored value always wins", (defaultOn) => {
    expect(withTopRatedRow({ a: 1 }, defaultOn)).toEqual({ a: 1, topRatedRow: { on: defaultOn } });
    expect(withTopRatedRow({ topRatedRow: {} }, defaultOn)).toEqual({ topRatedRow: { on: defaultOn } });
    expect(withTopRatedRow({ topRatedRow: { on: !defaultOn } }, defaultOn)).toEqual({ topRatedRow: { on: !defaultOn } });
    expect(withTopRatedRow({ topRatedRow: { on: defaultOn } }, !defaultOn)).toEqual({ topRatedRow: { on: defaultOn } });
  });

  it("the save check: absent or { on: boolean } is valid, anything else names the problem", () => {
    for (const ok of [{}, { topRatedRow: {} }, { topRatedRow: { on: true } }, { topRatedRow: { on: false } }]) expect(topRatedRowProblem(ok)).toBeNull();
    for (const bad of [true, "off", [], null, { on: "no" }, { on: 0 }, { on: null }]) expect(topRatedRowProblem({ topRatedRow: bad }), JSON.stringify(bad)).not.toBeNull();
  });

  it("a rider document without the field (published before v0.18.257) is served with topRatedRow.on = the default", async () => {
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    const res = await call(app, "GET", "/rider/config?zoneId=Z001", rider);
    expect(res.statusCode).toBe(200);
    expect(res.json().topRatedRow).toEqual({ on: DEFAULT_ON });
    // Nothing else changes: the other switches are served as before.
    expect(res.json().booking.pickupSpots).toEqual({ on: true });
  });

  it("the driver document gets no topRatedRow (nothing changes for a driver)", async () => {
    const driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    const res = await call(app, "GET", "/driver/config?zoneId=Z001", driver);
    expect(res.statusCode).toBe(200);
    expect(res.json().topRatedRow).toBeUndefined();
  });

  it("PUT rider_app_config: a topRatedRow that is not { on: boolean } is 400 invalid_document; the draft is not saved", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    for (const topRatedRow of [true, "off", [], null, { on: "no" }, { on: 0 }, { on: null }]) {
      const res = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: 1, zoneId: "Z001", document: riderDoc("Z001", { topRatedRow }) });
      expect(res.statusCode, JSON.stringify(topRatedRow)).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_request", reason: "invalid_document" });
    }
    const draft = await call(app, "GET", "/admin/config/rider_app_config?zoneId=Z001", admin);
    expect(draft.json().document.topRatedRow).toBeUndefined();
  });

  it("the admin turns it off for one zone: kept in the zone's rider document, published, served off; on again (both values, whatever the default)", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
    const draft = (await call(app, "GET", "/admin/config/rider_app_config?zoneId=Z001", admin)).json();
    const off = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: draft.version, zoneId: "Z001", document: riderDoc("Z001", { topRatedRow: { on: false } }) });
    expect(off.statusCode).toBe(200);
    expect(off.json().document.topRatedRow).toEqual({ on: false });
    const published = await call(app, "POST", "/admin/config/rider_app_config/publish", admin, { expectedVersion: off.json().version, zoneId: "Z001" });
    expect(published.statusCode).toBe(200);
    const stored = await database.db.selectFrom("config_live").select("document").where("doc", "=", "rider_app_config").where("zone_id", "=", "Z001").executeTakeFirstOrThrow();
    expect((stored.document as { topRatedRow: unknown }).topRatedRow).toEqual({ on: false });
    expect((await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json().topRatedRow).toEqual({ on: false });

    const draft2 = (await call(app, "GET", "/admin/config/rider_app_config?zoneId=Z001", admin)).json();
    const again = await call(app, "PUT", "/admin/config/rider_app_config", admin, { expectedVersion: draft2.version, zoneId: "Z001", document: riderDoc("Z001", { topRatedRow: { on: true } }) });
    expect(again.statusCode).toBe(200);
    await call(app, "POST", "/admin/config/rider_app_config/publish", admin, { expectedVersion: again.json().version, zoneId: "Z001" });
    expect((await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json().topRatedRow).toEqual({ on: true });
  });
});
