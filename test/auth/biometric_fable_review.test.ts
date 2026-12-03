import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { TEST_PHONES, seedTestPhones } from "../../src/auth/testPhones.js";
import { TEST_CODE } from "../../src/auth/service.js";
import { contract } from "../../src/contract/contract.js";
import { readEnv } from "../../src/env.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { fixedRouter } from "../support/world.js";

/**
 * Contract v0.18.189 (contract.json#biometricSignIn; owner 2026-11-29 "Build now", "SMS only the first time to sign in.
 * After Face ID is registered, no SMS is needed again"): a phone trades its single-use biometric token for a new
 * session with no SMS. Fail-before: the three /auth/biometric routes and the admin device routes did not exist (404),
 * CountryRules.biometricSignIn was refused as an unknown key, and a sign-out left nothing to revoke.
 */
type Bio = { since: string; lostAnswerSeconds: number; maxAgeDaysRange: [number, number] };
const BIO = (contract as unknown as { biometricSignIn: Bio }).biometricSignIn;

let database: TestDatabase;
let app: FastifyInstance;
let superAdmin: Record<string, string>;
const clock = { now: new Date("2026-11-29T09:00:00Z") };
let deviceCounter = 0;
const newDevice = () => `dev-${String(++deviceCounter).padStart(4, "0")}-abcdefghijklmnop`;

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db);
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "biometric-secret".padEnd(48, "b") }), logger: false, db: database.db, clock: () => clock.now, router: fixedRouter });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  await database.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  // Admin access tokens live 15 minutes; the clock moves an hour per test.
  superAdmin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
});

const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sid: string; sub: string; actor: string };
async function smsSignIn(phone: string, appName: "rider" | "driver") {
  const challenge = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone, app: appName } });
  const verify = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { phone, sessionId: challenge.json().sessionId, code: TEST_CODE } });
  expect(verify.statusCode, verify.body).toBe(200);
  const body = verify.json() as { accessToken: string; refreshToken: string };
  return { headers: { authorization: `Bearer ${body.accessToken}` } as Record<string, string>, refreshToken: body.refreshToken, ...claims(body.accessToken) };
}
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: `/api/v1${url}`, headers: { "content-type": "application/json", ...headers }, payload: JSON.stringify(payload) });
const enroll = (headers: Record<string, string>, deviceId: string) => post("/auth/biometric/enroll", { deviceId, platform: "ios", kind: "face" }, headers);
const bioRefresh = (deviceId: string, biometricToken: string) => post("/auth/biometric/refresh", { deviceId, biometricToken });
async function setRules(rules: unknown) {
  await database.db
    .insertInto("config_live")
    .values({ doc: "country_rules", zone_id: "standard-SE", version: 900, document: JSON.stringify({ country: "SE", ...(rules as object) }), published_at: clock.now, published_by: null })
    .onConflict((oc) => oc.columns(["doc", "zone_id"]).doUpdateSet({ document: JSON.stringify({ country: "SE", ...(rules as object) }) }))
    .execute();
}
async function enrolled(phone: string, appName: "rider" | "driver" = "rider") {
  const person = await smsSignIn(phone, appName);
  const deviceId = newDevice();
  const res = await enroll(person.headers, deviceId);
  expect(res.statusCode, res.body).toBe(201);
  return { ...person, deviceId, token: res.json().biometricToken as string };
}


/** Fable review 2026-12-02 of the Face ID job (S1, S3-S7), written before the fixes. */
describe("biometric sign-in: Fable review fixes", () => {
  const signInWithDevice = async (phone: string, appName: "rider" | "driver", device: string) => {
    const challenge = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone, app: appName } });
    const verify = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", headers: { "x-movera-device": device }, payload: { phone, sessionId: challenge.json().sessionId, code: TEST_CODE } });
    expect(verify.statusCode, verify.body).toBe(200);
    return verify.json() as { accessToken: string };
  };

  it("autoScan (owner \"Yes, automatic\"): default on, in the status answer, checked on save", async () => {
    const { checkBiometricSignIn, biometricSettingOf } = await import("../../src/auth/biometric.js");
    expect(biometricSettingOf(undefined).autoScan).toBe(true);
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { autoScan: false } })).not.toThrow();
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { autoScan: "no" } })).toThrow();
    const r = await smsSignIn(TEST_PHONES[0]!, "rider");
    await setRules({ biometricSignIn: { autoScan: false } });
    const res = await app.inject({ method: "PUT", url: "/api/v1/auth/biometric/status", headers: { ...r.headers, "content-type": "application/json" }, payload: JSON.stringify({ deviceId: newDevice(), platform: "ios", capable: true, declined: false }) });
    expect(res.json().autoScan).toBe(false);
  });

  it("S1: an admin sign-out of all ends a device whose session EXPIRED (40 days later)", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    clock.now = new Date(clock.now.getTime() + 40 * 86_400_000);
    superAdmin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    await post(`/admin/riders/${r.sub}/sessions/sign-out`, { all: true, reason: "lost phone" }, { ...superAdmin, "idempotency-key": `s1-${clock.now.getTime()}` });
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("S1: a driver's SMS sign-in on phone B ends phone A's Face ID, even with A's session expired; the same phone keeps it", async () => {
    const r = await enrolled(TEST_PHONES[1]!, "driver");
    await signInWithDevice(TEST_PHONES[1]!, "driver", r.deviceId);
    const same = await bioRefresh(r.deviceId, r.token); // the same phone keeps its Face ID (the device follows the new session)
    expect(same.statusCode, same.body).toBe(200);
    const again = { deviceId: r.deviceId };
    await signInWithDevice(TEST_PHONES[1]!, "driver", again.deviceId);
    const kept = await database.db.selectFrom("biometric_devices").select("revoked_at").where("device_id", "=", again.deviceId).executeTakeFirstOrThrow();
    expect(kept.revoked_at).toBeNull();
    clock.now = new Date(clock.now.getTime() + 40 * 86_400_000);
    await signInWithDevice(TEST_PHONES[1]!, "driver", newDevice());
    const gone = await database.db.selectFrom("biometric_devices").select(["revoked_at", "revoked_reason"]).where("device_id", "=", again.deviceId).orderBy("created_at", "desc").executeTakeFirstOrThrow();
    expect(gone.revoked_at).not.toBeNull();
  });

  it("owner rule 2026-11-29 \"SMS again after a new phone\": a rider's SMS sign-in on phone B ends phone A's Face ID", async () => {
    const r = await enrolled(TEST_PHONES[2]!);
    await signInWithDevice(TEST_PHONES[2]!, "rider", newDevice());
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("A4 (server side): an Apple / Google sign-in on another phone ends the other phones' Face ID too", async () => {
    const { startSession } = await import("../../src/auth/service.js");
    const r = await enrolled(TEST_PHONES[2]!);
    await database.db.transaction().execute((trx) => startSession(trx, { jwtSecret: "x".repeat(48) }, { actor: "rider", subjectId: r.sub, zones: [] }, { biometricDeviceId: newDevice(), openedBy: "provider" }, clock.now));
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("S5: at most devicesMax (3) active devices per person; one more ends the least recently used", async () => {
    const person = await smsSignIn(TEST_PHONES[3]!, "rider");
    const ids: string[] = [];
    for (let k = 0; k < 4; k++) {
      ids.push(newDevice());
      clock.now = new Date(clock.now.getTime() + 1000);
      expect((await enroll(person.headers, ids[k]!)).statusCode).toBe(201);
    }
    const active = await database.db.selectFrom("biometric_devices").select("device_id").where("subject_id", "=", person.sub).where("revoked_at", "is", null).execute();
    expect(active.map((a) => a.device_id).sort()).toEqual(ids.slice(1).sort());
  });

  it("S6: enrol, a biometric sign-in and a reused token are audited; the session is marked as opened by Face ID", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    const next = (await bioRefresh(r.deviceId, r.token)).json();
    await bioRefresh(r.deviceId, r.token);
    const actions = (await database.db.selectFrom("admin_audit").select("action").where("target_id", "=", r.sub).execute()).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["biometric.enroll", "biometric.sign_in", "biometric.token_reused"]));
    const sid = claims(next.accessToken).sid;
    expect((await database.db.selectFrom("auth_sessions").select("opened_by").where("session_id", "=", sid).executeTakeFirstOrThrow()).opened_by).toBe("biometric");
  });

  it("S7: /auth/biometric/refresh is a refresh route (sign-in rate limit)", async () => {
    const { REFRESH_ROUTES } = await import("../../src/http/rateLimit.js");
    expect(REFRESH_ROUTES.has("POST /api/v1/auth/biometric/refresh")).toBe(true);
  });

  it("S3: the push is in each person's own language; S4: Send now checks the admin's country scope", async () => {
    const r = await smsSignIn(TEST_PHONES[4]!, "rider");
    await database.db.updateTable("riders").set({ language: "fr" }).where("rider_id", "=", r.sub).execute();
    await post("/auth/biometric/status", {}, r.headers);
    await app.inject({ method: "PUT", url: "/api/v1/auth/biometric/status", headers: { ...r.headers, "content-type": "application/json" }, payload: JSON.stringify({ deviceId: newDevice(), platform: "ios", capable: true, declined: false }) });
    await setRules({ biometricSignIn: { invitePush: true } });
    clock.now = new Date(Math.ceil(clock.now.getTime() / 86_400_000) * 86_400_000 + 10 * 3_600_000);
    const french = (await adminSession(app, database.db, "super", { now: clock.now, zoneIds: ["standard-FR"] })).headers;
    const out = await post("/admin/biometric-invite/send", { country: "SE" }, { ...french, "idempotency-key": `s4-${clock.now.getTime()}` });
    expect([out.statusCode, out.json().reason]).toEqual([403, "zone_out_of_scope"]);
    const all = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    expect((await post("/admin/biometric-invite/send", { country: "SE" }, { ...all, "idempotency-key": `s3-${clock.now.getTime()}` })).statusCode).toBe(200);
    const sent = await database.db.selectFrom("notifications").select("title").where("subject_id", "=", r.sub).where("kind", "=", "biometric_invite").executeTakeFirstOrThrow();
    expect(sent.title).toBe((BIO as unknown as { texts: { pushTitle: Record<string, string> } }).texts.pushTitle["fr"]!.replace("{method}", "Face ID"));
  });
});

/** Fable review round 2 (2026-12-02), written before the fixes. */
describe("biometric sign-in: Fable round 2", () => {
  const sms = async (phone: string, appName: "rider" | "driver", device?: string) => {
    const challenge = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone, app: appName } });
    const verify = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", headers: device ? { "x-movera-device": device } : {}, payload: { phone, sessionId: challenge.json().sessionId, code: TEST_CODE } });
    expect(verify.statusCode, verify.body).toBe(200);
    return verify.json() as { accessToken: string };
  };
  const live = async (accessToken: string) => (await app.inject({ method: "GET", url: "/api/v1/rider/profile", headers: { authorization: `Bearer ${accessToken}` } })).statusCode;

  it("B1: a copied token used twice, then the real phone: every session the device opened ends", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    const thief1 = (await bioRefresh(r.deviceId, r.token)).json();
    const thief2 = (await bioRefresh(r.deviceId, thief1.biometricToken)).json();
    expect(await live(thief1.accessToken)).toBe(200);
    const real = await bioRefresh(r.deviceId, r.token);
    expect(real.json().reason).toBe("biometric_token_reused");
    expect(await live(thief1.accessToken)).toBe(401);
    expect(await live(thief2.accessToken)).toBe(401);
  });

  it("S6: refused sign-ins, the switch-off, sign-out and new-phone revokes are audited", async () => {
    const a = await enrolled(TEST_PHONES[1]!);
    await post("/auth/biometric/revoke", { deviceId: a.deviceId }, a.headers);
    await bioRefresh(a.deviceId, a.token);
    const b = await enrolled(TEST_PHONES[1]!);
    await post("/auth/sign-out", {}, b.headers);
    const c = await enrolled(TEST_PHONES[1]!);
    await sms(TEST_PHONES[1]!, "rider", newDevice());
    const actions = (await database.db.selectFrom("admin_audit").select(["action", "detail"]).where("target_id", "=", a.sub).execute()).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(["biometric.turned_off", "biometric.sign_in_refused", "biometric.signed_out", "biometric.new_phone"]));
    void c;
  });

  it("an admin sign-out of ONE expired session keeps the device revoke (no rollback)", async () => {
    const r = await enrolled(TEST_PHONES[2]!);
    clock.now = new Date(clock.now.getTime() + 40 * 86_400_000);
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    await post(`/admin/riders/${r.sub}/sessions/sign-out`, { sessionId: r.sid, reason: "lost phone" }, { ...admin, "idempotency-key": `one-${clock.now.getTime()}` });
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("an SMS sign-in on the same phone refreshes last_sms_at (maxAgeDays counts from it)", async () => {
    const r = await enrolled(TEST_PHONES[3]!);
    clock.now = new Date(clock.now.getTime() + 5 * 86_400_000);
    await sms(TEST_PHONES[3]!, "rider", r.deviceId);
    const row = await database.db.selectFrom("biometric_devices").select("last_sms_at").where("device_id", "=", r.deviceId).where("revoked_at", "is", null).executeTakeFirstOrThrow();
    expect(row.last_sms_at.getTime()).toBe(clock.now.getTime());
  });

  it("X-Movera-Device of another account is not trusted: this account's other phones still lose Face ID", async () => {
    const victim = await enrolled(TEST_PHONES[4]!);
    const mine = await enrolled(TEST_PHONES[5]!);
    await sms(TEST_PHONES[5]!, "rider", victim.deviceId);
    expect((await bioRefresh(mine.deviceId, mine.token)).json().reason).toBe("biometric_revoked");
    expect((await bioRefresh(victim.deviceId, victim.token)).statusCode).toBe(200);
    const logged = await database.db.selectFrom("admin_audit").select("action").where("target_id", "=", mine.sub).where("action", "=", "biometric.device_header_mismatch").execute();
    expect(logged.length).toBe(1);
  });

  it("biometric_token_history is kept 90 days (housekeeping)", async () => {
    const { housekeepingHandlers, CLEANUP_BIOMETRIC_TOKEN_HISTORY, HOUSEKEEPING_KINDS } = await import("../../src/jobs/housekeeping.js");
    expect(HOUSEKEEPING_KINDS).toContain(CLEANUP_BIOMETRIC_TOKEN_HISTORY);
    await database.db.insertInto("biometric_token_history").values([
      { token_sha256: `old-${clock.now.getTime()}`, device_row_id: "bio_x", superseded_at: new Date(clock.now.getTime() - 91 * 86_400_000) },
      { token_sha256: `new-${clock.now.getTime()}`, device_row_id: "bio_x", superseded_at: new Date(clock.now.getTime() - 10 * 86_400_000) },
    ]).execute();
    expect(housekeepingHandlers[CLEANUP_BIOMETRIC_TOKEN_HISTORY]).toBeDefined();
    const { purgeBiometricTokenHistory } = await import("../../src/auth/biometric.js");
    await purgeBiometricTokenHistory(database.db, clock.now, 1000);
    const left = (await database.db.selectFrom("biometric_token_history").select("token_sha256").where("device_row_id", "=", "bio_x").execute()).map((x) => x.token_sha256);
    expect(left).toEqual([`new-${clock.now.getTime()}`]);
  });
});

/** Fable review round 3 (2026-12-02), written before the fixes. */
describe("biometric sign-in: Fable round 3", () => {
  const status = (headers: Record<string, string>, deviceId: string) =>
    app.inject({ method: "PUT", url: "/api/v1/auth/biometric/status", headers: { ...headers, "content-type": "application/json" }, payload: JSON.stringify({ deviceId, platform: "ios", capable: true, declined: false }) });

  it("S-B2: a Face ID session cannot restart maxAgeDays by enrolling another deviceId", async () => {
    await setRules({ biometricSignIn: { maxAgeDays: 30 } });
    const r = await enrolled(TEST_PHONES[0]!);
    clock.now = new Date(clock.now.getTime() + 25 * 86_400_000);
    const bio = (await bioRefresh(r.deviceId, r.token)).json();
    const other = newDevice();
    const again = await enroll({ authorization: `Bearer ${bio.accessToken}` }, other);
    expect(again.statusCode, again.body).toBe(201);
    clock.now = new Date(clock.now.getTime() + 10 * 86_400_000);
    expect((await bioRefresh(other, again.json().biometricToken)).json().reason).toBe("biometric_expired");
  });

  it("the admin sign-out revoke uses revoked_by_movera (enrol from an older session is held) and is audited", async () => {
    const r = await enrolled(TEST_PHONES[1]!);
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    await post(`/admin/riders/${r.sub}/sessions/sign-out`, { all: true, reason: "lost phone" }, { ...admin, "idempotency-key": `r3-${clock.now.getTime()}` });
    const row = await database.db.selectFrom("biometric_devices").select("revoked_reason").where("device_id", "=", r.deviceId).executeTakeFirstOrThrow();
    expect(row.revoked_reason).toBe("revoked_by_movera");
    const audited = await database.db.selectFrom("admin_audit").select("action").where("target_id", "=", r.sub).where("action", "=", "biometric.revoke").execute();
    expect(audited.length).toBe(1);
  });

  it("the admin revoke reason is at most 500 characters", async () => {
    const r = await enrolled(TEST_PHONES[1]!);
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const res = await post(`/admin/riders/${r.sub}/biometric-devices/revoke`, { all: true, reason: "x".repeat(501) }, { ...admin, "idempotency-key": `r3r-${clock.now.getTime()}` });
    expect(res.statusCode).toBe(400);
  });

  // Fable round 4 (item 1): a shared phone (one app install, two accounts) keeps the first account's device row; the
  // status of the second account is answered like enrol (never 403), and the overlap is logged and kept.
  it("PUT status: another account's install id is answered (as enrol) and logged; at most 5 rows per person", async () => {
    const a = await enrolled(TEST_PHONES[2]!);
    const b = await smsSignIn(TEST_PHONES[3]!, "rider");
    expect((await status(b.headers, a.deviceId)).statusCode).toBe(200);
    expect((await enroll(b.headers, a.deviceId)).statusCode).toBe(201);
    const logged = await database.db.selectFrom("admin_audit").select("action").where("target_id", "=", b.sub).where("action", "=", "biometric.device_header_mismatch").execute();
    expect(logged.length).toBeGreaterThanOrEqual(1);
    for (let k = 0; k < 7; k++) {
      clock.now = new Date(clock.now.getTime() + 1000);
      expect((await status(b.headers, newDevice())).statusCode).toBe(200);
    }
    const rows = await database.db.selectFrom("biometric_status").select("device_id").where("subject_id", "=", b.sub).execute();
    expect(rows.length).toBe(5);
  });

  it("account deletion revokes Face ID; erasure deletes the biometric rows", async () => {
    const r = await enrolled(TEST_PHONES[4]!);
    await status(r.headers, r.deviceId);
    expect((await post("/account/deletion", {}, { ...r.headers, "idempotency-key": `del-${clock.now.getTime()}` })).statusCode).toBe(202);
    expect((await bioRefresh(r.deviceId, r.token)).statusCode).not.toBe(200);
    const { eraseBiometricRows } = await import("../../src/auth/biometric.js");
    await database.db.transaction().execute((trx) => eraseBiometricRows(trx, "rider", r.sub));
    expect(await database.db.selectFrom("biometric_devices").select("id").where("subject_id", "=", r.sub).execute()).toEqual([]);
    expect(await database.db.selectFrom("biometric_status").select("device_id").where("subject_id", "=", r.sub).execute()).toEqual([]);
  });

  it("a driver's own Face ID sign-in on the same phone ends the orphan session with no 'signed in elsewhere' notice", async () => {
    const r = await enrolled(TEST_PHONES[5]!, "driver");
    const first = (await bioRefresh(r.deviceId, r.token)).json(); // the answer the app dropped (Avbryt)
    await database.db.deleteFrom("notifications").where("subject_id", "=", r.sub).where("kind", "=", "signed_in_elsewhere").execute();
    const second = await bioRefresh(r.deviceId, first.biometricToken);
    expect(second.statusCode, second.body).toBe(200);
    const notices = await database.db.selectFrom("notifications").select("kind").where("subject_id", "=", r.sub).where("kind", "=", "signed_in_elsewhere").execute();
    expect(notices).toEqual([]);
  });

  it("the contract no longer has lostAnswerSeconds", () => {
    expect((BIO as unknown as Record<string, unknown>)["lostAnswerSeconds"]).toBeUndefined();
  });
});
