import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { EMAIL_CODE } from "../../src/auth/accountChange.js";
import { OTP, TEST_CODE } from "../../src/auth/service.js";
import { seedTestPhones } from "../../src/auth/testPhones.js";
import { readEnv } from "../../src/env.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * P1 step 2c (Fable, live bug on main): wrong e-mail change codes carry over to a new challenge for the hour ("a restart
 * never resets them"), but the start still SENT a new code, so after 5 wrong codes every new e-mail held a code that could
 * never work. Now, while the carried-over wrong tries are at auth.otp.maxAttempts, the start refuses BEFORE any challenge
 * is stored and before anything is sent: 429 rate_limited reason otp_too_many_attempts, retryAfterSeconds = until the
 * hour frees. The same answer for any address (also one verified on another account): the lock is the account's own.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-16T15:00:00Z") };
const advance = (seconds: number) => (clock.now = new Date(clock.now.getTime() + seconds * 1000));
const PHONES = Array.from({ length: 12 }, (_, i) => `+467017426${String(i).padStart(2, "0")}`);
let nextPhone = 0;
const freshPhone = () => PHONES[nextPhone++]!;
const mails: { to: string; text: string }[] = [];
const email = { name: "fake", send: async (m: { to: string; text: string }) => (mails.push(m), { accepted: true, status: 200 }) };

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db, PHONES);
  const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "locked-start-2c".padEnd(48, "f") });
  app = await buildApp({ env, logger: false, db: database.db, clock: () => clock.now, email } as Parameters<typeof buildApp>[0]);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(() => {
  advance(2 * 3600);
  mails.length = 0;
});

const headers = (t: string) => ({ "content-type": "application/json", authorization: `Bearer ${t}` });
const post = (url: string, payload: object, t?: string) => app.inject({ method: "POST", url: `/api/v1${url}`, headers: t ? headers(t) : { "content-type": "application/json" }, payload });
async function signIn(phone: string, as: "rider" | "driver"): Promise<string> {
  advance(61);
  const c = (await post("/auth/otp/request", { phone, app: as })).json();
  const v = await post("/auth/otp/verify", { phone, sessionId: c.sessionId, code: TEST_CODE });
  expect(v.statusCode, v.body).toBe(200);
  return v.json().accessToken as string;
}
/** 5 wrong codes on one e-mail challenge (the account change verify answers 400 to each; the try after them is 429). */
async function fiveWrong(me: string, address: string) {
  const s = await post("/account/email/change", { email: address }, me);
  expect(s.statusCode, s.body).toBe(200);
  for (let i = 1; i <= OTP.maxAttempts + 1; i++) {
    const r = await post("/account/email/verify", { challengeId: s.json().challengeId, code: "000000" }, me);
    expect(r.statusCode).toBe(i <= OTP.maxAttempts ? 400 : 429);
  }
}

describe.each(["rider", "driver"] as const)("2c %s: a start while the wrong tries are at the limit sends nothing", (as) => {
  it("5 wrong codes → a new start is 429 otp_too_many_attempts with the real wait, nothing stored, nothing sent; after the hour it works", async () => {
    const phone = freshPhone();
    const me = await signIn(phone, as);
    await fiveWrong(me, `${as}-a@example.se`);
    expect(mails).toHaveLength(1);
    advance(EMAIL_CODE.retryAfterSeconds + 1);
    const rows = async () => Number((await database.db.selectFrom("email_changes").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n);
    const before = await rows();
    for (const address of [`${as}-a@example.se`, `${as}-other@example.se`]) {
      const again = await post("/account/email/change", { email: address }, me);
      expect(again.statusCode).toBe(429);
      expect(again.json()).toMatchObject({ code: "rate_limited", reason: "otp_too_many_attempts" });
      // retryAfterSeconds goes out as the Retry-After header (http/errors.ts).
      const wait = Number(again.headers["retry-after"]);
      // The first challenge was made 91 s + the 61 s sign-in ago at most: the hour frees in about 3600 − 91 s.
      expect(wait).toBeGreaterThan(3600 - 200);
      expect(wait).toBeLessThanOrEqual(3600 - EMAIL_CODE.retryAfterSeconds);
    }
    expect(mails).toHaveLength(1);
    expect(await rows()).toBe(before);
    advance(3600);
    // The access token of an hour ago has ended: signed in again (the same account), the hour of wrong tries is over.
    const fresh = await signIn(phone, as);
    const later = await post("/account/email/change", { email: `${as}-a@example.se` }, fresh);
    expect(later.statusCode, later.body).toBe(200);
    expect(mails).toHaveLength(2);
  });

  it("under the limit nothing changes: 4 wrong → a new start sends, and one more wrong code is the 5th (429)", async () => {
    const me = await signIn(freshPhone(), as);
    const s = await post("/account/email/change", { email: `${as}-b@example.se` }, me);
    for (let i = 0; i < OTP.maxAttempts - 1; i++) expect((await post("/account/email/verify", { challengeId: s.json().challengeId, code: "000000" }, me)).statusCode).toBe(400);
    advance(EMAIL_CODE.retryAfterSeconds + 1);
    const again = await post("/account/email/change", { email: `${as}-b@example.se` }, me);
    expect(again.statusCode).toBe(200);
    expect(mails).toHaveLength(2);
    // The 5th wrong code overall is the last one taken; the try after it is locked.
    expect((await post("/account/email/verify", { challengeId: again.json().challengeId, code: "000000" }, me)).statusCode).toBe(400);
    expect((await post("/account/email/verify", { challengeId: again.json().challengeId, code: "000000" }, me)).statusCode).toBe(429);
  });
});

describe("2c: the refusal tells nothing about the address", () => {
  it("an address verified on another account gets the same 429 as a free one, at once (no silent wait), nothing sent", async () => {
    const other = await signIn(freshPhone(), "rider");
    const otherId = (await app.inject({ method: "GET", url: "/api/v1/rider/me", headers: headers(other) })).json();
    expect(otherId).toBeTruthy();
    await database.db.updateTable("riders").set({ email: "taken-2c@example.se", email_verified_at: clock.now }).where("phone", "=", PHONES[nextPhone - 1]!).execute();
    const me = await signIn(freshPhone(), "rider");
    await fiveWrong(me, "mine-2c@example.se");
    advance(EMAIL_CODE.retryAfterSeconds + 1);
    const free = await post("/account/email/change", { email: "free-2c@example.se" }, me);
    const taken = await post("/account/email/change", { email: "taken-2c@example.se" }, me);
    expect([free.statusCode, taken.statusCode]).toEqual([429, 429]);
    const { requestId: _a, ...takenBody } = taken.json();
    const { requestId: _b, ...freeBody } = free.json();
    expect(takenBody).toEqual(freeBody);
    expect(Math.abs(Number(taken.headers["retry-after"]) - Number(free.headers["retry-after"]))).toBeLessThanOrEqual(1);
    expect(mails).toHaveLength(1);
  });
});

describe("2c facts: the phone change keeps no carry-over (unchanged)", () => {
  it("5 wrong codes on a phone change → a new start gives a fresh code that works", async () => {
    const me = await signIn(freshPhone(), "rider");
    const target = freshPhone();
    const s = (await post("/account/phone/change", { phone: target }, me)).json();
    for (let i = 1; i <= OTP.maxAttempts + 1; i++) expect((await post("/account/phone/verify", { phone: target, sessionId: s.sessionId, code: "000000" }, me)).statusCode).toBe(i <= OTP.maxAttempts ? 400 : 429);
    advance(OTP.retryAfterSeconds + 1);
    const again = await post("/account/phone/change", { phone: target }, me);
    expect(again.statusCode, again.body).toBe(200);
    expect((await post("/account/phone/verify", { phone: target, sessionId: again.json().sessionId, code: TEST_CODE }, me)).statusCode).toBe(200);
  });
});
