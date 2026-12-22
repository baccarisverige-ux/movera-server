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
let viewer: Record<string, string>;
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
  viewer = (await adminSession(app, database.db, "viewer", { now: clock.now })).headers;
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

describe("contract v0.18.195 (job 0.18.189) biometricSignIn", () => {
  it("is in the server's contract copy with the owner's defaults (on, no maximum age, ask screen on, push off until shipped)", () => {
    expect(BIO.since).toBe("0.18.195");
    expect((contract as unknown as { configDefaults: { biometricSignIn: unknown } }).configDefaults.biometricSignIn).toEqual({ enabled: true, maxAgeDays: null, askScreen: true, invitePush: false, askAgainDays: 30, autoScan: true, keepAfterSignOut: true });
  });
});

describe("enrol + refresh: SMS only the first time", () => {
  it("enrol answers 201 with a bt_ token; the server keeps only its hash", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    expect(r.token).toMatch(/^bt_[A-Za-z0-9_-]{43}$/);
    const row = await database.db.selectFrom("biometric_devices").selectAll().where("device_id", "=", r.deviceId).executeTakeFirstOrThrow();
    expect(row.token_sha256).not.toContain(r.token);
    expect(JSON.stringify(row)).not.toContain(r.token);
    expect([row.actor, row.platform, row.kind, row.session_id]).toEqual(["rider", "ios", "face", r.sid]);
  });

  it("refresh gives a new session and the next token, months later, with no SMS (no maximum age by default)", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    clock.now = new Date(clock.now.getTime() + 200 * 24 * 3600_000);
    const res = await bioRefresh(r.deviceId, r.token);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.actor).toBe("rider");
    expect(body.biometricToken).not.toBe(r.token);
    expect(claims(body.accessToken).sid).not.toBe(r.sid);
    const me = await app.inject({ method: "GET", url: "/api/v1/rider/profile", headers: { authorization: `Bearer ${body.accessToken}` } });
    expect(me.statusCode, me.body).toBe(200);
    // single use: the next token works, chained
    const again = await bioRefresh(r.deviceId, body.biometricToken);
    expect(again.statusCode, again.body).toBe(200);
  });

  // Fable review 2026-12-02 (S2): the previous token is never accepted again; presenting it ends the device and its sessions.
  it("the previous token, even within 60 s, is reuse: the device and its sessions end (biometric_token_reused)", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    const first = await bioRefresh(r.deviceId, r.token);
    expect(first.statusCode).toBe(200);
    clock.now = new Date(clock.now.getTime() + 10_000);
    const replay = await bioRefresh(r.deviceId, r.token);
    expect([replay.statusCode, replay.json().reason]).toEqual([401, "biometric_token_reused"]);
    expect((await bioRefresh(r.deviceId, first.json().biometricToken)).json().reason).toBe("biometric_revoked");
    const me = await app.inject({ method: "GET", url: "/api/v1/rider/profile", headers: { authorization: `Bearer ${first.json().accessToken}` } });
    expect(me.statusCode).toBe(401);
  });

  it("a token two rotations old is reuse too", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    const a = (await bioRefresh(r.deviceId, r.token)).json();
    const b = (await bioRefresh(r.deviceId, a.biometricToken)).json();
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_token_reused");
    expect((await bioRefresh(r.deviceId, b.biometricToken)).json().reason).toBe("biometric_revoked");
  });

  it("unknown token or another deviceId: 401 biometric_unknown", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    expect((await bioRefresh(r.deviceId, "bt_nothing")).json()).toMatchObject({ code: "unauthenticated", reason: "biometric_unknown" });
    expect((await bioRefresh(newDevice(), r.token)).json().reason).toBe("biometric_unknown");
  });

  it("a session that only expired does not end the device", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    clock.now = new Date(clock.now.getTime() + 40 * 24 * 3600_000);
    expect((await post("/auth/refresh", { refreshToken: r.refreshToken })).json().reason).toBe("session_expired");
    expect((await bioRefresh(r.deviceId, r.token)).statusCode).toBe(200);
  });

  it("enrolling the same deviceId again replaces the old token", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    const second = await enroll(r.headers, r.deviceId);
    expect(second.statusCode).toBe(201);
    expect((await bioRefresh(r.deviceId, r.token)).statusCode).toBe(401);
    expect((await bioRefresh(r.deviceId, second.json().biometricToken)).statusCode).toBe(200);
  });

  it("bad bodies are 400; enrol needs a bearer", async () => {
    const r = await smsSignIn(TEST_PHONES[0]!, "rider");
    expect((await post("/auth/biometric/enroll", { deviceId: "short", platform: "ios", kind: "face" }, r.headers)).statusCode).toBe(400);
    expect((await post("/auth/biometric/enroll", { deviceId: newDevice(), platform: "web", kind: "face" }, r.headers)).statusCode).toBe(400);
    expect((await enroll({}, newDevice())).statusCode).toBe(401);
  });
});

describe("revoke and the cases that ask for SMS again", () => {
  it("the settings switch off (POST /auth/biometric/revoke): 204, then the token is refused", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    expect((await post("/auth/biometric/revoke", { deviceId: r.deviceId }, r.headers)).statusCode).toBe(204);
    expect((await post("/auth/biometric/revoke", { deviceId: r.deviceId }, r.headers)).statusCode).toBe(204);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("sign-out ends the phone's biometric sign-in" + " (v0.18.199: with keepAfterSignOut off)", async () => {
    await setRules({ biometricSignIn: { keepAfterSignOut: false } });
    const r = await enrolled(TEST_PHONES[0]!);
    expect((await post("/auth/sign-out", {}, r.headers)).statusCode).toBe(204);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("sign-out after a biometric refresh ends it too (the device follows its newest session)" + " (v0.18.199: with keepAfterSignOut off)", async () => {
    await setRules({ biometricSignIn: { keepAfterSignOut: false } });
    const r = await enrolled(TEST_PHONES[0]!);
    const next = (await bioRefresh(r.deviceId, r.token)).json();
    expect((await post("/auth/sign-out", {}, { authorization: `Bearer ${next.accessToken}` })).statusCode).toBe(204);
    expect((await bioRefresh(r.deviceId, next.biometricToken)).json().reason).toBe("biometric_revoked");
  });

  it("an admin sign-out of the session ends the device (signed_out_by_movera)", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    const res = await post(`/admin/riders/${r.sub}/sessions/sign-out`, { all: true, reason: "lost phone" }, { ...superAdmin, "idempotency-key": `k-${Date.now()}-1` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("a driver's SMS sign-in on another phone ends the old phone's Face ID (one phone at a time)", async () => {
    const old = await enrolled(TEST_PHONES[1]!, "driver");
    await smsSignIn(TEST_PHONES[1]!, "driver");
    expect((await bioRefresh(old.deviceId, old.token)).json().reason).toBe("biometric_revoked");
  });

  // Owner rule 2026-11-29 "SMS again after a new phone" (Fable review 2026-12-02): the old phone's Face ID ends.
  it("a rider's SMS sign-in on another phone ends the old phone's Face ID", async () => {
    const old = await enrolled(TEST_PHONES[2]!, "rider");
    await smsSignIn(TEST_PHONES[2]!, "rider");
    expect((await bioRefresh(old.deviceId, old.token)).json().reason).toBe("biometric_revoked");
  });

  it("a blocked rider is refused by the server (403 account_suspended), as with SMS", async () => {
    const r = await enrolled(TEST_PHONES[3]!);
    await database.db.updateTable("riders").set({ status: "suspended", moderation_level: "banned", moderation_set_at: clock.now }).where("rider_id", "=", r.sub).execute();
    const res = await bioRefresh(r.deviceId, r.token);
    expect([res.statusCode, res.json().reason]).toEqual([403, "account_suspended"]);
    await database.db.updateTable("riders").set({ status: "active" }).where("rider_id", "=", r.sub).execute();
  });

  it("a closed account is refused (403 account_closed)", async () => {
    const r = await enrolled(TEST_PHONES[4]!);
    await database.db.updateTable("riders").set({ deletion_requested_at: clock.now }).where("rider_id", "=", r.sub).execute();
    const res = await bioRefresh(r.deviceId, r.token);
    expect([res.statusCode, res.json().reason]).toEqual([403, "account_closed"]);
    await database.db.updateTable("riders").set({ deletion_requested_at: null }).where("rider_id", "=", r.sub).execute();
  });
});

describe("CountryRules.biometricSignIn", () => {
  it("switched off: enrol 403 biometric_disabled; refresh 401 biometric_disabled at once", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    await setRules({ biometricSignIn: { enabled: false } });
    expect((await enroll(r.headers, newDevice())).json()).toMatchObject({ code: "forbidden", reason: "biometric_disabled" });
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_disabled");
  });

  it("maxAgeDays set: past it since the last SMS, 401 biometric_expired; the age carries over through biometric refreshes", async () => {
    const r = await enrolled(TEST_PHONES[0]!);
    await setRules({ biometricSignIn: { enabled: true, maxAgeDays: 30 } });
    clock.now = new Date(clock.now.getTime() + 20 * 24 * 3600_000);
    const next = await bioRefresh(r.deviceId, r.token);
    expect(next.statusCode).toBe(200);
    // re-enrol from the biometric session keeps the SMS time
    const again = await enroll({ authorization: `Bearer ${next.json().accessToken}` }, r.deviceId);
    expect(again.statusCode).toBe(201);
    clock.now = new Date(clock.now.getTime() + 11 * 24 * 3600_000);
    expect((await bioRefresh(r.deviceId, again.json().biometricToken)).json().reason).toBe("biometric_expired");
  });

  it("the admin save checks it: country standard only, enabled boolean, maxAgeDays null or 1-365", async () => {
    const { checkBiometricSignIn } = await import("../../src/auth/biometric.js");
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { enabled: true, maxAgeDays: null } })).not.toThrow();
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { maxAgeDays: 30 } })).not.toThrow();
    expect(() => checkBiometricSignIn("zone", { biometricSignIn: { enabled: true } })).toThrow(/country standard/);
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { maxAgeDays: 0 } })).toThrow(/maxAgeDays/);
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { maxAgeDays: 366 } })).toThrow(/maxAgeDays/);
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { enabled: "yes" } })).toThrow(/enabled/);
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { other: 1 } })).toThrow(/no other/);
  });
});

describe("admin: biometric devices of a rider / driver", () => {
  it("lists active devices (never the token) and revokes one or all with a reason; audited", async () => {
    const a = await enrolled(TEST_PHONES[5]!);
    const second = newDevice();
    expect((await enroll(a.headers, second)).statusCode).toBe(201);
    const list = await app.inject({ method: "GET", url: `/api/v1/admin/riders/${a.sub}/biometric-devices`, headers: viewer });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().items.map((d: { deviceId: string }) => d.deviceId).sort()).toEqual([a.deviceId, second].sort());
    expect(list.body).not.toContain("bt_");
    expect(Object.keys(list.json().items[0]).sort()).toEqual(["createdAt", "deviceId", "kind", "lastSmsAt", "lastUsedAt", "platform"]);
    // the viewer may read, not revoke
    expect((await post(`/admin/riders/${a.sub}/biometric-devices/revoke`, { all: true, reason: "x" }, { ...viewer, "idempotency-key": "biometric-key-0000-${clock.now.getTime()}" })).statusCode).toBe(403);
    expect((await post(`/admin/riders/${a.sub}/biometric-devices/revoke`, { all: true }, { ...superAdmin, "idempotency-key": "biometric-key-0001-${clock.now.getTime()}" })).json().reason).toBe("reason_required");
    expect((await post(`/admin/riders/${a.sub}/biometric-devices/revoke`, { reason: "x" }, { ...superAdmin, "idempotency-key": "biometric-key-0002-${clock.now.getTime()}" })).json().reason).toBe("device_or_all");
    const one = await post(`/admin/riders/${a.sub}/biometric-devices/revoke`, { deviceId: a.deviceId, reason: "lost phone" }, { ...superAdmin, "idempotency-key": "biometric-key-0003-${clock.now.getTime()}" });
    expect(one.json()).toMatchObject({ revoked: 1 });
    expect(one.json().items.map((d: { deviceId: string }) => d.deviceId)).toEqual([second]);
    expect((await bioRefresh(a.deviceId, a.token)).json().reason).toBe("biometric_revoked");
    const all = await post(`/admin/riders/${a.sub}/biometric-devices/revoke`, { all: true, reason: "support" }, { ...superAdmin, "idempotency-key": "biometric-key-0004-${clock.now.getTime()}" });
    expect(all.json()).toEqual({ revoked: 1, items: [] });
    // This person's revokes only (Fable round 3: an admin sign-out in another test audits its revoke too).
    const audits = await database.db.selectFrom("admin_audit").select(["action", "detail"]).where("action", "=", "biometric.revoke").where("target_id", "=", a.sub).execute();
    expect(audits.length).toBe(2);
  });

  // Revoke fix 1 (owner 2026-12-02; contract.json#biometricSignIn.adminRevokeHolds). Fail-before: enrol from the revoked
  // phone's still-live session answered 201, so a lost phone turned Face ID on again with no SMS.
  it("revoke fix 1: a phone Movera revoked cannot turn Face ID on again with its old session; an SMS sign-in lifts it", async () => {
    const r = await enrolled(TEST_PHONES[2]!);
    const res = await post(`/admin/riders/${r.sub}/biometric-devices/revoke`, { deviceId: r.deviceId, reason: "lost phone" }, { ...superAdmin, "idempotency-key": `biometric-key-0101-${clock.now.getTime()}` });
    expect(res.json()).toMatchObject({ revoked: 1 });
    // the revoked token never signs in
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
    // the old session cannot enrol again, on the same deviceId or a new one
    for (const deviceId of [r.deviceId, newDevice()]) {
      const again = await enroll(r.headers, deviceId);
      expect(again.statusCode, again.body).toBe(403);
      expect(again.json().reason).toBe("biometric_revoked");
    }
    // still refused a minute later with the same session
    clock.now = new Date(clock.now.getTime() + 60_000);
    expect((await enroll(r.headers, newDevice())).statusCode).toBe(403);
    // a new SMS sign-in: allowed again
    const fresh = await smsSignIn(TEST_PHONES[2]!, "rider");
    const ok = await enroll(fresh.headers, r.deviceId);
    expect(ok.statusCode, ok.body).toBe(201);
    expect((await bioRefresh(r.deviceId, ok.json().biometricToken)).statusCode).toBe(200);
  });

  it("revoke fix 1: the person's own switch-off does not hold (the switch can turn it on again at once)", async () => {
    const r = await enrolled(TEST_PHONES[2]!);
    expect((await post("/auth/biometric/revoke", { deviceId: r.deviceId }, r.headers)).statusCode).toBe(204);
    expect((await enroll(r.headers, r.deviceId)).statusCode).toBe(201);
  });

  it("driver routes exist with the driver permissions; unknown person 404", async () => {
    const d = await enrolled(TEST_PHONES[1]!, "driver");
    const list = await app.inject({ method: "GET", url: `/api/v1/admin/drivers/${d.sub}/biometric-devices`, headers: superAdmin });
    expect(list.json().items.map((x: { deviceId: string }) => x.deviceId)).toEqual([d.deviceId]);
    expect((await app.inject({ method: "GET", url: `/api/v1/admin/riders/rdr_nobody/biometric-devices`, headers: superAdmin })).statusCode).toBe(404);
  });
});

// v0.18.195 (owner 2026-12-02; contract.json#biometricSignIn.status / invitePush / setting). Fail-before: no
// PUT /auth/biometric/status, no POST /admin/biometric-invite/send, askScreen / invitePush refused as unknown keys.
describe("status + the one-time Face ID push", () => {
  const status = (headers: Record<string, string>, deviceId: string, capable = true, declined = false) =>
    app.inject({ method: "PUT", url: "/api/v1/auth/biometric/status", headers: { "content-type": "application/json", ...headers }, payload: JSON.stringify({ deviceId, platform: "ios", capable, declined }) });
  let key = 0;
  // A fresh admin token each time: the tests move the clock by hours.
  const send = async (country = "SE") => {
    const headers = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    return post("/admin/biometric-invite/send", { country }, { ...headers, "idempotency-key": `biometric-invite-${++key}-${clock.now.getTime()}` });
  };
  const invites = (sub: string) => database.db.selectFrom("notifications").select(["kind", "title", "body", "deep_link", "bell"]).where("subject_id", "=", sub).where("kind", "=", "biometric_invite").execute();
  const daytime = () => {
    clock.now = new Date(Math.ceil(clock.now.getTime() / 86_400_000) * 86_400_000 + 10 * 3_600_000); // 11:00 Stockholm
  };

  it("status answers the country's switches (defaults: enabled, askScreen on); askScreen off is read live", async () => {
    const r = await smsSignIn(TEST_PHONES[0]!, "rider");
    const res = await status(r.headers, newDevice());
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ enabled: true, askScreen: true, askAgainDays: 30, autoScan: true, keepAfterSignOut: true });
    await setRules({ biometricSignIn: { askScreen: false } });
    expect((await status(r.headers, newDevice())).json()).toEqual({ enabled: true, askScreen: false, askAgainDays: 30, autoScan: true, keepAfterSignOut: true });
  });

  // Owner 2026-12-02 answer 3: "Ställ in senare" asks once more after askAgainDays (admin, default 30, 7-180).
  it("status answers the country's askAgainDays, read live; the admin save takes 7-180 only", async () => {
    const { checkBiometricSignIn, biometricSettingOf } = await import("../../src/auth/biometric.js");
    const r = await smsSignIn(TEST_PHONES[0]!, "rider");
    await setRules({ biometricSignIn: { askAgainDays: 90 } });
    expect((await status(r.headers, newDevice())).json()).toEqual({ enabled: true, askScreen: true, askAgainDays: 90, autoScan: true, keepAfterSignOut: true });
    for (const ok of [7, 30, 180]) expect(() => checkBiometricSignIn("standard", { biometricSignIn: { askAgainDays: ok } })).not.toThrow();
    for (const bad of [6, 181, 30.5, null, "30"]) expect(() => checkBiometricSignIn("standard", { biometricSignIn: { askAgainDays: bad } })).toThrow();
    expect(biometricSettingOf({ biometricSignIn: { askAgainDays: 500 } }).askAgainDays).toBe(30);
  });

  it("the push is off by default (409 invite_push_off); on: sent once in the person's own language (S3; this driver's is en), push only, deep link, never repeated", async () => {
    daytime();
    const r = await smsSignIn(TEST_PHONES[4]!, "driver");
    await status(r.headers, newDevice());
    expect((await send()).json().reason).toBe("invite_push_off");
    await setRules({ biometricSignIn: { invitePush: true } });
    const first = await send();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().sent).toBeGreaterThanOrEqual(1);
    const rows = await invites(r.sub);
    expect(rows).toEqual([{ kind: "biometric_invite", title: "Sign in with Face ID", body: "Turn on Face ID and sign in faster without an SMS code.", deep_link: "movera-driver://face-id", bell: false }]);
    // L-PUSH-LONG-NOTE: a push-only row sends its data as strings, so "texts" reached the phone as "[object Object]".
    expect(await database.db.selectFrom("notifications").select("data").where("subject_id", "=", r.sub).where("kind", "=", "biometric_invite").execute()).toEqual([{ data: {} }]);
    await send();
    expect((await invites(r.sub)).length).toBe(1);
    const audits = await database.db.selectFrom("admin_audit").select("action").where("action", "=", "biometric.invite_push").execute();
    expect(audits.length).toBeGreaterThanOrEqual(2);
  });

  it("never to a phone with no biometrics, one that said no, or a person with Face ID on; never in quiet hours", async () => {
    await setRules({ biometricSignIn: { invitePush: true } });
    // Earlier tests left other phones' reports of these test numbers (a rider's new phone now ends the old one's Face ID).
    await database.db.deleteFrom("biometric_status").execute();
    await database.db.deleteFrom("notifications").where("kind", "=", "biometric_invite").execute();
    const noBio = await smsSignIn(TEST_PHONES[0]!, "rider");
    await status(noBio.headers, newDevice(), false, false);
    const said = await smsSignIn(TEST_PHONES[1]!, "rider");
    await status(said.headers, newDevice(), true, true);
    const on = await enrolled(TEST_PHONES[5]!, "rider");
    await status(on.headers, on.deviceId, true, false);
    const night = await smsSignIn(TEST_PHONES[2]!, "driver");
    await status(night.headers, newDevice());
    clock.now = new Date(Math.ceil(clock.now.getTime() / 86_400_000) * 86_400_000 + 22 * 3_600_000); // 23:00 Stockholm
    const res = await send();
    expect(res.json().sent).toBe(0);
    expect(res.json().quietHours).toBeGreaterThanOrEqual(1);
    for (const [n, p] of Object.entries({ noBio, said, on, night })) expect(await invites(p.sub), n).toEqual([]);
    daytime();
    await send();
    expect((await invites(night.sub)).length).toBe(1);
    for (const [n, p] of Object.entries({ noBio, said, on })) expect(await invites(p.sub), `${n} day`).toEqual([]);
  });

  it("the admin save takes askScreen / invitePush as true / false only; the send needs settings.publish", async () => {
    const { checkBiometricSignIn } = await import("../../src/auth/biometric.js");
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { askScreen: false, invitePush: true } })).not.toThrow();
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { invitePush: "yes" } })).toThrow();
    expect((await post("/admin/biometric-invite/send", { country: "SE" }, { ...viewer, "idempotency-key": `biometric-invite-v-${clock.now.getTime()}` })).statusCode).toBe(403);
  });
});
