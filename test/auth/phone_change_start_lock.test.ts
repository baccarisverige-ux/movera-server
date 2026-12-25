import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { STARTS_PER_HOUR } from "../../src/auth/accountChange.js";
import { TEST_CODE } from "../../src/auth/service.js";
import { seedTestPhones } from "../../src/auth/testPhones.js";
import { readEnv } from "../../src/env.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { FakeCodeSms, setSmsSignIn } from "../support/smsSignIn.js";

// Phone change: the starts of one account are counted and stored one at a time, so the hourly limit is exact.
let database: TestDatabase;
let app: FastifyInstance;
const sms = new FakeCodeSms();
const clock = { now: new Date("2026-12-16T15:00:00Z") };
const OWN = "+46701740611";
const OTHER = "+46701740612";

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db, [OWN, OTHER]);
  const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "audit-f1-phone".padEnd(48, "f"), RATE_LIMIT_WRITES_PER_ADDRESS_PER_MINUTE: "0", RATE_LIMIT_WRITES_PER_USER_PER_MINUTE: "0" });
  app = await buildApp({ env, logger: false, db: database.db, clock: () => clock.now, signInSms: sms } as Parameters<typeof buildApp>[0]);
  await setSmsSignIn(database.db, "SE", { enabled: true }, clock.now);
});
afterAll(async () => { await app.close(); await database.drop(); });

const post = (url: string, payload: object, t?: string) => app.inject({ method: "POST", url: `/api/v1${url}`, headers: { "content-type": "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}) }, payload });

describe("phone change start limit", () => {
  it("at most STARTS_PER_HOUR starts and SMS per hour, also for starts at the same moment", async () => {
    const c = (await post("/auth/otp/request", { phone: OWN, app: "rider" })).json();
    const me = (await post("/auth/otp/verify", { phone: OWN, sessionId: c.sessionId, code: TEST_CODE })).json().accessToken as string;
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => post("/account/phone/change", { phone: `+467017406${50 + i}` }, me)));
    const ok = answers.filter((a) => a.statusCode === 200).length;
    expect(ok).toBeLessThanOrEqual(STARTS_PER_HOUR);
    expect(sms.sent.length).toBeLessThanOrEqual(STARTS_PER_HOUR);
  });
  it("a number that has an account counts the same and gets the same answer", async () => {
    const c = (await post("/auth/otp/request", { phone: OTHER, app: "rider" })).json();
    const me = (await post("/auth/otp/verify", { phone: OTHER, sessionId: c.sessionId, code: TEST_CODE })).json().accessToken as string;
    const sentBefore = sms.sent.length;
    const answers = await Promise.all(Array.from({ length: 10 }, () => post("/account/phone/change", { phone: OWN }, me)));
    const ok = answers.filter((a) => a.statusCode === 200);
    const refused = answers.filter((a) => a.statusCode !== 200).map((a) => [a.statusCode, a.json().reason]);
    expect(ok.length).toBe(STARTS_PER_HOUR);
    expect(refused).toEqual(Array.from({ length: 10 - STARTS_PER_HOUR }, () => [429, "change_too_many"]));
    for (const a of ok) expect(Object.keys(a.json()).sort()).toEqual(["codeLength", "expiresAt", "requestId", "retryAfterSeconds", "sessionId"]);
    expect(sms.sent.length).toBe(sentBefore);
  });
});
