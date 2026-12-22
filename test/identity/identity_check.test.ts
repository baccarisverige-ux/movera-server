import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { buildApp } from "../../src/app.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { readEnv } from "../../src/env.js";
import { standInProvider, type IdentityOutcome, type IdentityProvider } from "../../src/identity/provider.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { approveDriverDocuments } from "../support/seed.js";
import { call, newKey, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/** Job 33 package 2 (owner 2026-12-22): "Verify your identity" on the server, behind a switch per country, against a stand-in. */
let database: TestDatabase;
let app: FastifyInstance;
let sup: { headers: Record<string, string> };
let H: Record<string, string>;
let driverId = "";
let H2: Record<string, string>;
let driver2 = "";
const clock = { now: new Date("2026-12-22T09:00:00Z") };
const tick = (ms = 1000) => (clock.now = new Date(clock.now.getTime() + ms));

let answer: () => IdentityOutcome = () => ({ outcome: "failed" });
let asked = 0;
const provider = standInProvider(() => (asked++, answer()));
const PASS: IdentityOutcome = { outcome: "passed", profilePhoto: "match" };

async function swedish(phone: string) {
  const headers = (await signIn(app, phone, "driver")).headers;
  const row = await database.db.selectFrom("drivers").select("driver_id").where("phone", "=", phone).executeTakeFirstOrThrow();
  await database.db.updateTable("drivers").set({ country: "SE", zone_ids: ["Z001"], account_status: "on_hold", account_type: "driver" }).where("driver_id", "=", row.driver_id).execute();
  return { headers, id: row.driver_id };
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock, { identity: provider });
  sup = await adminSession(app, database.db, "super", { now: clock.now });
  ({ headers: H, id: driverId } = await swedish(TEST_PHONES[0]!));
  ({ headers: H2, id: driver2 } = await swedish(TEST_PHONES[1]!));
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
/** Another server copy on the same database, with another provider. */
const second = (identity: IdentityProvider | null, logger: false | { stream: Writable } = false) =>
  buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: WORLD_JWT_SECRET }), logger, db: database.db, clock: () => clock.now, identity });
beforeEach(async () => {
  tick();
  asked = 0;
  answer = () => PASS;
  await sql`DELETE FROM identity_sessions`.execute(database.db);
  await sql`DELETE FROM identity_check_settings`.execute(database.db);
  await database.db.deleteFrom("documents").execute();
  await database.db.deleteFrom("notifications").execute();
});

const turn = (enabled: boolean, country = "SE", who = sup.headers) => call(app, "PUT", `/admin/identity/settings/${country}`, who, { enabled });
const on = async () => expect((await turn(true)).statusCode).toBe(200);
const start = (h = H, key?: string) => call(app, "POST", "/driver/identity/sessions", h, {}, key);
const finish = (id: string, h = H, key?: string) => call(app, "POST", `/driver/identity/sessions/${id}/finish`, h, {}, key);
async function started(h = H): Promise<string> {
  const res = await start(h);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().sessionId;
}
async function run(outcome: IdentityOutcome, h = H) {
  answer = () => outcome;
  const id = await started(h);
  tick();
  const res = await finish(id, h);
  expect(res.statusCode, res.body).toBe(200);
  tick();
  return res.json();
}
const doc = (type = "info_session", id = driverId) => database.db.selectFrom("documents").selectAll().where("owner_id", "=", id).where("type", "=", type).executeTakeFirst();
const count = async (query: string) => Number((await database.pool.query(query)).rows[0].n);
const mark = (decision: "approved" | "rejected") => call(app, "POST", `/admin/drivers/${driverId}/documents/info_session/check`, sup.headers, { decision, note: "Seen on video" });
async function activate() {
  const version = (await call(app, "GET", `/admin/drivers/${driverId}`, sup.headers)).json().version;
  return call(app, "POST", `/admin/drivers/${driverId}/status`, sup.headers, { expectedVersion: version, accountStatus: "active", note: "ok" });
}

describe("the switch", () => {
  it("is off by default: every new call refuses and the provider is never asked", async () => {
    expect((await start()).json()).toMatchObject({ code: "forbidden", reason: "identity_check_off" });
    expect((await finish("idv_none")).json()).toMatchObject({ code: "forbidden", reason: "identity_check_off" });
    expect((await call(app, "GET", "/admin/identity/reviews", sup.headers)).json()).toMatchObject({ code: "forbidden", reason: "identity_check_off" });
    const list = (await call(app, "GET", "/admin/identity/settings", sup.headers)).json();
    expect(list.items).toContainEqual({ country: "SE", enabled: false, providerConnected: true, updatedAt: null, updatedBy: null });
    expect(asked).toBe(0);
    expect(await count("SELECT count(*) AS n FROM identity_sessions")).toBe(0);
  });

  it("off: today's admin mark works unchanged (approved, notice, audit by that admin)", async () => {
    const res = await mark("approved");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ type: "info_session", status: "approved", reviewNote: "Seen on video" });
    expect(await count("SELECT count(*) AS n FROM notifications WHERE kind = 'document_approved'")).toBe(1);
    const line = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "document.check").orderBy("audit_id", "desc").executeTakeFirstOrThrow();
    expect(line.admin_id).toMatch(/^adm_/);
  });

  it("is per country: Sweden on leaves France off", async () => {
    await on();
    await database.db.updateTable("drivers").set({ country: "FR" }).where("driver_id", "=", driver2).execute();
    try {
      expect((await start(H2)).json()).toMatchObject({ reason: "identity_check_off" });
      expect((await start(H)).statusCode).toBe(201);
    } finally {
      await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", driver2).execute();
    }
  });

  it("turned off between start and finish: finish refuses, also a repeated key", async () => {
    await on();
    const id = await started();
    const key = newKey();
    expect((await finish(id, H, key)).json().result).toBe("passed");
    await turn(false);
    expect((await finish(id, H, key)).json()).toMatchObject({ reason: "identity_check_off" });
  });

  it("only an admin who may publish settings and covers the country changes it; every change is audited", async () => {
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    expect((await turn(true, "SE", viewer.headers)).json()).toMatchObject({ reason: "missing_permission" });
    const elsewhere = await adminSession(app, database.db, "super", { now: clock.now, zoneIds: ["nowhere"] });
    expect((await turn(true, "SE", elsewhere.headers)).json()).toMatchObject({ reason: "zone_out_of_scope" });
    expect((await turn(true, "XX")).statusCode).toBe(404);
    expect((await turn(true)).json()).toMatchObject({ country: "SE", enabled: true });
    const line = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "identity.setting").orderBy("audit_id", "desc").executeTakeFirstOrThrow();
    expect(line).toMatchObject({ target_id: "SE", detail: { before: false, after: true } });
  });

  it("without a provider (production today) it cannot be turned on, and a stored 'on' still refuses", async () => {
    const bare = await second(null);
    try {
      expect((await call(bare, "PUT", "/admin/identity/settings/SE", sup.headers, { enabled: true })).json()).toMatchObject({ code: "conflict", reason: "identity_provider_missing" });
      await on();
      expect((await call(bare, "POST", "/driver/identity/sessions", H, {})).json()).toMatchObject({ reason: "identity_check_off" });
    } finally {
      await bare.close();
    }
  });
});

describe("the stand-in", () => {
  it("is never given to production: a server built as production has no provider, staging has it", async () => {
    const base = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: WORLD_JWT_SECRET });
    const connected = async (env: typeof base) => {
      const server = await buildApp({ env, logger: false, db: database.db, clock: () => clock.now });
      try {
        return (await call(server, "GET", "/admin/identity/settings", sup.headers)).json().items[0].providerConnected;
      } finally {
        await server.close();
      }
    };
    expect(await connected(base)).toBe(true);
    expect(await connected({ ...base, MOVERA_ENV: "production", DOCUMENT_FILES_KEY: Buffer.alloc(32, 1).toString("base64") })).toBe(false);
  });
});

describe("passed", () => {
  it("approves info_session once, as the system, with the usual notice", async () => {
    await on();
    const id = await started();
    const key = newKey();
    const first = await finish(id, H, key);
    expect(first.json()).toEqual({ sessionId: id, result: "passed", triesLeft: 3 });
    const approved = await doc();
    expect(approved).toMatchObject({ status: "approved", reviewed_by: "system", version: 1 });
    // The same key, and the same session with another key: the same answer, nothing done twice.
    expect((await finish(id, H, key)).json()).toEqual(first.json());
    expect((await finish(id)).json()).toEqual(first.json());
    expect(await doc()).toEqual(approved);
    expect(asked).toBe(1);
    expect(await count("SELECT count(*) AS n FROM notifications WHERE kind = 'document_approved'")).toBe(1);
    const audit = (await call(app, "GET", "/admin/audit?limit=50", sup.headers)).json().items.filter((a: { action: string; targetId: string }) => a.action === "document.check" && a.targetId === approved!.document_id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: "system", actorId: "system" });
  });

  it("five finishes at the same moment approve once", async () => {
    await on();
    const id = await started();
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => finish(id)));
    expect(all.map((r) => r.json().result)).toEqual(Array(5).fill("passed"));
    expect(await doc()).toMatchObject({ status: "approved", version: 1 });
    expect(await count("SELECT count(*) AS n FROM notifications WHERE kind = 'document_approved'")).toBe(1);
  });

  it("the driver can then be activated; a new check is refused", async () => {
    await on();
    await approveDriverDocuments(database.db, driverId, ["terms", "driving_license", "profile_photo", "taxi_driver_license"]);
    expect((await activate()).json()).toMatchObject({ code: "documents_not_approved", details: ["driver:info_session"] });
    await run(PASS);
    expect((await activate()).json()).toMatchObject({ accountStatus: "active" });
    await database.db.updateTable("drivers").set({ account_status: "on_hold" }).where("driver_id", "=", driverId).execute();
    expect((await start()).json()).toMatchObject({ code: "conflict", reason: "identity_already_approved" });
  });

  it("another driver's session is not found", async () => {
    await on();
    const id = await started();
    expect((await finish(id, H2)).json()).toMatchObject({ code: "not_found", reason: "identity_session_not_found" });
    expect(await doc()).toBeUndefined();
  });
});

describe("failed", () => {
  const FAIL: IdentityOutcome = { outcome: "failed" };
  it("three times goes to support; the driver is not activated and cannot try again", async () => {
    await on();
    await approveDriverDocuments(database.db, driverId, ["terms", "driving_license", "profile_photo", "taxi_driver_license"]);
    const spare = await started();
    expect(await run(FAIL)).toMatchObject({ result: "retry", triesLeft: 2 });
    expect(await run(FAIL)).toMatchObject({ result: "retry", triesLeft: 1 });
    expect(await run(FAIL)).toMatchObject({ result: "sent_to_support", triesLeft: 0 });
    expect((await doc())?.status).not.toBe("approved");
    expect((await activate()).json()).toMatchObject({ code: "documents_not_approved", details: ["driver:info_session"] });
    expect((await start()).json()).toMatchObject({ code: "conflict", reason: "identity_sent_to_support" });
    // A session opened before the third failure is no way around support.
    answer = () => PASS;
    expect((await finish(spare)).json()).toMatchObject({ code: "conflict", reason: "identity_sent_to_support" });
    expect((await doc())?.status).not.toBe("approved");
  });

  it("three failures at the same moment count as three", async () => {
    await on();
    answer = () => FAIL;
    const ids = [await started(), await started(), await started()];
    const results = (await Promise.all(ids.map((id) => finish(id)))).map((r) => r.json().result).sort();
    expect(results).toEqual(["retry", "retry", "sent_to_support"]);
  });

  it("support sees him in the list, only in its own zones, and today's mark takes him off it", async () => {
    await on();
    for (let i = 0; i < 3; i++) await run(FAIL);
    const reviews = async (h = sup.headers) => (await call(app, "GET", "/admin/identity/reviews", h)).json().items;
    expect(await reviews()).toEqual([{ sessionId: expect.stringMatching(/^idv_/), driverId, country: "SE", sentAt: expect.any(String) }]);
    const elsewhere = await adminSession(app, database.db, "super", { now: clock.now, zoneIds: ["nowhere"] });
    expect(await reviews(elsewhere.headers)).toEqual([]);
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    expect((await call(app, "GET", "/admin/identity/reviews", viewer.headers)).json()).toMatchObject({ reason: "missing_permission" });
    expect((await mark("approved")).statusCode).toBe(200);
    expect(await reviews()).toEqual([]);
  });

  it("support answers 'not approved' with a reason: he may try three times again, old sessions stay closed", async () => {
    await on();
    const old = await started();
    for (let i = 0; i < 3; i++) await run(FAIL);
    expect((await mark("rejected")).statusCode).toBe(200);
    tick();
    answer = () => PASS;
    expect((await finish(old)).json()).toMatchObject({ code: "conflict", reason: "identity_session_closed" });
    expect(await run(FAIL)).toMatchObject({ result: "retry", triesLeft: 2 });
    expect(await run(PASS)).toMatchObject({ result: "passed" });
    expect(await doc()).toMatchObject({ status: "approved", reviewed_by: "system" });
  });

  it("a late failure never undoes an approval", async () => {
    await on();
    const id = await started();
    tick();
    await mark("approved");
    answer = () => FAIL;
    expect((await finish(id)).json()).toMatchObject({ code: "conflict", reason: "identity_session_closed" });
    expect(await doc()).toMatchObject({ status: "approved" });
  });
});

describe("no answer", () => {
  it("is 503, may be repeated with the same key, and is not a failure", async () => {
    await on();
    const id = await started();
    const key = newKey();
    for (let i = 0; i < 4; i++) {
      answer = () => ({ outcome: "no_answer" });
      const res = await finish(id, H, key);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: "unavailable", retryable: true, reason: "identity_no_answer" });
    }
    answer = () => PASS;
    expect((await finish(id, H, key)).json()).toMatchObject({ result: "passed", triesLeft: 3 });
  });

  it("the provider cannot open a session: 503 and nothing stored", async () => {
    await on();
    const down: IdentityProvider = { name: "down", createSession: () => Promise.reject(new Error("down")), readResult: () => Promise.reject(new Error("down")) };
    const other = await second(down);
    try {
      expect((await call(other, "POST", "/driver/identity/sessions", H, {})).json()).toMatchObject({ code: "unavailable", reason: "identity_no_answer" });
      expect(await count("SELECT count(*) AS n FROM identity_sessions")).toBe(0);
    } finally {
      await other.close();
    }
  });
});

describe("start", () => {
  it("the same key gives the same session", async () => {
    await on();
    const key = newKey();
    const a = await start(H, key);
    expect((await start(H, key)).json()).toEqual(a.json());
    expect(a.json()).toEqual({ sessionId: expect.stringMatching(/^idv_/), provider: "stand_in", providerSessionId: expect.any(String), triesLeft: 3 });
    expect(await count("SELECT count(*) AS n FROM identity_sessions")).toBe(1);
  });

  it("at most ten in 24 hours", async () => {
    await on();
    for (let i = 0; i < 10; i++) await started();
    expect((await start()).json()).toMatchObject({ code: "rate_limited", reason: "identity_too_many_checks" });
    tick(24 * 3_600_000 + 1);
    ({ headers: H } = await signIn(app, TEST_PHONES[0]!, "driver"));
    sup = await adminSession(app, database.db, "super", { now: clock.now });
    ({ headers: H2 } = await signIn(app, TEST_PHONES[1]!, "driver"));
    expect((await start()).statusCode).toBe(201);
  });
});

describe("the profile photo does not match", () => {
  const MISMATCH: IdentityOutcome = { outcome: "passed", profilePhoto: "mismatch" };
  it("the photo goes back to review; the session is still approved", async () => {
    await on();
    await approveDriverDocuments(database.db, driverId, ["terms", "driving_license", "profile_photo", "taxi_driver_license"]);
    expect(await run(MISMATCH)).toMatchObject({ result: "passed", profilePhoto: "in_review", triesLeft: 3 });
    expect(await doc()).toMatchObject({ status: "approved" });
    expect(await doc("profile_photo")).toMatchObject({ status: "in_review", reviewed_by: null, reviewed_at: null, version: 2 });
    expect((await activate()).json()).toMatchObject({ code: "documents_not_approved", details: ["driver:profile_photo"] });
    const line = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "identity.photo_to_review").executeTakeFirstOrThrow();
    expect(line.admin_id).toBeNull();
  });

  it("a rejected photo stays rejected; no photo at all is fine", async () => {
    await on();
    await approveDriverDocuments(database.db, driverId, ["profile_photo"]);
    await database.db.updateTable("documents").set({ status: "rejected" }).where("type", "=", "profile_photo").execute();
    expect((await run(MISMATCH)).profilePhoto).toBeUndefined();
    expect(await doc("profile_photo")).toMatchObject({ status: "rejected", version: 1 });
    expect((await run(MISMATCH, H2)).result).toBe("passed");
  });
});

describe("privacy", () => {
  it("no picture is stored, no table has a place for a picture or a score", async () => {
    await on();
    const before = await count("SELECT count(*) AS n FROM document_files");
    await run(PASS);
    expect(await count("SELECT count(*) AS n FROM document_files")).toBe(before);
    expect(await doc()).toMatchObject({ file_name: null, media_type: null, file_size: null });
    const cols = (await database.pool.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_name LIKE 'identity_%'")).rows;
    expect(cols.map((c) => c.column_name)).not.toEqual([]);
    expect(cols.filter((c) => c.data_type === "bytea" || /json/.test(c.data_type) || /score|confidence|picture|image|file/.test(c.column_name))).toEqual([]);
  });

  it("a provider error with a score, a name and a picture in it reaches neither the log nor the driver", async () => {
    await on();
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
    const leaky: IdentityProvider = {
      name: "stand_in",
      createSession: async () => ({ providerSessionId: "leaky-provider-session" }),
      readResult: () => Promise.reject(new Error("confidence 43.27 for anna@example.com /9j/4AAQSkZJRg")),
    };
    const other = await second(leaky, { stream });
    try {
      const id = (await call(other, "POST", "/driver/identity/sessions", H, {})).json().sessionId;
      const res = await call(other, "POST", `/driver/identity/sessions/${id}/finish`, H, {});
      expect(res.json()).toMatchObject({ reason: "identity_no_answer" });
      const seen = lines.join("") + res.body;
      expect(lines.join("")).toContain("identity: the provider gave no answer");
      expect(seen).not.toMatch(/43\.27|anna|4AAQ|leaky-provider-session|confidence/);
      expect(lines.join("")).not.toContain(driverId);
    } finally {
      await other.close();
    }
  });

  it("erasing a deleted driver's account removes his checks", async () => {
    await on();
    await run(PASS, H2);
    const erase = JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } });
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: erase, published_at: clock.now, published_by: null }).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet({ document: erase })).execute();
    await database.db.updateTable("drivers").set({ deletion_requested_at: new Date(clock.now.getTime() - 31 * 86_400_000) }).where("driver_id", "=", driver2).execute();
    expect((await eraseDueAccounts(database.db, clock.now)).erased).toBe(1);
    expect(await count("SELECT count(*) AS n FROM identity_sessions")).toBe(0);
  });
});
