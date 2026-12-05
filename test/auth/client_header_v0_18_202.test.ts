import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { TEST_CODE } from "../../src/auth/service.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { clientNameOf, moveraClientOf } from "../../src/auth/deviceName.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { testWorld } from "../support/world.js";

/**
 * v0.18.202 step 4d (contract.json#driverNoticeGroups.clientHeader, fixtures/client_header.json; Fable 2026-12-05): the
 * apps' X-Movera-Client header is stored on the session and names the phone in the signed-in-elsewhere notice; a bad
 * value is ignored; without it the User-Agent table is used.
 */
const FX = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/client_header.json`, "utf8")) as { valid: { value: string; deviceName: string }[]; invalid: string[] };

describe("the contract fixture", () => {
  it("valid values are kept and named; invalid ones are ignored; over 120 characters is ignored", () => {
    for (const v of FX.valid) {
      expect(moveraClientOf(v.value)).toBe(v.value);
      expect(clientNameOf(v.value)).toBe(v.deviceName);
    }
    for (const v of FX.invalid) expect(moveraClientOf(v)).toBeUndefined();
    expect(moveraClientOf(`MoveraDriver/1.4.0 (iOS ${"1.".repeat(70)}1)`)).toBeUndefined();
    expect(moveraClientOf(undefined)).toBeUndefined();
    expect(moveraClientOf(["MoveraDriver/1.4.0 (iOS 26.1)"])).toBeUndefined();
  });
});

describe("sign-in and refresh with X-Movera-Client", () => {
  let database: TestDatabase;
  let app: Awaited<ReturnType<typeof testWorld>>;
  const clock = { now: new Date("2026-12-05T08:00:00Z") };
  beforeAll(async () => {
    database = await freshDatabase();
    app = await testWorld(database.db, database.url, clock);
    await database.db.updateTable("drivers").set({ language: "en" }).execute();
  });
  afterAll(async () => {
    await app.close();
    await database.drop();
  });
  const SAMSUNG = "Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36";
  const signIn = async (headers: Record<string, string>) => {
    clock.now = new Date(clock.now.getTime() + 120_000);
    const c = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone: TEST_PHONES[3]!, app: "driver" } });
    const v = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { phone: TEST_PHONES[3]!, sessionId: c.json().sessionId, code: TEST_CODE }, headers });
    expect(v.statusCode, v.body).toBe(200);
    await database.db.updateTable("drivers").set({ language: "en" }).execute();
    return v;
  };
  const lastSession = () => database.db.selectFrom("auth_sessions").select(["session_id", "client"]).where("actor", "=", "driver").orderBy("created_at", "desc").limit(1).executeTakeFirstOrThrow();
  const lastNotice = () => database.db.selectFrom("notifications").selectAll().where("kind", "=", "signed_in_elsewhere").orderBy("created_at", "desc").limit(1).executeTakeFirstOrThrow();

  it("is stored on the session; the next phone's notice names it (iPhone)", async () => {
    await signIn({ "x-movera-client": "MoveraDriver/1.4.0 (Android 14)" });
    expect((await lastSession()).client).toBe("MoveraDriver/1.4.0 (Android 14)");
    await signIn({ "x-movera-client": "MoveraDriver/1.4.0 (iOS 26.1)", "user-agent": "Dart/3.5 (dart:io)" });
    expect((await lastSession()).client).toBe("MoveraDriver/1.4.0 (iOS 26.1)");
    const n = await lastNotice();
    expect(n.data).toMatchObject({ deviceName: "iPhone" });
    expect(n.body).toBe("Your account signed in on iPhone. This phone was signed out.");
  });
  it("without the header the User-Agent table is used", async () => {
    await signIn({ "user-agent": SAMSUNG });
    expect((await lastSession()).client).toBeNull();
    expect((await lastNotice()).data).toMatchObject({ deviceName: "Samsung SM-G991B" });
  });
  it("a malformed or too-long header is ignored: not stored, not in the notice, never echoed", async () => {
    const bad = "MoveraDriver/1.4.0 (iOS 26.1) Pär's iPhone";
    const res = await signIn({ "x-movera-client": bad, "user-agent": SAMSUNG });
    expect((await lastSession()).client).toBeNull();
    expect((await lastNotice()).data).toMatchObject({ deviceName: "Samsung SM-G991B" });
    expect(res.body).not.toContain("Pär");
    expect(JSON.stringify(res.headers)).not.toContain("Pär");
    await signIn({ "x-movera-client": `MoveraDriver/1.4.0 (iOS ${"1".repeat(130)})` });
    expect((await lastSession()).client).toBeNull();
  });
  it("a token refresh with a valid header stores it on the session; a bad one changes nothing", async () => {
    const v = await signIn({});
    const r = await app.inject({ method: "POST", url: "/api/v1/auth/refresh", payload: { refreshToken: v.json().refreshToken }, headers: { "x-movera-client": "MoveraDriver/1.5.0 (iOS 26.2)" } });
    expect(r.statusCode, r.body).toBe(200);
    expect((await lastSession()).client).toBe("MoveraDriver/1.5.0 (iOS 26.2)");
    const r2 = await app.inject({ method: "POST", url: "/api/v1/auth/refresh", payload: { refreshToken: r.json().refreshToken }, headers: { "x-movera-client": "bad value" } });
    expect(r2.statusCode).toBe(200);
    expect((await lastSession()).client).toBe("MoveraDriver/1.5.0 (iOS 26.2)");
  });
  it("web decision: the header is not in the CORS allowed headers (web builds never send it, like X-Movera-Device)", async () => {
    const pre = await app.inject({ method: "OPTIONS", url: "/api/v1/auth/refresh", headers: { origin: "https://example.test", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    expect(String(pre.headers["access-control-allow-headers"] ?? "").toLowerCase()).not.toContain("x-movera-client");
    expect(String(pre.headers["access-control-allow-headers"] ?? "").toLowerCase()).not.toContain("x-movera-device");
  });
});
