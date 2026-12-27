import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { liveDocument, standardKey } from "../config/service.js";
import { emergencyNumbersFor } from "../config/emergencyNumbers.js";
import { ApiError } from "../http/errors.js";
import { STALE_AFTER_SECONDS } from "../drivers/service.js";
import { newId } from "../ids.js";
import { noticeLanguage, type Lang } from "../notifications/noticeLanguage.js";
import type { SmsProvider } from "../sms/sms.js";
import { scrubText } from "../telemetry/scrub.js";
import { driverContacts, driverCountry } from "../accounts/phoneData.js";
import { signInSmsLastDay, smsSignInFor } from "../auth/smsSignIn.js";
import { scheduleTimer, type TimerHandler } from "../jobs/timers.js";

/**
 * v0.18.101 §92 (contract.json#sosContactsSms; BQ-V34 = BQ-S12, owner 2026-11-02 Q2 "Use them in SOS (Recommended)",
 * Rules decisions/driver-g14.md:12): the FIRST driver SOS of a case writes one SMS with his position to each of his
 * emergency contacts, when the country standard's CountryRules.sosContactsSms is on (default on).
 *
 * "SMS not connected" seam: without an SMS company (today; the owner chose 46elks + Twilio, keys missing) the rows are
 * kept in sms_outbox as `skipped` and the result is `not_connected`. With one, the rows are written `queued` inside the
 * SOS command and handed to the company only AFTER the command is saved ({@link deliverSosSms}), so the SOS answer and
 * the emergency call never wait for it. The rider's SOS never texts anybody.
 */

type Texts = { sms: Record<Lang, string>; noPosition: Record<Lang, string>; lastKnown?: Record<Lang, string> };
type SosSmsContract = { statuses: string[]; positionLink: string; callingCodes: Record<string, string>; texts: Texts };
const SCS = (contract as unknown as { sosContactsSms: SosSmsContract }).sosContactsSms;
const DEFAULTS = (contract as unknown as { configDefaults: { sosContactsSms: Record<string, boolean> } }).configDefaults.sosContactsSms;
export const SOS_SMS_KIND = "sos_contact";
/**
 * contract.json#sosContactsSms.placeAge / texts.lastKnown (words PROPOSED; the owner decides them): takes the place of
 * "Position: {link}" for a last known place measured more than STALE_AFTER_SECONDS (120) before the press. The words
 * stand here until the contract copy has them.
 */
const LAST_KNOWN: Record<Lang, string> = SCS.texts.lastKnown ?? {
  sv: "Senast kända position (för {n} min sedan): {link}",
  fr: "Dernière position connue (il y a {n} min) : {link}",
  en: "Last known position ({n} min ago): {link}",
};

export type SosSmsStatus = "off" | "no_contacts" | "not_connected" | "queued" | "sent" | "failed";
export type SosContactsSms = { status: SosSmsStatus; contacts: number; sent?: number; at: string };
type LatLng = { lat: number; lng: number };
/** ageMinutes: only for a last known place older than STALE_AFTER_SECONDS at the press. */
type SmsPlace = LatLng & { ageMinutes?: number };

/** Digits after the calling code of a full national number typed international without + (sosContactsSms.phone). */
const NATIONAL_DIGITS: Record<string, number> = { SE: 9, FR: 9, TN: 8 };
/** contract.json#sosContactsSms.phone: the final number an SMS may ever go to (E.164). */
const E164 = /^\+[1-9]\d{6,14}$/;

/**
 * contract.json#sosContactsSms.phone: + kept; 00… → +…; a leading 0 is replaced by the country's calling code; a number
 * already typed international without + (SE 46 + 9 digits, FR 33 + 9, TN 216 + 8) only gets the +; any other bare
 * number gets the code in front. Not checked here: see {@link sosSmsNumber}.
 */
export function internationalPhone(phone: string, country: string | null): string {
  const p = phone.replace(/[\s-]/g, "");
  if (p.startsWith("+")) return p;
  if (p.startsWith("00")) return `+${p.slice(2)}`;
  const code = country ? SCS.callingCodes[country] : undefined;
  if (!code) return p;
  if (p.startsWith("0")) return `${code}${p.slice(1)}`;
  const digits = code.slice(1);
  const national = country ? NATIONAL_DIGITS[country] : undefined;
  if (national !== undefined && p.startsWith(digits) && p.length === digits.length + national) return `+${p}`;
  return `${code}${p}`;
}

/** The number an SOS SMS may go to, or null (bad or missing number: kept with error invalid_number, never sent). */
export function sosSmsNumber(phone: unknown, country: string | null): string | null {
  if (typeof phone !== "string") return null;
  const n = internationalPhone(phone, country);
  return E164.test(n) ? n : null;
}

/** contract.json#sosContactsSms.text: the SMS in the driver's notice language. */
export function sosSmsText(lang: Lang, input: { driver: string; position: SmsPlace | null; emergency: string }): string {
  const age = input.position?.ageMinutes;
  const base = SCS.texts.sms[lang] ?? SCS.texts.sms.en;
  const template = age === undefined ? base : base.replace(/Position ?: \{link\}/, () => (LAST_KNOWN[lang] ?? LAST_KNOWN.en).replace("{n}", String(age)));
  const filled = input.position
    ? template.replace("{link}", SCS.positionLink.replace("{lat}", input.position.lat.toFixed(6)).replace("{lng}", input.position.lng.toFixed(6)))
    : template.replace(/Position ?: \{link\}/, () => SCS.texts.noPosition[lang] ?? SCS.texts.noPosition.en);
  // Function replacers: a "$&" or "$1" in a first name is written as typed (supervisor S3).
  return filled.replaceAll("{driver}", () => input.driver).replaceAll("{emergency}", () => input.emergency);
}

/** CountryRules.sosContactsSms of the country standard; never saved → configDefaults.sosContactsSms. */
export async function sosSmsOn(ex: Executor, country: string): Promise<boolean> {
  const rules = await liveDocument<{ sosContactsSms?: unknown }>(ex, "country_rules", standardKey(country));
  const saved = rules?.document.sosContactsSms;
  if (typeof saved === "boolean") return saved;
  return DEFAULTS[country] ?? DEFAULTS["other"] ?? true;
}

/** PUT country_rules: only the country standard carries the switch, and only as true / false. */
export function checkSosContactsSms(zoneKind: string, document: unknown): void {
  if (!document || typeof document !== "object" || !("sosContactsSms" in document)) return;
  if (zoneKind !== "standard") throw new ApiError("invalid_request", "The SOS SMS switch is set per country, on the country standard.", { reason: "sos_sms_country_only" });
  if (typeof (document as Record<string, unknown>)["sosContactsSms"] !== "boolean") throw new ApiError("invalid_request", "sosContactsSms must be true or false.", { reason: "invalid_document" });
}

const latLng = (raw: unknown): LatLng | null => {
  const r = (raw && typeof raw === "object" ? raw : null) as { lat?: unknown; lng?: unknown } | null;
  return r && typeof r.lat === "number" && typeof r.lng === "number" ? { lat: r.lat, lng: r.lng } : null;
};

/** A last known place with its age at `at`; no readable time, or 120 seconds or less = as a place without an age. */
function lastKnown(raw: unknown, measuredAt: unknown, at: Date): SmsPlace | null {
  const place = latLng(raw);
  if (!place || typeof measuredAt !== "string") return place;
  const seconds = (at.getTime() - Date.parse(measuredAt)) / 1000;
  return seconds > STALE_AFTER_SECONDS ? { ...place, ageMinutes: Math.floor(seconds / 60) } : place;
}

type Measured = { raw: unknown; measuredAt: unknown };

/** When a place was measured, in ms; a time ahead of `now` (a phone clock ahead) counts as `now`; none readable: null. */
function measuredMs(place: Measured, now: Date): number | null {
  if (!latLng(place.raw) || typeof place.measuredAt !== "string") return null;
  const ms = Date.parse(place.measuredAt);
  return Number.isNaN(ms) ? null : Math.min(ms, now.getTime());
}

/**
 * S1 (b) (contract.json#sosSmsNewestPlace, working name NEXT_SOS_SMS): of the driver's own places (the press's GPS
 * first, then the car's latest), the one measured last; equal or unreadable times keep that order. Its age is counted to
 * `now`, when the SMS is written.
 */
function newestOwnPlace(places: Measured[], now: Date): SmsPlace | null {
  let best: { place: Measured; ms: number | null } | null = null;
  for (const place of places) {
    if (!latLng(place.raw)) continue;
    const ms = measuredMs(place, now);
    if (best === null || (ms !== null && (best.ms === null || ms > best.ms))) best = { place, ms };
  }
  return best ? lastKnown(best.place.raw, best.place.measuredAt, now) : null;
}

type SosIncident = { incident_id: string; zone_id: string | null; driver_id: string | null; position: unknown; driver_fix: unknown };

/**
 * Called by the driver's SOS inside its command, for the case's first driver SOS only (incidents.contacts_sms is NULL).
 * The SMS step never fails the SOS (supervisor M2): it runs in its own savepoint; on any error only the savepoint is
 * rolled back, the case and the Movera alert stay, and the stored result is failed (sent 0).
 * `press` = the GPS of this driver press; the SMS position is press, then the car's fix, then the case's position
 * (never the rider's phone GPS first, supervisor S1). `pressedAt` = the time of this driver press: a place measured
 * more than 120 seconds before it says its age. v0.18.334 (contract sosPlaceTime): the press's own GPS too, by its
 * own `at` (when the phone measured it); it is never taken as measured at the press.
 * S1 (b) (contract sosSmsNewestPlace, NEXT_SOS_SMS; replaces the two rules above, kept here as written): the
 * newest of the press's GPS and the car's place now, by when each was measured; the case's position only when neither
 * has a place; the age is counted to `now`, when the SMS is written. `_pressedAt` is no longer read.
 */
export async function writeSosSms(
  trx: Trx,
  incident: SosIncident,
  press: unknown,
  _pressedAt: Date,
  connected: boolean,
  now: Date,
  warn?: (data: Record<string, unknown>, message: string) => void,
): Promise<{ result: SosContactsSms; queued: string[] }> {
  await sql`SAVEPOINT sos_contacts_sms`.execute(trx);
  let written: { result: SosContactsSms; queued: string[] };
  try {
    written = await smsRows(trx, incident, press, connected, now);
    await sql`RELEASE SAVEPOINT sos_contacts_sms`.execute(trx);
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT sos_contacts_sms`.execute(trx);
    warn?.({ incidentId: incident.incident_id, err: scrubText(String(error)).slice(0, 300) }, "SOS SMS step failed; the SOS case stays open");
    written = { result: { status: "failed", contacts: 0, sent: 0, at: now.toISOString() }, queued: [] };
  }
  await trx.updateTable("incidents").set({ contacts_sms: JSON.stringify(written.result) }).where("incident_id", "=", incident.incident_id).execute();
  // R1: saved with the rows, so it outlives a server stop between this save and the delivery after it.
  if (written.queued.length > 0) {
    await scheduleTimer(trx, { kind: SOS_SMS_LEFT, refId: incident.incident_id, dueAt: new Date(now.getTime() + SOS_SMS_LEFT_AFTER_MS), payload: { smsIds: written.queued } });
  }
  return written;
}

async function smsRows(trx: Trx, incident: SosIncident, press: unknown, connected: boolean, now: Date): Promise<{ result: SosContactsSms; queued: string[] }> {
  const at = now.toISOString();
  const zone = incident.zone_id ? await trx.selectFrom("zones").select("country").where("zone_id", "=", incident.zone_id).executeTakeFirst() : undefined;
  const country = zone?.country ?? null;
  if (!incident.driver_id) return { result: { status: "no_contacts", contacts: 0, at }, queued: [] };
  if (country !== null && !(await sosSmsOn(trx, country))) return { result: { status: "off", contacts: 0, at }, queued: [] };
  const { items } = await driverContacts(trx, incident.driver_id);
  if (items.length === 0) return { result: { status: "no_contacts", contacts: 0, at }, queued: [] };
  const driver = await trx.selectFrom("drivers").select(["first_name", "language"]).where("driver_id", "=", incident.driver_id).executeTakeFirstOrThrow();
  // The contacts were saved under the driver's own country (phoneData); the trip zone's country only when he has none.
  const phoneCountry = (await driverCountry(trx, incident.driver_id)) ?? country;
  const lang = await noticeLanguage(trx, { actor: "driver", id: incident.driver_id, language: driver.language }, incident.zone_id);
  const emergency = country ? ((await emergencyNumbersFor(trx, country))[0]?.number ?? "112") : "112";
  const kept = incident.driver_fix as { measuredAt?: unknown } | null;
  const reported = incident.position as { at?: unknown } | null;
  const sent = press as { at?: unknown } | null;
  // S1 (b): the car's place NOW (the copy kept when the case opened only when the server has none); the newest of the
  // driver's own places, aged to now; the case's own place (it may be the rider's phone) only when there is no other.
  const live = await trx.selectFrom("driver_locations").select(["lat", "lng", "measured_at"]).where("driver_id", "=", incident.driver_id).executeTakeFirst();
  const carNow: Measured = live ? { raw: { lat: live.lat, lng: live.lng }, measuredAt: live.measured_at.toISOString() } : { raw: kept, measuredAt: kept?.measuredAt };
  const position = newestOwnPlace([{ raw: press, measuredAt: sent?.at }, carNow], now) ?? lastKnown(reported, reported?.at, now);
  const text = sosSmsText(lang, { driver: driver.first_name, position, emergency });
  const queued: string[] = [];
  // v0.18.151 (sosContactsSms.send.dailyCap): with an SMS company, the trip zone country's daily SMS limit, counted
  // with the sign-in SMS, one step at a time per country (the same lock as the sign-in codes). Fail closed.
  let room = Number.POSITIVE_INFINITY;
  if (connected && country !== null) {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`sms-cap:${country}`}))`.execute(trx);
    room = (await smsSignInFor(trx, country)).dailyCap - (await signInSmsLastDay(trx, country, now)).count;
  }
  // v0.18.151 (sosContactsSms.send.once): one SMS per contact number per case.
  const numbers = new Set<string>();
  for (const [i, contact] of items.entries()) {
    const smsId = newId("sms", now.getTime() + i);
    const number = sosSmsNumber(contact.phone, phoneCountry);
    if (number !== null && numbers.has(number)) continue;
    if (number !== null) numbers.add(number);
    if (number !== null && connected && queued.length >= room) {
      await trx.insertInto("sms_outbox").values({ sms_id: smsId, phone: number, text, kind: SOS_SMS_KIND, status: "skipped", provider: null, error: "daily_limit", created_at: now }).execute();
      continue;
    }
    if (number === null) {
      // Supervisor S2: a wrong number must never get the driver's position.
      const raw = typeof contact.phone === "string" ? contact.phone : "";
      await trx.insertInto("sms_outbox").values({ sms_id: smsId, phone: raw, text, kind: SOS_SMS_KIND, status: connected ? "failed" : "skipped", provider: null, error: "invalid_number", created_at: now }).execute();
      continue;
    }
    await trx.insertInto("sms_outbox").values({ sms_id: smsId, phone: number, text, kind: SOS_SMS_KIND, status: connected ? "queued" : "skipped", provider: null, created_at: now }).execute();
    if (connected) queued.push(smsId);
  }
  if (!connected) return { result: { status: "not_connected", contacts: items.length, at }, queued };
  if (queued.length === 0) return { result: { status: "failed", contacts: items.length, sent: 0, at }, queued };
  return { result: { status: "queued", contacts: items.length, at }, queued };
}

/**
 * After the SOS is saved: hands the queued rows to the SMS company, one by one, then stores sent / failed on the case
 * (and tells the admin feed). Never throws; the caller does not wait for it.
 */
export async function deliverSosSms(
  db: Db,
  provider: SmsProvider,
  incidentId: string,
  smsIds: string[],
  deps: { now: () => Date; warn?: (data: Record<string, unknown>, message: string) => void; onUpdated?: (trx: Trx, incidentId: string, now: Date) => Promise<void> },
): Promise<void> {
  let claimed = 0;
  for (const smsId of smsIds) {
    const row = await db.updateTable("sms_outbox").set({ provider: provider.name }).where("sms_id", "=", smsId).where("status", "=", "queued").where("provider", "is", null).returningAll().executeTakeFirst();
    if (!row) continue;
    claimed++;
    try {
      const ref = await provider.send({ phone: row.phone, text: row.text, kind: row.kind });
      await db.updateTable("sms_outbox").set({ status: "sent", provider_ref: ref, sent_at: deps.now() }).where("sms_id", "=", smsId).execute();
    } catch (error) {
      // v0.18.151: the sender's error is a code (http_<status> | no_answer), stored as such so the daily limit counts a
      // send that may have been billed (smsSignIn.dailyCap); never the number, the text or a position in the log.
      const code = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      await db.updateTable("sms_outbox").set({ status: "failed", error: code }).where("sms_id", "=", smsId).execute();
      deps.warn?.({ smsId, incidentId, err: scrubText(code).slice(0, 80) }, "SOS SMS failed");
    }
  }
  // R1: a call that handed nothing over (the rows were already claimed) leaves the case as it is.
  if (claimed === 0 || smsIds.length === 0) return;
  await db.transaction().execute(async (trx) => {
    const now = deps.now();
    const current = await trx.selectFrom("incidents").select("contacts_sms").where("incident_id", "=", incidentId).forUpdate().executeTakeFirst();
    const before = (current?.contacts_sms ?? null) as SosContactsSms | null;
    if (!before) return;
    // R1: the case counts every row of the case's list, also the ones an earlier call sent; a row still waiting and never
    // claimed keeps the case queued until its own delivery writes the case again.
    const rows = await trx.selectFrom("sms_outbox").select(["status", "provider"]).where("sms_id", "in", smsIds).execute();
    const sent = rows.filter((r) => r.status === "sent").length;
    const waiting = rows.some((r) => r.status === "queued" && r.provider === null);
    const result: SosContactsSms = { status: sent > 0 ? "sent" : waiting ? "queued" : "failed", contacts: before.contacts, sent, at: now.toISOString() };
    await trx.updateTable("incidents").set({ contacts_sms: JSON.stringify(result), updated_at: now }).where("incident_id", "=", incidentId).execute();
    await deps.onUpdated?.(trx, incidentId, now);
  });
}

/** For the driver config: the zone country's switch. */
export const sosSmsDriverConfig = async (ex: Executor, country: string, connected: boolean) => ({ on: await sosSmsOn(ex, country), connected });

/**
 * R1 (owner 2026-12-24, plan/reports/server-routes/PROOF-ORDER.md R1): the SOS command saves this timer with its queued
 * rows. A minute later it hands over the rows that are still waiting and were never claimed: the server stopped between
 * the save and its delivery (deploy, restart, crash). Each row still goes out once (sosContactsSms.send.once): a row is
 * claimed before its send, so the command's own delivery, this timer and a second server copy never send it twice, and a
 * claimed row whose send never finished is never sent again. Normally every row is claimed already and nothing happens.
 */
export const SOS_SMS_LEFT = "sos_sms_left";
export const SOS_SMS_LEFT_AFTER_MS = 60_000;

type LeftSender = { sms: SmsProvider; warn?: (data: Record<string, unknown>, message: string) => void; onUpdated?: (trx: Trx, incidentId: string, now: Date) => Promise<void> };
let leftSender: LeftSender | undefined;
/** safetyRoutes: the SOS contacts SMS company of this server (none = not connected: no row is ever queued). */
export function setSosSmsSender(next: LeftSender | undefined): void {
  leftSender = next;
}

const leftIds = (payload: unknown): string[] => {
  const ids = (payload as { smsIds?: unknown } | null)?.smsIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
};

export const sosSmsLeftHandler: TimerHandler = Object.assign(
  async (trx: Trx, timer: Parameters<TimerHandler>[1]) => {
    if ((timer.prepared as { handed?: boolean } | null | undefined)?.handed === true) return;
    // Not handed over (no sender on this copy, or the delivery stopped): a row still waiting makes the timer try again.
    const ids = leftIds(timer.payload);
    const waiting = ids.length === 0 ? undefined : await trx.selectFrom("sms_outbox").select("sms_id").where("sms_id", "in", ids).where("status", "=", "queued").where("provider", "is", null).executeTakeFirst();
    if (waiting) throw new Error("SOS SMS rows still waiting");
  },
  {
    prepare: async (db: Db, timer: Parameters<TimerHandler>[1]) => {
      const sender = leftSender;
      if (!sender) return { handed: false };
      await deliverSosSms(db, sender.sms, timer.refId, leftIds(timer.payload), { now: () => timer.firedAt, ...(sender.warn ? { warn: sender.warn } : {}), ...(sender.onUpdated ? { onUpdated: sender.onUpdated } : {}) });
      return { handed: true };
    },
  },
);
