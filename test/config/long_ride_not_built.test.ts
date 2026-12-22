import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

/**
 * JOB 21 TAKES THIS FILE OUT, with src/config/longRideNotBuilt.ts: this server carries the contract with Long ride
 * (0.18.236) but not its code, so a driver_app_config with longRide.mode measure or on is refused, not stored for nothing.
 */
let database: TestDatabase | undefined;
let app: FastifyInstance;
let admin: Record<string, string>;
const clock = { now: new Date("2026-12-22T09:00:00Z") };
const { longRide: _none, ...driverDoc } = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/driver_app_config.json`, "utf8")) as Record<string, unknown>;
const SENTENCE = "Long ride is not on this server yet";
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
});
afterAll(async () => {
  await app.close();
  await database?.drop();
});

describe("Long ride is not built on this server", () => {
  it.each(["measure", "on"])("mode %s is refused in one plain sentence, and nothing is stored", async (mode) => {
    const before = await draft();
    const res = await put({ ...driverDoc, longRide: { mode, extraMinutes: 35 } });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ code: "invalid_request", reason: "invalid_document", message: expect.stringContaining(SENTENCE) });
    expect(await draft()).toEqual(before);
  });

  it("a draft that already holds it is not published", async () => {
    expect((await put(driverDoc)).statusCode).toBe(200);
    await database!.db.updateTable("config_drafts").set({ document: JSON.stringify({ ...driverDoc, longRide: { mode: "measure" } }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
    const res = await publish();
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().message).toContain(SENTENCE);
    expect((await live()).version).toBe(1);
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

  it("a save that leaves the part out while the zone holds measure is refused too: the kept key would publish it again", async () => {
    await holds({ mode: "measure" });
    const res = await put(driverDoc);
    expect([res.statusCode, res.json().message]).toEqual([400, expect.stringContaining(SENTENCE)]);
    expect((await put(driverDoc, { removeKeys: ["longRide"] })).statusCode).toBe(200);
  });
});
