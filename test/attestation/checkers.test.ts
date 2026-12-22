import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appAttestVerifier, decodeCbor } from "../../src/attestation/appAttest.js";
import { judgeIntegrity, PLAY_INTEGRITY_SCOPE, playIntegrityVerifier } from "../../src/attestation/playIntegrity.js";
import { GoogleAccessTokens, type FetchLike } from "../../src/push/fcm.js";
import { APP_ID, assertion, attestation, cbor, dropCertificates, makeCertificates, otherRootPem, rootPem, sha } from "../support/appAttest.js";

/** The two checkers (moved from draft #303 with their tests): Google's verdict and call (fake fetch), Apple's checks against a test CA. */
const binding = sha(Buffer.from("one scan"));
beforeAll(makeCertificates);
afterAll(dropCertificates);
const now = new Date("2026-11-20T10:00:00Z");
const good = () => ({
  requestDetails: { requestPackageName: "com.movera.driver", nonce: binding.toString("base64url"), timestampMillis: String(now.getTime() - 5000) },
  appIntegrity: { appRecognitionVerdict: "PLAY_RECOGNIZED" },
  deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] },
});

describe("Play Integrity verdict (Android)", () => {
  it("passes only when package, nonce, age, app and device verdicts all hold", () => {
    const pkgs = ["com.movera.driver"];
    expect(judgeIntegrity(good(), pkgs, binding, now, 120)).toEqual({ ok: true });
    expect(judgeIntegrity({ ...good(), requestDetails: { ...good().requestDetails, nonce: binding.toString("base64url") + "==" } }, pkgs, binding, now, 120)).toEqual({ ok: true });
    expect(judgeIntegrity({ ...good(), requestDetails: { ...good().requestDetails, requestPackageName: "evil.app" } }, pkgs, binding, now, 120)).toMatchObject({ ok: false, why: "package" });
    expect(judgeIntegrity({ ...good(), requestDetails: { ...good().requestDetails, nonce: Buffer.alloc(32).toString("base64url") } }, pkgs, binding, now, 120)).toMatchObject({ why: "nonce" });
    expect(judgeIntegrity({ ...good(), requestDetails: { ...good().requestDetails, timestampMillis: String(now.getTime() - 121_000) } }, pkgs, binding, now, 120)).toMatchObject({ why: "age" });
    expect(judgeIntegrity({ ...good(), requestDetails: { ...good().requestDetails, timestampMillis: String(now.getTime() + 120_000) } }, pkgs, binding, now, 120)).toMatchObject({ why: "age" });
    expect(judgeIntegrity({ ...good(), appIntegrity: { appRecognitionVerdict: "UNRECOGNIZED_VERSION" } }, pkgs, binding, now, 120)).toMatchObject({ why: "app_verdict" });
    expect(judgeIntegrity({ ...good(), deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_BASIC_INTEGRITY"] } }, pkgs, binding, now, 120)).toMatchObject({ why: "device_verdict" });
    expect(judgeIntegrity({}, pkgs, binding, now, 120)).toMatchObject({ ok: false });
  });

  it("asks Google to decode the token with the service account's access token", async () => {
    const calls: Array<{ url: string; body?: string; auth?: string }> = [];
    const verifier = playIntegrityVerifier({
      tokens: { get: async () => "access-1" },
      packages: ["com.movera.driver"],
      maxAgeSeconds: 120,
      clock: () => now,
      fetchFn: async (url, init) => {
        calls.push({ url, ...(init.body !== undefined ? { body: init.body } : {}), ...(init.headers["authorization"] !== undefined ? { auth: init.headers["authorization"] } : {}) });
        return { status: 200, text: async () => JSON.stringify({ tokenPayloadExternal: good() }) };
      },
    });
    expect(await verifier.verify({ token: "tok", binding })).toEqual({ ok: true });
    expect(calls[0]).toEqual({ url: "https://playintegrity.googleapis.com/v1/com.movera.driver:decodeIntegrityToken", body: JSON.stringify({ integrity_token: "tok" }), auth: "Bearer access-1" });
    const refused = playIntegrityVerifier({ tokens: { get: async () => "a" }, packages: ["com.movera.driver"], maxAgeSeconds: 120, clock: () => now, fetchFn: async () => ({ status: 400, text: async () => "{}" }) });
    expect(await refused.verify({ token: "tok", binding })).toMatchObject({ ok: false, why: "decode" });
    // Google's own trouble is told apart.
    const busy = playIntegrityVerifier({ tokens: { get: async () => "a" }, packages: ["com.movera.driver"], maxAgeSeconds: 120, clock: () => now, fetchFn: async () => ({ status: 429, text: async () => "{}" }) });
    expect(await busy.verify({ token: "tok", binding })).toMatchObject({ why: "google_429" });
    const down = playIntegrityVerifier({ tokens: { get: async () => "a" }, packages: ["com.movera.driver"], maxAgeSeconds: 120, clock: () => now, fetchFn: async () => ({ status: 503, text: async () => "{}" }) });
    expect(await down.verify({ token: "tok", binding })).toMatchObject({ why: "google_5xx" });
    // An access token Google no longer takes (revoked or expired early): dropped and asked again once.
    let n = 0;
    let dropped = 0;
    const statuses = [401, 200];
    const retried = playIntegrityVerifier({
      tokens: { get: async () => `access-${++n}`, invalidate: () => void dropped++ },
      packages: ["com.movera.driver"],
      maxAgeSeconds: 120,
      clock: () => now,
      fetchFn: async (_url, init) => {
        const status = statuses.shift() ?? 401;
        return { status, text: async () => (status === 200 && init.headers["authorization"] === "Bearer access-2" ? JSON.stringify({ tokenPayloadExternal: good() }) : "{}") };
      },
    });
    expect(await retried.verify({ token: "tok", binding })).toEqual({ ok: true });
    expect([n, dropped]).toEqual([2, 1]);
    for (const status of [401, 403]) {
      const ours = playIntegrityVerifier({ tokens: { get: async () => "a" }, packages: ["com.movera.driver"], maxAgeSeconds: 120, clock: () => now, fetchFn: async () => ({ status, text: async () => "{}" }) });
      expect(await ours.verify({ token: "tok", binding })).toMatchObject({ why: "google_auth" });
    }
  });

  it("Google's sign-in: a refused or broken key is google_auth; no answer, or none in time, is Google's own trouble", async () => {
    const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const check = (signIn: () => Promise<{ status: number; text: () => Promise<string> }>, key = privateKey, signal?: AbortSignal) => {
      const fetchFn: FetchLike = async (url) => (url.includes("oauth2") ? signIn() : { status: 200, text: async () => JSON.stringify({ tokenPayloadExternal: good() }) });
      const tokens = new GoogleAccessTokens({ projectId: "p", clientEmail: "e@example.test", privateKey: key, tokenUri: "https://oauth2.example.test/token" }, fetchFn, undefined, [PLAY_INTEGRITY_SCOPE]);
      return playIntegrityVerifier({ tokens, packages: ["com.movera.driver"], maxAgeSeconds: 120, clock: () => now, fetchFn }).verify({ token: "tok", binding, ...(signal ? { signal } : {}) }).catch((e: Error) => `threw: ${e.message}`);
    };
    const says = (status: number, body = "{}") => async () => ({ status, text: async () => body });
    expect(await check(says(200, JSON.stringify({ access_token: "a" })))).toEqual({ ok: true });
    for (const status of [400, 401, 403]) expect(await check(says(status)), String(status)).toEqual({ ok: false, why: "google_auth" });
    expect(await check(says(200), "not a key")).toEqual({ ok: false, why: "google_auth" });
    expect(await check(says(429))).toEqual({ ok: false, why: "google_429" });
    expect(await check(says(503))).toEqual({ ok: false, why: "google_5xx" });
    expect(await check(async () => Promise.reject(new TypeError("fetch failed")))).toEqual({ ok: false, why: "google_5xx" });
    const slow = check(() => new Promise(() => {}), privateKey, AbortSignal.timeout(50));
    expect(await Promise.race([slow, new Promise((done) => setTimeout(() => done("still waiting"), 1000))])).toEqual({ ok: false, why: "google_5xx" });
  });

  it("one package not linked to our project yet: the other one is still asked", async () => {
    const asked: string[] = [];
    const both = playIntegrityVerifier({ tokens: { get: async () => "a" }, packages: ["old.app", "com.movera.driver"], maxAgeSeconds: 120, clock: () => now, fetchFn: async (url) => (asked.push(url), url.includes("old.app") ? { status: 403, text: async () => "{}" } : { status: 200, text: async () => JSON.stringify({ tokenPayloadExternal: good() }) }) });
    expect(await both.verify({ token: "tok", binding })).toEqual({ ok: true });
    expect(asked).toHaveLength(2);
  });
});

describe("App Attest (iPhone)", () => {
  it("passes a right attestation and refuses each broken part", async () => {
    const verifier = appAttestVerifier({ appIds: [APP_ID], rootPem, production: true });
    const ok = attestation(binding);
    expect(await verifier.attestation({ ...ok, binding })).toMatchObject({ ok: true });
    expect(await verifier.attestation({ ...ok, binding: sha(Buffer.from("another scan")) })).toMatchObject({ ok: false, why: "nonce" });
    expect(await verifier.attestation({ token: ok.token, keyId: Buffer.alloc(32, 1).toString("base64"), binding })).toMatchObject({ why: "key_id" });
    expect(await verifier.attestation({ ...attestation(binding, { appId: "TEAMID1234.evil.app" }), binding })).toMatchObject({ why: "app_id" });
    expect(await verifier.attestation({ ...attestation(binding, { counter: 1 }), binding })).toMatchObject({ why: "counter" });
    expect(await verifier.attestation({ ...attestation(binding, { aaguid: "appattestdevelop" }), binding })).toMatchObject({ why: "aaguid" });
    expect(await verifier.attestation({ ...attestation(binding, { credId: Buffer.alloc(32, 7) }), binding })).toMatchObject({ why: "credential" });
    expect(await verifier.attestation({ token: "bm90IGNib3I=", keyId: ok.keyId, binding })).toMatchObject({ why: "shape" });
    const stranger = appAttestVerifier({ appIds: [APP_ID], rootPem: otherRootPem, production: true });
    expect(await stranger.attestation({ ...ok, binding })).toMatchObject({ why: "chain" });
    const later = appAttestVerifier({ appIds: [APP_ID], rootPem, production: true, clock: () => new Date(Date.now() + 30 * 86_400_000) });
    expect(await later.attestation({ ...ok, binding })).toMatchObject({ why: "chain" });
  }, 30_000);

  it("a middle certificate that may not sign others is refused", async () => {
    const verifier = appAttestVerifier({ appIds: [APP_ID], rootPem, production: true });
    expect(await verifier.attestation({ ...attestation(binding, { middle: "notca" }), binding })).toEqual({ ok: false, why: "chain" });
  }, 30_000);

  it("a key that is not on Apple's curve (P-256) is refused", async () => {
    const verifier = appAttestVerifier({ appIds: [APP_ID], rootPem, production: true });
    expect(await verifier.attestation({ ...attestation(binding, { curve: "secp384r1" }), binding })).toEqual({ ok: false, why: "key_type" });
  }, 30_000);

  it("takes the development aaguid outside production only", async () => {
    const dev = attestation(binding, { aaguid: "appattestdevelop" }, "dev");
    expect(await appAttestVerifier({ appIds: [APP_ID], rootPem, production: false }).attestation({ ...dev, binding })).toMatchObject({ ok: true });
    expect(await appAttestVerifier({ appIds: [APP_ID], rootPem, production: true }).attestation({ ...dev, binding })).toMatchObject({ why: "aaguid" });
  }, 30_000);

  it("a later signature: right key, right scan, right app; the counter is read", async () => {
    const verifier = appAttestVerifier({ appIds: ["TEAMID1234.se.movera.driver", APP_ID], rootPem, production: true });
    const phone = attestation(binding, {}, "phone");
    const seen = await verifier.attestation({ ...phone, binding });
    if (!seen.ok) throw new Error(seen.why);
    const { publicKey } = seen;
    expect(await verifier.assertion({ token: assertion(binding, phone.privateKey, 3), publicKey, binding })).toEqual({ ok: true, counter: 3 });
    expect(await verifier.assertion({ token: assertion(sha(Buffer.from("another scan")), phone.privateKey, 3), publicKey, binding })).toMatchObject({ why: "signature" });
    expect(await verifier.assertion({ token: assertion(binding, attestation(binding, {}, "thief").privateKey, 3), publicKey, binding })).toMatchObject({ why: "signature" });
    expect(await verifier.assertion({ token: assertion(binding, phone.privateKey, 3, "TEAMID1234.evil.app"), publicKey, binding })).toMatchObject({ why: "app_id" });
    for (const token of ["", "bm90IGNib3I=", cbor({ signature: "x", authenticatorData: Buffer.alloc(40) }).toString("base64"), cbor({ signature: Buffer.alloc(8), authenticatorData: Buffer.alloc(10) }).toString("base64")]) {
      expect(await verifier.assertion({ token, publicKey, binding })).toMatchObject({ why: "shape" });
    }
  }, 30_000);

  it("the CBOR reader refuses trailing bytes, deep nesting and unknown types", () => {
    expect(decodeCbor(cbor({ a: [Buffer.from("x"), "y"] })) instanceof Map).toBe(true);
    expect(() => decodeCbor(Buffer.concat([cbor("a"), Buffer.from([0])]))).toThrow();
    expect(() => decodeCbor(Buffer.from(new Array(40).fill(0x81).concat([0])))).toThrow();
    expect(() => decodeCbor(Buffer.from([0xc0, 0]))).toThrow();
  });
});
