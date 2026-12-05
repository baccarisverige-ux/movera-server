import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_CODE } from "../../src/auth/service.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { deviceNameOf } from "../../src/auth/deviceName.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { testWorld } from "../support/world.js";

/**
 * v0.18.202 step 4b (contract.json#driverNoticeGroups.signedInElsewhere; Fable 2026-12-05): the "signed in on another
 * phone" notice names the new phone (data.deviceName, from the new session's User-Agent); never the raw user agent.
 */
describe("deviceNameOf: real user agents to short names", () => {
  const cases: [string, string | undefined][] = [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "iPhone"],
    ["Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", "iPad"],
    ["Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36", "Samsung SM-G991B"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36", "Google Pixel 8"],
    ["Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36", "Android phone"],
    ["Dalvik/2.1.0 (Linux; U; Android 13; SM-A536B Build/TP1A.220624.014)", "Samsung SM-A536B"],
    ["MoveraDriver/1.4.0 (iPhone; iOS 18.1)", "iPhone"],
    ["Dart/3.5 (dart:io)", undefined],
    ["okhttp/4.12.0", undefined],
    ["", undefined],
  ];
  it.each(cases)("%s", (ua, want) => {
    const got = deviceNameOf(ua);
    expect(got).toBe(want);
    if (got) expect(got.length).toBeLessThanOrEqual(60);
  });
  it("a very long model is cut to 60 characters", () => {
    expect(deviceNameOf(`Mozilla/5.0 (Linux; Android 14; ${"X".repeat(200)}) Chrome/1`)!.length).toBeLessThanOrEqual(60);
  });
});

describe("the signed_in_elsewhere notice", () => {
  let database: TestDatabase;
  let app: Awaited<ReturnType<typeof testWorld>>;
  const clock = { now: new Date("2026-12-05T08:00:00Z") };
  beforeAll(async () => {
    database = await freshDatabase();
    app = await testWorld(database.db, database.url, clock);
  });
  afterAll(async () => {
    await app.close();
    await database.drop();
  });
  const signIn = async (phone: string, ua: string) => {
    clock.now = new Date(clock.now.getTime() + 120_000);
    const c = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone, app: "driver" }, headers: { "user-agent": ua } });
    const v = await app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { phone, sessionId: c.json().sessionId, code: TEST_CODE }, headers: { "user-agent": ua } });
    expect(v.statusCode, v.body).toBe(200);
  };
  const last = () => database.db.selectFrom("notifications").selectAll().where("kind", "=", "signed_in_elsewhere").orderBy("created_at", "desc").limit(1).executeTakeFirstOrThrow();
  const SAMSUNG = "Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36";

  it("names the new phone in data.deviceName and in sv / en / fr; the raw user agent is not in it", async () => {
    await signIn(TEST_PHONES[2]!, "Dart/3.5 (dart:io)");
    await database.db.updateTable("drivers").set({ language: "sv" }).execute();
    await signIn(TEST_PHONES[2]!, SAMSUNG);
    const n = await last();
    expect(n.data).toMatchObject({ deviceName: "Samsung SM-G991B" });
    expect(n.body).toBe("Ditt konto loggades in på Samsung SM-G991B. Den här telefonen loggades ut.");
    const texts = (n.data as { texts: { body: Record<string, string> } }).texts.body;
    expect(texts.en).toBe("Your account signed in on Samsung SM-G991B. This phone was signed out.");
    expect(texts.fr).toBe("Votre compte s’est connecté sur Samsung SM-G991B. Ce téléphone a été déconnecté.");
    expect(JSON.stringify(n)).not.toContain("Chrome/129");
  });
  it("unknown (a generic client): no deviceName and today's text", async () => {
    await signIn(TEST_PHONES[2]!, "Dart/3.5 (dart:io)");
    const n = await last();
    expect(n.data).not.toHaveProperty("deviceName");
    expect(n.body).toBe("Ditt konto loggades in på en annan telefon. Den här telefonen loggades ut.");
  });
});
