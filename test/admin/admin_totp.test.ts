import { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { createAdmin, createSetupLink } from "../../src/admin/auth.js";
import { base32Decode, base32Encode, enrolToken, setTotpKeys, setTotpMailer, totpCode, totpKeyFrom, totpStep, verifyFreshTotp } from "../../src/admin/totp.js";
import { resetTotpByEmail } from "../../src/admin/totpRoutes.js";
import { createLink } from "./totp_fix_helpers.js";
import { readEnv } from "../../src/env.js";
import { prepareTestWeek } from "../../src/testWeek.js";
import { Sim, type Admin } from "../e2e/harness.js";
import { freshDatabase } from "../support/db.js";

/**
 * P1 step 3 (fix plan 13a, owner Q6; contract v0.18.226 adminTwoFactor): admin two-step sign-in (TOTP). Switch
 * "required" ships OFF; an enrolled admin always needs his code; codes are replay-safe; recovery codes work once; wrong
 * codes share the password lock; the forced enrol uses a 10-minute enrol token that no other route accepts and that is
 * never logged or audited.
 */
let sim: Sim;
const PASSWORD = "a long e2e test password";
const mails: Array<{ to: string; subject: string; text: string }> = [];
const db = () => sim.database.db;
const later = (seconds: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000));
const codeOf = (secret: string, at = sim.clock.now) => totpCode(base32Decode(secret), totpStep(at));
const signIn = (email: string, extra: Record<string, unknown> = {}) => sim.request("POST", "/admin/auth/sign-in", undefined, { email, password: PASSWORD, ...extra }, { key: null });
const tokenOf = (body: Record<string, unknown>) => String((body["details"] as string[] | undefined)?.find((d) => d.startsWith("enrolToken:"))?.slice("enrolToken:".length) ?? "");
const asBearer = (token: string, method: string, path: string, body?: unknown) => sim.request(method, path, token, body, { key: method === "GET" ? null : randomBytes(8).toString("hex") });
const audits = (action: string) => db().selectFrom("admin_audit").selectAll().where("action", "=", action).execute();

/** Enrols a signed-in admin from his session; answers the secret and the recovery codes. */
async function enrol(admin: Admin): Promise<{ secret: string; recoveryCodes: string[] }> {
  const start = await admin.post("/admin/auth/totp/enrol", { password: PASSWORD });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const secret = String(start.body["secret"]);
  const done = await admin.post("/admin/auth/totp/enrol/confirm", { code: codeOf(secret) });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  later(31);
  return { secret, recoveryCodes: done.body["recoveryCodes"] as string[] };
}
async function setRequired(by: Admin, secret: string, required: boolean) {
  const res = await by.put("/admin/security/two-factor", { required, totpCode: codeOf(secret), reason: "test switch" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  later(31);
}

beforeAll(async () => {
  sim = await Sim.start();
  // The bootstrap super admin takes its one start link (the other tests make their own admins).
  await sim.owner();
});
afterAll(async () => {
  setTotpMailer(undefined);
  await sim.stop();
});
beforeEach(async () => {
  mails.length = 0;
  setTotpMailer({ name: "fake", send: async (m) => (mails.push(m), { accepted: true, status: 200 }) } as Parameters<typeof setTotpMailer>[0]);
  await db().deleteFrom("admin_security_settings").execute();
  await db().deleteFrom("admin_sign_in_failures").execute();
});

describe("TOTP basics", () => {
  it("RFC 6238 test vector (SHA1, 8 digits → our 6-digit tail) and base32 round trip", () => {
    const secret = Buffer.from("12345678901234567890");
    // RFC 6238 appendix B, T = 59 s → 94287082 (8 digits); 6 digits = 287082.
    expect(totpCode(secret, Math.floor(59 / 30))).toBe("287082");
    expect(totpCode(secret, Math.floor(1111111109 / 30))).toBe("081804");
    expect(base32Decode(base32Encode(secret)).equals(secret)).toBe(true);
  });
});

describe("enrol, sign in with the code, replay, recovery codes", () => {
  it("switch OFF and not enrolled: sign-in is as before; enrol + confirm gives 10 recovery codes; audit and e-mail hold no secret", async () => {
    const admin = await sim.admin("support");
    expect((await signIn(admin.login)).status).toBe(200);
    const start = await admin.post("/admin/auth/totp/enrol", { password: PASSWORD });
    expect(start.body["otpauthUrl"]).toMatch(/^otpauth:\/\/totp\/Movera%20Admin%3A.*\?secret=[A-Z2-7]+&issuer=Movera%20Admin&algorithm=SHA1&digits=6&period=30$/);
    const wrong = await admin.post("/admin/auth/totp/enrol/confirm", { code: "000000" === codeOf(String(start.body["secret"])) ? "111111" : "000000" });
    expect(wrong.status).toBe(400);
    expect(wrong.body["reason"]).toBe("invalid_totp_code");
    const done = await admin.post("/admin/auth/totp/enrol/confirm", { code: codeOf(String(start.body["secret"])) });
    expect(done.status).toBe(200);
    expect(done.body["recoveryCodes"]).toHaveLength(10);
    const state = await admin.get("/admin/auth/totp");
    expect(state.body).toMatchObject({ enrolled: true, recoveryCodesLeft: 10, required: false });
    const line = (await audits("admin.totp_enrolled")).find((a) => a.target_id === admin.id)!;
    expect(JSON.stringify(line.detail)).not.toContain(String(start.body["secret"]));
    expect(mails.map((m) => m.to)).toEqual([admin.login]);
    expect(mails[0]!.text).not.toMatch(/[0-9]{6}|[A-Z2-7]{20,}/);
    // The secret is stored sealed only.
    const row = await db().selectFrom("admin_totp").selectAll().where("admin_id", "=", admin.id).executeTakeFirstOrThrow();
    expect(Buffer.from(row.secret_enc).includes(base32Decode(String(start.body["secret"])))).toBe(false);
    expect((await admin.post("/admin/auth/totp/enrol", { password: PASSWORD })).body["reason"]).toBe("totp_already_enrolled");
  });

  it("enrolled: no code → 401 totp_required (not a failure); wrong → invalid_totp_code; right → 200; the SAME code again → refused; the next step works", async () => {
    const admin = await sim.admin("support");
    const { secret } = await enrol(admin);
    const none = await signIn(admin.login);
    expect([none.status, none.body["reason"]]).toEqual([401, "totp_required"]);
    expect(await db().selectFrom("admin_sign_in_failures").selectAll().execute()).toHaveLength(0);
    const right = codeOf(secret);
    const wrong = await signIn(admin.login, { totpCode: right === "000000" ? "111111" : "000000" });
    expect([wrong.status, wrong.body["reason"]]).toEqual([401, "invalid_totp_code"]);
    expect((await signIn(admin.login, { totpCode: right })).status).toBe(200);
    const replay = await signIn(admin.login, { totpCode: right });
    expect([replay.status, replay.body["reason"]]).toEqual([401, "invalid_totp_code"]);
    later(30);
    expect((await signIn(admin.login, { totpCode: codeOf(secret) })).status).toBe(200);
  });

  it("a recovery code works ONCE, says how many are left, is audited and e-mailed", async () => {
    const admin = await sim.admin("support");
    const { recoveryCodes } = await enrol(admin);
    mails.length = 0;
    const used = await signIn(admin.login, { recoveryCode: recoveryCodes[3]!.toUpperCase() });
    expect(used.status, JSON.stringify(used.body)).toBe(200);
    expect(used.body["recoveryCodesLeft"]).toBe(9);
    const again = await signIn(admin.login, { recoveryCode: recoveryCodes[3]! });
    expect([again.status, again.body["reason"]]).toEqual([401, "invalid_recovery_code"]);
    expect((await audits("admin.totp_recovery_used")).filter((a) => a.target_id === admin.id)).toHaveLength(1);
    expect(mails.map((m) => m.text)).toEqual([expect.stringContaining("Recovery codes left: 9")]);
    expect(JSON.stringify((await audits("admin.totp_recovery_used"))[0]!.detail)).not.toContain(recoveryCodes[3]!);
  });

  it("lockout: wrong codes share the password lock — after 5, even the right password AND right code are refused (no probing)", async () => {
    const admin = await sim.admin("support");
    const { secret } = await enrol(admin);
    for (let i = 0; i < 5; i++) expect((await signIn(admin.login, { totpCode: "999999" === codeOf(secret) ? "888888" : "999999" })).status).toBe(401);
    const locked = await signIn(admin.login, { totpCode: codeOf(secret) });
    expect([locked.status, locked.body["reason"]]).toEqual([429, "sign_in_locked"]);
  });

  it("verifyFreshTotp: one code once (replay-safe), for steps 4 and the switch", async () => {
    const admin = await sim.admin("support");
    const { secret } = await enrol(admin);
    const code = codeOf(secret);
    const first = await db().transaction().execute((trx) => verifyFreshTotp(trx, admin.id, code, sim.clock.now));
    const second = await db().transaction().execute((trx) => verifyFreshTotp(trx, admin.id, code, sim.clock.now));
    expect([first, second]).toEqual([true, false]);
  });
});

describe("the switch, the forced enrol and its token", () => {
  it("only an enrolled super admin with a fresh code turns it ON; OFF needs a code AND a reason; both audited", async () => {
    const support = await sim.admin("support");
    const superB = await sim.admin("super");
    expect((await support.put("/admin/security/two-factor", { required: true, totpCode: "123456" })).body["reason"]).toBe("missing_permission");
    expect((await superB.put("/admin/security/two-factor", { required: true, totpCode: "123456" })).body["reason"]).toBe("totp_not_enrolled");
    const { secret } = await enrol(superB);
    const bad = await superB.put("/admin/security/two-factor", { required: true, totpCode: codeOf(secret) === "000000" ? "111111" : "000000" });
    expect([bad.status, bad.body["reason"]]).toEqual([403, "invalid_totp_code"]);
    const on = await superB.put("/admin/security/two-factor", { required: true, totpCode: codeOf(secret) });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ required: true, updatedBy: superB.id });
    later(31);
    expect((await superB.put("/admin/security/two-factor", { required: false, totpCode: codeOf(secret) })).body["reason"]).toBe("reason_required");
    later(31);
    expect((await superB.put("/admin/security/two-factor", { required: false, totpCode: codeOf(secret), reason: "testing off" })).body).toMatchObject({ required: false });
    expect((await audits("admin.totp_required_on")).length).toBeGreaterThanOrEqual(1);
    expect((await audits("admin.totp_required_off")).at(-1)!.detail).toMatchObject({ reason: "testing off" });
  });

  it("ON: an admin with no two-step sign-in gets 401 totp_enrol_required + a token only the enrol routes accept; confirm opens the session; the token then dies", async () => {
    const superB = await sim.admin("super");
    const { secret } = await enrol(superB);
    const plain = await sim.admin("support");
    await setRequired(superB, secret, true);
    const res = await signIn(plain.login);
    expect([res.status, res.body["reason"]]).toEqual([401, "totp_enrol_required"]);
    const token = tokenOf(res.body);
    expect(token).toMatch(/^te1\./);
    for (const [m, p] of [["GET", "/admin/auth/me"], ["GET", "/admin/drivers"], ["GET", "/admin/security/two-factor"], ["GET", "/admin/auth/totp"]] as const) expect((await asBearer(token, m, p)).status).toBe(401);
    const start = await asBearer(token, "POST", "/admin/auth/totp/enrol", {});
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const done = await asBearer(token, "POST", "/admin/auth/totp/enrol/confirm", { code: codeOf(String(start.body["secret"])) });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ actor: "admin", recoveryCodes: expect.any(Array) });
    expect((await sim.request("GET", "/admin/auth/me", String(done.body["accessToken"]))).status).toBe(200);
    // Single use: after the confirm the token can enrol nothing any more.
    expect((await asBearer(token, "POST", "/admin/auth/totp/enrol", {})).body["reason"]).toBe("totp_already_enrolled");
    // An old admin build (no code field) gets a 401 it already shows as a sign-in error; it never crashes the server.
    expect((await signIn(plain.login)).body["reason"]).toBe("totp_required");
    await setRequired(superB, secret, false);
  });

  it("the enrol token ends after 10 minutes", async () => {
    const admin = await sim.admin("support");
    const token = enrolToken(sim.env.JWT_SECRET!, admin.id, sim.clock.now);
    later(601);
    const res = await asBearer(token, "POST", "/admin/auth/totp/enrol", {});
    expect([res.status, res.body["reason"]]).toEqual([401, "totp_enrol_expired"]);
  });

  it("ON: a NEW admin's setup-password saves the password but opens no session before the enrol", async () => {
    const superB = await sim.admin("super");
    const { secret } = await enrol(superB);
    await setRequired(superB, secret, true);
    const email = `new.${randomBytes(4).toString("hex")}@movera.test`;
    const { adminId } = await createAdmin(db(), { email, name: "New", role: "support" }, sim.clock.now);
    const link = await createSetupLink({ db: db(), jwtSecret: "unused", panelUrl: "https://admin.example.test/live/", clock: () => sim.clock.now }, adminId, "e2e");
    const sessionsBefore = await db().selectFrom("auth_sessions").select("session_id").where("subject_id", "=", adminId).execute();
    const setup = await sim.request("POST", "/admin/auth/setup-password", undefined, { setupToken: new URL(link.url).hash.replace("#token=", ""), password: PASSWORD }, { key: null });
    expect([setup.status, setup.body["reason"]]).toEqual([401, "totp_enrol_required"]);
    expect(setup.body["accessToken"]).toBeUndefined();
    expect(await db().selectFrom("auth_sessions").select("session_id").where("subject_id", "=", adminId).execute()).toEqual(sessionsBefore);
    expect((await signIn(email)).body["reason"]).toBe("totp_enrol_required");
    await setRequired(superB, secret, false);
  });
});

describe("reset", () => {
  it("a super admin resets another admin with his own fresh code and a reason (audited, e-mailed); not himself; the CLI works too", async () => {
    const superB = await sim.admin("super");
    const { secret } = await enrol(superB);
    const other = await sim.admin("support");
    await enrol(other);
    mails.length = 0;
    expect((await superB.post(`/admin/agents/${superB.id}/totp/reset`, { totpCode: codeOf(secret), reason: "lost phone" })).body["reason"]).toBe("totp_reset_self");
    const res = await superB.post(`/admin/agents/${other.id}/totp/reset`, { totpCode: codeOf(secret), reason: "lost phone" });
    expect(res.status, JSON.stringify(res.body)).toBe(204);
    expect((await signIn(other.login)).status).toBe(200);
    expect((await audits("admin.totp_reset")).find((a) => a.target_id === other.id)!.detail).toMatchObject({ reason: "lost phone" });
    expect(mails.map((m) => m.to)).toEqual([other.login]);
    // (the CLI reset and the sessions it ends: the F2 (c) test below)
    expect(await resetTotpByEmail(db(), other.login, sim.clock.now)).toBe(false);
  });
});

describe("keys, logs, env", () => {
  it("no ADMIN_TOTP_KEY: enrol answers 503 totp_unavailable and stores nothing", async () => {
    const admin = await sim.admin("support");
    setTotpKeys([]);
    try {
      const res = await admin.post("/admin/auth/totp/enrol", { password: PASSWORD });
      expect([res.status, res.body["reason"]]).toEqual([503, "totp_unavailable"]);
      expect(await db().selectFrom("admin_totp_pending").selectAll().where("admin_id", "=", admin.id).execute()).toEqual([]);
    } finally {
      setTotpKeys([totpKeyFrom(sim.env.ADMIN_TOTP_KEY)!]);
    }
  });

  it("the enrol token is never in the server log or the audit (a real logger)", async () => {
    const database = await freshDatabase();
    const lines: string[] = [];
    const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "totp-logs".padEnd(48, "t"), ADMIN_TOTP_KEY: randomBytes(32).toString("base64") });
    const app = await buildApp({ env, logger: { stream: new Writable({ write: (c, _e, done) => (lines.push(String(c)), done()) }) }, db: database.db });
    try {
      const email = "logs@movera.test";
      const { adminId } = await createAdmin(database.db, { email, name: "Logs", role: "support" }, new Date());
      const link = await createSetupLink({ db: database.db, jwtSecret: "unused", panelUrl: "https://admin.example.test/live/" }, adminId, "e2e");
      await database.db.insertInto("admin_security_settings").values({ id: 1, totp_required: true, updated_at: new Date() }).execute();
      const setup = await app.inject({ method: "POST", url: "/api/v1/admin/auth/setup-password", payload: { setupToken: new URL(link.url).hash.replace("#token=", ""), password: PASSWORD } });
      const token = tokenOf(setup.json());
      expect(token.length).toBeGreaterThan(40);
      const start = await app.inject({ method: "POST", url: "/api/v1/admin/auth/totp/enrol", headers: { authorization: `Bearer ${token}` }, payload: {} });
      expect(start.statusCode).toBe(200);
      const all = lines.join("\n");
      expect(all.length).toBeGreaterThan(0);
      expect(all).not.toContain(token);
      expect(all).not.toContain(token.split(".")[2]!);
      expect(all).not.toContain(String(start.json().secret));
      expect(JSON.stringify(await database.db.selectFrom("admin_audit").selectAll().execute())).not.toContain(token.split(".")[2]!);
    } finally {
      await app.close();
      await database.drop();
      setTotpKeys([totpKeyFrom(sim.env.ADMIN_TOTP_KEY)!]);
    }
  });

  it("staging robot: ADMIN_TEST_EMAIL + ADMIN_TEST_TOTP_SECRET → enrolled at start; a code computed from the secret signs it in", async () => {
    const secret = "JBSWY3DPEHPK3PXPJBSWY3DP";
    const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: sim.database.url, JWT_SECRET: sim.env.JWT_SECRET!, ADMIN_TOTP_KEY: sim.env.ADMIN_TOTP_KEY!, ADMIN_TEST_EMAIL: "robot@movera.test", ADMIN_TEST_TOTP_SECRET: secret, ADMIN_PANEL_URL: "https://admin.example.test/live/" });
    const log: Array<{ message: string; data: Record<string, unknown> }> = [];
    await prepareTestWeek(db(), env, { info: (data, message) => log.push({ data, message }) }, { now: sim.clock.now });
    const robot = await db().selectFrom("admins").select("admin_id").where("email", "=", "robot@movera.test").executeTakeFirstOrThrow();
    expect(await db().selectFrom("admin_totp").select("admin_id").where("admin_id", "=", robot.admin_id).execute()).toHaveLength(1);
    expect(JSON.stringify(log)).not.toContain(secret);
    const link = log.find((l) => l.message.startsWith("admin password link") && l.data["admin"] === "test")?.data["setupLink"];
    expect(typeof link).toBe("string");
    await sim.request("POST", "/admin/auth/setup-password", undefined, { setupToken: new URL(String(link)).hash.replace("#token=", ""), password: PASSWORD }, { key: null });
    later(31);
    expect((await signIn("robot@movera.test", { totpCode: codeOf(secret) })).status).toBe(200);
  });
});

/* ---- Fable step 3 fix round F1–F5 ---- */
const me = (token: string) => sim.request("GET", "/admin/auth/me", token);
const refresh = (refreshToken: string) => sim.request("POST", "/admin/auth/refresh", undefined, { refreshToken }, { key: null });
async function secondSession(email: string, secret?: string) {
  if (secret) later(31);
  const res = await signIn(email, secret ? { totpCode: codeOf(secret) } : {});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { access: String(res.body["accessToken"]), refresh: String(res.body["refreshToken"]) };
}

describe("F1: a setup / reset link never opens a session for an ENROLLED admin", () => {
  it("saves the password, uses the link, opens NO session: 401 totp_required; then password + code signs in", async () => {
    const admin = await sim.admin("support");
    const { secret } = await enrol(admin);
    const link = await createLink(sim, admin.id);
    const before = await db().selectFrom("auth_sessions").select("session_id").where("subject_id", "=", admin.id).execute();
    const res = await sim.request("POST", "/admin/auth/setup-password", undefined, { setupToken: link, password: "another long password" }, { key: null });
    expect([res.status, res.body["reason"]]).toEqual([401, "totp_required"]);
    expect(res.body["accessToken"]).toBeUndefined();
    const after = await db().selectFrom("auth_sessions").select("session_id").where("subject_id", "=", admin.id).execute();
    expect(after.length).toBe(before.length);
    expect((await sim.request("POST", "/admin/auth/setup-password", undefined, { setupToken: link, password: "another long password" }, { key: null })).status).toBe(410);
    later(31);
    expect((await sim.request("POST", "/admin/auth/sign-in", undefined, { email: admin.login, password: "another long password", totpCode: codeOf(secret) }, { key: null })).status).toBe(200);
  });
});

describe("F2: sessions opened with a password only end", () => {
  it("(a) switch ON ends every session of every admin who is NOT enrolled (refresh too); the enrolled caller keeps his", async () => {
    const superB = await sim.admin("super");
    const { secret } = await enrol(superB);
    const plain = await sim.admin("support");
    const plainSession = await secondSession(plain.login);
    await setRequired(superB, secret, true);
    expect((await me(plain.token)).status).toBe(401);
    expect((await me(plainSession.access)).status).toBe(401);
    expect((await refresh(plainSession.refresh)).status).toBe(401);
    expect((await superB.get("/admin/auth/me")).status).toBe(200);
    await setRequired(superB, secret, false);
  });

  it("(b) enrolling through a session ends that admin's OTHER sessions", async () => {
    const admin = await sim.admin("support");
    const other = await secondSession(admin.login);
    await enrol(admin);
    expect((await me(other.access)).status).toBe(401);
    expect((await refresh(other.refresh)).status).toBe(401);
    expect((await admin.get("/admin/auth/me")).status).toBe(200);
  });

  it("(c) a reset (panel or CLI) ends the target's sessions", async () => {
    const superB = await sim.admin("super");
    const { secret } = await enrol(superB);
    const target = await sim.admin("support");
    const t = await enrol(target);
    const s1 = await secondSession(target.login, t.secret);
    expect((await superB.post(`/admin/agents/${target.id}/totp/reset`, { totpCode: codeOf(secret), reason: "lost phone" })).status).toBe(204);
    expect((await me(s1.access)).status).toBe(401);
    expect((await refresh(s1.refresh)).status).toBe(401);
    const s2 = await secondSession(target.login);
    const again = await target.sim.request("POST", "/admin/auth/totp/enrol", s2.access, { password: PASSWORD }, { key: randomBytes(8).toString("hex") });
    const sec2 = String(again.body["secret"]);
    expect((await target.sim.request("POST", "/admin/auth/totp/enrol/confirm", s2.access, { code: codeOf(sec2) }, { key: randomBytes(8).toString("hex") })).status).toBe(200);
    expect(await resetTotpByEmail(db(), target.login, sim.clock.now)).toBe(true);
    expect((await me(s2.access)).status).toBe(401);
  });
});

describe("F3: setting up an authenticator through a session needs the password", () => {
  it("no password → 400; a wrong one → 401 and counts for the lock; locked → 429; the right one works", async () => {
    const admin = await sim.admin("support");
    expect((await admin.post("/admin/auth/totp/enrol", {})).status).toBe(400);
    const wrong = await admin.post("/admin/auth/totp/enrol", { password: "not the password" });
    expect([wrong.status, wrong.body["reason"]]).toEqual([401, "invalid_credentials"]);
    expect(await db().selectFrom("admin_sign_in_failures").selectAll().where("email", "=", admin.login).execute()).toHaveLength(1);
    for (let i = 0; i < 4; i++) await admin.post("/admin/auth/totp/enrol", { password: "not the password" });
    const locked = await admin.post("/admin/auth/totp/enrol", { password: PASSWORD });
    expect([locked.status, locked.body["reason"]]).toEqual([429, "sign_in_locked"]);
    await db().deleteFrom("admin_sign_in_failures").execute();
    expect((await admin.post("/admin/auth/totp/enrol", { password: PASSWORD })).status).toBe(200);
  });
});

describe("F4 small", () => {
  it("reset of an unknown admin = 404 admin_not_found, also for a super admin limited to one zone (no zone leak)", async () => {
    for (const zones of [undefined, ["Z001"]]) {
      const superB = await sim.admin("super", zones);
      const { secret } = await enrol(superB);
      const res = await superB.post("/admin/agents/adm_nobody_here/totp/reset", { totpCode: codeOf(secret), reason: "lost phone" });
      expect([res.status, res.body["reason"]]).toEqual([404, "admin_not_found"]);
      later(31);
    }
  });

  it("an enrolled admin whose secret cannot be opened (key missing / changed): 503 totp_unavailable + one log line without the secret; a recovery code still signs in", async () => {
    const admin = await sim.admin("support");
    const { secret, recoveryCodes } = await enrol(admin);
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    setTotpKeys([totpKeyFrom(randomBytes(32).toString("base64"))!]);
    try {
      const res = await signIn(admin.login, { totpCode: codeOf(secret) });
      expect([res.status, res.body["reason"]]).toEqual([503, "totp_unavailable"]);
      expect(lines.filter((l) => l.includes("totp_secret_unreadable"))).toHaveLength(1);
      expect(lines.join("\n")).not.toContain(secret);
      setTotpKeys([]);
      const viaRecovery = await signIn(admin.login, { recoveryCode: recoveryCodes[0]! });
      expect(viaRecovery.status, JSON.stringify(viaRecovery.body)).toBe(200);
    } finally {
      console.error = original;
      setTotpKeys([totpKeyFrom(sim.env.ADMIN_TOTP_KEY)!]);
    }
  });
});

describe("F5: the server starts WITHOUT ADMIN_TOTP_KEY, also in production", () => {
  it("env: production without the key is valid; a wrong-format key is still a start error; the robot secret is still refused in production", () => {
    const base = { MOVERA_ENV: "production", DATABASE_URL: "postgres://x@y/z?sslmode=require", JWT_SECRET: "p".repeat(40), DOCUMENT_FILES_KEY: Buffer.alloc(32).toString("base64") };
    expect(readEnv(base).ADMIN_TOTP_KEY).toBeUndefined();
    expect(() => readEnv({ ...base, ADMIN_TOTP_KEY: "not-32-bytes" })).toThrow(/ADMIN_TOTP_KEY/);
    expect(() => readEnv({ ...base, ADMIN_TEST_TOTP_SECRET: "JBSWY3DPEHPK3PXP" })).toThrow(/ADMIN_TEST_TOTP_SECRET/);
  });

  it("no key: ONE startup warning (no secret); enrol 503; switch ON 503 even for an enrolled super admin; OFF still possible (with a recovery code)", async () => {
    const database = await freshDatabase();
    const lines: string[] = [];
    const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "totp-nokey".padEnd(48, "t") });
    const app = await buildApp({ env, logger: { stream: new Writable({ write: (c, _e, done) => (lines.push(String(c)), done()) }) }, db: database.db });
    try {
      expect(lines.filter((l) => l.includes("ADMIN_TOTP_KEY"))).toHaveLength(1);
    } finally {
      await app.close();
      await database.drop();
      setTotpKeys([totpKeyFrom(sim.env.ADMIN_TOTP_KEY)!]);
    }
    const superB = await sim.admin("super");
    const { secret, recoveryCodes } = await enrol(superB);
    await setRequired(superB, secret, true);
    setTotpKeys([]);
    try {
      const on = await superB.put("/admin/security/two-factor", { required: true, totpCode: "123456" });
      expect([on.status, on.body["reason"]]).toEqual([503, "totp_unavailable"]);
      const off = await superB.put("/admin/security/two-factor", { required: false, recoveryCode: recoveryCodes[1]!, reason: "key lost" });
      expect(off.status, JSON.stringify(off.body)).toBe(200);
      expect(off.body["required"]).toBe(false);
    } finally {
      setTotpKeys([totpKeyFrom(sim.env.ADMIN_TOTP_KEY)!]);
    }
  });

  it("no key: enrol through a session answers 503 totp_unavailable and nothing is stored", async () => {
    const admin = await sim.admin("support");
    setTotpKeys([]);
    try {
      const res = await admin.post("/admin/auth/totp/enrol", { password: PASSWORD });
      expect([res.status, res.body["reason"]]).toEqual([503, "totp_unavailable"]);
    } finally {
      setTotpKeys([totpKeyFrom(sim.env.ADMIN_TOTP_KEY)!]);
    }
  });
});

describe("F6: wrong fresh codes on the switch and the reset count for the sign-in lock (one lock)", () => {
  const wrongOf = (secret: string) => (codeOf(secret) === "000000" ? "111111" : "000000");
  it("switch: 5 wrong codes → the right code is refused 429; the failures survive the rollback; his sign-in is locked too", async () => {
    const superB = await sim.admin("super");
    const { secret } = await enrol(superB);
    for (let i = 0; i < 5; i++) {
      const r = await superB.put("/admin/security/two-factor", { required: true, totpCode: wrongOf(secret) });
      expect([r.status, r.body["reason"]]).toEqual([403, "invalid_totp_code"]);
    }
    expect(await db().selectFrom("admin_sign_in_failures").selectAll().where("email", "=", superB.login).execute()).toHaveLength(5);
    const locked = await superB.put("/admin/security/two-factor", { required: true, totpCode: codeOf(secret) });
    expect([locked.status, locked.body["reason"]]).toEqual([429, "sign_in_locked"]);
    expect((await signIn(superB.login, { totpCode: codeOf(secret) })).body["reason"]).toBe("sign_in_locked");
    expect((await db().selectFrom("admin_security_settings").select("totp_required").executeTakeFirst())?.totp_required ?? false).toBe(false);
  });

  it("reset: 5 wrong codes → the right code is refused 429 and nothing is reset", async () => {
    const superB = await sim.admin("super");
    const { secret } = await enrol(superB);
    const target = await sim.admin("support");
    await enrol(target);
    for (let i = 0; i < 5; i++) expect((await superB.post(`/admin/agents/${target.id}/totp/reset`, { totpCode: wrongOf(secret), reason: "lost phone" })).status).toBe(403);
    const locked = await superB.post(`/admin/agents/${target.id}/totp/reset`, { totpCode: codeOf(secret), reason: "lost phone" });
    expect([locked.status, locked.body["reason"]]).toEqual([429, "sign_in_locked"]);
    expect(await db().selectFrom("admin_totp").select("admin_id").where("admin_id", "=", target.id).execute()).toHaveLength(1);
  });
});
