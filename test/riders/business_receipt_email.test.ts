import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { buildApp } from "../../src/app.js";
import { TEST_CODE } from "../../src/auth/service.js";
import { seedTestPhones } from "../../src/auth/testPhones.js";
import { readEnv } from "../../src/env.js";
import { businessReceiptAddressForRider, WORK_EMAIL } from "../../src/riders/businessReceiptEmail.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Payment screens D-5 (owner 2026-12-15, pictures 9a–9g; Fable P2 rulings 2026-12-16): a Business rider adds a work
 * e-mail for ride receipts. A 6-digit code goes to the address (10 minutes, a new one after 60 s, 5 wrong tries carried
 * over within the hour, 3 sent starts and 10 tries per hour per rider AND per address); the code is stored hashed; the
 * old verified address stays until the new one is verified; one function gives the verified address to the receipts.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-16T12:00:00Z") };
const advance = (seconds: number) => (clock.now = new Date(clock.now.getTime() + seconds * 1000));
const PHONES = Array.from({ length: 90 }, (_, i) => `+4670174${String(i + 800).padStart(4, "0")}`);
let nextPhone = 0;

/** The fake e-mail service: records every message; `accept` says whether it takes the next ones (no outbound call). */
const outbox: Array<{ to: string; subject: string; text: string }> = [];
const service = { accept: true as boolean | "throw" };
const email = {
  name: "fake",
  send: async (message: { to: string; subject: string; text: string }) => {
    outbox.push(message);
    if (service.accept === "throw") throw new Error("network down");
    return { accepted: service.accept, status: service.accept ? 200 : 403 };
  },
};
/** The address of the mockup, test data only. */
const WORK = "anna@company.se";

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db, PHONES);
  const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "d5-business-receipt-email".padEnd(48, "w") });
  app = await buildApp({ env, logger: false, db: database.db, clock: () => clock.now, email } as Parameters<typeof buildApp>[0]);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(() => {
  advance(2 * 3600);
  outbox.length = 0;
  service.accept = true;
});

const json = (t?: string) => ({ "content-type": "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}) });
const post = (url: string, payload: unknown, t?: string) => app.inject({ method: "POST", url: `/api/v1${url}`, headers: json(t), payload: payload as object });
const get = (url: string, headers: Record<string, string>) => app.inject({ method: "GET", url: `/api/v1${url}`, headers });

async function rider(existing?: string): Promise<{ token: string; id: string; h: Record<string, string>; phone: string }> {
  const phone = existing ?? PHONES[nextPhone++]!;
  advance(60);
  const c = (await post("/auth/otp/request", { phone, app: "rider" })).json();
  const tokens = (await post("/auth/otp/verify", { phone, sessionId: c.sessionId, code: TEST_CODE })).json();
  const h = { authorization: `Bearer ${tokens.accessToken}` };
  const me = (await get("/rider/profile", h)).json();
  return { token: tokens.accessToken, id: me.riderId, h, phone };
}
const start = (t: string, address: string) => post("/rider/business-receipt-email/start", { email: address }, t);
const verify = (t: string, challengeId: string, code: string) => post("/rider/business-receipt-email/verify", { challengeId, code }, t);
const state = async (h: Record<string, string>) => (await get("/rider/business-receipt-email", h)).json();
/** The code in the last e-mail the fake service got. */
const lastCode = () => /\b(\d{6})\b/.exec(outbox.at(-1)!.text)![1]!;
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

describe("work e-mail: add and verify", () => {
  it("starts empty; a start mails a 6-digit code valid 10 minutes, a new one after 60 s", async () => {
    const r = await rider();
    expect(await state(r.h)).toEqual({ verified: null, pending: null });
    const res = await start(r.token, "  Anna@Company.SE ");
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.delivery).toBe("sent");
    expect(body.expiresAt).toBe(new Date(clock.now.getTime() + WORK_EMAIL.expiresSeconds * 1000).toISOString());
    expect(body.resendAt).toBe(new Date(clock.now.getTime() + WORK_EMAIL.resendAfterSeconds * 1000).toISOString());
    expect(WORK_EMAIL).toMatchObject({ codeLength: 6, expiresSeconds: 600, resendAfterSeconds: 60, maxAttempts: 5, startsPerHour: 3, triesPerHour: 10 });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.to).toBe(WORK);
    expect(lastCode()).toMatch(/^\d{6}$/);
    expect(outbox[0]!.text).toContain("10 minutes");
    expect(await state(r.h)).toEqual({ verified: null, pending: { challengeId: body.challengeId, email: WORK, expiresAt: body.expiresAt, resendAt: body.resendAt } });
  });

  it("the code is stored hashed, never in clear", async () => {
    const r = await rider();
    const { challengeId } = (await start(r.token, WORK)).json();
    const code = lastCode();
    const row = await database.db.selectFrom("rider_business_receipt_email_challenges").selectAll().where("challenge_id", "=", challengeId).executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.code_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.email_sha256).toBe(createHash("sha256").update(WORK).digest("hex"));
  });

  it("the right code verifies the address; the code dies on verify", async () => {
    const r = await rider();
    const { challengeId } = (await start(r.token, WORK)).json();
    const code = lastCode();
    const ok = await verify(r.token, challengeId, code);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ email: WORK, verifiedAt: clock.now.toISOString() });
    expect(await state(r.h)).toEqual({ verified: { email: WORK, verifiedAt: clock.now.toISOString() }, pending: null });
    const again = await verify(r.token, challengeId, code);
    expect(again.statusCode).toBe(410);
    expect(again.json().code).toBe("otp_expired");
  });

  it("a bad address is refused (invalid_email) and sends nothing", async () => {
    const r = await rider();
    for (const bad of ["no-at-sign", "a@b", `${"x".repeat(195)}@ab.se`]) {
      const res = await start(r.token, bad);
      expect(res.statusCode).toBe(400);
      expect(res.json().reason).toBe("invalid_email");
    }
    expect(outbox).toHaveLength(0);
  });

  it("a wrong code says so; the 5th wrong try locks the code; wrong tries carry over to a new code", async () => {
    const r = await rider();
    const first = (await start(r.token, WORK)).json();
    const code = lastCode();
    for (let i = 0; i < 4; i++) {
      const res = await verify(r.token, first.challengeId, wrong(code));
      expect(res.statusCode).toBe(400);
      expect(res.json().reason).toBe("invalid_otp_code");
    }
    advance(61);
    const second = (await start(r.token, WORK)).json();
    expect((await verify(r.token, second.challengeId, wrong(lastCode()))).json().reason).toBe("invalid_otp_code");
    const locked = await verify(r.token, second.challengeId, lastCode());
    expect(locked.statusCode).toBe(429);
    expect(locked.json().reason).toBe("otp_too_many_attempts");
  });

  it("a code is dead after 10 minutes", async () => {
    const r = await rider();
    const { challengeId } = (await start(r.token, WORK)).json();
    advance(WORK_EMAIL.expiresSeconds);
    const res = await verify(r.token, challengeId, lastCode());
    expect(res.statusCode).toBe(410);
    expect(res.json().code).toBe("otp_expired");
  });

  it("a new code for the same address only after 60 s (otp_resend_too_soon + retryAfterSeconds)", async () => {
    const r = await rider();
    await start(r.token, WORK);
    advance(18);
    const soon = await start(r.token, WORK);
    expect(soon.statusCode).toBe(429);
    expect(soon.json().reason).toBe("otp_resend_too_soon");
    expect(soon.headers["retry-after"]).toBe("42");
    expect(outbox).toHaveLength(1);
    advance(42);
    expect((await start(r.token, WORK)).statusCode).toBe(202);
  });

  it("another rider's code is not this rider's (invalid_email_challenge)", async () => {
    const a = await rider();
    const b = await rider();
    const { challengeId } = (await start(a.token, WORK)).json();
    const res = await verify(b.token, challengeId, lastCode());
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("invalid_email_challenge");
    expect((await state(b.h)).verified).toBeNull();
  });

  it("Change: the verified address stays until the new one is verified", async () => {
    const r = await rider();
    const one = (await start(r.token, WORK)).json();
    await verify(r.token, one.challengeId, lastCode());
    const verifiedAt = clock.now.toISOString();
    advance(120);
    const two = (await start(r.token, "anna.b@company.se")).json();
    const pending = await state(r.h);
    expect(pending.verified).toEqual({ email: WORK, verifiedAt });
    expect(pending.pending.email).toBe("anna.b@company.se");
    expect(await businessReceiptAddressForRider(database.db, r.id)).toBe(WORK);
    await verify(r.token, two.challengeId, lastCode());
    expect((await state(r.h)).verified.email).toBe("anna.b@company.se");
    expect(await businessReceiptAddressForRider(database.db, r.id)).toBe("anna.b@company.se");
  });

  it("the e-mail service down: delivery pending_provider, never a server error, and it uses no sent place", async () => {
    const r = await rider();
    service.accept = "throw";
    const down = await start(r.token, WORK);
    expect(down.statusCode).toBe(202);
    expect(down.json().delivery).toBe("pending_provider");
    service.accept = true;
    for (const address of ["b1@company.se", "b2@company.se", "b3@company.se"]) {
      expect((await start(r.token, address)).json().delivery).toBe("sent");
    }
  });
});

describe("work e-mail: limits per rider and per address", () => {
  it("3 sent starts per hour per rider, then change_too_many", async () => {
    const r = await rider();
    for (const address of ["c1@company.se", "c2@company.se", "c3@company.se"]) expect((await start(r.token, address)).statusCode).toBe(202);
    const fourth = await start(r.token, "c4@company.se");
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json().reason).toBe("change_too_many");
    advance(3601);
    // The access token is older than an hour now: the same rider signs in again.
    const again = await rider(r.phone);
    expect(again.id).toBe(r.id);
    expect((await start(again.token, "c4@company.se")).statusCode).toBe(202);
  });

  it("10 tries per hour per rider, also when the service refuses every e-mail", async () => {
    const r = await rider();
    service.accept = false;
    for (let i = 0; i < 10; i++) expect((await start(r.token, `d${i}@company.se`)).json().delivery).toBe("pending_provider");
    const eleventh = await start(r.token, "d10@company.se");
    expect(eleventh.statusCode).toBe(429);
    expect(eleventh.json().reason).toBe("change_too_many");
  });

  it("3 sent starts per hour per ADDRESS across riders (no mail-bombing someone)", async () => {
    const target = "victim@company.se";
    for (let i = 0; i < 3; i++) {
      const r = await rider();
      expect((await start(r.token, target)).statusCode).toBe(202);
    }
    const r4 = await rider();
    const res = await start(r4.token, target);
    expect(res.statusCode).toBe(429);
    expect(res.json().reason).toBe("change_too_many");
    expect(outbox.filter((m) => m.to === target)).toHaveLength(3);
  });

  it("10 tries per hour per address across riders, counting refused sends", async () => {
    const target = "victim2@company.se";
    service.accept = false;
    for (let i = 0; i < 10; i++) {
      const r = await rider();
      expect((await start(r.token, target)).statusCode).toBe(202);
    }
    const r11 = await rider();
    const res = await start(r11.token, target);
    expect(res.statusCode).toBe(429);
    expect(res.json().reason).toBe("change_too_many");
  });
});

describe("work e-mail: who may call", () => {
  it("riders only: no token = 401", async () => {
    expect((await get("/rider/business-receipt-email", {})).statusCode).toBe(401);
    expect((await post("/rider/business-receipt-email/start", { email: WORK })).statusCode).toBe(401);
  });

  it("the receipts hook gives nothing before a verify (a pending code is not an address)", async () => {
    const r = await rider();
    expect(await businessReceiptAddressForRider(database.db, r.id)).toBeNull();
    await start(r.token, WORK);
    expect(await businessReceiptAddressForRider(database.db, r.id)).toBeNull();
  });
});

describe("work e-mail: a locked rider gets no new code (Fable D5-1 fix 1)", () => {
  it("after 5 wrong tries a start is refused before anything is stored or sent; after the hour it works again", async () => {
    const r = await rider();
    const first = (await start(r.token, WORK)).json();
    const code = lastCode();
    const firstAt = clock.now.getTime();
    for (let i = 0; i < WORK_EMAIL.maxAttempts; i++) await verify(r.token, first.challengeId, wrong(code));
    advance(61);
    const rowsBefore = await database.db.selectFrom("rider_business_receipt_email_challenges").select("challenge_id").where("rider_id", "=", r.id).execute();
    const mailsBefore = outbox.length;
    const refused = await start(r.token, WORK);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().reason).toBe("otp_too_many_attempts");
    // Until the code that took the 5th wrong try leaves the one-hour window.
    expect(Number(refused.headers["retry-after"])).toBe(Math.ceil((firstAt + 3_600_000 - clock.now.getTime()) / 1000));
    expect(outbox.length).toBe(mailsBefore);
    const rowsAfter = await database.db.selectFrom("rider_business_receipt_email_challenges").select("challenge_id").where("rider_id", "=", r.id).execute();
    expect(rowsAfter).toEqual(rowsBefore);
    // Another address is refused the same way (the lock is the rider's), and it uses no sent place.
    expect((await start(r.token, "other.address@company.se")).json().reason).toBe("otp_too_many_attempts");
    advance(3600);
    const again = await rider(r.phone);
    const fresh = (await start(again.token, WORK)).json();
    expect(fresh.delivery).toBe("sent");
    expect((await verify(again.token, fresh.challengeId, lastCode())).statusCode).toBe(200);
  });
});

describe("work e-mail: typed addresses are not kept for ever (Fable D5-1 fix 2)", () => {
  it("a start deletes this rider's code rows older than 24 hours", async () => {
    const r = await rider();
    await start(r.token, "old.one@company.se");
    advance(25 * 3600);
    const again = await rider(r.phone);
    await start(again.token, "new.one@company.se");
    const rows = await database.db.selectFrom("rider_business_receipt_email_challenges").select("email").where("rider_id", "=", r.id).execute();
    expect(rows.map((row) => row.email)).toEqual(["new.one@company.se"]);
  });

  it("a verify deletes this rider's rows for OTHER addresses once they are outside the hour; rows inside the hour stay", async () => {
    const r = await rider();
    await start(r.token, "typo.one@company.se");
    advance(3601);
    const r2 = await rider(r.phone);
    await start(r2.token, "typo.two@company.se");
    advance(61);
    const right = (await start(r2.token, WORK)).json();
    await verify(r2.token, right.challengeId, lastCode());
    const rows = await database.db.selectFrom("rider_business_receipt_email_challenges").select("email").where("rider_id", "=", r.id).orderBy("created_at").execute();
    expect(rows.map((row) => row.email)).toEqual(["typo.two@company.se", WORK]);
  });

  it("the cleanup never resets a limit: rows inside the hour still count per rider and per address", async () => {
    const r = await rider();
    for (const address of ["e1@company.se", "e2@company.se"]) await start(r.token, address);
    const right = (await start(r.token, WORK)).json();
    await verify(r.token, right.challengeId, lastCode());
    const fourth = await start(r.token, "e4@company.se");
    expect(fourth.statusCode).toBe(429);
    expect(fourth.json().reason).toBe("change_too_many");
    const target = "shared.target@company.se";
    for (let i = 0; i < 3; i++) {
      const other = await rider();
      const s1 = (await start(other.token, target)).json();
      await verify(other.token, s1.challengeId, lastCode());
    }
    const late = await rider();
    expect((await start(late.token, target)).json().reason).toBe("change_too_many");
  });
});

describe("work e-mail: admin, read only", () => {
  it("masked without riders.viewSensitive, full with it; nothing verified = none", async () => {
    const r = await rider();
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    const support = await adminSession(app, database.db, "support", { now: clock.now });
    expect((await get(`/admin/riders/${r.id}/business-receipt-email`, viewer.headers)).json()).toEqual({ riderId: r.id, status: "none", email: null, verifiedAt: null });
    const { challengeId } = (await start(r.token, WORK)).json();
    await verify(r.token, challengeId, lastCode());
    const masked = (await get(`/admin/riders/${r.id}/business-receipt-email`, viewer.headers)).json();
    expect(masked).toEqual({ riderId: r.id, status: "verified", email: "a•••@company.se", verifiedAt: clock.now.toISOString(), sensitiveMasked: true });
    const full = (await get(`/admin/riders/${r.id}/business-receipt-email`, support.headers)).json();
    expect(full).toEqual({ riderId: r.id, status: "verified", email: WORK, verifiedAt: clock.now.toISOString() });
  });

  it("an unknown rider is 404; a rider token is refused", async () => {
    const r = await rider();
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    const none = await get("/admin/riders/rdr_missing/business-receipt-email", viewer.headers);
    expect(none.statusCode).toBe(404);
    expect((await get(`/admin/riders/${r.id}/business-receipt-email`, r.h)).statusCode).toBe(403);
  });

  it("an admin limited to zones the rider never rode in gets zone_out_of_scope", async () => {
    const r = await rider();
    const french = await adminSession(app, database.db, "viewer", { now: clock.now, zoneIds: ["standard-FR"] });
    const res = await get(`/admin/riders/${r.id}/business-receipt-email`, french.headers);
    expect(res.statusCode).toBe(403);
    expect(res.json().reason).toBe("zone_out_of_scope");
  });
});

describe("work e-mail: never in a log", () => {
  it("the server log of a start, a wrong code, a verify and a refusal holds neither the address nor the code", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const env = readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "d5-business-receipt-email".padEnd(48, "w"), LOG_LEVEL: "trace" });
    const logged = await buildApp({ env, logger: { stream }, db: database.db, clock: () => clock.now, email } as Parameters<typeof buildApp>[0]);
    try {
      const r = await rider();
      const call = (url: string, payload: unknown) => logged.inject({ method: "POST", url: `/api/v1${url}`, headers: json(r.token), payload: payload as object });
      const { challengeId } = (await call("/rider/business-receipt-email/start", { email: "secret.person@company.se" })).json();
      const code = lastCode();
      await call("/rider/business-receipt-email/verify", { challengeId, code: wrong(code) });
      await call("/rider/business-receipt-email/start", { email: "secret.person@company.se" });
      await call("/rider/business-receipt-email/verify", { challengeId, code });
      // 4xx paths: a bad address (400 invalid_email), a body that fails validation (400), a code asked too soon (429).
      expect((await call("/rider/business-receipt-email/start", { email: "secret.person@" })).statusCode).toBe(400);
      expect((await call("/rider/business-receipt-email/start", { email: "secret.person@company.se", extra: "x".repeat(300), mail: 5 })).statusCode).toBeLessThan(500);
      expect((await call("/rider/business-receipt-email/start", { email: 42 })).statusCode).toBe(400);
      expect((await call("/rider/business-receipt-email/start", { email: "secret.person@company.se" })).statusCode).toBe(429);
      const all = lines.join("\n");
      expect(lines.length).toBeGreaterThan(0);
      expect(all).not.toContain("secret.person");
      expect(all).not.toContain(code);
    } finally {
      await logged.close();
    }
  });
});

describe("work e-mail: erasure", () => {
  it("erasing the rider's account removes the work e-mail and every code row", async () => {
    await database.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: clock.now, published_by: null }).execute();
    const r = await rider();
    const one = (await start(r.token, WORK)).json();
    await verify(r.token, one.challengeId, lastCode());
    advance(61);
    await start(r.token, "pending.one@company.se");
    const deletion = await app.inject({ method: "POST", url: "/api/v1/account/deletion", headers: { ...json(r.token), "idempotency-key": `del-work-email-${clock.now.getTime()}` }, payload: {} });
    expect(deletion.statusCode).toBe(202);
    await database.db.updateTable("riders").set({ deletion_requested_at: new Date(clock.now.getTime() - 31 * 86_400_000) }).where("rider_id", "=", r.id).execute();
    await eraseDueAccounts(database.db, clock.now);
    expect((await database.db.selectFrom("riders").select("erased_at").where("rider_id", "=", r.id).executeTakeFirstOrThrow()).erased_at).not.toBeNull();
    expect(await businessReceiptAddressForRider(database.db, r.id)).toBeNull();
    const codes = await database.db.selectFrom("rider_business_receipt_email_challenges").select("challenge_id").where("rider_id", "=", r.id).execute();
    expect(codes).toEqual([]);
  });

  it("erasing a rider who never added a work e-mail still works", async () => {
    const r = await rider();
    const deletion = await app.inject({ method: "POST", url: "/api/v1/account/deletion", headers: { ...json(r.token), "idempotency-key": `del-no-work-email-${clock.now.getTime()}` }, payload: {} });
    expect(deletion.statusCode).toBe(202);
    await database.db.updateTable("riders").set({ deletion_requested_at: new Date(clock.now.getTime() - 31 * 86_400_000) }).where("rider_id", "=", r.id).execute();
    await eraseDueAccounts(database.db, clock.now);
    expect((await database.db.selectFrom("riders").select("erased_at").where("rider_id", "=", r.id).executeTakeFirstOrThrow()).erased_at).not.toBeNull();
    expect(await businessReceiptAddressForRider(database.db, r.id)).toBeNull();
  });
});
