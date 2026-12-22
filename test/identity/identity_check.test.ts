import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { buildApp } from "../../src/app.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { readEnv } from "../../src/env.js";
import { standInProvider, type IdentityProvider, type Judgement, type Submission } from "../../src/identity/provider.js";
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

/** What the stand-in is told to say on top of its normal answer (all well, turns as the frames are labelled). */
let says: Partial<Extract<Judgement, { answered: true }>> | "no_answer" = {};
let judged: Submission[] = [];
const plain = standInProvider();
const provider: IdentityProvider = {
  ...plain,
  judge: async (submission) => {
    judged.push(submission);
    if (says === "no_answer") return { answered: false };
    return { ...(await plain.judge(submission)), ...says } as Judgement;
  },
};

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
  judged = [];
  says = {};
  await sql`DELETE FROM identity_sessions`.execute(database.db);
  await sql`DELETE FROM identity_check_settings`.execute(database.db);
  await database.db.deleteFrom("documents").execute();
  await database.db.deleteFrom("notifications").execute();
});

const turn = (enabled: boolean, country = "SE", who = sup.headers) => call(app, "PUT", `/admin/identity/settings/${country}`, who, { enabled });
const on = async () => expect((await turn(true)).statusCode).toBe(200);
const start = (h = H, key?: string) => call(app, "POST", "/driver/identity/sessions", h, {}, key);
const jpeg = (size = 60, fill = 7) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, fill)]);
type Part = { step: string; bytes: Buffer };
type Sent = { frames?: Part[]; attestation?: string | null };
type Challenge = { sessionId: string; steps: string[]; expiresAt: string };
const challenges = new Map<string, Challenge>();
/** The frames of a good scan: a look ahead, then each turn in the order asked. */
const good = (id: string): Part[] => ["front", ...(challenges.get(id)?.steps ?? ["right", "left", "up", "down"])].map((step) => ({ step, bytes: jpeg() }));
function finish(id: string, h = H, key: string = newKey(), sent: Sent = {}, server = app) {
  const boundary = "----movera-identity";
  const parts = (sent.frames ?? good(id)).map((f) => Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.step}"; filename="f.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), f.bytes, Buffer.from("\r\n")]));
  const token = sent.attestation === undefined ? "stand-in-token" : sent.attestation;
  if (token !== null) parts.unshift(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="attestation"\r\n\r\n${token}\r\n`));
  return server.inject({ method: "POST", url: `/api/v1/driver/identity/sessions/${id}/finish`, headers: { ...h, "content-type": `multipart/form-data; boundary=${boundary}`, "idempotency-key": key }, payload: Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]) });
}
async function started(h = H): Promise<string> {
  const res = await start(h);
  expect(res.statusCode, res.body).toBe(201);
  challenges.set(res.json().sessionId, res.json());
  return res.json().sessionId;
}
async function run(say: typeof says, h = H, sent: Sent = {}) {
  says = say;
  const id = await started(h);
  tick();
  const res = await finish(id, h, newKey(), sent);
  expect(res.statusCode, res.body).toBe(200);
  tick();
  return res.json();
}
const PASS: typeof says = {};
const FAIL: typeof says = { live: false };
const reviews = async (h = sup.headers) => (await call(app, "GET", "/admin/identity/reviews", h)).json().items;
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
    expect(judged).toHaveLength(0);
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
    expect((await finish(id, H, key)).json().result).toBe("ready");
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

describe("ready: the scan is ready, a person approves", () => {
  it("does not approve info_session; staff see it as ready and approve it with today's mark", async () => {
    await on();
    await approveDriverDocuments(database.db, driverId, ["terms", "driving_license", "profile_photo", "taxi_driver_license"]);
    expect(await run(PASS)).toEqual({ sessionId: expect.stringMatching(/^idv_/), result: "ready", triesLeft: 3 });
    expect(await doc()).toBeUndefined();
    expect(await count("SELECT count(*) AS n FROM notifications")).toBe(0);
    expect((await activate()).json()).toMatchObject({ code: "documents_not_approved", details: ["driver:info_session"] });
    expect(await reviews()).toEqual([{ sessionId: expect.stringMatching(/^idv_/), driverId, country: "SE", reason: "scan_ready", at: expect.any(String) }]);
    expect((await start()).json()).toMatchObject({ code: "conflict", reason: "identity_waiting_for_review" });
    expect((await mark("approved")).statusCode).toBe(200);
    expect((await doc())!.reviewed_by).toMatch(/^adm_/);
    expect(await reviews()).toEqual([]);
    expect((await activate()).json()).toMatchObject({ accountStatus: "active" });
    await database.db.updateTable("drivers").set({ account_status: "on_hold" }).where("driver_id", "=", driverId).execute();
    expect((await start()).json()).toMatchObject({ code: "conflict", reason: "identity_already_approved" });
  });

  it("another driver's session is not found", async () => {
    await on();
    const id = await started();
    expect((await finish(id, H2)).json()).toMatchObject({ code: "not_found", reason: "identity_session_not_found" });
    expect(judged).toHaveLength(0);
  });
});

describe("the challenge", () => {
  it("asks the four turns in an order the server picks, for 60 seconds", async () => {
    await on();
    const orders = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const c = challenges.get(await started())!;
      expect([...c.steps].sort()).toEqual(["down", "left", "right", "up"]);
      expect(new Date(c.expiresAt).getTime() - clock.now.getTime()).toBe(60_000);
      orders.add(c.steps.join());
    }
    expect(orders.size).toBeGreaterThan(1);
  });

  it("the judge gets the order that was asked, the frames and the token", async () => {
    await on();
    const id = await started();
    await finish(id);
    expect(judged).toHaveLength(1);
    expect(judged[0]).toMatchObject({ steps: challenges.get(id)!.steps, attestation: "stand-in-token" });
    expect(judged[0]!.frames.map((f) => f.step)).toEqual(["front", ...challenges.get(id)!.steps]);
  });

  it("the turns in the wrong order, or one missing: a failed try", async () => {
    await on();
    const id = await started();
    const frames = good(id);
    expect((await finish(id, H, newKey(), { frames: [frames[0]!, frames[2]!, frames[1]!, frames[3]!, frames[4]!] })).json()).toMatchObject({ result: "retry", triesLeft: 2 });
    const second = await started();
    const f = good(second);
    expect((await finish(second, H, newKey(), { frames: [f[0]!, f[0]!, f[1]!, f[2]!, f[3]!] })).json()).toMatchObject({ result: "retry", triesLeft: 1 });
    // The judge's eyes decide, not the labels of the phone.
    expect(await run({ turns: [] })).toMatchObject({ result: "sent_to_support" });
  });

  it("expired: refused, not judged, not a failed try", async () => {
    await on();
    const id = await started();
    tick(60_001);
    expect((await finish(id)).json()).toMatchObject({ code: "conflict", reason: "identity_session_expired" });
    expect(judged).toHaveLength(0);
    expect(challenges.get(await started())).toMatchObject({ triesLeft: 3 });
  });

  it("works once: the same key gives the same answer, another key is refused", async () => {
    await on();
    const id = await started();
    const key = newKey();
    const first = await finish(id, H, key);
    expect(first.json().result).toBe("ready");
    expect((await finish(id, H, key)).json()).toEqual(first.json());
    expect((await finish(id)).json()).toMatchObject({ code: "conflict", reason: "identity_session_used" });
    // The same key with other pictures is another request.
    expect((await finish(id, H, key, { frames: good(id).map((f) => ({ ...f, bytes: jpeg(60, 8) })) })).json()).toMatchObject({ code: "conflict", reason: "idempotency_key_reused" });
    expect(judged).toHaveLength(1);
  });

  it("five finishes at the same moment: one answer counts", async () => {
    await on();
    says = FAIL;
    const id = await started();
    const all = (await Promise.all([1, 2, 3, 4, 5].map(() => finish(id)))).map((r) => r.json());
    expect(all.filter((r) => r.result === "retry")).toHaveLength(1);
    expect(all.filter((r) => r.reason === "identity_session_used")).toHaveLength(4);
    expect(challenges.get(await started())).toMatchObject({ triesLeft: 2 });
  });

  it("two uploads at once: the judge is asked once, also with a slow judge and with the same key", async () => {
    await on();
    let release = () => {};
    const gate = new Promise<void>((done) => (release = done));
    let asked = 0;
    const other = await second({ ...plain, judge: async (submission) => (asked++, await gate, plain.judge(submission)) });
    try {
      const id = await started();
      const key = newKey();
      const first = finish(id, H, key, {}, other);
      await expect.poll(() => asked).toBe(1);
      const late = [finish(id, H, newKey(), {}, other), finish(id, H, key, {}, other)];
      // Without the claim the late ones reach the judge and wait there with the first.
      const early = await Promise.race([Promise.all(late), new Promise((done) => setTimeout(() => done("still at the judge"), 1500))]);
      release();
      expect((await first).json().result).toBe("ready");
      await Promise.all(late);
      expect(early).not.toBe("still at the judge");
      for (const res of await Promise.all(late)) expect(res.json()).toMatchObject({ code: "conflict", reason: "identity_session_used" });
      expect(asked).toBe(1);
      // Once decided, the first key hears its answer again.
      expect((await finish(id, H, key, {}, other)).json().result).toBe("ready");
      expect(asked).toBe(1);
    } finally {
      release();
      await other.close();
    }
  });

  it("4 to 6 small JPEG frames, else 400 and nothing counted", async () => {
    await on();
    const id = await started();
    const f = good(id);
    const bad: Part[][] = [f.slice(0, 3), [...f, f[0]!, f[0]!], [...f.slice(0, 4), { step: f[4]!.step, bytes: Buffer.from("%PDF-1.7 not a picture") }], [...f.slice(0, 4), { step: f[4]!.step, bytes: jpeg(200 * 1024) }], [...f.slice(0, 4), { step: "smile", bytes: jpeg() }]];
    for (const frames of bad) {
      const res = await finish(id, H, newKey(), { frames });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ reason: "identity_frames_invalid" });
    }
    expect((await call(app, "POST", `/driver/identity/sessions/${id}/finish`, H, {})).statusCode).toBe(400);
    expect(judged).toHaveLength(0);
    expect((await finish(id, H, newKey(), { frames: [...f, { step: "front", bytes: jpeg() }] })).json()).toMatchObject({ result: "ready", triesLeft: 3 });
  });
});

describe("not good enough", () => {
  it("not live, two different faces, or not the face on the ID: each is a failed try", async () => {
    await on();
    expect(await run({ live: false })).toMatchObject({ result: "retry", triesLeft: 2 });
    expect(await run({ sameFace: false })).toMatchObject({ result: "retry", triesLeft: 1 });
    expect(await run({ idPhoto: "mismatch" })).toMatchObject({ result: "sent_to_support", triesLeft: 0 });
  });

  it("no attestation, or one that is not good: straight to support at the first try", async () => {
    await on();
    for (const token of [null, ""]) {
      expect(await run(PASS, H, { attestation: token })).toMatchObject({ result: "sent_to_support", triesLeft: 0 });
      expect(judged).toHaveLength(0);
      expect(await reviews()).toEqual([expect.objectContaining({ driverId, reason: "no_attestation" })]);
      await mark("rejected");
      tick();
    }
    expect(await run({ attested: false })).toMatchObject({ result: "sent_to_support", triesLeft: 0 });
  });

  it("three times goes to support; nothing is refused for good, the driver is not activated and cannot try again", async () => {
    await on();
    await approveDriverDocuments(database.db, driverId, ["terms", "driving_license", "profile_photo", "taxi_driver_license"]);
    const spare = await started();
    expect(await run(FAIL)).toMatchObject({ result: "retry", triesLeft: 2 });
    expect(await run(FAIL)).toMatchObject({ result: "retry", triesLeft: 1 });
    expect(await run(FAIL)).toMatchObject({ result: "sent_to_support", triesLeft: 0 });
    expect(await doc()).toBeUndefined();
    expect((await activate()).json()).toMatchObject({ code: "documents_not_approved", details: ["driver:info_session"] });
    expect((await start()).json()).toMatchObject({ code: "conflict", reason: "identity_sent_to_support" });
    // A session opened before the third failure is no way around support.
    says = PASS;
    expect((await finish(spare)).json()).toMatchObject({ code: "conflict", reason: "identity_sent_to_support" });
    expect((await mark("approved")).statusCode).toBe(200);
    expect((await activate()).json()).toMatchObject({ accountStatus: "active" });
    await database.db.updateTable("drivers").set({ account_status: "on_hold" }).where("driver_id", "=", driverId).execute();
  });

  it("three failures at the same moment count as three", async () => {
    await on();
    says = FAIL;
    const ids = [await started(), await started(), await started()];
    const results = (await Promise.all(ids.map((id) => finish(id)))).map((r) => r.json().result).sort();
    expect(results).toEqual(["retry", "retry", "sent_to_support"]);
  });

  it("the list is only for staff who approve documents, in their own zones", async () => {
    await on();
    for (let i = 0; i < 3; i++) await run(FAIL);
    expect(await reviews()).toEqual([expect.objectContaining({ driverId, reason: "three_failures" })]);
    const elsewhere = await adminSession(app, database.db, "super", { now: clock.now, zoneIds: ["nowhere"] });
    expect(await reviews(elsewhere.headers)).toEqual([]);
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    expect((await call(app, "GET", "/admin/identity/reviews", viewer.headers)).json()).toMatchObject({ reason: "missing_permission" });
  });

  it("staff answer 'not approved' with a reason: three new tries, old sessions stay closed", async () => {
    await on();
    const old = await started();
    for (let i = 0; i < 3; i++) await run(FAIL);
    expect((await mark("rejected")).statusCode).toBe(200);
    tick();
    expect((await finish(old)).json()).toMatchObject({ code: "conflict", reason: "identity_session_closed" });
    expect(await run(FAIL)).toMatchObject({ result: "retry", triesLeft: 2 });
    expect(await run(PASS)).toMatchObject({ result: "ready", triesLeft: 2 });
  });

  it("a late failure never undoes an approval", async () => {
    await on();
    const id = await started();
    tick();
    await mark("approved");
    says = FAIL;
    expect((await finish(id)).json()).toMatchObject({ code: "conflict", reason: "identity_session_closed" });
    expect(await doc()).toMatchObject({ status: "approved" });
  });
});

describe("no answer", () => {
  it("is 503, may be repeated with the same key, and is not a failure", async () => {
    await on();
    const id = await started();
    const key = newKey();
    says = "no_answer";
    for (let i = 0; i < 4; i++) {
      const res = await finish(id, H, key);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: "unavailable", retryable: true, reason: "identity_no_answer" });
    }
    says = PASS;
    expect((await finish(id, H, key)).json()).toMatchObject({ result: "ready", triesLeft: 3 });
  });

  it("the provider cannot start: 503 and nothing stored", async () => {
    await on();
    const other = await second({ name: "down", startChallenge: () => Promise.reject(new Error("down")), judge: () => Promise.reject(new Error("down")) });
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
    expect(a.json()).toEqual({ sessionId: expect.stringMatching(/^idv_/), provider: "stand_in", providerSessionId: expect.any(String), steps: expect.any(Array), expiresAt: expect.any(String), triesLeft: 3 });
    expect(await count("SELECT count(*) AS n FROM identity_sessions")).toBe(1);
  });

  it("the server's general write limit covers both driver calls, before the body is read", async () => {
    await on();
    const small = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: WORLD_JWT_SECRET, RATE_LIMIT_WRITES_PER_USER_PER_MINUTE: "2" }), logger: false, db: database.db, clock: () => clock.now, identity: provider });
    try {
      const id = (await call(small, "POST", "/driver/identity/sessions", H, {})).json().sessionId;
      await finish(id, H, newKey(), {}, small);
      const before = judged.length;
      expect((await finish(id, H, newKey(), {}, small)).json()).toMatchObject({ code: "rate_limited", reason: "too_many_requests" });
      expect((await call(small, "POST", "/driver/identity/sessions", H, {})).json()).toMatchObject({ code: "rate_limited", reason: "too_many_requests" });
      expect(judged).toHaveLength(before);
    } finally {
      await small.close();
    }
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
  const MISMATCH: typeof says = { profilePhoto: "mismatch" };
  it("the photo goes back to review; the scan is still ready", async () => {
    await on();
    await approveDriverDocuments(database.db, driverId, ["terms", "driving_license", "profile_photo", "taxi_driver_license"]);
    expect(await run(MISMATCH)).toMatchObject({ result: "ready", profilePhoto: "in_review", triesLeft: 3 });
    expect(await reviews()).toEqual([expect.objectContaining({ driverId, reason: "scan_ready" })]);
    expect(await doc("profile_photo")).toMatchObject({ status: "in_review", reviewed_by: null, reviewed_at: null, version: 2 });
    expect((await activate()).json()).toMatchObject({ code: "documents_not_approved", details: ["driver:info_session", "driver:profile_photo"] });
    const line = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "identity.photo_to_review").executeTakeFirstOrThrow();
    expect(line.admin_id).toBeNull();
  });

  it("a rejected photo stays rejected; no photo at all is fine", async () => {
    await on();
    await approveDriverDocuments(database.db, driverId, ["profile_photo"]);
    await database.db.updateTable("documents").set({ status: "rejected" }).where("type", "=", "profile_photo").execute();
    expect((await run(MISMATCH)).profilePhoto).toBeUndefined();
    expect(await doc("profile_photo")).toMatchObject({ status: "rejected", version: 1 });
    expect((await run(MISMATCH, H2)).result).toBe("ready");
  });
});

describe("privacy", () => {
  it("no frame is stored anywhere, no table has a place for a picture or a score", async () => {
    await on();
    const before = await count("SELECT count(*) AS n FROM document_files");
    const id = await started();
    const mark = "FACE-MARK-51f0";
    const frames = good(id).map((f) => ({ ...f, bytes: Buffer.concat([jpeg(), Buffer.from(mark)]) }));
    expect((await finish(id, H, newKey(), { frames, attestation: "token-mark-77aa" })).json().result).toBe("ready");
    expect(await count("SELECT count(*) AS n FROM document_files")).toBe(before);
    for (const table of ["identity_sessions", "idempotency_keys", "admin_audit", "documents"]) {
      const text = JSON.stringify((await database.pool.query(`SELECT * FROM ${table}`)).rows);
      expect(text, table).not.toMatch(/FACE-MARK|token-mark|\/9j\//);
    }
    const cols = (await database.pool.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_name LIKE 'identity_%'")).rows;
    expect(cols).not.toEqual([]);
    expect(cols.filter((c) => c.data_type === "bytea" || /json/.test(c.data_type) || /score|confidence|picture|image|file|frame|attestation/.test(c.column_name))).toEqual([]);
  });

  it("a provider error with a score, a name and a picture in it reaches neither the log nor the driver", async () => {
    await on();
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
    const leaky: IdentityProvider = {
      name: "stand_in",
      startChallenge: async () => ({ providerSessionId: "leaky-provider-session" }),
      judge: () => Promise.reject(new Error("confidence 43.27 for anna@example.com /9j/4AAQSkZJRg")),
    };
    const other = await second(leaky, { stream });
    try {
      const id = (await call(other, "POST", "/driver/identity/sessions", H, {})).json().sessionId;
      const res = await finish(id, H, newKey(), {}, other);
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
