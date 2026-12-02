import { createHash, randomBytes } from "node:crypto";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { newId } from "../ids.js";
import { riderBlocked, suspendedError } from "../riders/moderation.js";
import { closedError, isClosed } from "../accounts/deletion.js";
import { countryOfPhone } from "../config/countryLimits.js";
import { audit } from "../admin/audit.js";
import { notify } from "../notifications/service.js";
import type { Principal } from "./guard.js";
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
  lostAnswerSeconds: number;
  maxAgeDaysRange: [number, number];
  askAgainDaysRange: [number, number];
};
const BIO = (contract as unknown as { biometricSignIn: BiometricContract }).biometricSignIn;
const DEFAULTS = (contract as unknown as { configDefaults: { biometricSignIn: BiometricSetting } }).configDefaults.biometricSignIn;
export const DEVICE_ID = new RegExp(BIO.deviceIdPattern);
export const LOST_ANSWER_MS = BIO.lostAnswerSeconds * 1000;
const DAY_MS = 24 * 3_600_000;
const ADMIN_LIST_MAX = 20;
/** revoked_reason of a Movera (admin) revoke; it holds enrol until an SMS sign-in (adminRevokeHolds). */
const ADMIN_REVOKED = "revoked_by_movera";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const newBiometricToken = () => `bt_${randomBytes(32).toString("base64url")}`;
const refused = (reason: string) => new ApiError("unauthenticated", "Please sign in with an SMS code.", { reason });

/* ---------------------------------------------------------------- the country setting */

export type BiometricSetting = { enabled: boolean; maxAgeDays: number | null; askScreen: boolean; invitePush: boolean; askAgainDays: number };

const askAgainOk = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= BIO.askAgainDaysRange[0] && value <= BIO.askAgainDaysRange[1];

const ageOk = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= BIO.maxAgeDaysRange[0] && value <= BIO.maxAgeDaysRange[1];

/** CountryRules.biometricSignIn as stored; anything missing or wrong reads as the default (on, no maximum age). */
export function biometricSettingOf(rules: unknown): BiometricSetting {
  const raw = (rules as { biometricSignIn?: unknown } | null | undefined)?.biometricSignIn;
  const value = (raw && typeof raw === "object" ? raw : {}) as { enabled?: unknown; maxAgeDays?: unknown; askScreen?: unknown; invitePush?: unknown; askAgainDays?: unknown };
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULTS.enabled,
    maxAgeDays: ageOk(value.maxAgeDays) ? value.maxAgeDays : DEFAULTS.maxAgeDays,
    // v0.18.195 (owner 2026-12-02): the choice screen (default on) and the one-time push (default off).
    askScreen: typeof value.askScreen === "boolean" ? value.askScreen : DEFAULTS.askScreen,
    invitePush: typeof value.invitePush === "boolean" ? value.invitePush : DEFAULTS.invitePush,
    // Owner 2026-12-02 answer 3: "Ställ in senare" asks once more after these days (default 30, 7-180).
    askAgainDays: askAgainOk(value.askAgainDays) ? value.askAgainDays : DEFAULTS.askAgainDays,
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
  const KEYS = ["enabled", "maxAgeDays", "askScreen", "invitePush", "askAgainDays"];
  for (const key of Object.keys(v)) if (!KEYS.includes(key)) throw bad(`biometricSignIn has no ${key.slice(0, 40)}.`);
  for (const key of ["enabled", "askScreen", "invitePush"]) if (key in v && typeof v[key] !== "boolean") throw bad(`biometricSignIn.${key} must be true or false.`);
  if ("maxAgeDays" in v && v["maxAgeDays"] !== null && !ageOk(v["maxAgeDays"])) {
    throw bad(`biometricSignIn.maxAgeDays must be empty (no limit) or a whole number from ${BIO.maxAgeDaysRange[0]} to ${BIO.maxAgeDaysRange[1]}.`);
  }
  if ("askAgainDays" in v && !askAgainOk(v["askAgainDays"])) {
    throw bad(`biometricSignIn.askAgainDays must be a whole number from ${BIO.askAgainDaysRange[0]} to ${BIO.askAgainDaysRange[1]}.`);
  }
}

/* ---------------------------------------------------------------- the person */

type Person = { phone: string; zones: string[] };

/** The account checks of an SMS sign-in (auth/service.ts findOrCreateAccount): closed, blocked rider. Unknown: biometric_unknown. */
async function personFor(trx: Trx, actor: App, subjectId: string, now: Date): Promise<Person> {
  if (actor === "rider") {
    const rider = await trx
      .selectFrom("riders")
      .select(["phone", "status", "moderation_level", "moderation_reason", "moderation_until", "moderation_set_at", "deletion_requested_at", "erased_at"])
      .where("rider_id", "=", subjectId)
      .executeTakeFirst();
    if (rider === undefined || rider.erased_at) throw refused("biometric_unknown");
    if (isClosed(rider)) throw closedError();
    if (riderBlocked(rider, now)) throw suspendedError(rider);
    return { phone: rider.phone, zones: [] };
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
  const chained = await trx
    .selectFrom("biometric_devices")
    .select(["last_sms_at"])
    .where("actor", "=", who.actor)
    .where("subject_id", "=", who.subjectId)
    .where("device_id", "=", body.deviceId)
    .where("session_id", "=", who.sessionId)
    .orderBy("created_at", "desc")
    .executeTakeFirst();
  const lastSms = chained?.last_sms_at ?? session?.created_at ?? now;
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
      prev_token_sha256: null,
      rotated_at: null,
      session_id: who.sessionId,
      last_sms_at: lastSms,
      created_at: now,
      last_used_at: null,
      revoked_at: null,
      revoked_reason: null,
    })
    .execute();
  return { deviceId: body.deviceId, biometricToken: token, createdAt: now.toISOString() };
}

/* ---------------------------------------------------------------- refresh */

export type BiometricTokens = AuthTokens & { biometricToken: string };
type Outcome = { ok: true; tokens: BiometricTokens } | { ok: false; error: ApiError };

/**
 * POST /auth/biometric/refresh (no bearer): a new session (the same as an SMS sign-in) and the next single-use token.
 * Every refusal is final for this token: the app deletes it and asks for SMS.
 */
export async function refreshWithBiometric(deps: Pick<AuthDeps, "db" | "jwtSecret" | "clock">, body: { deviceId: string; biometricToken: string }, client: ClientInfo): Promise<BiometricTokens> {
  const now = deps.clock?.() ?? new Date();
  const hash = sha256(body.biometricToken);
  const outcome = await deps.db.transaction().execute(async (trx): Promise<Outcome> => {
    const revoke = async (id: string, reason: string) => {
      await trx.updateTable("biometric_devices").set({ revoked_at: now, revoked_reason: reason }).where("id", "=", id).where("revoked_at", "is", null).execute();
    };
    let row = await trx.selectFrom("biometric_devices").selectAll().where("token_sha256", "=", hash).forUpdate().executeTakeFirst();
    let lostAnswer = false;
    if (row === undefined) {
      // The token before the current one: a lost answer (once its replacement is still unused and within 60 s), else theft.
      const prev = await trx.selectFrom("biometric_devices").selectAll().where("prev_token_sha256", "=", hash).forUpdate().executeTakeFirst();
      if (prev === undefined || prev.device_id !== body.deviceId) return { ok: false, error: refused("biometric_unknown") };
      if (prev.revoked_at !== null) return { ok: false, error: refused("biometric_revoked") };
      const fresh = prev.rotated_at !== null && now.getTime() - prev.rotated_at.getTime() <= LOST_ANSWER_MS && !prev.prev_token_used;
      if (!fresh) {
        await revoke(prev.id, "biometric_token_reused");
        if (prev.session_id !== null) await endSessions(trx, [prev.session_id], now);
        return { ok: false, error: refused("biometric_token_reused") };
      }
      row = prev;
      lostAnswer = true;
    }
    if (row.device_id !== body.deviceId) return { ok: false, error: refused("biometric_unknown") };
    if (row.revoked_at !== null) return { ok: false, error: refused("biometric_revoked") };
    // The session this phone last opened: ended by anything but its own expiry (sign-out, an admin, a new phone for a
    // driver, a phone or e-mail change, a reused refresh token) ends the device too.
    if (row.session_id !== null) {
      const last = await trx.selectFrom("auth_sessions").select(["revoked_at", "revoked_reason"]).where("session_id", "=", row.session_id).executeTakeFirst();
      if (last?.revoked_at != null) {
        await revoke(row.id, `session_${last.revoked_reason ?? "ended"}`);
        return { ok: false, error: refused("biometric_revoked") };
      }
    }
    const person = await personFor(trx, row.actor, row.subject_id, now);
    const setting = await biometricSettingFor(trx, countryOfPhone(person.phone));
    if (!setting.enabled) {
      await revoke(row.id, "biometric_disabled");
      return { ok: false, error: refused("biometric_disabled") };
    }
    if (setting.maxAgeDays !== null && now.getTime() - row.last_sms_at.getTime() > setting.maxAgeDays * DAY_MS) {
      await revoke(row.id, "biometric_expired");
      return { ok: false, error: refused("biometric_expired") };
    }
    // The lost answer's session is dropped (the app never got it); the new one replaces it.
    if (lostAnswer && row.session_id !== null) await endSessions(trx, [row.session_id], now, "biometric_lost_answer");
    const started = await startSession(trx, deps, { actor: row.actor, subjectId: row.subject_id, zones: person.zones }, client, now);
    const next = newBiometricToken();
    await trx
      .updateTable("biometric_devices")
      .set({
        token_sha256: sha256(next),
        prev_token_sha256: lostAnswer ? row.prev_token_sha256 : row.token_sha256,
        rotated_at: now,
        prev_token_used: false,
        session_id: started.sessionId,
        last_used_at: now,
      })
      .where("id", "=", row.id)
      .execute();
    if (lostAnswer) await trx.updateTable("biometric_devices").set({ prev_token_used: true }).where("id", "=", row.id).execute();
    return {
      ok: true,
      tokens: { accessToken: started.accessToken, refreshToken: started.refreshToken, expiresIn: started.expiresIn, actor: row.actor, biometricToken: next },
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
  await trx
    .updateTable("biometric_devices")
    .set({ revoked_at: now, revoked_reason: "turned_off" })
    .where("actor", "=", who.actor)
    .where("subject_id", "=", who.subjectId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .execute();
}

/** POST /auth/sign-out: the device whose last session this is ends with it. */
export async function revokeBiometricOfSession(trx: Trx, sessionId: string, now: Date): Promise<void> {
  await trx.updateTable("biometric_devices").set({ revoked_at: now, revoked_reason: "signed_out" }).where("session_id", "=", sessionId).where("revoked_at", "is", null).execute();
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
export async function reportBiometricStatus(trx: Trx, who: { actor: App; subjectId: string }, body: StatusBody, now: Date): Promise<{ enabled: boolean; askScreen: boolean; askAgainDays: number }> {
  await trx
    .insertInto("biometric_status")
    .values({ actor: who.actor, subject_id: who.subjectId, device_id: body.deviceId, platform: body.platform, capable: body.capable, declined: body.declined, reported_at: now, invite_sent_at: null })
    .onConflict((oc) => oc.columns(["actor", "subject_id", "device_id"]).doUpdateSet({ platform: body.platform, capable: body.capable, declined: body.declined, reported_at: now }))
    .execute();
  const phone = await phoneOf(trx, who.actor, who.subjectId);
  const setting = await biometricSettingFor(trx, phone === null ? null : countryOfPhone(phone));
  return { enabled: setting.enabled, askScreen: setting.enabled && setting.askScreen, askAgainDays: setting.askAgainDays };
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
export async function sendBiometricInvites(trx: Trx, who: Principal, country: string, now: Date): Promise<{ sent: number; quietHours: number; already: number }> {
  const setting = await biometricSettingFor(trx, country);
  if (!setting.enabled || !setting.invitePush) throw new ApiError("conflict", "The Face ID push is off for this country.", { reason: "invite_push_off" });
  const zone = await trx.selectFrom("zones").select("time_zone").where("zone_id", "=", `standard-${country}`).executeTakeFirst();
  const rows = await trx
    .selectFrom("biometric_status")
    .selectAll()
    .where("capable", "=", true)
    .where("declined", "=", false)
    .orderBy("reported_at", "desc")
    .execute();
  const texts = (contract as unknown as { biometricSignIn: { texts: InviteTexts } }).biometricSignIn.texts;
  const quiet = inQuietHours(now, zone?.time_zone ?? "Europe/Stockholm");
  const seen = new Set<string>();
  let sent = 0;
  let waiting = 0;
  let already = 0;
  for (const row of rows) {
    const key = `${row.actor}:${row.subject_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const phone = await phoneOf(trx, row.actor, row.subject_id);
    if (phone === null || countryOfPhone(phone) !== country) continue;
    const sentBefore = await trx.selectFrom("biometric_status").select("device_id").where("actor", "=", row.actor).where("subject_id", "=", row.subject_id).where("invite_sent_at", "is not", null).executeTakeFirst();
    const anyDeclined = await trx.selectFrom("biometric_status").select("device_id").where("actor", "=", row.actor).where("subject_id", "=", row.subject_id).where("declined", "=", true).executeTakeFirst();
    const active = await trx.selectFrom("biometric_devices").select("id").where("actor", "=", row.actor).where("subject_id", "=", row.subject_id).where("revoked_at", "is", null).executeTakeFirst();
    if (sentBefore !== undefined || anyDeclined !== undefined || active !== undefined) {
      already++;
      continue;
    }
    if (quiet) {
      waiting++;
      continue;
    }
    const fill = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([lang, text]) => [lang, text.replace("{method}", METHOD[row.platform][lang] ?? "Face ID")]));
    const title = fill(texts.pushTitle);
    const body = fill(texts.pushBody);
    await notify(trx, { audience: row.actor, subjectId: row.subject_id, kind: "biometric_invite", title: title["sv"]!, body: body["sv"]!, deepLink: row.actor === "driver" ? "movera-driver://face-id" : "movera://face-id", data: { texts: { title, body } }, bell: false }, now);
    await trx.updateTable("biometric_status").set({ invite_sent_at: now }).where("actor", "=", row.actor).where("subject_id", "=", row.subject_id).execute();
    sent++;
  }
  await audit(trx, { adminId: who.subjectId, action: "biometric.invite_push", targetType: "country", targetId: country, zoneId: `standard-${country}`, detail: { sent, quietHours: waiting, already }, at: now });
  return { sent, quietHours: waiting, already };
}
