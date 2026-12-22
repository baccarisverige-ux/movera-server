import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

/**
 * Turned around by plan job 21 (was long_ride_not_built.test.ts: measure and on were refused while the server had no code
 * for Long ride). The code is here now: a zone's measure and on are saved and published; the other settings as before.
 */
let database: TestDatabase | undefined;
let app: FastifyInstance;
let admin: Record<string, string>;
const clock = { now: new Date("2026-12-22T09:00:00Z") };
const { longRide: _none, ...driverDoc } = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/driver_app_config.json`, "utf8")) as Record<string, unknown>;
type Doc = Record<string, unknown>;

const draft = async () => (await call(app, "GET", "/admin/config/driver_app_config?zoneId=Z001", admin)).json() as { version: number; document: Doc };
const put = async (document: Doc, more: Doc = {}) => call(app, "PUT", "/admin/config/driver_app_config", admin, { expectedVersion: (await draft()).version, zoneId: "Z001", document, ...more });
const publish = async () => call(app, "POST", "/admin/config/driver_app_config/publish", admin, { expectedVersion: (await draft()).version, zoneId: "Z001" });
const live = async () => (await database!.db.selectFrom("config_live").select(["version", "document"]).where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").executeTakeFirstOrThrow()) as { version: number; document: Doc };
/** What a zone could hold from before this rule: written straight into the tables. */
async function holds(longRide: Doc) {
  const document = JSON.stringify({ ...driverDoc, longRide });
  await database!.db.updateTable("config_live").set({ document }).where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
  await database!.db.deleteFrom("config_drafts").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
}

beforeEach(async () => {
  if (database !== undefined) await app.close().then(() => database!.drop());
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  await database.db.insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(driverDoc), published_at: clock.now, published_by: null }).execute();
  await database.db.insertInto("invoice_settings").values({ country: "SE", vat_rate_pct: 6, line_rules: JSON.stringify({ delay: { rule: "country_rate" } }), version: 1 } as never).execute(); // mode on needs the VAT rule
});
afterAll(async () => {
  await app.close();
  await database?.drop();
});

describe("Long ride is built on this server", () => {
  it.each(["measure", "on"])("mode %s is saved and published", async (mode) => {
    const longRide = { mode, extraMinutes: 35 };
    const res = await put({ ...driverDoc, longRide });
    expect(res.statusCode, res.body).toBe(200);
    expect((await publish()).statusCode).toBe(200);
    expect((await live()).document["longRide"]).toEqual(longRide);
  });

  it("a waiting draft that holds it is published", async () => {
    expect((await put(driverDoc)).statusCode).toBe(200);
    await database!.db.updateTable("config_drafts").set({ document: JSON.stringify({ ...driverDoc, longRide: { mode: "measure" } }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
    expect((await publish()).statusCode).toBe(200);
    expect((await live()).document["longRide"]).toEqual({ mode: "measure" });
  });

  it.each([["absent", {}], ["off", { longRide: { mode: "off", extraMinutes: 40 } }], ["without a mode (reads as off)", { longRide: { extraKm: 12 } }]])("long ride %s: the other settings save and publish as before", async (_name, part) => {
    const document = { ...driverDoc, realtime: { oneStream: false }, crashReports: { on: false }, ...part };
    const saved = await put(document);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().document).toMatchObject({ realtime: { oneStream: false }, crashReports: { on: false }, ...part });
    const out = await publish();
    expect(out.statusCode, out.body).toBe(200);
    expect((await live()).document).toMatchObject({ realtime: { oneStream: false }, crashReports: { on: false }, ...part });
  });

  it("a zone that holds a long ride part from before saves and publishes with off", async () => {
    await holds({ mode: "measure", extraMinutes: 35 });
    const saved = await put({ ...driverDoc, longRide: { mode: "off", extraMinutes: 35 } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await publish()).statusCode).toBe(200);
    expect((await live()).document["longRide"]).toEqual({ mode: "off", extraMinutes: 35 });
  });

  it("a save that leaves the part out keeps it (kept key); it goes only when asked", async () => {
    await holds({ mode: "measure" });
    const kept = await put(driverDoc);
    expect(kept.statusCode, kept.body).toBe(200);
    expect(kept.json().document.longRide).toEqual({ mode: "measure" });
    const gone = await put(driverDoc, { removeKeys: ["longRide"] });
    expect(gone.statusCode, gone.body).toBe(200);
    expect(gone.json().document.longRide).toBeUndefined();
  });
});
