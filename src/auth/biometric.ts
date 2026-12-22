import { createHash, randomBytes } from "node:crypto";
import { contract } from "../contract/contract.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { newId } from "../ids.js";
import { riderBlocked, suspendedError } from "../riders/moderation.js";
import { closedError, isClosed } from "../accounts/deletion.js";
import { countryOfPhone } from "../config/countryLimits.js";
import { audit } from "../admin/audit.js";
import { notify } from "../notifications/service.js";
import { adminCoversZone, type Principal } from "./guard.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { assertSubjectInScope, signOutReason, type SessionSubject } from "./adminSessions.js";
import { sessionsRevoked } from "./sessionCache.js";
import { startSession, type AuthDeps, type AuthTokens, type ClientInfo, type App } from "./service.js";

/**
 * Contract v0.18.195 (job 0.18.189; contract.json#biometricSignIn; owner 2026-11-29 "Build now", "SMS only the first time to sign in.
 * After Face ID is registered, no SMS is needed again"; Rules plan/PLAN-biometric-signin.md): a phone keeps a random,
 * single-use token behind Face ID / Touch ID / Android biometrics and trades it for a new session with no SMS.
 * The server keeps the token's SHA-256 only; nothing biometric ever reaches it.
 */

type BiometricContract = {
  deviceIdPattern: string;
  maxAgeDaysRange: [number, number];
  askAgainDaysRange: [number, number];
  devicesMax: number;
  historyDays: number;
};
const BIO = (contract as unknown as { biometricSignIn: BiometricContract }).biometricSignIn;
const DEFAULTS = (contract as unknown as { configDefaults: { biometricSignIn: BiometricSetting } }).configDefaults.biometricSignIn;
export const DEVICE_ID = new RegExp(BIO.deviceIdPattern);
/** Fable round 3: status rows kept per person. */
const STATUS_ROWS_MAX = 5;
const INVITE_BATCH = 200;
const DAY_MS = 24 * 3_600_000;
const ADMIN_LIST_MAX = 20;
/** revoked_reason of a Movera (admin) revoke; it holds enrol until an SMS sign-in (adminRevokeHolds). */
export const ADMIN_REVOKED = "revoked_by_movera";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const newBiometricToken = () => `bt_${randomBytes(32).toString("base64url")}`;
const refused = (reason: string) => new ApiError("unauthenticated", "Please sign in with an SMS code.", { reason });

/* ---------------------------------------------------------------- the country setting */

export type BiometricSetting = { enabled: boolean; maxAgeDays: number | null; askScreen: boolean; invitePush: boolean; askAgainDays: number; autoScan: boolean; keepAfterSignOut: boolean };

const askAgainOk = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= BIO.askAgainDaysRange[0] && value <= BIO.askAgainDaysRange[1];

const ageOk = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= BIO.maxAgeDaysRange[0] && value <= BIO.maxAgeDaysRange[1];

/** CountryRules.biometricSignIn as stored; anything missing or wrong reads as the default (on, no maximum age). */
export function biometricSettingOf(rules: unknown): BiometricSetting {
  const raw = (rules as { biometricSignIn?: unknown } | null | undefined)?.biometricSignIn;
  const value = (raw && typeof raw === "object" ? raw : {}) as { enabled?: unknown; maxAgeDays?: unknown; askScreen?: unknown; invitePush?: unknown; askAgainDays?: unknown; autoScan?: unknown; keepAfterSignOut?: unknown };
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULTS.enabled,
    maxAgeDays: ageOk(value.maxAgeDays) ? value.maxAgeDays : DEFAULTS.maxAgeDays,
    // v0.18.195 (owner 2026-12-02): the choice screen (default on) and the one-time push (default off).
    askScreen: typeof value.askScreen === "boolean" ? value.askScreen : DEFAULTS.askScreen,
    invitePush: typeof value.invitePush === "boolean" ? value.invitePush : DEFAULTS.invitePush,
    // Owner 2026-12-02 answer 3: "Ställ in senare" asks once more after these days (default 30, 7-180).
    askAgainDays: askAgainOk(value.askAgainDays) ? value.askAgainDays : DEFAULTS.askAgainDays,
    // Owner 2026-12-02 "Yes, automatic": the scan starts by itself on the sign-in screen (default on).
    autoScan: typeof value.autoScan === "boolean" ? value.autoScan : DEFAULTS.autoScan,
    // v0.18.199 (owner 2026-12-03 "Keep Face ID after logout"): a plain sign-out keeps the phone's Face ID (default on).
    keepAfterSignOut: typeof value.keepAfterSignOut === "boolean" ? value.keepAfterSignOut : DEFAULTS.keepAfterSignOut,
  };
}

/** The live setting of a country standard; read from the table every time, so a switch-off holds at once. */
export async function biometricSettingFor(ex: Executor, country: string | null): Promise<BiometricSetting> {
  if (country === null) return { ...DEFAULTS };
  const row = await ex.selectFrom("config_live").select("document").where("doc", "=", "country_rules").where("zone_id", "=", `standard-${country}`).executeTakeFirst();
  return biometricSettingOf(row?.document);
}

/** PUT country_rules: only the country standard carries it; enabled / askScreen / invitePush true or false, maxAgeDays null or 1-365, no other key. */
export function checkBiometricSignIn(zoneKind: string, document: unknown): void {
  if (!document || typeof document !== "object" || !("biometricSignIn" in document)) return;
  if (zoneKind !== "standard") throw new ApiError("invalid_request", "Biometric sign-in is set per country, on the country standard.", { reason: "biometric_sign_in_country_only" });
  const value = (document as Record<string, unknown>)["biometricSignIn"];
  const bad = (message: string) => new ApiError("invalid_request", message, { reason: "invalid_document" });
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("biometricSignIn must be an object.");
  const v = value as Record<string, unknown>;
  const KEYS = ["enabled", "maxAgeDays", "askScreen", "invitePush", "askAgainDays", "autoScan", "keepAfterSignOut"];
  for (const key of Object.keys(v)) if (!KEYS.includes(key)) throw bad(`biometricSignIn has no ${key.slice(0, 40)}.`);
  for (const key of ["enabled", "askScreen", "invitePush", "autoScan", "keepAfterSignOut"]) if (key in v && typeof v[key] !== "boolean") throw bad(`biometricSignIn.${key} must be true or false.`);
  if ("maxAgeDays" in v && v["maxAgeDays"] !== null && !ageOk(v["maxAgeDays"])) {
    throw bad(`biometricSignIn.maxAgeDays must be empty (no limit) or a whole number from ${BIO.maxAgeDaysRange[0]} to ${BIO.maxAgeDaysRange[1]}.`);
  }
  if ("askAgainDays" in v && !askAgainOk(v["askAgainDays"])) {
    throw bad(`biometricSignIn.askAgainDays must be a whole number from ${BIO.askAgainDaysRange[0]} to ${BIO.askAgainDaysRange[1]}.`);
  }
}

/* ---------------------------------------------------------------- the person */

type Person = { phone: string; zones: string[]; limited?: boolean };

/** The account checks of an SMS sign-in (auth/service.ts findOrCreateAccount): closed, blocked rider. Unknown: biometric_unknown. */
async function personFor(trx: Trx, actor: App, subjectId: string, now: Date, limitedOk: boolean): Promise<Person> {
  if (actor === "rider") {
    const rider = await trx
      .selectFrom("riders")
      .select(["phone", "status", "moderation_level", "moderation_reason", "moderation_until", "moderation_set_at", "deletion_requested_at", "erased_at"])
      .where("rider_id", "=", subjectId)
      .executeTakeFirst();
    if (rider === undefined || rider.erased_at) throw refused("biometric_unknown");
    if (isClosed(rider)) throw closedError();
    const limited = riderBlocked(rider, now);
    if (limited && !limitedOk) throw suspendedError(rider);
    return { phone: rider.phone, zones: [], limited };
  }
  // A suspended driver still signs in: the driver app shows its Suspended screen (contract §6 account status), as with SMS.
  const driver = await trx.selectFrom("drivers").select(["phone", "zone_ids", "deletion_requested_at", "erased_at"]).where("driver_id", "=", subjectId).executeTakeFirst();
  if (driver === undefined || driver.erased_at) throw refused("biometric_unknown");
  if (isClosed(driver)) throw closedError();
  return { phone: driver.phone, zones: driver.zone_ids };
}

async function phoneOf(ex: Executor, actor: App, subjectId: string): Promise<string | null> {
  if (actor === "rider") return (await ex.selectFrom("riders").select("phone").where("rider_id", "=", subjectId).executeTakeFirst())?.phone ?? null;
  return (await ex.selectFrom("drivers").select("phone").where("driver_id", "=", subjectId).executeTakeFirst())?.phone ?? null;
}

/* ---------------------------------------------------------------- enrol */

export type EnrollBody = { deviceId: string; platform: "ios" | "android"; kind: "face" | "fingerprint" | "iris" | "unknown" };
export type Enrollment = { deviceId: string; biometricToken: string; createdAt: string };

/**
 * POST /auth/biometric/enroll (bearer). Replaces any active row of the same app, person and deviceId. lastSmsAt carries
 * over when this session was itself opened by this phone's biometric token; else it is this session's sign-in.
 */
export async function enrollBiometric(trx: Trx, who: { actor: App; subjectId: string; sessionId: string }, body: EnrollBody, now: Date): Promise<Enrollment> {
  const phone = await phoneOf(trx, who.actor, who.subjectId);
  const setting = await biometricSettingFor(trx, phone === null ? null : countryOfPhone(phone));
  if (!setting.enabled) throw new ApiError("forbidden", "Biometric sign-in is not available.", { reason: "biometric_disabled" });
  const session = await trx.selectFrom("auth_sessions").select(["created_at"]).where("session_id", "=", who.sessionId).executeTakeFirst();
  // Revoke fix 1 (owner 2026-12-02; contract.json#biometricSignIn.adminRevokeHolds): a phone Movera revoked may still be
  // signed in. No session of the person that began before the latest Movera revoke may turn Face ID on again: SMS first.
  const held = await trx
    .selectFrom("biometric_devices")
    .select("id")
    .where("actor", "=", who.actor)
    .where("subject_id", "=", who.subjectId)
    .where("revoked_reason", "=", ADMIN_REVOKED)
    .where("revoked_at", ">=", session?.created_at ?? now)
    .limit(1)
    .executeTakeFirst();
  if (held !== undefined) throw new ApiError("forbidden", "Please sign in with an SMS code first.", { reason: "biometric_revoked" });
  // Fable round 3 (S-B2): a session opened by Face ID carries its device's lastSmsAt, whatever deviceId the body names,
  // so enrolling "another" phone never restarts maxAgeDays. Its device is unknown: SMS first.
  const opened = await trx.selectFrom("auth_sessions").select(["opened_by", "biometric_device_row_id"]).where("session_id", "=", who.sessionId).executeTakeFirst();
  let lastSms: Date = session?.created_at ?? now;
  if (opened?.opened_by === "biometric") {
    const from = opened.biometric_device_row_id === null ? undefined : await trx.selectFrom("biometric_devices").select("last_sms_at").where("id", "=", opened.biometric_device_row_id).executeTakeFirst();
    if (from === undefined) throw new ApiError("forbidden", "Please sign in with an SMS code first.", { reason: "biometric_revoked" });
    lastSms = from.last_sms_at;
  }
  await trx
    .updateTable("biometric_devices")
    .set({ revoked_at: now, revoked_reason: "replaced" })
    .where("actor", "=", who.actor)
    .where("subject_id", "=", who.subjectId)
    .where("device_id", "=", body.deviceId)
    .where("revoked_at", "is", null)
    .execute();
  const token = newBiometricToken();
  await trx
    .insertInto("biometric_devices")
    .values({
      id: newId("bio", now.getTime()),
      actor: who.actor,
      subject_id: who.subjectId,
      device_id: body.deviceId,
      platform: body.platform,
      kind: body.kind,
      token_sha256: sha256(token),
      rotated_at: null,
      session_id: who.sessionId,
      last_sms_at: lastSms,
      created_at: now,
      last_used_at: null,
      revoked_at: null,
      revoked_reason: null,
    })
    .execute();
  // Fable review 2026-12-02 (S5): at most devicesMax active phones per person; the least recently used ends.
  const active = await trx
    .selectFrom("biometric_devices")
    .select(["id", "device_id"])
    .where("actor", "=", who.actor)
    .where("subject_id", "=", who.subjectId)
    .where("revoked_at", "is", null)
    .orderBy((eb) => eb.fn.coalesce("last_used_at", "created_at"), "desc")
    .orderBy("created_at", "desc")
    .execute();
  const over = active.slice(BIO.devicesMax).map((r) => r.id);
  if (over.length > 0) await trx.updateTable("biometric_devices").set({ revoked_at: now, revoked_reason: "devices_max" }).where("id", "in", over).execute();
  // Fable review 2026-12-02 (S6): audited.
  await audit(trx, { adminId: null, action: "biometric.enroll", targetType: who.actor, targetId: who.subjectId, detail: { deviceId: body.deviceId, platform: body.platform, kind: body.kind, endedOldest: over.length }, at: now });
  return { deviceId: body.deviceId, biometricToken: token, createdAt: now.toISOString() };
}

/* ---------------------------------------------------------------- refresh */

export type BiometricTokens = AuthTokens & { biometricToken: string };
type Outcome = { ok: true; tokens: BiometricTokens } | { ok: false; error: ApiError };

/**
 * POST /auth/biometric/refresh (no bearer): a new session (the same as an SMS sign-in) and the next single-use token.
 * Every refusal is final for this token: the app deletes it and asks for SMS.
 */
export async function refreshWithBiometric(deps: Pick<AuthDeps, "db" | "jwtSecret" | "clock">, body: { deviceId: string; biometricToken: string; limitedSession?: boolean | undefined }, client: ClientInfo): Promise<BiometricTokens> {
  const now = deps.clock?.() ?? new Date();
  const hash = sha256(body.biometricToken);
  const outcome = await deps.db.transaction().execute(async (trx): Promise<Outcome> => {
    // Fable round 2 (S6): every refused Face ID sign-in is audited (the person when known, else the install id).
    const no = async (reason: string, who?: { actor: App; subject_id: string }): Promise<Outcome> => {
      await audit(trx, { adminId: null, action: "biometric.sign_in_refused", targetType: who?.actor ?? "device", targetId: who?.subject_id ?? body.deviceId, detail: { reason, deviceId: body.deviceId }, at: now });
      return { ok: false, error: refused(reason) };
    };
    const revoke = async (id: string, reason: string) => {
      await trx.updateTable("biometric_devices").set({ revoked_at: now, revoked_reason: reason }).where("id", "=", id).where("revoked_at", "is", null).execute();
    };
    const row = await trx.selectFrom("biometric_devices").selectAll().where("token_sha256", "=", hash).forUpdate().executeTakeFirst();
    if (row === undefined) {
      // Fable review 2026-12-02 (S2, contract.json#biometricSignIn.lostAnswer): a superseded token is never accepted
      // again. Presenting one (a lost answer, a copy, a replay) ends the device and the sessions it opened.
      const old = await trx.selectFrom("biometric_token_history").select("device_row_id").where("token_sha256", "=", hash).executeTakeFirst();
      if (old === undefined) return no("biometric_unknown");
      const dev = await trx.selectFrom("biometric_devices").selectAll().where("id", "=", old.device_row_id).forUpdate().executeTakeFirst();
      if (dev === undefined || dev.device_id !== body.deviceId) return no("biometric_unknown");
      await revoke(dev.id, "biometric_token_reused");
      // Fable round 2 (B1): every session this device opened ends, not only the last.
      const opened = (await trx.selectFrom("auth_sessions").select("session_id").where("biometric_device_row_id", "=", dev.id).where("revoked_at", "is", null).execute()).map((x) => x.session_id);
      const all = [...new Set([...opened, ...(dev.session_id !== null ? [dev.session_id] : [])])];
      if (all.length > 0) await endSessions(trx, all, now);
      await audit(trx, { adminId: null, action: "biometric.token_reused", targetType: dev.actor, targetId: dev.subject_id, detail: { deviceId: dev.device_id }, at: now });
      return { ok: false, error: refused("biometric_token_reused") };
    }
    if (row.device_id !== body.deviceId) return no("biometric_unknown");
    if (row.revoked_at !== null) return no("biometric_revoked", row);
    // The session this phone last opened: ended by anything but its own expiry (sign-out, an admin, a new phone for a
    // driver, a phone or e-mail change, a reused refresh token) ends the device too.
    if (row.session_id !== null) {
      const last = await trx.selectFrom("auth_sessions").select(["revoked_at", "revoked_reason"]).where("session_id", "=", row.session_id).executeTakeFirst();
      // v0.18.199 (owner 2026-12-03 "Keep Face ID after logout"): only the person's own sign-out is exempt, and only
      // while the country's keepAfterSignOut is on (read live).
      if (last?.revoked_at != null && !(last.revoked_reason === OWN_SIGN_OUT && (await keepsAfterSignOut(trx, row.actor, row.subject_id)))) {
        await revoke(row.id, `session_${last.revoked_reason ?? "ended"}`);
        return no("biometric_revoked", row);
      }
    }
    const person = await personFor(trx, row.actor, row.subject_id, now, body.limitedSession === true);
    const setting = await biometricSettingFor(trx, countryOfPhone(person.phone));
    if (!setting.enabled) {
      await revoke(row.id, "biometric_disabled");
      return no("biometric_disabled", row);
    }
    if (setting.maxAgeDays !== null && now.getTime() - row.last_sms_at.getTime() > setting.maxAgeDays * DAY_MS) {
      await revoke(row.id, "biometric_expired");
      return no("biometric_expired", row);
    }
    const started = await startSession(trx, deps, { actor: row.actor, subjectId: row.subject_id, zones: person.zones }, { ...client, biometricDeviceId: row.device_id, biometricDeviceRowId: row.id, openedBy: "biometric" }, now, undefined, person.limited);
    await trx.insertInto("biometric_token_history").values({ token_sha256: row.token_sha256, device_row_id: row.id, superseded_at: now }).onConflict((oc) => oc.column("token_sha256").doNothing()).execute();
    const next = newBiometricToken();
    await trx
      .updateTable("biometric_devices")
      .set({
        token_sha256: sha256(next),
        rotated_at: now,
        session_id: started.sessionId,
        last_used_at: now,
      })
      .where("id", "=", row.id)
      .execute();
    await audit(trx, { adminId: null, action: "biometric.sign_in", targetType: row.actor, targetId: row.subject_id, detail: { deviceId: row.device_id, sessionId: started.sessionId }, at: now });
    return {
      ok: true,
      tokens: { accessToken: started.accessToken, refreshToken: started.refreshToken, expiresIn: started.expiresIn, actor: row.actor, biometricToken: next, ...(person.limited ? { limited: true as const } : {}) },
    };
  });
  if (!outcome.ok) throw outcome.error;
  return outcome.tokens;
}

/** Ends sessions as a security step (the lost answer's unused session, or a stolen token's chain). */
async function endSessions(trx: Trx, sessionIds: string[], now: Date, reason = "biometric_token_reused"): Promise<void> {
  const ended = await trx.updateTable("auth_sessions").set({ revoked_at: now, revoked_reason: reason }).where("session_id", "in", sessionIds).where("revoked_at", "is", null).returning("session_id").execute();
  if (ended.length === 0) return;
  const ids = ended.map((r) => r.session_id);
  await trx.updateTable("refresh_tokens").set({ expires_at: now }).where("session_id", "in", ids).where("expires_at", ">", now).execute();
  await trx.deleteFrom("push_devices").where("session_id", "in", ids).execute();
  await sessionsRevoked(trx, ids);
}

/* ---------------------------------------------------------------- revoke */

/** POST /auth/biometric/revoke: the person's own phone (the settings switch off). Nothing active: nothing changes. */
export async function revokeOwnBiometric(trx: Trx, who: { actor: App; subjectId: string }, deviceId: string, now: Date): Promise<void> {
  const gone = await trx
    .updateTable("biometric_devices")
    .set({ revoked_at: now, revoked_reason: "turned_off" })
    .where("actor", "=", who.actor)
    .where("subject_id", "=", who.subjectId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .returning("id")
    .execute();
  // Fable round 2 (S6): audited.
  if (gone.length > 0) await audit(trx, { adminId: null, action: "biometric.turned_off", targetType: who.actor, targetId: who.subjectId, detail: { deviceId }, at: now });
}

/** auth_sessions.revoked_reason of the person's own POST /auth/sign-out. */
export const OWN_SIGN_OUT = "signed_out";

async function keepsAfterSignOut(ex: Executor, actor: App, subjectId: string): Promise<boolean> {
  const phone = await phoneOf(ex, actor, subjectId);
  return (await biometricSettingFor(ex, phone === null ? null : countryOfPhone(phone))).keepAfterSignOut;
}

/**
 * POST /auth/sign-out: the device whose last session this is ends with it, unless the person's country keeps Face ID
 * after a sign-out (v0.18.199 keepAfterSignOut, default on): then the device stays and the sign-out is audited as kept.
 */
export async function revokeBiometricOfSession(trx: Trx, sessionId: string, now: Date): Promise<void> {
  const mine = await trx.selectFrom("biometric_devices").select(["id", "actor", "subject_id", "device_id"]).where("session_id", "=", sessionId).where("revoked_at", "is", null).forUpdate().execute();
  for (const g of mine) {
    const kept = await keepsAfterSignOut(trx, g.actor, g.subject_id);
    if (!kept) await trx.updateTable("biometric_devices").set({ revoked_at: now, revoked_reason: "signed_out" }).where("id", "=", g.id).execute();
    // Fable round 2 (S6): audited.
    await audit(trx, { adminId: null, action: "biometric.signed_out", targetType: g.actor, targetId: g.subject_id, detail: { deviceId: g.device_id, kept }, at: now });
  }
}

/**
 * Fable round 1 (v0.18.199, P1): when a country standard's keepAfterSignOut goes from on to off, the phones of that
 * country kept after their own sign-out lose Face ID now, so turning the switch on again never brings them back.
 * Phones still signed in keep it (their next sign-out follows the new setting). Audited once per publish.
 */
export async function revokeKeptBiometricOfCountry(trx: Trx, country: string, adminId: string | null, now: Date): Promise<number> {
  const rows = await trx
    .selectFrom("biometric_devices as bd")
    .innerJoin("auth_sessions as s", "s.session_id", "bd.session_id")
    .leftJoin("riders as r", (j) => j.onRef("r.rider_id", "=", "bd.subject_id").on("bd.actor", "=", "rider"))
    .leftJoin("drivers as d", (j) => j.onRef("d.driver_id", "=", "bd.subject_id").on("bd.actor", "=", "driver"))
    .select(["bd.id", "bd.device_id", "r.phone as riderPhone", "d.phone as driverPhone"])
    .where("bd.revoked_at", "is", null)
    .where("s.revoked_reason", "=", OWN_SIGN_OUT)
    .execute();
  const mine = rows.filter((row) => {
    const phone = row.riderPhone ?? row.driverPhone;
    return phone !== null && countryOfPhone(phone) === country;
  });
  if (mine.length === 0) return 0;
  await trx.updateTable("biometric_devices").set({ revoked_at: now, revoked_reason: "keep_after_sign_out_off" }).where("id", "in", mine.map((row) => row.id)).where("revoked_at", "is", null).execute();
  await audit(trx, { adminId, action: "biometric.keep_turned_off", targetType: "country", targetId: country, detail: { country, deviceIds: mine.map((row) => row.device_id) }, at: now });
  return mine.length;
}

/**
 * v0.18.199: a phone or e-mail change ends the Face ID of phones kept after a sign-out (their session is already ended,
 * so the change cannot end it); the phone making the change keeps its own, as before.
 */
export async function revokeKeptBiometricOnChange(trx: Trx, actor: App, subjectId: string, now: Date): Promise<void> {
  const signedOut = trx.selectFrom("auth_sessions").select("session_id").where("actor", "=", actor).where("subject_id", "=", subjectId).where("revoked_reason", "=", OWN_SIGN_OUT);
  const gone = await trx.updateTable("biometric_devices").set({ revoked_at: now, revoked_reason: "session_account_changed" }).where("actor", "=", actor).where("subject_id", "=", subjectId).where("revoked_at", "is", null).where("session_id", "in", signedOut).returning("device_id").execute();
  if (gone.length > 0) await audit(trx, { adminId: null, action: "biometric.account_changed", targetType: actor, targetId: subjectId, detail: { deviceIds: gone.map((g) => g.device_id) }, at: now });
}

/** Fable round 2: superseded token hashes are kept 90 days (contract.json#biometricSignIn.historyDays). */
export async function purgeBiometricTokenHistory(ex: Executor, now: Date, limit: number): Promise<number> {
  const cut = new Date(now.getTime() - BIO.historyDays * DAY_MS);
  const old = ex.selectFrom("biometric_token_history").select("token_sha256").where("superseded_at", "<", cut).limit(limit);
  const gone = await ex.deleteFrom("biometric_token_history").where("superseded_at", "<", cut).where("token_sha256", "in", old).executeTakeFirst();
  // Fable round 3: status reports of phones not seen for a year go too (never the sent / said-no marks).
  const stale = new Date(now.getTime() - 365 * DAY_MS);
  const oldStatus = ex.selectFrom("biometric_status").select("device_id").where("reported_at", "<", stale).where("invite_sent_at", "is", null).where("declined", "=", false).limit(limit);
  const goneStatus = await ex.deleteFrom("biometric_status").where("reported_at", "<", stale).where("invite_sent_at", "is", null).where("declined", "=", false).where("device_id", "in", oldStatus).executeTakeFirst();
  return Number(gone.numDeletedRows) + Number(goneStatus.numDeletedRows);
}

/** Fable round 3: account deletion revokes the devices; erasure deletes every biometric row of the person. */
export async function revokeBiometricOfAccount(trx: Trx, actor: App, subjectId: string, now: Date): Promise<void> {
  const gone = await trx.updateTable("biometric_devices").set({ revoked_at: now, revoked_reason: "account_closed" }).where("actor", "=", actor).where("subject_id", "=", subjectId).where("revoked_at", "is", null).returning("device_id").execute();
  if (gone.length > 0) await audit(trx, { adminId: null, action: "biometric.account_closed", targetType: actor, targetId: subjectId, detail: { deviceIds: gone.map((g) => g.device_id) }, at: now });
}

export async function eraseBiometricRows(ex: Executor, actor: App, subjectId: string): Promise<number> {
  const ids = ex.selectFrom("biometric_devices").select("id").where("actor", "=", actor).where("subject_id", "=", subjectId);
  const history = await ex.deleteFrom("biometric_token_history").where("device_row_id", "in", ids).executeTakeFirst();
  const devices = await ex.deleteFrom("biometric_devices").where("actor", "=", actor).where("subject_id", "=", subjectId).executeTakeFirst();
  const status = await ex.deleteFrom("biometric_status").where("actor", "=", actor).where("subject_id", "=", subjectId).executeTakeFirst();
  return Number(history.numDeletedRows) + Number(devices.numDeletedRows) + Number(status.numDeletedRows);
}

/* ---------------------------------------------------------------- admin */

export type AdminBiometricDevice = { deviceId: string; platform: "ios" | "android"; kind: string; createdAt: string; lastUsedAt: string | null; lastSmsAt: string };

export async function activeBiometricDevices(ex: Executor, subject: SessionSubject): Promise<AdminBiometricDevice[]> {
  const rows = await ex
    .selectFrom("biometric_devices")
    .select(["device_id", "platform", "kind", "created_at", "last_used_at", "last_sms_at"])
    .where("actor", "=", subject.actor)
    .where("subject_id", "=", subject.subjectId)
    .where("revoked_at", "is", null)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(ADMIN_LIST_MAX)
    .execute();
  return rows.map((r) => ({
    deviceId: r.device_id,
    platform: r.platform,
    kind: r.kind,
    createdAt: r.created_at.toISOString(),
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    lastSmsAt: r.last_sms_at.toISOString(),
  }));
}

export type AdminRevokeBody = { deviceId?: string | undefined; all?: boolean | undefined; reason?: string | undefined };

/** POST /admin/{riders|drivers}/{id}/biometric-devices/revoke { deviceId | all: true, reason }; audited. */
export async function adminRevokeBiometric(trx: Trx, who: Principal, subject: SessionSubject, body: AdminRevokeBody, now: Date): Promise<{ revoked: number; items: AdminBiometricDevice[] }> {
  const { zoneId } = await assertSubjectInScope(trx, who, subject);
  const reason = signOutReason(body);
  const all = body.all === true;
  if (all === (body.deviceId !== undefined)) throw new ApiError("invalid_request", "Send either deviceId or all: true.", { reason: "device_or_all" });
  let q = trx
    .updateTable("biometric_devices")
    .set({ revoked_at: now, revoked_reason: ADMIN_REVOKED })
    .where("actor", "=", subject.actor)
    .where("subject_id", "=", subject.subjectId)
    .where("revoked_at", "is", null);
  if (!all) q = q.where("device_id", "=", body.deviceId!);
  const revoked = (await q.returning("device_id").execute()).map((r) => r.device_id);
  if (revoked.length > 0) {
    await audit(trx, { adminId: who.subjectId, action: "biometric.revoke", targetType: subject.actor, targetId: subject.subjectId, zoneId, detail: { reason, all, deviceIds: revoked }, at: now });
  }
  return { revoked: revoked.length, items: await activeBiometricDevices(trx, subject) };
}


/* ---------------------------------------------------------------- status + the one-time push (v0.18.195) */

export type StatusBody = { deviceId: string; platform: "ios" | "android"; capable: boolean; declined: boolean };

/** PUT /auth/biometric/status (contract.json#biometricSignIn.status): the phone's report; answers the country's switches. */
export async function reportBiometricStatus(trx: Trx, who: { actor: App; subjectId: string }, body: StatusBody, now: Date): Promise<{ enabled: boolean; askScreen: boolean; askAgainDays: number; autoScan: boolean; keepAfterSignOut: boolean }> {
  // Fable round 4 (item 1): one app install can serve two accounts (a shared or handed-down phone keeps the first
  // account's device rows). Answered like enrol (never refused: the rows are per person); the overlap is logged, and
  // the log row commits with the answer. At most STATUS_ROWS_MAX phones per person (the oldest go).
  const foreign = await trx.selectFrom("biometric_devices").select("id").where("device_id", "=", body.deviceId).where((eb) => eb.or([eb("actor", "<>", who.actor), eb("subject_id", "<>", who.subjectId)])).executeTakeFirst();
  if (foreign !== undefined) {
    await audit(trx, { adminId: null, action: "biometric.device_header_mismatch", targetType: who.actor, targetId: who.subjectId, detail: { deviceId: body.deviceId, where: "status" }, at: now });
  }
  await trx
    .insertInto("biometric_status")
    .values({ actor: who.actor, subject_id: who.subjectId, device_id: body.deviceId, platform: body.platform, capable: body.capable, declined: body.declined, reported_at: now, invite_sent_at: null })
    .onConflict((oc) => oc.columns(["actor", "subject_id", "device_id"]).doUpdateSet({ platform: body.platform, capable: body.capable, declined: body.declined, reported_at: now }))
    .execute();
  const keep = trx.selectFrom("biometric_status").select("device_id").where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).orderBy("reported_at", "desc").limit(STATUS_ROWS_MAX);
  await trx.deleteFrom("biometric_status").where("actor", "=", who.actor).where("subject_id", "=", who.subjectId).where("device_id", "not in", keep).where("invite_sent_at", "is", null).where("declined", "=", false).execute();
  const phone = await phoneOf(trx, who.actor, who.subjectId);
  const setting = await biometricSettingFor(trx, phone === null ? null : countryOfPhone(phone));
  return { enabled: setting.enabled, askScreen: setting.enabled && setting.askScreen, askAgainDays: setting.askAgainDays, autoScan: setting.autoScan, keepAfterSignOut: setting.keepAfterSignOut };
}

type InviteTexts = { pushTitle: Record<string, string>; pushBody: Record<string, string> };
const QUIET = (contract as unknown as { biometricSignIn: { quietHours: { from: number; to: number } } }).biometricSignIn.quietHours;
const METHOD: Record<"ios" | "android", Record<string, string>> = { ios: { sv: "Face ID", fr: "Face ID", en: "Face ID" }, android: { sv: "biometri", fr: "biométrie", en: "biometrics" } };

/** True inside quiet hours (21:00-08:00) in [timeZone]. */
export function inQuietHours(now: Date, timeZone: string): boolean {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now));
  return hour >= QUIET.from || hour < QUIET.to;
}

/**
 * POST /admin/biometric-invite/send { country } (contract.json#biometricSignIn.invitePush; owner 2026-12-02): ONE push to
 * each rider / driver of the country whose phone reported capable and not declined, with no active biometric device and
 * never sent. Quiet hours (21-08 in the country's time zone): nothing is sent, they wait for the next send. Audited.
 */
export async function sendBiometricInvites(db: Db, who: Principal, country: string, now: Date): Promise<{ sent: number; quietHours: number; already: number }> {
  // Fable review 2026-12-02 (S4): only an admin who covers this country's standard.
  if (!adminCoversZone(who, `standard-${country}`)) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
  const setting = await biometricSettingFor(db, country);
  if (!setting.enabled || !setting.invitePush) throw new ApiError("conflict", "The Face ID push is off for this country.", { reason: "invite_push_off" });
  const zone = await db.selectFrom("zones").select("time_zone").where("zone_id", "=", `standard-${country}`).executeTakeFirst();
  const quiet = inQuietHours(now, zone?.time_zone ?? "Europe/Stockholm");
  // Fable round 2-3: set-based reads, then the sends in small transactions (never one big one); each person is marked
  // in the same transaction as their push, so a retry or a second press never sends twice.
  const rows = await db.selectFrom("biometric_status").select(["actor", "subject_id", "platform"]).where("capable", "=", true).where("declined", "=", false).orderBy("reported_at", "desc").execute();
  const keyOf = (r: { actor: string; subject_id: string }) => `${r.actor}:${r.subject_id}`;
  const done = new Set((await db.selectFrom("biometric_status").select(["actor", "subject_id"]).where((eb) => eb.or([eb("invite_sent_at", "is not", null), eb("declined", "=", true)])).execute()).map(keyOf));
  for (const r of await db.selectFrom("biometric_devices").select(["actor", "subject_id"]).where("revoked_at", "is", null).execute()) done.add(keyOf(r));
  const riderIds = [...new Set(rows.filter((r) => r.actor === "rider").map((r) => r.subject_id))];
  const driverIds = [...new Set(rows.filter((r) => r.actor === "driver").map((r) => r.subject_id))];
  const phones = new Map<string, string>();
  if (riderIds.length > 0) for (const r of await db.selectFrom("riders").select(["rider_id", "phone"]).where("rider_id", "in", riderIds).execute()) if (r.phone) phones.set(`rider:${r.rider_id}`, r.phone);
  if (driverIds.length > 0) for (const d of await db.selectFrom("drivers").select(["driver_id", "phone"]).where("driver_id", "in", driverIds).execute()) if (d.phone) phones.set(`driver:${d.driver_id}`, d.phone);
  const seen = new Set<string>();
  const todo: typeof rows = [];
  let waiting = 0;
  let already = 0;
  for (const row of rows) {
    const key = keyOf(row);
    if (seen.has(key)) continue;
    seen.add(key);
    const phone = phones.get(key);
    if (phone === undefined || countryOfPhone(phone) !== country) continue;
    if (done.has(key)) already++;
    else if (quiet) waiting++;
    else todo.push(row);
  }
  const texts = (contract as unknown as { biometricSignIn: { texts: InviteTexts } }).biometricSignIn.texts;
  let sent = 0;
  for (let k = 0; k < todo.length; k += INVITE_BATCH) {
    sent += await db.transaction().execute(async (trx) => {
      let n = 0;
      for (const row of todo.slice(k, k + INVITE_BATCH)) {
        // Sent meanwhile (another press): skip.
        const marked = await trx.updateTable("biometric_status").set({ invite_sent_at: now }).where("actor", "=", row.actor).where("subject_id", "=", row.subject_id).where("invite_sent_at", "is", null).returning("device_id").execute();
        if (marked.length === 0) continue;
        const fill = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([lang, text]) => [lang, text.replace("{method}", METHOD[row.platform][lang] ?? "Face ID")]));
        const title = fill(texts.pushTitle);
        const body = fill(texts.pushBody);
        // Fable review 2026-12-02 (S3): in the person's own language (else the country's).
        const lang = await noticeLanguage(trx, { actor: row.actor, id: row.subject_id }, `standard-${country}`);
        await notify(trx, { audience: row.actor, subjectId: row.subject_id, kind: "biometric_invite", title: title[lang] ?? title["sv"]!, body: body[lang] ?? body["sv"]!, deepLink: row.actor === "driver" ? "movera-driver://face-id" : "movera://face-id", data: { texts: { title, body } }, bell: false }, now);
        n++;
      }
      return n;
    });
  }
  await audit(db, { adminId: who.subjectId, action: "biometric.invite_push", targetType: "country", targetId: country, zoneId: `standard-${country}`, detail: { sent, quietHours: waiting, already }, at: now });
  return { sent, quietHours: waiting, already };
}
