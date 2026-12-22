import { createHash, generateKeyPairSync } from "node:crypto";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { buildApp } from "../../src/app.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { readEnv } from "../../src/env.js";
import { standInProvider, type IdentityProvider } from "../../src/identity/provider.js";
import { adminSession } from "../support/admin.js";
import { assertion, attestation, dropCertificates, makeCertificates, rootPem } from "../support/appAttest.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, newKey, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * Job 33: the proof that a scan comes from our own app on a real phone (docs/contract-notes/identity-check.md). A proof that
 * fails never refuses the driver: a person decides, and the paid judge is not asked. Apple is a test CA, Google a fake answer.
 */
const NEW_APP = "com.movera.driver";
const OLD_APP = "se.movera.driver";
let database: TestDatabase;
let app: FastifyInstance;
let sup: Record<string, string>;
const H: Record<string, string>[] = [];
const ids: string[] = [];
// The certificates are made with today's date.
const clock = { now: new Date() };
const tick = (ms = 1000) => (clock.now = new Date(clock.now.getTime() + ms));
const log: string[] = [];
let asked = 0;
let judgeAnswers = true;
const judge: IdentityProvider = {
  ...standInProvider(),
  judge: async (s) => (asked++, judgeAnswers ? standInProvider().judge(s) : { answered: false }),
};
/** What Google says about a token: the token is the value the app signed, unless a test bends the answer. */
let google: { signIn?: number; status?: number; bend?: Record<string, unknown>; at?: number; package?: string; verdict?: string } = {};
const googleCalls: string[] = [];
const fakeGoogle = async (url: string, init: { body?: string }) => {
  if (!url.includes("playintegrity")) return { status: google.signIn ?? 200, text: async () => JSON.stringify({ access_token: "access", expires_in: 3600 }) };
  googleCalls.push(url);
  const nonce = (JSON.parse(init.body!) as { integrity_token: string }).integrity_token;
  const said = { requestDetails: { requestPackageName: google.package ?? NEW_APP, nonce, timestampMillis: String(google.at ?? clock.now.getTime()) }, appIntegrity: { appRecognitionVerdict: google.verdict ?? "PLAY_RECOGNIZED" }, deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] } };
  return { status: google.status ?? 200, text: async () => JSON.stringify({ tokenPayloadExternal: said }) };
};
const account = () => JSON.stringify({ project_id: "p", client_email: "e@example.test", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) });
const server = (extra: Record<string, string>) =>
  buildApp({
    env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: WORLD_JWT_SECRET, ...extra }),
    logger: { stream: new Writable({ write: (chunk, _enc, done) => (log.push(String(chunk)), done()) }) },
    db: database.db, clock: () => clock.now, identity: judge, appProofFetch: fakeGoogle,
  } as Parameters<typeof buildApp>[0]);
const APPLE = () => ({ APPLE_TEAM_ID: "TEAMID1234", DRIVER_APP_IDS: `${OLD_APP}, ${NEW_APP}`, APPLE_APP_ATTEST_ROOT_CA: rootPem });

beforeAll(async () => {
  makeCertificates();
  database = await freshDatabase();
  const world = await testWorld(database.db, database.url, clock);
  sup = (await adminSession(world, database.db, "super", { now: clock.now })).headers;
  for (const phone of TEST_PHONES.slice(0, 2)) {
    H.push((await signIn(world, phone, "driver")).headers);
    ids.push((await database.db.updateTable("drivers").set({ country: "SE", zone_ids: ["Z001"], account_status: "on_hold", account_type: "driver" }).where("phone", "=", phone).returning("driver_id").executeTakeFirstOrThrow()).driver_id);
  }
  await world.close();
  app = await server({ ...APPLE(), PLAY_INTEGRITY_SERVICE_ACCOUNT: account() });
  expect((await call(app, "PUT", "/admin/identity/settings/SE", sup, { enabled: true })).statusCode).toBe(200);
}, 60_000);
afterAll(async () => {
  await app.close();
  await database.drop();
  dropCertificates();
});
beforeEach(async () => {
  tick();
  await sql`DELETE FROM identity_sessions`.execute(database.db);
  await sql`DELETE FROM identity_app_keys`.execute(database.db);
  asked = 0;
  judgeAnswers = true;
  google = {};
  googleCalls.length = 0;
  log.length = 0;
});

type Scan = { id: string; steps: string[]; frames: Array<{ step: string; bytes: Buffer }>; binding: Buffer };
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();
/** What the phone signs: a fixed word, the session and the SHA-256 of every picture in the order sent. */
const bind = (id: string, frames: Scan["frames"]) => sha(["movera-identity-scan", id, ...frames.map((f) => sha(f.bytes).toString("hex"))].join("|"));
async function start(who = 0, on = app): Promise<Scan> {
  tick();
  const res = await call(on, "POST", "/driver/identity/sessions", H[who]!, {});
  expect(res.statusCode, res.body).toBe(201);
  const { sessionId: id, steps } = res.json() as { sessionId: string; steps: string[] };
  const frames = ["front", ...steps].map((step, i) => ({ step, bytes: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, i)]) }));
  return { id, steps, frames, binding: bind(id, frames) };
}
async function send(scan: Scan, proof: unknown, who = 0, key = newKey(), on = app) {
  tick();
  const line = "----movera-proof";
  const parts = scan.frames.map((f) => Buffer.concat([Buffer.from(`--${line}\r\nContent-Disposition: form-data; name="${f.step}"; filename="f.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), f.bytes, Buffer.from("\r\n")]));
  parts.unshift(Buffer.from(`--${line}\r\nContent-Disposition: form-data; name="attestation"\r\n\r\n${typeof proof === "string" ? proof : JSON.stringify(proof)}\r\n`));
  return on.inject({ method: "POST", url: `/api/v1/driver/identity/sessions/${scan.id}/finish`, headers: { ...H[who]!, "content-type": `multipart/form-data; boundary=${line}`, "idempotency-key": key }, payload: Buffer.concat([...parts, Buffer.from(`--${line}--\r\n`)]) });
}
const reason = async (id: string) => (await sql<{ review_reason: string | null }>`SELECT review_reason FROM identity_sessions WHERE session_id = ${id}`.execute(database.db)).rows[0]!.review_reason;
/** Movera answers, so the driver may scan again. */
const again = () => sql`DELETE FROM identity_sessions`.execute(database.db);
async function person(scan: Scan, proof: unknown, why: string, who = 0, on = app) {
  const before = asked;
  const res = await send(scan, proof, who, newKey(), on);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json(), why).toMatchObject({ result: "sent_to_support", triesLeft: 0 });
  expect(await reason(scan.id)).toBe("no_attestation");
  expect(asked, "the judge is not asked").toBe(before);
  expect(log.join("")).toContain(why);
  await again();
}
async function ready(scan: Scan, proof: unknown, who = 0, on = app) {
  const res = await send(scan, proof, who, newKey(), on);
  expect(res.json()).toMatchObject({ result: "ready" });
  await again();
}
const keys = async () => (await sql<{ key_id: string; driver_id: string; counter: string }>`SELECT key_id, driver_id, counter FROM identity_app_keys ORDER BY created_at, key_id`.execute(database.db)).rows.map((r) => ({ ...r, counter: Number(r.counter) }));
/** A phone that made its key and used it for one scan. */
async function phone(who = 0, bend: Parameters<typeof attestation>[1] = {}) {
  const scan = await start(who);
  const made = attestation(scan.binding, bend);
  await ready(scan, { platform: "ios", keyId: made.keyId, attestation: made.token }, who);
  return made;
}
const signed = (scan: Scan, made: { keyId: string; privateKey: string }, counter: number) => ({ platform: "ios", keyId: made.keyId, assertion: assertion(scan.binding, made.privateKey, counter) });

describe("iPhone", () => {
  it("the first scan keeps the key; the next ones are signed with it, and the counter must go up", async () => {
    const made = await phone();
    expect(await keys()).toEqual([{ key_id: made.keyId, driver_id: ids[0], counter: 0 }]);
    let scan = await start();
    await ready(scan, signed(scan, made, 1));
    scan = await start();
    await ready(scan, signed(scan, made, 5));
    expect((await keys())[0]!.counter).toBe(5);
    for (const counter of [5, 4]) {
      scan = await start();
      await person(scan, signed(scan, made, counter), "ios: counter");
    }
    expect((await keys())[0]!.counter).toBe(5);
  });

  it("another scan's signature, or a picture changed after it was signed: a person decides", async () => {
    const made = await phone();
    const first = await start();
    const old = signed(first, made, 1);
    await again();
    await person(await start(), old, "ios: signature");
    const scan = await start();
    const proof = signed(scan, made, 2);
    scan.frames[2]!.bytes = Buffer.concat([scan.frames[2]!.bytes, Buffer.from("x")]);
    await person(scan, proof, "ios: signature");
  });

  it("a key of another driver, an unknown key, and a key vouched for a second time are refused", async () => {
    const made = await phone(0);
    let scan = await start(1);
    await person(scan, signed(scan, made, 9), "ios: key_unknown", 1);
    scan = await start();
    await person(scan, signed(scan, { ...made, keyId: Buffer.alloc(32, 3).toString("base64") }, 9), "ios: key_unknown");
    // The same phone key again, vouched for this very scan.
    scan = await start();
    const twice = attestation(scan.binding, {}, "leaf", made.privateKey);
    expect(twice.keyId).toBe(made.keyId);
    await person(scan, { platform: "ios", keyId: twice.keyId, attestation: twice.token }, "ios: key_known");
    expect(await keys()).toEqual([{ key_id: made.keyId, driver_id: ids[0], counter: 0 }]);
  });

  it("both app ids are allowed, another app is not; test marks pass outside production only", async () => {
    await phone(0, { appId: `TEAMID1234.${OLD_APP}` });
    let scan = await start();
    const evil = attestation(scan.binding, { appId: "TEAMID1234.evil.app" });
    await person(scan, { platform: "ios", keyId: evil.keyId, attestation: evil.token }, "ios: app_id");
    await phone(0, { aaguid: "appattestdevelop" });
    const live = await server({ ...APPLE(), MOVERA_ENV: "production", DOCUMENT_FILES_KEY: Buffer.alloc(32, 1).toString("base64") });
    try {
      scan = await start(0, live);
      const test = attestation(scan.binding, { aaguid: "appattestdevelop" });
      await person(scan, { platform: "ios", keyId: test.keyId, attestation: test.token }, "ios: aaguid", 0, live);
      scan = await start(0, live);
      const real = attestation(scan.binding);
      await ready(scan, { platform: "ios", keyId: real.keyId, attestation: real.token }, 0, live);
    } finally {
      await live.close();
    }
  });

  it("at most 5 new keys in 30 days; above it a person decides, and after 30 days it goes again", async () => {
    for (let i = 0; i < 5; i++) await phone();
    let scan = await start();
    let made = attestation(scan.binding);
    await person(scan, { platform: "ios", keyId: made.keyId, attestation: made.token }, "ios: too_many_keys");
    expect(await keys()).toHaveLength(5);
    // Another driver is not held back by it.
    await phone(1);
    await sql`UPDATE identity_app_keys SET created_at = created_at - interval '30 days' WHERE key_id = (SELECT min(key_id) FROM identity_app_keys WHERE driver_id = ${ids[0]!})`.execute(database.db);
    scan = await start();
    made = attestation(scan.binding);
    await ready(scan, { platform: "ios", keyId: made.keyId, attestation: made.token });
  }, 60_000);

  it("the judge gave no answer: nothing is kept, and the same upload may be sent again", async () => {
    const scan = await start();
    const made = attestation(scan.binding);
    const proof = { platform: "ios", keyId: made.keyId, attestation: made.token };
    judgeAnswers = false;
    expect((await send(scan, proof)).json()).toMatchObject({ code: "unavailable", reason: "identity_no_answer" });
    expect(await keys()).toEqual([]);
    judgeAnswers = true;
    const key = newKey();
    expect((await send(scan, proof, 0, key)).json()).toMatchObject({ result: "ready" });
    // A lost answer: the same key hears it again.
    expect((await send(scan, proof, 0, key)).json()).toMatchObject({ result: "ready" });
    expect(await keys()).toHaveLength(1);
  });

  it("erasing the account erases its keys", async () => {
    await phone(1);
    await phone(0);
    const erase = JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } });
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: erase, published_at: clock.now, published_by: null }).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet({ document: erase })).execute();
    const due = (at: Date | null) => database.db.updateTable("drivers").set({ deletion_requested_at: at }).where("driver_id", "=", ids[1]!).execute();
    await due(new Date(clock.now.getTime() - 31 * 86_400_000));
    expect((await eraseDueAccounts(database.db, clock.now)).erased).toBe(1);
    expect((await keys()).map((k) => k.driver_id)).toEqual([ids[0]]);
  });
});

describe("Android", () => {
  const token = (scan: Scan) => ({ platform: "android", token: scan.binding.toString("base64url") });
  it("Google knows our app and it signed this scan: the judge is asked", async () => {
    const scan = await start();
    await ready(scan, token(scan));
    expect(googleCalls.length).toBeGreaterThan(0);
    expect(asked).toBe(1);
    expect(await keys()).toEqual([]);
  });
  it.each([
    ["another scan", {}, "android: nonce"],
    ["older than two minutes", { at: -121_000 }, "android: age"],
    ["another package", { package: "evil.app" }, "android: package"],
    ["not from the store", { verdict: "UNRECOGNIZED_VERSION" }, "android: app_verdict"],
    ["a token Google refuses", { status: 400 }, "android: decode"],
    ["Google refuses our own key", { status: 403 }, "android: google_auth"],
  ] as const)("%s: a person decides", async (what, says, why) => {
    const scan = await start();
    google = { ...says, ...("at" in says ? { at: clock.now.getTime() + says.at } : {}) } as typeof google;
    await person(scan, what === "another scan" ? { platform: "android", token: sha("x").toString("base64url") } : token(scan), why);
  });
  it.each([429, 503])("Google does not answer (%i): try again, not a failed try, the same scan may be sent again", async (status) => {
    const scan = await start();
    google = { status };
    expect((await send(scan, token(scan))).json()).toMatchObject({ code: "unavailable", reason: "identity_no_answer" });
    expect(asked).toBe(0);
    google = {};
    await ready(scan, token(scan));
  });
});

describe("Google's sign-in with our own key", () => {
  // A server that has no access token yet.
  const fresh = () => server({ DRIVER_APP_IDS: NEW_APP, PLAY_INTEGRITY_SERVICE_ACCOUNT: account() });
  it.each([400, 401, 403])("our key is revoked (%i): a person decides, the driver is not stuck on 'try again'", async (signIn) => {
    const other = await fresh();
    try {
      const scan = await start(0, other);
      google = { signIn };
      await person(scan, { platform: "android", token: scan.binding.toString("base64url") }, "app proof not good (android: google_auth)", 0, other);
    } finally {
      await other.close();
    }
  });
  it("the sign-in is down: try again", async () => {
    const other = await fresh();
    try {
      const scan = await start(0, other);
      google = { signIn: 503 };
      expect((await send(scan, { platform: "android", token: scan.binding.toString("base64url") }, 0, newKey(), other)).json()).toMatchObject({ code: "unavailable", reason: "identity_no_answer" });
    } finally {
      await other.close();
    }
  });
});

describe("the text the phone sends, and what the server keeps", () => {
  it("not our form, or a phone this server has no keys for: a person decides", async () => {
    for (const bad of ["not json", "[]", { platform: "web" }, { platform: "ios", keyId: "short", attestation: "eA==" }, { platform: "ios", keyId: Buffer.alloc(32).toString("base64") }]) await person(await start(), bad, "shape");
    const appleOnly = await server(APPLE());
    try {
      const scan = await start(0, appleOnly);
      await person(scan, { platform: "android", token: scan.binding.toString("base64url") }, "android: not_configured", 0, appleOnly);
    } finally {
      await appleOnly.close();
    }
  });

  it("half the settings: the server starts, says which name is missing (never a value), and does not fall back to the stand-in", async () => {
    const half = await server({ DRIVER_APP_IDS: NEW_APP, APPLE_TEAM_ID: "TEAMID1234", APPLE_APP_ATTEST_ROOT_CA: "not a certificate" });
    try {
      expect(log.join("")).toContain("APPLE_APP_ATTEST_ROOT_CA");
      expect(log.join("")).toContain("PLAY_INTEGRITY_SERVICE_ACCOUNT");
      expect(log.join("")).not.toMatch(/TEAMID1234|not a certificate/);
      await person(await start(0, half), "stand-in-token", "shape", 0, half);
    } finally {
      await half.close();
    }
  });

  it("production without any key: a person decides; staging without any key keeps the stand-in", async () => {
    const live = await server({ MOVERA_ENV: "production", DOCUMENT_FILES_KEY: Buffer.alloc(32, 1).toString("base64") });
    const staging = await server({});
    try {
      const scan = await start(0, live);
      await person(scan, { platform: "android", token: scan.binding.toString("base64url") }, "not_configured", 0, live);
      await ready(await start(0, staging), "stand-in-token", 0, staging);
    } finally {
      await live.close();
      await staging.close();
    }
  });

  it("the session id carries 16 more random bytes and still fits the contract's 64 characters", async () => {
    const a = await start();
    const b = await start();
    expect(a.id).toMatch(/^idv_[0-9A-Z]{26}[0-9a-f]{32}$/);
    expect(a.id.slice(-32)).not.toBe(b.id.slice(-32));
  });

  it("no token, key id or driver id in the log; no token in the database", async () => {
    const scan = await start();
    const made = attestation(scan.binding, { counter: 1 });
    await person(scan, { platform: "ios", keyId: made.keyId, attestation: made.token }, "ios: counter");
    await phone();
    const text = log.join("");
    for (const secret of [made.keyId, made.token.slice(0, 40), ids[0]!]) expect(text).not.toContain(secret);
    for (const table of ["identity_sessions", "identity_app_keys", "idempotency_keys"]) expect(JSON.stringify((await database.pool.query(`SELECT * FROM ${table}`)).rows)).not.toContain(made.token.slice(0, 40));
  });
});
