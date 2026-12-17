import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { EMAIL_CODE } from "../../src/auth/accountChange.js";
import { OTP, TEST_CODE } from "../../src/auth/service.js";
import { seedTestPhones } from "../../src/auth/testPhones.js";
import { readEnv } from "../../src/env.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { FakeCodeSms, setSmsSignIn } from "../support/smsSignIn.js";

/**
 * P1 step 2d (Fable, owner rule "everything found gets done"):
 * (1) the account PHONE change counts wrong codes per account over the hour across new codes, like the e-mail change
 *     (contract auth accountChange "Wrong tries carry over a restart (5 per hour, auth.otp)"); while at 5 the start is
 *     refused BEFORE any SMS: 429 otp_too_many_attempts with the real wait. The sign-in OTP flow is not touched.
 * (2) on both account changes the 5th wrong code itself answers 429 otp_too_many_attempts (counted first), as sign-in
 *     does; a RIGHT code on the 5th try still works.
 */
let database: TestDatabase;
let app: FastifyInstance;
const sms = new FakeCodeSms();
const clock = { now: new Date("2026-12-16T15:00:00Z") };
const advance = (seconds: number) => (clock.now = new Date(clock.now.getTime() + seconds * 1000));
const PHONES = Array.from({ length: 24 }, (_, i) => `+467017436${String(i).padStart(2, "0")}`);
let nextPhone = 0;
const freshPhone = () => PHONES[nextPhone++]!;
let se = 0;
/** A real (not test) Swedish mobile number of the fiction range: its code goes out by the (fake) SMS company. */
const realSE = () => `+467017${52000 + ++se}`;
const mails: { to: string; text: string }[] = [];
const email = { name: "fake", send: async (m: { to: string; text: string }) => (mails.push(m), { accepted: true, status: 200 }) };

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db, PHONES);
  const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "account-tries-2d".padEnd(48, "f"), RATE_LIMIT_WRITES_PER_ADDRESS_PER_MINUTE: "0", RATE_LIMIT_WRITES_PER_USER_PER_MINUTE: "0" });
  app = await buildApp({ env, logger: false, db: database.db, clock: () => clock.now, email, signInSms: sms } as Parameters<typeof buildApp>[0]);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  advance(25 * 3600);
  mails.length = 0;
  sms.sent.length = 0;
  await setSmsSignIn(database.db, "SE", { enabled: true }, clock.now);
});

const headers = (t: string) => ({ "content-type": "application/json", authorization: `Bearer ${t}` });
const post = (url: string, payload: object, t?: string) => app.inject({ method: "POST", url: `/api/v1${url}`, headers: t ? headers(t) : { "content-type": "application/json" }, payload });
async function signIn(phone: string, as: "rider" | "driver" = "rider"): Promise<string> {
  advance(61);
  const c = (await post("/auth/otp/request", { phone, app: as })).json();
  const v = await post("/auth/otp/verify", { phone, sessionId: c.sessionId, code: TEST_CODE });
  expect(v.statusCode, v.body).toBe(200);
  return v.json().accessToken as string;
}
const wrongFor = (code: string) => (code === "0".repeat(code.length) ? "1".repeat(code.length) : "0".repeat(code.length));
const phoneStart = (me: string, phone: string) => post("/account/phone/change", { phone }, me);
const phoneVerify = (me: string, phone: string, sessionId: string, code: string) => post("/account/phone/verify", { phone, sessionId, code }, me);

describe.each(["rider", "driver"] as const)("2d (1) %s phone change: wrong codes count per account over the hour", (as) => {
  it("5 wrong → a new start is 429 otp_too_many_attempts with the real wait and NO SMS; after the hour it sends again", async () => {
    const own = freshPhone();
    const me = await signIn(own, as);
    const target = realSE();
    const s = await phoneStart(me, target);
    expect(s.statusCode, s.body).toBe(200);
    expect(sms.sent).toHaveLength(1);
    const wrong = wrongFor(sms.lastCode());
    for (let i = 1; i <= OTP.maxAttempts; i++) expect((await phoneVerify(me, target, s.json().sessionId, wrong)).statusCode).toBe(i < OTP.maxAttempts ? 400 : 429);
    advance(OTP.retryAfterSeconds + 1);
    for (const phone of [target, realSE()]) {
      const again = await phoneStart(me, phone);
      expect(again.statusCode, again.body).toBe(429);
      expect(again.json()).toMatchObject({ code: "rate_limited", reason: "otp_too_many_attempts" });
      const wait = Number(again.headers["retry-after"]);
      expect(wait).toBeGreaterThan(3600 - 200);
      expect(wait).toBeLessThanOrEqual(3600 - OTP.retryAfterSeconds);
    }
    expect(sms.sent).toHaveLength(1);
    advance(3600);
    const fresh = await signIn(own, as);
    const later = await phoneStart(fresh, target);
    expect(later.statusCode, later.body).toBe(200);
    expect(sms.sent).toHaveLength(2);
    expect((await phoneVerify(fresh, target, later.json().sessionId, sms.lastCode())).statusCode).toBe(200);
  });

  it("4 wrong, a new code, then ONE more wrong is the 5th (429), and the right code after it is refused too", async () => {
    const me = await signIn(freshPhone(), as);
    const target = realSE();
    const s = (await phoneStart(me, target)).json();
    const wrong = wrongFor(sms.lastCode());
    for (let i = 0; i < OTP.maxAttempts - 1; i++) expect((await phoneVerify(me, target, s.sessionId, wrong)).statusCode).toBe(400);
    advance(OTP.retryAfterSeconds + 1);
    const again = await phoneStart(me, target);
    expect(again.statusCode, again.body).toBe(200);
    const right = sms.lastCode();
    const fifth = await phoneVerify(me, target, again.json().sessionId, wrongFor(right));
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json()).toMatchObject({ reason: "otp_too_many_attempts" });
    expect((await phoneVerify(me, target, again.json().sessionId, right)).statusCode).toBe(429);
  });

  it("another account's wrong codes on the same new number do not count for this account", async () => {
    const other = await signIn(freshPhone(), as);
    const me = await signIn(freshPhone(), as);
    const target = realSE();
    const s = (await phoneStart(other, target)).json();
    const wrong = wrongFor(sms.lastCode());
    for (let i = 0; i < OTP.maxAttempts; i++) await phoneVerify(other, target, s.sessionId, wrong);
    advance(OTP.retryAfterSeconds + 1);
    const mine = await phoneStart(me, target);
    expect(mine.statusCode, mine.body).toBe(200);
    expect((await phoneVerify(me, target, mine.json().sessionId, sms.lastCode())).statusCode).toBe(200);
  });
});

describe("2d (2) the 5th wrong code answers 429 on both account changes; a right 5th code works", () => {
  const knownCode = (challengeId: string) =>
    database.db.updateTable("email_changes").set({ code_sha256: createHash("sha256").update(`${challengeId}:4242`).digest("hex") }).where("challenge_id", "=", challengeId).execute();

  it("e-mail: wrong 1–4 are 400, the 5th is 429 otp_too_many_attempts", async () => {
    const me = await signIn(freshPhone());
    const s = (await post("/account/email/change", { email: "fifth-2d@example.se" }, me)).json();
    for (let i = 1; i <= OTP.maxAttempts; i++) {
      const r = await post("/account/email/verify", { challengeId: s.challengeId, code: "000000" }, me);
      expect(r.statusCode).toBe(i < OTP.maxAttempts ? 400 : 429);
      if (i === OTP.maxAttempts) expect(r.json()).toMatchObject({ reason: "otp_too_many_attempts" });
    }
  });

  it("e-mail: 4 wrong, then the RIGHT code on the 5th try saves the address", async () => {
    const me = await signIn(freshPhone());
    const s = (await post("/account/email/change", { email: "right5-2d@example.se" }, me)).json();
    await knownCode(s.challengeId);
    for (let i = 0; i < OTP.maxAttempts - 1; i++) expect((await post("/account/email/verify", { challengeId: s.challengeId, code: "000000" }, me)).statusCode).toBe(400);
    const ok = await post("/account/email/verify", { challengeId: s.challengeId, code: "4242" }, me);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ email: "right5-2d@example.se" });
    expect(EMAIL_CODE.expiresSeconds).toBeGreaterThan(0);
  });

  it("phone: 4 wrong, then the RIGHT code on the 5th try saves the number", async () => {
    const me = await signIn(freshPhone());
    const target = realSE();
    const s = (await phoneStart(me, target)).json();
    const right = sms.lastCode();
    for (let i = 0; i < OTP.maxAttempts - 1; i++) expect((await phoneVerify(me, target, s.sessionId, wrongFor(right))).statusCode).toBe(400);
    const ok = await phoneVerify(me, target, s.sessionId, right);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ phone: target });
  });
});

describe("2d notes N1 / N3 (Fable): the 429 at the limit gives the REAL wait; parallel wrong codes never pass 5", () => {
  it("N1 phone: the 5th wrong code answers 'Try again later' with the wait until the hour frees (not the 60 s resend wait)", async () => {
    const me = await signIn(freshPhone());
    const target = realSE();
    const s = (await phoneStart(me, target)).json();
    const wrong = wrongFor(sms.lastCode());
    for (let i = 0; i < OTP.maxAttempts - 1; i++) await phoneVerify(me, target, s.sessionId, wrong);
    advance(20);
    const fifth = await phoneVerify(me, target, s.sessionId, wrong);
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json()).toMatchObject({ reason: "otp_too_many_attempts", message: "Too many wrong codes. Try again later." });
    const wait = Number(fifth.headers["retry-after"]);
    expect(wait).toBeGreaterThan(3600 - 200);
    expect(wait).toBeLessThanOrEqual(3600 - 20);
  });

  it("N1 e-mail: the 5th wrong code answers 'Try again later' with the wait until the hour frees", async () => {
    const me = await signIn(freshPhone());
    const s = (await post("/account/email/change", { email: "n1-2d@example.se" }, me)).json();
    for (let i = 0; i < OTP.maxAttempts - 1; i++) await post("/account/email/verify", { challengeId: s.challengeId, code: "000000" }, me);
    advance(60);
    const fifth = await post("/account/email/verify", { challengeId: s.challengeId, code: "000000" }, me);
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json()).toMatchObject({ reason: "otp_too_many_attempts", message: "Too many wrong codes. Try again later." });
    const wait = Number(fifth.headers["retry-after"]);
    expect(wait).toBeGreaterThan(3600 - 120);
    expect(wait).toBeLessThanOrEqual(3600 - 60);
  });

  it("N3: 12 wrong codes sent AT ONCE on two live change codes of one account: at most 5 are counted (4 × 400, the rest 429)", async () => {
    const me = await signIn(freshPhone());
    const a = realSE();
    const sa = (await phoneStart(me, a)).json();
    const wa = wrongFor(sms.lastCode());
    const b = realSE();
    const sb = (await phoneStart(me, b)).json();
    const wb = wrongFor(sms.lastCode());
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? phoneVerify(me, a, sa.sessionId, wa) : phoneVerify(me, b, sb.sessionId, wb))));
    const codes = answers.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 400).length).toBe(OTP.maxAttempts - 1);
    expect(codes.filter((c) => c === 429).length).toBe(12 - (OTP.maxAttempts - 1));
    const counted = await database.db.selectFrom("otp_sessions").select((eb) => eb.fn.sum<string>("attempts").as("n")).where("session_id", "in", [sa.sessionId, sb.sessionId]).executeTakeFirstOrThrow();
    expect(Number(counted.n)).toBe(OTP.maxAttempts);
  });
});

