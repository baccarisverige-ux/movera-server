import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { TEST_PHONES, seedTestPhones } from "../../src/auth/testPhones.js";
import { TEST_CODE } from "../../src/auth/service.js";
import { CONTRACTS_DIR, contract } from "../../src/contract/contract.js";
import { readFileSync } from "node:fs";
import { readEnv } from "../../src/env.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { fixedRouter } from "../support/world.js";

/**
 * Contract v0.18.199 (owner 2026-12-03 "Keep Face ID after logout"; contract.json#biometricSignIn.keepAfterSignOut): the
 * person's own sign-out keeps the phone's Face ID while CountryRules.biometricSignIn.keepAfterSignOut is on (default);
 * every other revoke still revokes. Fail-before: a sign-out always revoked (refresh 401 biometric_revoked).
 */
let database: TestDatabase;
let app: FastifyInstance;
let superAdmin: Record<string, string>;
const clock = { now: new Date("2026-12-03T09:00:00Z") };
let deviceCounter = 0;
const newDevice = () => `keep-${String(++deviceCounter).padStart(4, "0")}-abcdefghijklmnop`;

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db);
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "biometric-secret".padEnd(48, "k") }), logger: false, db: database.db, clock: () => clock.now, router: fixedRouter });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  await database.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  // The P1 tests publish for real: start each test with no history (versions start again at 1).
  for (const table of ["config_history", "config_drafts"] as const) await database.db.deleteFrom(table).where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  superAdmin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
});

const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sid: string; sub: string; actor: string };
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: `/api/v1${url}`, headers: { "content-type": "application/json", ...headers }, payload: JSON.stringify(payload) });
async function smsSignIn(phone: string, appName: "rider" | "driver", device?: string) {
  const challenge = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone, app: appName } });
  const verify = await post("/auth/otp/verify", { phone, sessionId: challenge.json().sessionId, code: TEST_CODE }, device ? { "x-movera-device": device } : {});
  expect(verify.statusCode, verify.body).toBe(200);
  const body = verify.json() as { accessToken: string; refreshToken: string };
  return { headers: { authorization: `Bearer ${body.accessToken}` } as Record<string, string>, accessToken: body.accessToken, refreshToken: body.refreshToken, ...claims(body.accessToken) };
}
const bioRefresh = (deviceId: string, biometricToken: string) => post("/auth/biometric/refresh", { deviceId, biometricToken });
async function setRules(rules: unknown) {
  const document = JSON.stringify({ country: "SE", ...(rules as object) });
  await database.db
    .insertInto("config_live")
    .values({ doc: "country_rules", zone_id: "standard-SE", version: 900, document, published_at: clock.now, published_by: null })
    .onConflict((oc) => oc.columns(["doc", "zone_id"]).doUpdateSet({ document }))
    .execute();
}
async function enrolled(phone: string, appName: "rider" | "driver" = "rider") {
  const person = await smsSignIn(phone, appName);
  const deviceId = newDevice();
  const res = await post("/auth/biometric/enroll", { deviceId, platform: "ios", kind: "face" }, person.headers);
  expect(res.statusCode, res.body).toBe(201);
  return { ...person, deviceId, token: res.json().biometricToken as string };
}
/** Enrolled, then "Logga ut": the token is kept on the phone. */
async function signedOutKept(phone: string, appName: "rider" | "driver" = "rider") {
  const r = await enrolled(phone, appName);
  expect((await post("/auth/sign-out", {}, r.headers)).statusCode).toBe(204);
  return r;
}

describe("v0.18.199 keepAfterSignOut", () => {
  it("is in the server's contract copy, default true", () => {
    expect((contract as unknown as { configDefaults: { biometricSignIn: { keepAfterSignOut: unknown } } }).configDefaults.biometricSignIn.keepAfterSignOut).toBe(true);
  });

  it("default on: after Logga ut the same token signs in with no SMS; audited as kept", async () => {
    const r = await signedOutKept(TEST_PHONES[0]!);
    expect((await app.inject({ method: "GET", url: "/api/v1/rider/profile", headers: r.headers })).statusCode).toBe(401);
    const res = await bioRefresh(r.deviceId, r.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().biometricToken).toMatch(/^bt_/);
    const row = await database.db.selectFrom("admin_audit").select("detail").where("action", "=", "biometric.signed_out").where("target_id", "=", r.sub).orderBy("at", "desc").executeTakeFirstOrThrow();
    expect(row.detail).toMatchObject({ deviceId: r.deviceId, kept: true });
  });

  it("works again and again (sign-out, Face ID, sign-out, Face ID)", async () => {
    const r = await signedOutKept(TEST_PHONES[1]!, "driver");
    const a = (await bioRefresh(r.deviceId, r.token)).json();
    expect((await post("/auth/sign-out", {}, { authorization: `Bearer ${a.accessToken}` })).statusCode).toBe(204);
    expect((await bioRefresh(r.deviceId, a.biometricToken)).statusCode).toBe(200);
  });

  it("off (false): the v0.18.195 rule, a sign-out revokes", async () => {
    await setRules({ biometricSignIn: { keepAfterSignOut: false } });
    const r = await signedOutKept(TEST_PHONES[0]!);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("turned off after a kept sign-out: the token is refused (read live)", async () => {
    const r = await signedOutKept(TEST_PHONES[0]!);
    await setRules({ biometricSignIn: { keepAfterSignOut: false } });
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("status answers keepAfterSignOut, read live", async () => {
    const r = await smsSignIn(TEST_PHONES[2]!, "rider");
    const put = () => app.inject({ method: "PUT", url: "/api/v1/auth/biometric/status", headers: { ...r.headers, "content-type": "application/json" }, payload: { deviceId: newDevice(), platform: "ios", capable: true, declined: false } });
    expect((await put()).json().keepAfterSignOut).toBe(true);
    await setRules({ biometricSignIn: { keepAfterSignOut: false } });
    expect((await put()).json().keepAfterSignOut).toBe(false);
  });

  it("the admin save takes keepAfterSignOut true / false only", async () => {
    const { checkBiometricSignIn } = await import("../../src/auth/biometric.js");
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { keepAfterSignOut: false } })).not.toThrow();
    expect(() => checkBiometricSignIn("standard", { biometricSignIn: { keepAfterSignOut: "yes" } })).toThrow(/keepAfterSignOut/);
  });
});

describe("v0.18.199: every other revoke still revokes (also after a kept sign-out)", () => {
  it("the settings switch off", async () => {
    const r = await enrolled(TEST_PHONES[2]!);
    expect((await post("/auth/biometric/revoke", { deviceId: r.deviceId }, r.headers)).statusCode).toBe(204);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("an admin revoke after a kept sign-out", async () => {
    const r = await signedOutKept(TEST_PHONES[2]!);
    const res = await post(`/admin/riders/${r.sub}/biometric-devices/revoke`, { all: true, reason: "lost phone" }, { ...superAdmin, "idempotency-key": `rv-${clock.now.getTime()}` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("an admin revoke of ONE device (Återkalla) after a kept sign-out", async () => {
    const r = await signedOutKept(TEST_PHONES[2]!);
    const res = await post(`/admin/riders/${r.sub}/biometric-devices/revoke`, { deviceId: r.deviceId, reason: "lost phone" }, { ...superAdmin, "idempotency-key": `rv1-${clock.now.getTime()}` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("an admin sign-out after a kept sign-out", async () => {
    const r = await signedOutKept(TEST_PHONES[2]!);
    const res = await post(`/admin/riders/${r.sub}/sessions/sign-out`, { all: true, reason: "lost phone" }, { ...superAdmin, "idempotency-key": `so-${clock.now.getTime()}` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("an admin sign-out of the live session (signed_out_by_movera) is not the person's own sign-out", async () => {
    const r = await enrolled(TEST_PHONES[2]!);
    const res = await post(`/admin/riders/${r.sub}/sessions/sign-out`, { sessionId: r.sid, reason: "lost phone" }, { ...superAdmin, "idempotency-key": `one-${clock.now.getTime()}` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("a driver's SMS sign-in on another phone after a kept sign-out", async () => {
    const r = await signedOutKept(TEST_PHONES[1]!, "driver");
    await smsSignIn(TEST_PHONES[1]!, "driver");
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("a rider's SMS sign-in on another phone after a kept sign-out", async () => {
    const r = await signedOutKept(TEST_PHONES[2]!, "rider");
    await smsSignIn(TEST_PHONES[2]!, "rider");
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("the same phone signing in by SMS keeps it (its own install id)", async () => {
    const r = await signedOutKept(TEST_PHONES[2]!, "rider");
    await smsSignIn(TEST_PHONES[2]!, "rider", r.deviceId);
    expect((await bioRefresh(r.deviceId, r.token)).statusCode).toBe(200);
  });

  it("a phone number change on another phone after a kept sign-out", async () => {
    const other = await smsSignIn(TEST_PHONES[4]!, "rider");
    const a = await smsSignIn(TEST_PHONES[4]!, "rider");
    const deviceId = newDevice();
    const token = (await post("/auth/biometric/enroll", { deviceId, platform: "ios", kind: "face" }, a.headers)).json().biometricToken as string;
    expect((await post("/auth/sign-out", {}, a.headers)).statusCode).toBe(204);
    // "other" signed in before A enrolled, so A's enrol did not touch it; it changes the number.
    const start = await post("/account/phone/change", { phone: TEST_PHONES[5]! }, other.headers);
    expect(start.statusCode, start.body).toBe(200);
    const ok = await post("/account/phone/verify", { phone: TEST_PHONES[5]!, sessionId: start.json().sessionId, code: TEST_CODE }, other.headers);
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await bioRefresh(deviceId, token)).json().reason).toBe("biometric_revoked");
  });

  it("an e-mail change on another phone after a kept sign-out", async () => {
    const other = await smsSignIn(TEST_PHONES[1]!, "rider");
    const a = await smsSignIn(TEST_PHONES[1]!, "rider");
    const deviceId = newDevice();
    const token = (await post("/auth/biometric/enroll", { deviceId, platform: "ios", kind: "face" }, a.headers)).json().biometricToken as string;
    expect((await post("/auth/sign-out", {}, a.headers)).statusCode).toBe(204);
    const start = await post("/account/email/change", { email: "keep199@example.se" }, other.headers);
    expect(start.statusCode, start.body).toBe(200);
    const { challengeId } = start.json() as { challengeId: string };
    const { createHash } = await import("node:crypto");
    await database.db.updateTable("email_changes").set({ code_sha256: createHash("sha256").update(`${challengeId}:4242`).digest("hex") }).where("challenge_id", "=", challengeId).execute();
    expect((await post("/account/email/verify", { challengeId, code: "4242" }, other.headers)).statusCode).toBe(200);
    expect((await bioRefresh(deviceId, token)).json().reason).toBe("biometric_revoked");
  });

  it("a reused biometric token after a kept sign-out", async () => {
    const r = await signedOutKept(TEST_PHONES[2]!);
    expect((await bioRefresh(r.deviceId, r.token)).statusCode).toBe(200);
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_token_reused");
  });

  it("account deletion after a kept sign-out", async () => {
    const r = await signedOutKept(TEST_PHONES[3]!);
    const again = await smsSignIn(TEST_PHONES[3]!, "rider", r.deviceId);
    expect((await post("/account/deletion", {}, { ...again.headers, "idempotency-key": `del-${clock.now.getTime()}` })).statusCode).toBe(202);
    expect((await bioRefresh(r.deviceId, r.token)).statusCode).toBe(401);
  });
});

let keyCounter = 0;
/** The admin's real save + publish of the SE country standard (Fable round 1, P1). */
async function publishKeep(keep: boolean) {
  const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
  const r = sample("rider_app_config"), d = sample("driver_app_config");
  const headers = { ...superAdmin, "content-type": "application/json" };
  const draft = await app.inject({ method: "GET", url: "/api/v1/admin/config/country_rules?country=SE", headers });
  const expectedVersion = draft.statusCode === 200 ? (draft.json() as { version: number }).version : 1;
  const document = { version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: r.tips ?? [], raiseSteps: r.raiseSteps ?? [], driverBonus: d.driverBonus ?? {}, biometricSignIn: { keepAfterSignOut: keep } };
  const put = await app.inject({ method: "PUT", url: "/api/v1/admin/config/country_rules", headers: { ...headers, "idempotency-key": `fable-p1-put-key-${++keyCounter}` }, payload: { expectedVersion, country: "SE", document } });
  expect(put.statusCode, put.body).toBe(200);
  const pub = await app.inject({ method: "POST", url: "/api/v1/admin/config/country_rules/publish", headers: { ...headers, "idempotency-key": `fable-p1-pub-key-${++keyCounter}` }, payload: { country: "SE", expectedVersion: (put.json() as { version: number }).version } });
  expect(pub.statusCode, pub.body).toBe(200);
}

describe("Fable round 1 (v0.18.199)", () => {
  it("P1: the switch off, then on again: a phone kept from before stays revoked (401); audited", async () => {
    await publishKeep(true);
    const r = await signedOutKept(TEST_PHONES[0]!);
    await publishKeep(false);
    await publishKeep(true);
    const res = await bioRefresh(r.deviceId, r.token);
    expect([res.statusCode, res.json().reason]).toEqual([401, "biometric_revoked"]);
    const row = await database.db.selectFrom("admin_audit").select("detail").where("action", "=", "biometric.keep_turned_off").orderBy("at", "desc").executeTakeFirstOrThrow();
    expect(JSON.stringify(row.detail)).toContain(r.deviceId);
  });

  it("P1: a phone still signed in keeps Face ID when the switch goes off", async () => {
    await publishKeep(true);
    const r = await enrolled(TEST_PHONES[1]!);
    await publishKeep(false);
    expect((await bioRefresh(r.deviceId, r.token)).statusCode).toBe(200);
  });

  it("P3: only the person's own sign-out is exempt: a reused refresh token still ends the device", async () => {
    const r = await enrolled(TEST_PHONES[2]!);
    // The session this phone last opened ends for another reason (a reused refresh token).
    await database.db.updateTable("auth_sessions").set({ revoked_at: clock.now, revoked_reason: "refresh_token_reused" }).where("session_id", "=", r.sid).execute();
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });

  it("P3: through the real route: refresh-token reuse ends the session, then the kept token is refused", async () => {
    const r = await enrolled(TEST_PHONES[1]!);
    const first = await post("/auth/refresh", { refreshToken: r.refreshToken });
    expect(first.statusCode, first.body).toBe(200);
    // The new refresh token is used, so the old one coming back is reuse (not a lost answer).
    expect((await post("/auth/refresh", { refreshToken: first.json().refreshToken })).statusCode).toBe(200);
    expect((await post("/auth/refresh", { refreshToken: r.refreshToken })).json().reason).toBe("refresh_token_reused");
    expect((await bioRefresh(r.deviceId, r.token)).json().reason).toBe("biometric_revoked");
  });
});
