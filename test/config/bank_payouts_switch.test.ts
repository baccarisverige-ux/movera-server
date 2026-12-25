import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

/**
 * Contract v0.18.271 and v0.18.272 (contract.json#bankPayouts.whoMayChange): DriverAppConfig.bankPayouts.on of a zone is
 * compared with the live value (missing = off) on all four paths that write the document. Only a Super admin changes it,
 * and never by a restore or by going back to the Standard. A refused call saves nothing.
 */
let database: TestDatabase;
let app: FastifyInstance;
type Headers = Record<string, string>;
type Doc = Record<string, unknown>;
let owner: Headers;
let config: Headers;
const clock = { now: new Date("2026-12-24T12:00:00Z") };
const ZONE = "Z001";
const PATH = "/admin/config/driver_app_config";
const STANDARD = "standard-SE";
const base = (): Doc => ({ ...(JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/driver_app_config.json`, "utf8")) as Doc), zoneId: ZONE });
const withSwitch = (on: boolean | undefined): Doc => (on === undefined ? base() : { ...base(), bankPayouts: { on } });

/** The zone (and the country's Standard) as stored: live version 3, draft version 5, history with an older version 1. */
async function store(input: { live: boolean | undefined; draft?: boolean | undefined; older?: boolean | undefined }) {
  const db = database.db;
  for (const table of ["config_live", "config_drafts", "config_history"] as const) await db.deleteFrom(table).where("doc", "=", "driver_app_config").where("zone_id", "in", [ZONE, STANDARD]).execute();
  const row = (zone_id: string, version: number, on: boolean | undefined) => ({ doc: "driver_app_config" as const, zone_id, version, document: JSON.stringify({ ...withSwitch(on), version }), published_at: clock.now, published_by: null });
  await db.insertInto("config_live").values([row(ZONE, 3, input.live), row(STANDARD, 1, undefined)]).execute();
  await db.insertInto("config_history").values([row(ZONE, 1, input.older), row(ZONE, 3, input.live)]).execute();
  await db.insertInto("config_drafts").values({ doc: "driver_app_config", zone_id: ZONE, version: 5, document: JSON.stringify(withSwitch("draft" in input ? input.draft : input.live)), updated_at: clock.now, updated_by: null }).execute();
}
async function stored() {
  const live = await database.db.selectFrom("config_live").select(["version", "document"]).where("doc", "=", "driver_app_config").where("zone_id", "=", ZONE).executeTakeFirst();
  const draft = await database.db.selectFrom("config_drafts").select(["version", "document"]).where("doc", "=", "driver_app_config").where("zone_id", "=", ZONE).executeTakeFirst();
  return { live, draft };
}
const switchRows = async () => (await database.db.selectFrom("admin_audit").select("action").where("action", "=", "payout.bank_payouts_switch").execute()).length;
/** The call is refused with this answer, and the live document, the draft and the audit are as before. */
async function refused(run: () => Promise<{ statusCode: number; body: string; json: () => unknown }>, status: number, reason: string) {
  const before = await stored();
  const res = await run();
  expect({ status: res.statusCode, reason: (res.json() as { reason?: string }).reason }, res.body).toEqual({ status, reason });
  expect(await stored()).toEqual(before);
  expect(await switchRows()).toBe(0);
}
const put = (who: Headers, document: Doc) => call(app, "PUT", PATH, who, { expectedVersion: 5, zoneId: ZONE, document });
const publish = (who: Headers, more: Doc = {}) => call(app, "POST", `${PATH}/publish`, who, { expectedVersion: 5, zoneId: ZONE, ...more });
const restore = (who: Headers) => call(app, "POST", `${PATH}/restore`, who, { expectedVersion: 3, zoneId: ZONE, version: 1 });
const toStandard = (who: Headers) => call(app, "POST", `${PATH}/use-standard`, who, { expectedVersion: 5, zoneId: ZONE });

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
beforeEach(async () => {
  owner = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  config = (await adminSession(app, database.db, "config", { now: clock.now })).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("an admin who is not a Super admin", () => {
  it.each([[undefined, true], [false, true], [true, false]])("cannot save a draft that changes the live value %s to %s", async (live, next) => {
    await store({ live });
    await refused(() => put(config, withSwitch(next)), 403, "super_admin_only");
  });
  it.each([[undefined, true], [true, false], [true, undefined]])("cannot publish a draft that changes the live value %s to %s", async (live, draft) => {
    await store({ live, draft });
    await refused(() => publish(config, { note: "another change" }), 403, "super_admin_only");
  });
  it("cannot restore a version with another value", async () => {
    await store({ live: undefined, older: true });
    await refused(() => restore(config), 403, "super_admin_only");
  });
  it("cannot take a zone that is on back to the Standard", async () => {
    await store({ live: true });
    await refused(() => toStandard(config), 403, "super_admin_only");
  });
  it("publishes another setting, and the switch stays as it is stored", async () => {
    await store({ live: true });
    const saved = await put(config, { ...withSwitch(true), crashReports: { on: false } });
    expect(saved.statusCode, saved.body).toBe(200);
    const done = await publish(config, { expectedVersion: (saved.json() as { version: number }).version });
    expect(done.statusCode, done.body).toBe(200);
    expect((((await stored()).live!.document as Doc)["bankPayouts"])).toEqual({ on: true });
    expect(await switchRows()).toBe(0);
  });
});

describe("a Super admin", () => {
  it("cannot change it without two-step sign-in", async () => {
    await store({ live: undefined });
    await refused(() => put(owner, withSwitch(true)), 403, "totp_not_enrolled");
    await store({ live: undefined, draft: true });
    await refused(() => publish(owner, { note: "card payments start" }), 403, "totp_not_enrolled");
  });
  it("cannot change it by a restore, on or off", async () => {
    await store({ live: undefined, older: true });
    await refused(() => restore(owner), 409, "bank_payouts_publish_only");
    await store({ live: true, older: undefined });
    await refused(() => restore(owner), 409, "bank_payouts_publish_only");
  });
  it("cannot change it by going back to the Standard", async () => {
    await store({ live: true });
    await refused(() => toStandard(owner), 409, "bank_payouts_publish_only");
  });
});
