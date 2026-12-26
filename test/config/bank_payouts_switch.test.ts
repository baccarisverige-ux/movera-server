import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { base32Decode, setTotpKeys, totpCode, totpKeyFrom, totpStep } from "../../src/admin/totp.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

/**
 * Contract v0.18.271, v0.18.272 and v0.18.300 (contract.json#bankPayouts): only a Super admin changes a zone's
 * DriverAppConfig.bankPayouts.on (missing = off), on every path that writes the document: a draft save without a code
 * (nothing is live yet), the publish that makes it live with a reason and a fresh code, once. Never by a restore, by going
 * back to the Standard, by leaving the key out, or by copying another document. A refused call saves nothing.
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
/** The switch's audit rows of this test (the audit only grows). */
let rowsBefore = 0;
const allSwitchRows = async () => (await database.db.selectFrom("admin_audit").select("action").where("action", "=", "payout.bank_payouts_switch").execute()).length;
const switchRows = async () => (await allSwitchRows()) - rowsBefore;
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
  setTotpKeys([totpKeyFrom(randomBytes(32).toString("base64"))!]);
});
beforeEach(async () => {
  rowsBefore = await allSwitchRows();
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
  it.each([[undefined, true], [true, false]])("cannot publish a draft that changes the live value %s to %s", async (live, draft) => {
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

/** A Super admin with two-step sign-in; every code() is a new one (the clock goes on). */
async function enrolled() {
  const headers = owner;
  const start = await call(app, "POST", "/admin/auth/totp/enrol", headers, { password: "a long test password" });
  expect(start.statusCode, start.body).toBe(200);
  const secret = (start.json() as { secret: string }).secret;
  const now = () => totpCode(base32Decode(secret), totpStep(clock.now));
  const done = await call(app, "POST", "/admin/auth/totp/enrol/confirm", headers, { code: now() });
  expect(done.statusCode, done.body).toBe(200);
  const code = () => {
    clock.now = new Date(clock.now.getTime() + 31_000);
    return now();
  };
  return { headers, code, recoveryCode: (done.json() as { recoveryCodes: string[] }).recoveryCodes[0]! };
}
const NOTE = "card payments start";
const valueOf = (row: { document: unknown } | undefined) => (row?.document as Doc | undefined)?.["bankPayouts"];
const auditRow = () => database.db.selectFrom("admin_audit").select(["admin_id", "zone_id", "detail"]).where("action", "=", "payout.bank_payouts_switch").orderBy("audit_id", "desc").executeTakeFirstOrThrow();

describe("a Super admin", () => {
  it.each([[undefined, true], [true, false]])("saves the change %s to %s as a draft without a code: nothing is live and no switch row is written", async (live, next) => {
    await store({ live });
    const res = await put(owner, withSwitch(next));
    expect(res.statusCode, res.body).toBe(200);
    const now = await stored();
    expect(valueOf(now.draft)).toEqual({ on: next });
    expect(valueOf(now.live)).toEqual(live === undefined ? undefined : { on: live });
    expect(await switchRows()).toBe(0);
  });
  it("cannot publish it without two-step sign-in", async () => {
    await store({ live: undefined, draft: true });
    await refused(() => publish(owner, { note: NOTE, totpCode: "123456" }), 403, "totp_not_enrolled");
  });
  it.each([[undefined, true], [true, false]])("publishes the change %s to %s with a reason and a fresh code, once, with one audit row", async (live, draft) => {
    const me = await enrolled();
    await store({ live, draft });
    await refused(() => publish(me.headers, { totpCode: "123456" }), 400, "reason_required");
    await refused(() => publish(me.headers, { note: "ab", totpCode: "123456" }), 400, "reason_required");
    await refused(() => publish(me.headers, { note: "x".repeat(301), totpCode: "123456" }), 400, "reason_required");
    await refused(() => publish(me.headers, { note: NOTE }), 403, "invalid_totp_code");
    const code = me.code();
    await refused(() => publish(me.headers, { note: NOTE, totpCode: code === "000000" ? "000001" : "000000" }), 403, "invalid_totp_code");
    const done = await publish(me.headers, { note: NOTE, totpCode: code });
    expect(done.statusCode, done.body).toBe(200);
    expect(valueOf((await stored()).live)).toEqual({ on: draft });
    expect(await switchRows()).toBe(1);
    const row = await auditRow();
    expect(row.zone_id).toBe(ZONE);
    expect(row.admin_id).not.toBeNull();
    expect(row.detail).toEqual({ before: live ?? false, after: draft, reason: NOTE });
    // The same code again changes nothing.
    rowsBefore = await allSwitchRows();
    await store({ live, draft });
    await refused(() => publish(me.headers, { note: NOTE, totpCode: code }), 403, "invalid_totp_code");
  });
  it("may use a recovery code, once; five wrong codes lock it, also for a right one", async () => {
    const me = await enrolled();
    await store({ live: undefined, draft: true });
    expect((await publish(me.headers, { note: NOTE, recoveryCode: me.recoveryCode })).statusCode).toBe(200);
    rowsBefore = await allSwitchRows();
    await store({ live: undefined, draft: true });
    await refused(() => publish(me.headers, { note: NOTE, recoveryCode: me.recoveryCode }), 403, "invalid_totp_code");
    for (let i = 0; i < 4; i++) await refused(() => publish(me.headers, { note: NOTE }), 403, "invalid_totp_code");
    await refused(() => publish(me.headers, { note: NOTE, totpCode: me.code() }), 429, "sign_in_locked");
  });
  it("cannot change it by a restore, on or off; a version without the value keeps the live one", async () => {
    await store({ live: undefined, older: true });
    await refused(() => restore(owner), 409, "bank_payouts_publish_only");
    await store({ live: true, older: false });
    await refused(() => restore(owner), 409, "bank_payouts_publish_only");
  });
  it("cannot change it by going back to the Standard", async () => {
    await store({ live: true });
    await refused(() => toStandard(owner), 409, "bank_payouts_publish_only");
  });
});

describe("left out is kept, never off", () => {
  it("a save without the key keeps the stored value and names it", async () => {
    await store({ live: true });
    const res = await put(config, { ...base(), crashReports: { on: false } });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { keptKeys?: string[] }).keptKeys).toContain("bankPayouts");
    expect(valueOf((await stored()).draft)).toEqual({ on: true });
  });
  it("a draft without the key is published with the live value, by any admin and without a code", async () => {
    await store({ live: true, draft: undefined });
    const done = await publish(config);
    expect(done.statusCode, done.body).toBe(200);
    expect(valueOf((await stored()).live)).toEqual({ on: true });
    expect(await switchRows()).toBe(0);
  });
  it.each([[true, undefined], [undefined, undefined]])("a restore with %s live of a version without the key keeps the live value, also with a change waiting", async (live, older) => {
    await store({ live, draft: live !== true, older });
    const res = await restore(config);
    expect(res.statusCode, res.body).toBe(200);
    const now = await stored();
    expect(valueOf(now.live)).toEqual(live === undefined ? undefined : { on: true });
    expect(valueOf(now.draft)).toEqual(live === undefined ? undefined : { on: true });
    expect(await switchRows()).toBe(0);
  });
  it("removeKeys: no live value = the waiting change is undone; a live value = off is stored; another admin is refused", async () => {
    const remove = (who: Headers) => call(app, "PUT", PATH, who, { expectedVersion: 5, zoneId: ZONE, document: base(), removeKeys: ["bankPayouts"] });
    await store({ live: undefined, draft: true });
    await refused(() => remove(config), 403, "super_admin_only");
    expect((await remove(owner)).statusCode).toBe(200);
    expect("bankPayouts" in ((await stored()).draft!.document as Doc)).toBe(false);
    await store({ live: true });
    await refused(() => remove(config), 403, "super_admin_only");
    expect((await remove(owner)).statusCode).toBe(200);
    expect(valueOf((await stored()).draft)).toEqual({ on: false });
  });
  it("a value that is neither on nor off is refused", async () => {
    await store({ live: true });
    for (const wrong of [null, "on", { on: "yes" }, { on: null }, { on: true, more: 1 }]) await refused(() => put(owner, { ...base(), bankPayouts: wrong }), 400, "invalid_document");
  });
});

describe("a change that waits", () => {
  it("stops another admin's publish of other settings; their save goes through and keeps it waiting", async () => {
    await store({ live: undefined, draft: true });
    const saved = await put(config, { ...withSwitch(true), crashReports: { on: false } });
    expect(saved.statusCode, saved.body).toBe(200);
    await refused(() => publish(config, { expectedVersion: 6 }), 403, "super_admin_only");
  });
  it("is undone by a Super admin without a code", async () => {
    await store({ live: true, draft: false });
    await refused(() => put(config, withSwitch(true)), 403, "super_admin_only");
    expect((await put(owner, withSwitch(true))).statusCode).toBe(200);
    expect((await publish(config, { expectedVersion: 6 })).statusCode).toBe(200);
    expect(valueOf((await stored()).live)).toEqual({ on: true });
  });
});

describe("the country's Standard turns no zone on", () => {
  const onStandard = async () => {
    await store({ live: undefined });
    await database.db.deleteFrom("config_live").where("doc", "=", "driver_app_config").where("zone_id", "=", ZONE).execute();
    await database.db.deleteFrom("config_drafts").where("doc", "=", "driver_app_config").where("zone_id", "=", ZONE).execute();
    await database.db.updateTable("config_live").set({ document: JSON.stringify({ ...withSwitch(true), version: 1 }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", STANDARD).execute();
  };
  /** The Standard's own live and saved value. */
  const standard = async (live: boolean | undefined, draft: boolean | undefined = live) => {
    await store({ live: undefined });
    await database.db.updateTable("config_live").set({ document: JSON.stringify({ ...withSwitch(live), zoneId: STANDARD, version: 1 }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", STANDARD).execute();
    await database.db.insertInto("config_drafts").values({ doc: "driver_app_config", zone_id: STANDARD, version: 5, document: JSON.stringify({ ...withSwitch(draft), zoneId: STANDARD }), updated_at: clock.now, updated_by: null }).execute();
  };
  const read = async () => ({
    live: await database.db.selectFrom("config_live").select(["version", "document"]).where("doc", "=", "driver_app_config").where("zone_id", "=", STANDARD).executeTakeFirst(),
    draft: await database.db.selectFrom("config_drafts").select(["version", "document"]).where("doc", "=", "driver_app_config").where("zone_id", "=", STANDARD).executeTakeFirst(),
  });
  const save = (who: Headers, on: boolean | undefined, more: Doc = {}) => call(app, "PUT", PATH, who, { expectedVersion: 5, country: "SE", document: { ...withSwitch(on), zoneId: STANDARD }, ...more });
  const zoneOnly = async (run: () => ReturnType<typeof save>) => {
    const before = await read();
    await refused(run, 409, "bank_payouts_zone_only");
    expect(await read()).toEqual(before);
  };

  it("the owner, 25 Dec: the Standard itself is never saved with the value on, by anyone", async () => {
    await standard(undefined);
    await zoneOnly(() => save(config, true));
    await zoneOnly(() => save(owner, true));
  });
  it("a draft of the Standard that already holds it on is not published, also with a reason and a code", async () => {
    await standard(undefined, true);
    const me = await enrolled();
    await zoneOnly(() => call(app, "POST", `${PATH}/publish`, me.headers, { expectedVersion: 5, country: "SE", note: NOTE, totpCode: me.code() }));
  });
  it("an old version of the Standard with it on is not restored", async () => {
    await standard(undefined);
    await database.db.updateTable("config_live").set({ version: 3 }).where("doc", "=", "driver_app_config").where("zone_id", "=", STANDARD).execute();
    await database.db.insertInto("config_history").values({ doc: "driver_app_config", zone_id: STANDARD, version: 2, document: JSON.stringify({ ...withSwitch(true), zoneId: STANDARD, version: 2 }), published_at: clock.now, published_by: null }).execute();
    await zoneOnly(() => call(app, "POST", `${PATH}/restore`, owner, { expectedVersion: 3, country: "SE", version: 2 }));
  });
  it("other settings of the Standard are saved and published as before", async () => {
    await standard(undefined);
    const saved = await save(config, undefined);
    expect(saved.statusCode, saved.body).toBe(200);
    const done = await call(app, "POST", `${PATH}/publish`, config, { expectedVersion: 6, country: "SE" });
    expect(done.statusCode, done.body).toBe(200);
  });
  it("a value that is on there from an older server is turned off by a Super admin, with a reason and a code", async () => {
    await standard(true);
    const me = await enrolled();
    const saved = await save(me.headers, false);
    expect(saved.statusCode, saved.body).toBe(200);
    const done = await call(app, "POST", `${PATH}/publish`, me.headers, { expectedVersion: 6, country: "SE", note: NOTE, totpCode: me.code() });
    expect(done.statusCode, done.body).toBe(200);
    expect(((await read()).live!.document as Doc)["bankPayouts"]).toEqual({ on: false });
  });
  it("a zone's first own document starts without its value", async () => {
    await onStandard();
    const read = await call(app, "GET", `${PATH}?zoneId=${ZONE}`, config);
    expect(read.statusCode, read.body).toBe(200);
    expect("bankPayouts" in (read.json() as { document: Doc }).document).toBe(false);
  });
  it("a zone that takes the Standard's app document with its own prices has no value", async () => {
    await onStandard();
    const prices = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/pricing_document.json`, "utf8")) as Doc;
    const saved = await call(app, "PUT", "/admin/config/pricing", owner, { expectedVersion: 1, zoneId: ZONE, document: prices });
    expect(saved.statusCode, saved.body).toBe(200);
    const done = await call(app, "POST", "/admin/config/pricing/publish", owner, { expectedVersion: (saved.json() as { version: number }).version, zoneId: ZONE });
    expect(done.statusCode, done.body).toBe(200);
    const { live } = await stored();
    expect(live).toBeDefined();
    expect("bankPayouts" in (live!.document as Doc)).toBe(false);
  });
});
