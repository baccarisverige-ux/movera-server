import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { createAdmin, createSetupLink } from "../../src/admin/auth.js";
import { readEnv } from "../../src/env.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

// R8 (owner 2026-12-24, PROOF-ORDER.md R8, route 10; red test by account 2 Fable 2, zz_audit_f1): the 5-wrong-passwords lock is read before the slow password check and
// written after it, so many wrong passwords sent at the same moment are all tried.
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-10-24T10:00:00Z") };
const SECRET = "admin-test-secret".padEnd(48, "y");
const PANEL = "https://admin.example.test";

beforeAll(async () => {
  database = await freshDatabase();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: SECRET, ADMIN_PANEL_URL: PANEL, ADMIN_TOTP_KEY: randomBytes(32).toString("base64") }), logger: false, db: database.db, clock: () => clock.now });
});
afterAll(async () => { await app.close(); await database.drop(); });

describe("admin sign-in lock", () => {
  it("at most 5 wrong passwords per e-mail are really tried in 15 minutes, also when sent at the same moment", async () => {
    const email = "race@movera.test";
    const { adminId } = await createAdmin(database.db, { email, name: "Race", role: "super" }, clock.now);
    const link = await createSetupLink({ db: database.db, jwtSecret: SECRET, panelUrl: PANEL, clock: () => clock.now }, adminId, "test");
    const set = await app.inject({ method: "POST", url: "/api/v1/admin/auth/setup-password", payload: { setupToken: new URL(link.url).hash.replace("#token=", ""), password: "correct horse battery" } });
    expect(set.statusCode).toBe(200);
    const tries = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      app.inject({ method: "POST", url: "/api/v1/admin/auth/sign-in", payload: { email, password: `wrong-password-${i}` } })));
    const reallyTried = tries.filter((r) => r.json().reason === "invalid_credentials").length;
    console.log("wrong passwords really tried:", reallyTried, "of 30");
    expect(reallyTried).toBeLessThanOrEqual(5);
  });

  const ready = async (email: string, password: string) => {
    const { adminId } = await createAdmin(database.db, { email, name: "R8", role: "super" }, clock.now);
    const link = await createSetupLink({ db: database.db, jwtSecret: SECRET, panelUrl: PANEL, clock: () => clock.now }, adminId, "test");
    const set = await app.inject({ method: "POST", url: "/api/v1/admin/auth/setup-password", payload: { setupToken: new URL(link.url).hash.replace("#token=", ""), password } });
    expect(set.statusCode, set.body).toBe(200);
    return set.json() as { accessToken: string };
  };

  it("a right password leaves no failure behind (the reserved try is taken out)", async () => {
    const email = "right@movera.test";
    await ready(email, "correct horse battery");
    const wrong = await app.inject({ method: "POST", url: "/api/v1/admin/auth/sign-in", payload: { email, password: "wrong-password-x" } });
    expect(wrong.json().reason).toBe("invalid_credentials");
    const ok = await app.inject({ method: "POST", url: "/api/v1/admin/auth/sign-in", payload: { email, password: "correct horse battery" } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await database.db.selectFrom("admin_sign_in_failures").select("id").where("email", "=", email).execute()).toEqual([]);
  });

  it("route 19: the two-step enrol password check also stops at 5 wrong passwords sent at the same moment", async () => {
    const email = "enrol@movera.test";
    const session = await ready(email, "correct horse battery");
    const tries = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      app.inject({ method: "POST", url: "/api/v1/admin/auth/totp/enrol", headers: { authorization: `Bearer ${session.accessToken}`, "idempotency-key": `r8-enrol-${i}-000000` }, payload: { password: `wrong-password-${i}` } })));
    const reallyTried = tries.filter((r) => r.json().reason === "invalid_credentials").length;
    expect(reallyTried).toBeLessThanOrEqual(5);
    expect(tries.filter((r) => r.json().reason === "sign_in_locked").length).toBeGreaterThanOrEqual(25);
  });
});

