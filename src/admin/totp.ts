import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import type { ColumnType, Generated } from "kysely";
import type { Db, Executor, Trx } from "../db/db.js";
import type { EmailSender } from "../email/resend.js";
import { ApiError } from "../http/errors.js";
import { audit } from "./audit.js";
import { sessionsRevoked } from "../auth/sessionCache.js";

/**
 * v0.18.226 (contract.json#adminTwoFactor; fix plan 13a, owner Q6 2026-12-16): admin two-step sign-in with an
 * authenticator app (TOTP, RFC 6238: HMAC-SHA1, 6 digits, 30 s steps, one step of clock drift either way).
 * - The secret is stored only sealed with ADMIN_TOTP_KEY (AES-256-GCM; key_id names the key). Without the key nothing is
 *   enrolled (503 totp_unavailable). A second key later: setTotpKeys gets [new, old]: new enrols seal with the first, an
 *   existing secret opens with the key its key_id names (no rotation code now; contract adminTwoFactor.storage).
 * - Replay: a code is accepted only for a step AFTER the last step used (admin_totp.last_step, under the row lock).
 * - 10 recovery codes (argon2 hashes), shown once; each works once and counts as a sign-in.
 * - The switch admin_security_settings.totp_required ships OFF; an enrolled admin needs his code either way.
 * Secrets, codes, recovery codes and enrol tokens are never logged, audited or put in an error the server logs.
 */
type At = ColumnType<Date, Date, Date>;
interface AdminTotpTable { admin_id: string; secret_enc: Buffer; key_id: string; enrolled_at: At; last_step: ColumnType<string, number | string | undefined, number | string> }
interface AdminTotpPendingTable { admin_id: string; secret_enc: Buffer; key_id: string; created_at: At; expires_at: At }
interface AdminTotpRecoveryCodesTable { code_id: Generated<string>; admin_id: string; code_hash: string; created_at: At; used_at: ColumnType<Date | null, Date | null | undefined, Date | null> }
interface AdminSecuritySettingsTable { id: number; totp_required: boolean; updated_at: At; updated_by: ColumnType<string | null, string | null | undefined, string | null> }
declare module "../db/schema.js" {
  interface Database {
    admin_totp: AdminTotpTable;
    admin_totp_pending: AdminTotpPendingTable;
    admin_totp_recovery_codes: AdminTotpRecoveryCodesTable;
    admin_security_settings: AdminSecuritySettingsTable;
  }
}

export const TOTP = { digits: 6, periodSeconds: 30, driftSteps: 1, secretBytes: 20, recoveryCodes: 10, enrolSeconds: 600, issuer: "Movera Admin" } as const;

/* ---- RFC 4648 base32 and RFC 6238 codes ---- */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export const totpStep = (now: Date) => Math.floor(now.getTime() / 1000 / TOTP.periodSeconds);
/** The code of one 30 s step (also what the tests and the staging robot compute). */
export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  const bin = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(bin % 10 ** TOTP.digits).padStart(TOTP.digits, "0");
}
/** The step a code belongs to (now ± driftSteps), only if it is AFTER lastStep; else null. */
export function matchStep(secret: Buffer, code: string, now: Date, lastStep: number): number | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const current = totpStep(now);
  let found: number | null = null;
  for (let step = current - TOTP.driftSteps; step <= current + TOTP.driftSteps; step++) {
    const same = timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code));
    if (same && step > lastStep && found === null) found = step;
  }
  return found;
}

/* ---- the sealing key ---- */

export type TotpKey = { keyId: string; key: Buffer };
export function totpKeyFrom(raw: string | undefined): TotpKey | null {
  if (!raw) return null;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) return null;
  return { keyId: `k-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`, key };
}
let keys: TotpKey[] = [];
/** app.ts: the configured key (first = the one new enrols seal with). None = enrol answers 503 totp_unavailable. */
export function setTotpKeys(next: TotpKey[]): void {
  keys = next;
}
/** Fable F5: is a sealing key configured (no key = nothing can be set up, the switch cannot go ON). */
export const totpKeyConfigured = (): boolean => keys.length > 0;
export const unavailable = () => new ApiError("unavailable", "Two-step sign-in is not set up on this server yet.", { reason: "totp_unavailable" });
function seal(secret: Buffer): { secret_enc: Buffer; key_id: string } {
  const key = keys[0];
  if (!key) throw unavailable();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return { secret_enc: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]), key_id: key.keyId };
}
function unseal(row: { secret_enc: Buffer; key_id: string }): Buffer {
  const key = keys.find((k) => k.keyId === row.key_id);
  if (!key) throw unavailable();
  const blob = Buffer.from(row.secret_enc);
  const decipher = createDecipheriv("aes-256-gcm", key.key, blob.subarray(0, 12));
  decipher.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
}

/* ---- the enrol-only token (contract adminTwoFactor.enrolToken) ---- */

const tokenKey = (jwtSecret: string) => createHash("sha256").update(`movera-admin-totp-enrol:${jwtSecret}`).digest();
const b64u = (b: Buffer) => b.toString("base64url");
/** A 10-minute token that only the two enrol routes accept (no session; every other route refuses it: 401). */
export function enrolToken(jwtSecret: string, adminId: string, now: Date): string {
  const body = b64u(Buffer.from(JSON.stringify({ typ: "admin_totp_enrol", sub: adminId, exp: Math.floor(now.getTime() / 1000) + TOTP.enrolSeconds, n: b64u(randomBytes(9)) })));
  return `te1.${body}.${b64u(createHmac("sha256", tokenKey(jwtSecret)).update(body).digest())}`;
}
/** The admin id of a valid, unexpired enrol token, else null. */
export function readEnrolToken(jwtSecret: string, token: string, now: Date): string | null {
  const [v, body, mac] = token.split(".");
  if (v !== "te1" || !body || !mac) return null;
  const want = createHmac("sha256", tokenKey(jwtSecret)).update(body).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { typ?: unknown; sub?: unknown; exp?: unknown };
    if (claims.typ !== "admin_totp_enrol" || typeof claims.sub !== "string" || typeof claims.exp !== "number") return null;
    return claims.exp * 1000 > now.getTime() ? claims.sub : null;
  } catch {
    return null;
  }
}
/** 401 totp_enrol_required: the enrol token travels in details (ApiErrors are never logged; contract enrolToken). */
export const enrolRequired = (jwtSecret: string, adminId: string, now: Date) =>
  new ApiError("unauthenticated", "Set up two-step sign-in to continue.", { reason: "totp_enrol_required", details: [`enrolToken:${enrolToken(jwtSecret, adminId, now)}`] });

/* ---- state ---- */

/**
 * v0.18.226 P1 step 8 (Fable A2): the switch read FOR SHARE by a card publish, so the switch's own upsert (a row lock)
 * waits for that publish, and a publish waits for a running switch: the two never both pass their own check.
 */
export async function totpRequiredLocked(trx: Trx): Promise<boolean> {
  return (await trx.selectFrom("admin_security_settings").select("totp_required").where("id", "=", 1).forShare().executeTakeFirst())?.totp_required === true;
}
export async function totpRequired(ex: Executor): Promise<boolean> {
  return (await ex.selectFrom("admin_security_settings").select("totp_required").where("id", "=", 1).executeTakeFirst())?.totp_required === true;
}
export async function enrolledAt(ex: Executor, adminId: string): Promise<Date | null> {
  return (await ex.selectFrom("admin_totp").select("enrolled_at").where("admin_id", "=", adminId).executeTakeFirst())?.enrolled_at ?? null;
}
export async function recoveryCodesLeft(ex: Executor, adminId: string): Promise<number> {
  return Number((await ex.selectFrom("admin_totp_recovery_codes").select((eb) => eb.fn.countAll<string>().as("n")).where("admin_id", "=", adminId).where("used_at", "is", null).executeTakeFirstOrThrow()).n);
}

/* ---- enrol ---- */

export async function startEnrol(db: Db, admin: { adminId: string; email: string }, now: Date): Promise<{ secret: string; otpauthUrl: string; expiresAt: string }> {
  if (await enrolledAt(db, admin.adminId)) throw new ApiError("conflict", "Two-step sign-in is already set up for this account.", { reason: "totp_already_enrolled" });
  const secret = randomBytes(TOTP.secretBytes);
  const sealed = seal(secret);
  const expiresAt = new Date(now.getTime() + TOTP.enrolSeconds * 1000);
  const values = { ...sealed, created_at: now, expires_at: expiresAt };
  await db.insertInto("admin_totp_pending").values({ admin_id: admin.adminId, ...values }).onConflict((oc) => oc.column("admin_id").doUpdateSet(values)).execute();
  const s = base32Encode(secret);
  const label = encodeURIComponent(`${TOTP.issuer}:${admin.email}`);
  return { secret: s, otpauthUrl: `otpauth://totp/${label}?secret=${s}&issuer=${encodeURIComponent(TOTP.issuer)}&algorithm=SHA1&digits=${TOTP.digits}&period=${TOTP.periodSeconds}`, expiresAt: expiresAt.toISOString() };
}

const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
function recoveryCode(): string {
  // Fable F4: crypto.randomInt draws without modulo bias.
  const chars = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}
const normalRecovery = (code: string) => code.trim().toLowerCase().replace(/[^a-z0-9]/g, "");

/** Confirms the pending enrol with a code of it; answers the 10 recovery codes (shown once). In the caller's transaction. */
export async function confirmEnrol(trx: Trx, adminId: string, code: string, now: Date): Promise<string[]> {
  const pending = await trx.selectFrom("admin_totp_pending").selectAll().where("admin_id", "=", adminId).forUpdate().executeTakeFirst();
  if (!pending || pending.expires_at.getTime() <= now.getTime()) throw new ApiError("conflict", "Start the set-up again: it ended.", { reason: "totp_enrol_expired" });
  if (await enrolledAt(trx, adminId)) throw new ApiError("conflict", "Two-step sign-in is already set up for this account.", { reason: "totp_already_enrolled" });
  const step = matchStep(unseal(pending), code, now, -1);
  if (step === null) throw new ApiError("invalid_request", "That code is not right.", { reason: "invalid_totp_code" });
  await trx.insertInto("admin_totp").values({ admin_id: adminId, secret_enc: pending.secret_enc, key_id: pending.key_id, enrolled_at: now, last_step: step }).execute();
  await trx.deleteFrom("admin_totp_pending").where("admin_id", "=", adminId).execute();
  return newRecoveryCodes(trx, adminId, now);
}
async function newRecoveryCodes(trx: Trx, adminId: string, now: Date): Promise<string[]> {
  await trx.deleteFrom("admin_totp_recovery_codes").where("admin_id", "=", adminId).execute();
  const codes = Array.from({ length: TOTP.recoveryCodes }, recoveryCode);
  for (const c of codes) await trx.insertInto("admin_totp_recovery_codes").values({ admin_id: adminId, code_hash: await argonHash(normalRecovery(c)), created_at: now }).execute();
  return codes;
}

/**
 * Fable step 3 addition (1): THE check of a fresh code, shared by sign-in, the 2FA switch, the reset and (step 4) the
 * single-admin self-approval. Locks the admin's row, accepts only a step after the last one used and records it, so
 * the same code never works twice (replay-safe). In the caller's transaction. False = wrong, reused or not enrolled.
 */
export async function verifyFreshTotp(trx: Trx, adminId: string, code: string, now: Date): Promise<boolean> {
  const row = await trx.selectFrom("admin_totp").selectAll().where("admin_id", "=", adminId).forUpdate().executeTakeFirst();
  if (!row) return false;
  let secret: Buffer;
  try {
    secret = unseal(row);
  } catch {
    // Fable F4: the key is missing or changed. One log line (never the secret) so the owner knows: the admin can still
    // sign in with a recovery code, else `npm run admin -- totp-reset --email …` (contract adminTwoFactor.storage).
    console.error(JSON.stringify({ msg: "totp_secret_unreadable", adminId, keyId: row.key_id, fix: "recovery code, or npm run admin -- totp-reset" }));
    throw unavailable();
  }
  const step = matchStep(secret, code, now, Number(row.last_step));
  if (step === null) return false;
  await trx.updateTable("admin_totp").set({ last_step: step }).where("admin_id", "=", adminId).execute();
  return true;
}

/** Uses one recovery code (single use); answers how many are left, or null when none matched. In the caller's transaction. */
export async function useRecoveryCode(trx: Trx, adminId: string, code: string, now: Date): Promise<number | null> {
  const plain = normalRecovery(code);
  if (plain.length !== 10) return null;
  const rows = await trx.selectFrom("admin_totp_recovery_codes").select(["code_id", "code_hash"]).where("admin_id", "=", adminId).where("used_at", "is", null).forUpdate().execute();
  for (const r of rows) {
    if (await argonVerify(r.code_hash, plain).catch(() => false)) {
      await trx.updateTable("admin_totp_recovery_codes").set({ used_at: now }).where("code_id", "=", r.code_id).execute();
      return rows.length - 1;
    }
  }
  return null;
}

/** Removes an admin's two-step sign-in (reset by a super admin or the server CLI). In the caller's transaction. */
export async function removeTotp(trx: Trx, adminId: string): Promise<boolean> {
  const gone = await trx.deleteFrom("admin_totp").where("admin_id", "=", adminId).executeTakeFirst();
  await trx.deleteFrom("admin_totp_pending").where("admin_id", "=", adminId).execute();
  await trx.deleteFrom("admin_totp_recovery_codes").where("admin_id", "=", adminId).execute();
  return Number(gone.numDeletedRows) > 0;
}

/** staging robot (adminTwoFactor.testRobot): enrols ADMIN_TEST_EMAIL with ADMIN_TEST_TOTP_SECRET at start (kept if the same). */
export async function enrolWithSecret(db: Db, adminId: string, secretBase32: string, now: Date): Promise<void> {
  const secret = base32Decode(secretBase32);
  await db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("admin_totp").selectAll().where("admin_id", "=", adminId).forUpdate().executeTakeFirst();
    if (row && unseal(row).equals(secret)) return;
    const sealed = seal(secret);
    await trx.insertInto("admin_totp").values({ admin_id: adminId, ...sealed, enrolled_at: now, last_step: 0 }).onConflict((oc) => oc.column("admin_id").doUpdateSet({ ...sealed, enrolled_at: now, last_step: 0 })).execute();
  });
}

/* ---- notices to the admin ---- */

let mailer: EmailSender | undefined;
/** app.ts: the existing e-mail sender (Resend) for the admin's own security notices; none = audit only. */
export function setTotpMailer(next: EmailSender | undefined): void {
  mailer = next;
}
const NOTICE: Record<string, string> = {
  enrolled: "Two-step sign-in was set up for your Movera admin account.",
  reset: "Two-step sign-in was reset for your Movera admin account. You will set it up again at your next sign-in.",
  recovery_used: "A recovery code was used to sign in to your Movera admin account. Recovery codes left: {left}.",
  required_on: "Two-step sign-in is now required for every Movera admin account.",
  required_off: "Two-step sign-in is no longer required for every Movera admin account.",
};
/**
 * The audit line and (when an e-mail sender is configured) an e-mail to the admin concerned. The e-mail is sent after
 * the caller's commit and never fails the action; the code / secret is never in either.
 */
export async function totpEvent(trx: Trx, row: { by: string | null; adminId: string; action: string; detail?: Record<string, unknown> }, now: Date): Promise<() => Promise<void>> {
  await audit(trx, { adminId: row.by, action: `admin.totp_${row.action}`, targetType: "admin", targetId: row.adminId, detail: row.detail ?? {}, at: now });
  const to = (await trx.selectFrom("admins").select("email").where("admin_id", "=", row.adminId).executeTakeFirst())?.email;
  const text = (NOTICE[row.action] ?? "").replace("{left}", String(row.detail?.["recoveryCodesLeft"] ?? ""));
  return async () => {
    if (!mailer || !to || !text) return;
    await mailer.send({ to, subject: "Movera admin: two-step sign-in", text }).catch(() => undefined);
  };
}

/**
 * Fable F2: ends admin sessions (and tells every server copy at once). `who` = one admin, or "not_enrolled" = every
 * admin without two-step sign-in; `except` keeps the caller's own session. In the caller's transaction.
 */
export async function endAdminSessionsFor(trx: Trx, who: { adminId: string } | "not_enrolled", reason: string, now: Date, except?: string): Promise<number> {
  let q = trx.updateTable("auth_sessions").set({ revoked_at: now, revoked_reason: reason }).where("actor", "=", "admin").where("revoked_at", "is", null);
  q = who === "not_enrolled" ? q.where("subject_id", "not in", trx.selectFrom("admin_totp").select("admin_id")) : q.where("subject_id", "=", who.adminId);
  if (except) q = q.where("session_id", "!=", except);
  const ended = await q.returning("session_id").execute();
  await sessionsRevoked(trx, ended.map((r) => r.session_id));
  return ended.length;
}
