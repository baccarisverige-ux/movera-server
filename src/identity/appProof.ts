import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { appAttestVerifier, type AppAttestVerifier } from "../attestation/appAttest.js";
import { PLAY_INTEGRITY_SCOPE, playIntegrityVerifier, type PlayIntegrityVerifier } from "../attestation/playIntegrity.js";
import type { Executor, Trx } from "../db/db.js";
import type { Env } from "../env.js";
import { newId } from "../ids.js";
import { GoogleAccessTokens, parseServiceAccount, type FetchLike } from "../push/fcm.js";
import type { Frame } from "./provider.js";
import { tables } from "./standing.js";

/**
 * Job 33: the proof that a scan comes from our own app on a real phone. The phone signs SHA-256 of a fixed word, the session
 * and the SHA-256 of every picture, so a proof fits one scan only. It is checked BEFORE the judge, so a fake app never costs a
 * paid check. A proof that is missing or not good never refuses the driver: a person decides. Google that does not answer
 * is "try again". `why` is a short word for the log: never a token, a key id or a driver.
 */
export type AppProofCheckers = { ios?: AppAttestVerifier; android?: PlayIntegrityVerifier };
/** The stand-in believes every text (development and staging without keys, never production). */
export type AppProof = AppProofCheckers | "stand_in";

export type ProofAnswer =
  /** `keep` writes the key or its counter in the deciding transaction; false = another scan was faster, so not proven. */
  | { proven: true; keep: (trx: Trx, now: Date) => Promise<boolean> }
  | { proven: false; why: string }
  | "no_answer";

/** New iPhone keys (= new installations) one driver may bring in 30 days; above it a person decides. */
export const MAX_NEW_KEYS = 5;
const NEW_KEY_DAYS = 30;
const TOKEN_MAX_AGE_SECONDS = 120;
const GOOGLE_TIMEOUT_MS = 10_000;
/** Google could not say. Its refusal of our own key (google_auth) is an answer: a person decides, nobody is stuck. */
const NOT_ANSWERED = ["google_429", "google_5xx"];

/** Apple asks for 16 random bytes in what is signed, more than our ids have. Still at most 64 characters. */
export const newSessionId = (now: Date): string => newId("idv", now.getTime()) + randomBytes(16).toString("hex");

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest();

/** What the phone signs. The app builds the same text (docs/contract-notes/identity-check.md). */
export const scanBinding = (sessionId: string, frames: readonly Frame[]): Buffer => sha256(["movera-identity-scan", sessionId, ...frames.map((f) => sha256(f.bytes).toString("hex"))].join("|"));

const KeyId = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const Text = z.string().min(1);
const Sent = z.union([
  z.strictObject({ platform: z.literal("ios"), keyId: KeyId, attestation: Text }),
  z.strictObject({ platform: z.literal("ios"), keyId: KeyId, assertion: Text }),
  z.strictObject({ platform: z.literal("android"), token: Text }),
]);
function read(text: string): z.infer<typeof Sent> | null {
  try {
    return Sent.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

async function mayBringKey(ex: Executor, driverId: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - NEW_KEY_DAYS * 86_400_000);
  const { n } = await tables(ex).selectFrom("identity_app_keys").select((eb) => eb.fn.countAll<string>().as("n")).where("driver_id", "=", driverId).where("created_at", ">", since).executeTakeFirstOrThrow();
  return Number(n) < MAX_NEW_KEYS;
}

/** A text our reader cannot take apart is a bad proof, not a missing answer. */
const broken = () => ({ ok: false as const, why: "error" });

const no = (why: string): ProofAnswer => ({ proven: false, why });

export async function checkAppProof(ex: Executor, proof: AppProof, scan: { driverId: string; sessionId: string; frames: readonly Frame[]; text: string; now: Date }): Promise<ProofAnswer> {
  if (proof === "stand_in") return { proven: true, keep: async () => true };
  const sent = read(scan.text);
  if (sent === null) return no("shape");
  const binding = scanBinding(scan.sessionId, scan.frames);
  const { driverId } = scan;

  if (sent.platform === "android") {
    if (proof.android === undefined) return no("android: not_configured");
    const said = await proof.android.verify({ token: sent.token, binding, signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) }).catch(() => null);
    if (said === null || (!said.ok && NOT_ANSWERED.includes(said.why))) return "no_answer";
    return said.ok ? { proven: true, keep: async () => true } : no(`android: ${said.why}`);
  }

  if (proof.ios === undefined) return no("ios: not_configured");
  const { keyId } = sent;
  const known = await tables(ex).selectFrom("identity_app_keys").select(["driver_id", "public_key", "counter"]).where("key_id", "=", keyId).executeTakeFirst();
  if ("attestation" in sent) {
    if (known !== undefined) return no("ios: key_known");
    if (!(await mayBringKey(ex, driverId, scan.now))) return no("ios: too_many_keys");
    const said = await proof.ios.attestation({ token: sent.attestation, keyId, binding }).catch(broken);
    if (!said.ok) return no(`ios: ${said.why}`);
    return {
      proven: true,
      // The driver's row is locked here, so the number of keys is counted one scan at a time.
      keep: async (trx, now) => {
        if (!(await mayBringKey(trx, driverId, now))) return false;
        const row = await tables(trx).insertInto("identity_app_keys").values({ key_id: keyId, driver_id: driverId, public_key: said.publicKey, counter: 0, created_at: now, used_at: now }).onConflict((c) => c.column("key_id").doNothing()).returning("key_id").executeTakeFirst();
        return row !== undefined;
      },
    };
  }
  // The same word for a key of somebody else: the app learns nothing, and makes a new key.
  if (known === undefined || known.driver_id !== driverId) return no("ios: key_unknown");
  const said = await proof.ios.assertion({ token: sent.assertion, publicKey: known.public_key, binding }).catch(broken);
  if (!said.ok) return no(`ios: ${said.why}`);
  if (said.counter <= Number(known.counter)) return no("ios: counter");
  return {
    proven: true,
    keep: async (trx, now) => {
      const row = await tables(trx).updateTable("identity_app_keys").set({ counter: said.counter, used_at: now }).where("key_id", "=", keyId).where("driver_id", "=", driverId).where("counter", "<", String(said.counter)).returning("key_id").executeTakeFirst();
      return row !== undefined;
    },
  };
}

type ProofEnv = Pick<Env, "MOVERA_ENV" | "APPLE_TEAM_ID" | "DRIVER_APP_IDS" | "APPLE_APP_ATTEST_ROOT_CA" | "PLAY_INTEGRITY_SERVICE_ACCOUNT">;

/**
 * The checkers this server's settings allow. The app ids come from the environment only, so no admin page can change which
 * app is believed. The warnings name what is missing, never a value; a phone without a checker = a person decides.
 */
export function appProofFrom(env: ProofEnv, options: { fetchFn?: FetchLike; clock?: () => Date } = {}): { proof: AppProof; warnings: string[] } {
  const { APPLE_TEAM_ID: team, APPLE_APP_ATTEST_ROOT_CA: root, PLAY_INTEGRITY_SERVICE_ACCOUNT: google, DRIVER_APP_IDS: apps } = env;
  if (apps.length === 0 && !team && !root && !google) return { proof: env.MOVERA_ENV === "production" ? {} : "stand_in", warnings: [] };
  const clock = options.clock ? { clock: options.clock } : {};
  const fetchFn = options.fetchFn ?? (fetch as unknown as FetchLike);
  const proof: AppProofCheckers = {};
  const warnings: string[] = [];
  const missing = (platform: string, names: Array<[string, boolean]>) => warnings.push(`identity: no ${platform} app proof, check ${names.filter(([, fine]) => !fine).map(([name]) => name).join(", ")}`);
  if (apps.length > 0 && team && root) {
    try {
      proof.ios = appAttestVerifier({ appIds: apps.map((app) => `${team}.${app}`), rootPem: root.replace(/\\n/g, "\n"), production: env.MOVERA_ENV === "production", ...clock });
    } catch {
      missing("iPhone", [["APPLE_APP_ATTEST_ROOT_CA", false]]);
    }
  } else missing("iPhone", [["DRIVER_APP_IDS", apps.length > 0], ["APPLE_TEAM_ID", !!team], ["APPLE_APP_ATTEST_ROOT_CA", !!root]]);
  const { account } = parseServiceAccount(google);
  if (apps.length > 0 && account) {
    const tokens = new GoogleAccessTokens(account, fetchFn, options.clock, [PLAY_INTEGRITY_SCOPE]);
    proof.android = playIntegrityVerifier({ tokens, packages: apps, fetchFn, maxAgeSeconds: TOKEN_MAX_AGE_SECONDS, ...clock });
  } else missing("Android", [["DRIVER_APP_IDS", apps.length > 0], ["PLAY_INTEGRITY_SERVICE_ACCOUNT", account !== undefined]]);
  return { proof, warnings };
}
