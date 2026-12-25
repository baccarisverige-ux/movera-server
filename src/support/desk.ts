import { countryTimeZone } from "../admin/payouts.js";
import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import type { Principal } from "../auth/guard.js";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { audit } from "../admin/audit.js";
import { lockTrip } from "../db/tripLog.js";
import { openIncident, openOf } from "../safety/incidents.js";
import { isAdminRole, permissionsOf } from "../admin/permissions.js";
import { AUTO_DEFAULTS, checkAutoMessages, type AutoMessage, SILENCES } from "./autoList.js";
import { holderDetails, type Staff } from "./access.js";
import { CLAIM_OVER, givenTo, leftBy, SUPPORT_FALLBACK_COUNTRY } from "./claims.js";
import { riderBlocked } from "../riders/moderation.js";

/**
 * Support desk (contract v0.18.15 §37, contract.json#supportDesk; owner 2026-11-02 decisions/other-support-promos.md
 * QO-1 chat-style replies, QO-2 "<first name> · Movera Support", QO-4 the same 7 topics in both apps, QO-5 claim /
 * assign now; topics and time limits are an admin setting per country with defaults, owner rule 16).
 */

type TopicSetting = { code: string; on: boolean; firstReplyMin: number; solveHours: number; assignTo?: string | undefined };
/** v0.18.15 (owner "Yes"): a ready reply in one language. */
export type ReadyReply = { id: string; lang: "sv" | "fr" | "en"; title: string; text: string };
export type SupportSettings = { country: string; rev: number; replies: ReadyReply[]; topics: TopicSetting[]; deletionFollowUpDays: number; autoFreeMinutes: number; autoMessages: AutoMessage[]; updatedAt?: string; updatedBy?: string };

const DESK = (contract as unknown as {
  supportDesk: { settings: { countries: string[]; defaults: { replies: ReadyReply[]; topics: TopicSetting[]; deletionFollowUpDays: number } }; caseIncidentKind: string; autoFree: { minutes: { default: number; min: number; max: number } } };
}).supportDesk;
export const SUPPORT_COUNTRIES: readonly string[] = DESK.settings.countries;
export { SUPPORT_FALLBACK_COUNTRY };
const DELETION_CATEGORY: string = (contract as unknown as { deletionFollowUp: { category: string } }).deletionFollowUp.category;
const CATEGORIES: readonly string[] = (contract as unknown as { support: { categories: string[] } }).support.categories;

/** v0.18.231 (contract.json#supportDesk.autoFree.minutes): after how long without an answer a taken chat is free again. */
export const AUTO_FREE = DESK.autoFree.minutes;
const freeMinutes = (v: unknown, fallback: number) => (typeof v === "number" && Number.isInteger(v) && v >= AUTO_FREE.min && v <= AUTO_FREE.max ? v : fallback);

export function defaultSettings(country: string): SupportSettings {
  const d = DESK.settings.defaults;
  return { country, rev: 1, replies: d.replies.map((r) => ({ ...r })), topics: d.topics.map((t) => ({ ...t })), deletionFollowUpDays: d.deletionFollowUpDays, autoFreeMinutes: AUTO_FREE.default, autoMessages: AUTO_DEFAULTS.map((m) => ({ ...m, text: { ...m.text } })) };
}

/** v0.18.188 (contract.json#deletionFollowUp.deadline, owner "Yes, 30 days alert"): 1-365 days, else the default. */
export const FOLLOW_UP_DAYS_MIN = 1;
export const FOLLOW_UP_DAYS_MAX = 365;
const followUpDays = (v: unknown, fallback: number) => (typeof v === "number" && Number.isInteger(v) && v >= FOLLOW_UP_DAYS_MIN && v <= FOLLOW_UP_DAYS_MAX ? v : fallback);

/** A saved document over the defaults: every contract topic once, in the contract order. */
function merged(country: string, doc: unknown, rev: number, updatedAt?: Date, updatedBy?: string | null): SupportSettings {
  const base = defaultSettings(country);
  const raw = (doc && typeof doc === "object" ? doc : {}) as Partial<SupportSettings>;
  const saved = new Map((Array.isArray(raw.topics) ? raw.topics : []).map((t) => [t.code, t]));
  return {
    country,
    rev,
    replies: Array.isArray(raw.replies) ? raw.replies : base.replies,
    topics: base.topics.map((t) => ({ ...t, ...(saved.get(t.code) ?? {}), code: t.code })),
    deletionFollowUpDays: followUpDays(raw.deletionFollowUpDays, base.deletionFollowUpDays),
    autoFreeMinutes: freeMinutes(raw.autoFreeMinutes, base.autoFreeMinutes),
    // v0.18.231: never saved = the defaults; a saved list is the whole list (a removed standard message stays removed).
    autoMessages: Array.isArray(raw.autoMessages) ? raw.autoMessages : base.autoMessages,
    ...(updatedAt ? { updatedAt: updatedAt.toISOString() } : {}),
    ...(updatedBy ? { updatedBy } : {}),
  };
}

export async function settingsOf(ex: Executor, country: string | null): Promise<SupportSettings> {
  const c = country ?? SUPPORT_FALLBACK_COUNTRY;
  const row = await ex.selectFrom("support_settings").selectAll().where("country", "=", c).executeTakeFirst();
  return row ? merged(c, row.doc, row.rev, row.updated_at, row.updated_by) : defaultSettings(c);
}

/**
 * Since when a silence message is on with these minutes, by its id: it is sent only for a silence that began after that,
 * so switching one on never writes to every old ticket at once. Kept on the server only (no answer carries it).
 */
type AutoSince = Record<string, string>;
function silenceSince(list: readonly AutoMessage[], before: readonly AutoMessage[], since: AutoSince, now: Date): AutoSince {
  const old = new Map(before.map((m) => [m.id, m]));
  return Object.fromEntries(
    list.filter((m) => m.on && SILENCES.includes(m.when)).map((m) => {
      const b = old.get(m.id);
      const same = b !== undefined && b.on && b.when === m.when && b.minutes === m.minutes;
      return [m.id, (same ? since[m.id] : undefined) ?? now.toISOString()];
    }),
  );
}

/** v0.18.231: the settings of every country that saved them (a country that never did has every automatic message off). */
export async function savedSettings(ex: Executor): Promise<(SupportSettings & { autoSince: AutoSince })[]> {
  const rows = await ex.selectFrom("support_settings").selectAll().orderBy("country").execute();
  return rows.map((row) => ({ ...merged(row.country, row.doc, row.rev, row.updated_at, row.updated_by), autoSince: (row.doc as { autoSince?: AutoSince }).autoSince ?? {} }));
}

/** The country whose team, settings and time limits a ticket has: its zone's, else its own, else the fallback. */
export async function ticketCountry(ex: Executor, ticket: { zone_id: string | null; country?: string | null }): Promise<string> {
  return (await countryOfZone(ex, ticket.zone_id)) ?? ticket.country ?? SUPPORT_FALLBACK_COUNTRY;
}

export async function countryOfZone(ex: Executor, zoneId: string | null): Promise<string | null> {
  if (!zoneId) return null;
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
  return zone?.country ?? null;
}

/**
 * contract.json#supportDesk.countryTeam (owner 2026-11-03, Q93 / v0.18.79): does an admin with these zones (null = all
 * zones) cover a ticket? A zone ticket: all zones or that zone. A zone-less ticket: all zones, else a zone in the
 * ticket's country, without one in the fallback country (v0.18.231). One rule for the list check, one ticket, assign and auto-sort.
 */
export async function coversTicket(ex: Executor, adminZones: readonly string[] | null, zoneId: string | null, country: string | null): Promise<boolean> {
  const zones = adminZones ?? ["*"];
  if (zones.includes("*")) return true;
  if (zoneId !== null) return zones.includes(zoneId);
  if (zones.length === 0) return false;
  return (await ex.selectFrom("zones").select("zone_id").where("country", "=", country ?? SUPPORT_FALLBACK_COUNTRY).where("zone_id", "in", [...zones]).executeTakeFirst()) !== undefined;
}

/** Super admin, or an admin with at least one zone in that country. */
async function coversCountry(ex: Executor, who: Principal, country: string): Promise<boolean> {
  if (who.zones.includes("*")) return true;
  if (who.zones.length === 0) return false;
  const hit = await ex.selectFrom("zones").select("zone_id").where("country", "=", country).where("zone_id", "in", who.zones).executeTakeFirst();
  return hit !== undefined;
}

/** Checker LOW: the admins a topic may send its tickets to (support.reply, a zone in the country or all zones). */
export async function countryAgents(ex: Executor, country: string): Promise<{ adminId: string; name?: string }[]> {
  const zones = (await ex.selectFrom("zones").select("zone_id").where("country", "=", country).execute()).map((z) => z.zone_id);
  const rows = await ex.selectFrom("admins").select(["admin_id", "first_name", "role", "zone_ids"]).where("active", "=", true).orderBy("name").execute();
  return rows
    .filter((r) => (isAdminRole(r.role) ? permissionsOf(r.role) : []).includes("support.reply"))
    .filter((r) => r.zone_ids === null || r.zone_ids.includes("*") || r.zone_ids.some((z) => zones.includes(z)))
    .map((r) => ({ adminId: r.admin_id, ...(r.first_name ? { name: r.first_name } : {}) }));
}

export async function adminGetSettings(ex: Executor, who: Principal, country: string): Promise<SupportSettings & { agents: { adminId: string; name?: string }[] }> {
  // Checker LOW: reading a country's settings needs the same country as saving them.
  if (!(await coversCountry(ex, who, country))) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
  return { ...(await settingsOf(ex, country)), agents: await countryAgents(ex, country) };
}

export async function adminPutSettings(trx: Trx, who: Principal, body: { country: string; expectedRev: number; topics: TopicSetting[]; replies?: ReadyReply[] | undefined; deletionFollowUpDays?: number | undefined; autoFreeMinutes?: number | undefined; autoMessages?: unknown }, now: Date): Promise<SupportSettings> {
  if (!(await coversCountry(trx, who, body.country))) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
  const codes = body.topics.map((t) => t.code);
  if (new Set(codes).size !== codes.length || codes.some((c) => !CATEGORIES.includes(c)) || codes.length !== CATEGORIES.length) {
    throw badRequest("Every topic once.", "invalid_body");
  }
  if (!body.topics.some((t) => t.on)) throw badRequest("At least one topic must be on.", "topics_required");
  if (body.deletionFollowUpDays !== undefined && followUpDays(body.deletionFollowUpDays, -1) === -1) throw badRequest(`deletionFollowUpDays must be whole days from ${FOLLOW_UP_DAYS_MIN} to ${FOLLOW_UP_DAYS_MAX}.`, "invalid_body");
  if (body.autoFreeMinutes !== undefined && freeMinutes(body.autoFreeMinutes, -1) === -1) throw badRequest(`autoFreeMinutes must be whole minutes from ${AUTO_FREE.min} to ${AUTO_FREE.max}.`, "invalid_body");
  const autoMessages = body.autoMessages === undefined ? undefined : checkAutoMessages(body.autoMessages);
  for (const topic of body.topics) {
    if (!topic.assignTo) continue;
    const admin = await trx.selectFrom("admins").select(["role", "active", "zone_ids"]).where("admin_id", "=", topic.assignTo).executeTakeFirst();
    // Checker LOW: the admin needs support.reply and a zone in this country (or all zones).
    const zones = admin?.zone_ids ?? ["*"];
    const inCountry = zones.includes("*") || (zones.length > 0 && (await trx.selectFrom("zones").select("zone_id").where("country", "=", body.country).where("zone_id", "in", zones).executeTakeFirst()) !== undefined);
    if (!admin || !admin.active || !inCountry || !(isAdminRole(admin.role) ? permissionsOf(admin.role) : []).includes("support.reply")) throw badRequest("That admin cannot get support tickets in this country.", "assignee_not_allowed");
  }
  await trx.insertInto("support_settings").values({ country: body.country, doc: JSON.stringify({}), updated_at: now, updated_by: null }).onConflict((oc) => oc.column("country").doNothing()).execute();
  const locked = await trx.selectFrom("support_settings").select("rev").where("country", "=", body.country).forUpdate().executeTakeFirstOrThrow();
  if (locked.rev !== body.expectedRev) throw new ApiError("version_mismatch", "Someone saved the support settings first. Load them again.");
  const before = await settingsOf(trx, body.country);
  const autoFreeMinutes = body.autoFreeMinutes ?? before.autoFreeMinutes;
  if (autoFreeMinutes !== before.autoFreeMinutes && who.role !== "super") throw new ApiError("forbidden", "Only a super admin can change after how long a chat is free again.", { reason: "super_admin_only" });
  const kept = (await trx.selectFrom("support_settings").select("doc").where("country", "=", body.country).executeTakeFirstOrThrow()).doc as Partial<SupportSettings> & { autoSince?: AutoSince };
  // Without the field the stored list is kept (an older admin tab); a country that never saved one stays on the defaults.
  const autoList = autoMessages ?? kept.autoMessages;
  const autoSince = silenceSince(autoList ?? [], kept.autoMessages ?? [], kept.autoSince ?? {}, now);
  const replies = body.replies ?? before.replies;
  if (new Set(replies.map((r) => r.id)).size !== replies.length) throw badRequest("Every ready reply needs its own id.", "invalid_body");
  const doc = { replies: replies.map(({ id, lang, title, text }) => ({ id, lang, title: title.trim(), text: text.trim() })), topics: body.topics.map(({ code, on, firstReplyMin, solveHours, assignTo }) => ({ code, on, firstReplyMin, solveHours, ...(assignTo ? { assignTo } : {}) })), deletionFollowUpDays: body.deletionFollowUpDays ?? before.deletionFollowUpDays, autoFreeMinutes, ...(autoList ? { autoMessages: autoList, autoSince } : {}) };
  await trx
    .insertInto("support_settings")
    .values({ country: body.country, doc: JSON.stringify(doc), updated_at: now, updated_by: who.subjectId })
    .onConflict((oc) => oc.column("country").doUpdateSet({ doc: JSON.stringify(doc), rev: locked.rev + 1, updated_at: now, updated_by: who.subjectId }))
    .execute();
  await audit(trx, { adminId: who.subjectId, action: "support.settings", targetType: "support_settings", targetId: body.country, detail: { before: { replies: before.replies, topics: before.topics, deletionFollowUpDays: before.deletionFollowUpDays, autoFreeMinutes: before.autoFreeMinutes, autoMessages: before.autoMessages }, after: doc }, at: now });
  return settingsOf(trx, body.country);
}

/** QO-2: the first word of the admin's name; never an e-mail. */
export function firstNameOf(name: string | null | undefined): string | undefined {
  const clean = (name ?? "").trim();
  if (!clean || clean.includes("@")) return undefined;
  return clean.split(/\s+/)[0];
}

/** Admin view extras: who works on it, time limits of the ticket's country and topic. */
export type DeskRow = {
  ticket_id: string;
  zone_id: string | null;
  /** The ticket's own country (its zone's, else the person's when it was opened). */
  country?: string | null;
  category: string;
  status: string;
  created_at: Date;
  assigned_admin_id?: string | null;
  solved_by?: string | null;
  solved_at?: Date | null;
  incident_id?: string | null;
  first_reply_at?: Date | null;
  /** v0.18.112 (migration 0112). */
  waiting_since?: Date | null;
  rider_id?: string | null;
  driver_id?: string | null;
  /** v0.18.231 (migration 0216). */
  taken_at?: Date | null;
  left_at?: Date | null;
  left_reason?: string | null;
  left_by?: string | null;
  worked_by?: string[];
  /** 0.18.323 (migration 0251). */
  ai_state?: string | null;
  ai_danger?: boolean;
  handed_at?: Date | null;
};

/** v0.18.231 (contract.json#supportDesk.adminState.person): first names only; "erased" (v0.18.299) after the account was erased. */
async function personsOf(ex: Executor, rows: readonly DeskRow[], now: Date): Promise<(r: DeskRow) => { firstName?: string; blocked?: true } | "erased" | undefined> {
  const ids = (of: (r: DeskRow) => string | null | undefined) => [...new Set(rows.map(of).filter((x): x is string => Boolean(x)))];
  const [riderIds, driverIds] = [ids((r) => r.rider_id), ids((r) => r.driver_id)];
  const riders = riderIds.length ? await ex.selectFrom("riders").select(["rider_id", "first_name", "status", "moderation_level", "moderation_reason", "moderation_until", "version", "erased_at"]).where("rider_id", "in", riderIds).execute() : [];
  const drivers = driverIds.length ? await ex.selectFrom("drivers").select(["driver_id", "first_name", "erased_at"]).where("driver_id", "in", driverIds).execute() : [];
  const people = new Map<string, { firstName?: string; blocked?: true } | "erased">();
  for (const r of riders) people.set(r.rider_id, r.erased_at ? "erased" : { ...(r.first_name ? { firstName: r.first_name } : {}), ...(riderBlocked(r, now) ? { blocked: true as const } : {}) });
  for (const d of drivers) people.set(d.driver_id, d.erased_at ? "erased" : d.first_name ? { firstName: d.first_name } : {});
  return (r) => people.get(r.rider_id ?? r.driver_id ?? "");
}

export async function deskExtras(ex: Executor, rows: readonly DeskRow[], now: Date, staff: ReadonlyMap<string, Staff>): Promise<Map<string, Record<string, unknown>>> {
  const zoneIds = [...new Set(rows.map((r) => r.zone_id).filter((z): z is string => Boolean(z)))];
  const zones = zoneIds.length ? await ex.selectFrom("zones").select(["zone_id", "country", "time_zone"]).where("zone_id", "in", zoneIds).execute() : [];
  const countryOf = new Map(zones.map((z) => [z.zone_id, z.country as string | null]));
  const clockOf = new Map(zones.map((z) => [z.zone_id, z.time_zone]));
  // Plan job 19: a ticket without a zone has its own country's time limits.
  const limitsCountry = (r: DeskRow) => (r.zone_id ? countryOf.get(r.zone_id) : null) ?? r.country ?? SUPPORT_FALLBACK_COUNTRY;
  const settings = new Map<string, SupportSettings>();
  for (const c of new Set(rows.map(limitsCountry))) settings.set(c, await settingsOf(ex, c));
  const adminIds = [...new Set(rows.flatMap((r) => [r.assigned_admin_id, r.left_by, r.solved_by, ...(staff.get(r.ticket_id)?.had ?? [])]).filter((a): a is string => Boolean(a)))];
  const admins = adminIds.length ? await ex.selectFrom("admins").select(["admin_id", "first_name as name"]).where("admin_id", "in", adminIds).execute() : [];
  const nameOf = new Map(admins.map((a) => [a.admin_id, a.name]));
  const personOf = await personsOf(ex, rows, now);
  const out = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const s = settings.get(limitsCountry(r))!;
    const topic = s.topics.find((t) => t.code === r.category) ?? s.topics[s.topics.length - 1]!;
    // 0.18.323: the staff's time begins when a person gets it, not in the AI's part.
    const from = r.ai_danger ? r.created_at : r.handed_at ?? (r.ai_state === "thinking" || r.ai_state === "talking" || r.ai_state === "asked" ? now : r.created_at);
    const replyDue = new Date(from.getTime() + topic.firstReplyMin * 60_000);
    const solveDue = new Date(from.getTime() + topic.solveHours * 3_600_000);
    const done = r.status === "resolved" || r.status === "closed";
    // v0.18.188 (contract.json#deletionFollowUp.deadline): only account_deletion tickets carry the follow-up deadline.
    const followUpDue = r.category === DELETION_CATEGORY ? new Date(r.created_at.getTime() + s.deletionFollowUpDays * 86_400_000) : null;
    const person = personOf(r);
    // 0.18.317 (contract.json#supportDesk.timeZone): the Support role may not read the zones, so the clock comes along.
    const timeZone = (r.zone_id ? clockOf.get(r.zone_id) : null) ?? countryTimeZone(limitsCountry(r));
    const before = (staff.get(r.ticket_id)?.had ?? []).filter((a) => a !== r.assigned_admin_id).map((a) => nameOf.get(a)).filter((n): n is string => Boolean(n));
    out.set(r.ticket_id, {
      ...(timeZone ? { timeZone } : {}),
      // v0.18.231 (contract.json#supportDesk.adminState).
      ...(person === "erased" ? { personErased: true } : person ? { person } : {}),
      ...(r.assigned_admin_id && r.taken_at ? { takenAt: r.taken_at.toISOString() } : {}),
      ...(r.left_at && !r.assigned_admin_id && !done ? { notFinished: true, leftAt: r.left_at.toISOString(), leftReason: r.left_reason, ...(r.left_by ? { leftBy: { adminId: r.left_by, ...(nameOf.get(r.left_by) ? { name: nameOf.get(r.left_by) } : {}) } } : {}) } : {}),
      workedBefore: before,
      ...(followUpDue ? { followUpDueAt: followUpDue.toISOString() } : {}),
      ...(r.assigned_admin_id ? { assignedTo: { adminId: r.assigned_admin_id, ...(nameOf.get(r.assigned_admin_id!) ? { name: nameOf.get(r.assigned_admin_id!) } : {}) } } : {}),
      ...(r.solved_by ? { solvedBy: r.solved_by } : {}),
      ...(r.solved_at ? { solvedAt: r.solved_at.toISOString() } : {}),
      // v0.18.308 (contract.json#supportDesk.history.endedBy): {} = it ended before this was stored.
      ...(done ? { endedBy: { ...(r.solved_by && nameOf.get(r.solved_by) ? { adminFirstName: nameOf.get(r.solved_by) } : {}), ...(r.solved_at ? { at: r.solved_at.toISOString() } : {}) } } : {}),
      ...(r.incident_id ? { incidentId: r.incident_id } : {}),
      ...(r.first_reply_at ? { firstReplyAt: r.first_reply_at.toISOString() } : {}),
      ...(r.waiting_since ? { waitingSince: r.waiting_since.toISOString() } : {}),
      firstReplyDueAt: replyDue.toISOString(),
      solveDueAt: solveDue.toISOString(),
      late: {
        reply: (r.first_reply_at ? r.first_reply_at > replyDue : !done && now > replyDue),
        solve: (r.solved_at ? r.solved_at > solveDue : !done && now > solveDue),
        ...(followUpDue ? { followUp: !done && now > followUpDue } : {}),
      },
    });
  }
  return out;
}

/** GET /support/topics: the topics that are on for the person's country. */
/** Owner 2026-11-02: a person without a country gets it from the phone prefix (+46 SE, +33 FR, +216 TN). */
export function countryOfPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  if (phone.startsWith("+46")) return "SE";
  if (phone.startsWith("+33")) return "FR";
  if (phone.startsWith("+216")) return "TN";
  return null;
}

/** The person's country: the zone of the last trip (rider) or first zone (driver), else the driver's country, else the phone prefix. */
export async function personCountry(ex: Executor, who: { actor: "rider" | "driver"; subjectId: string }): Promise<string | null> {
  if (who.actor === "driver") {
    const d = await ex.selectFrom("drivers").select(["zone_ids", "country", "phone"]).where("driver_id", "=", who.subjectId).executeTakeFirst();
    return (await countryOfZone(ex, d?.zone_ids[0] ?? null)) ?? d?.country ?? countryOfPhone(d?.phone);
  }
  const last = await ex.selectFrom("trips").select("zone_id").where("rider_id", "=", who.subjectId).orderBy("created_at", "desc").limit(1).executeTakeFirst();
  const fromTrip = await countryOfZone(ex, last?.zone_id ?? null);
  if (fromTrip) return fromTrip;
  const rider = await ex.selectFrom("riders").select("phone").where("rider_id", "=", who.subjectId).executeTakeFirst();
  return countryOfPhone(rider?.phone);
}

/** GET /support/topics: the topics that are on for the person's country. */
export async function topicsFor(ex: Executor, who: { actor: "rider" | "driver"; subjectId: string }) {
  const country = await personCountry(ex, who);
  const s = await settingsOf(ex, country);
  return { ...(country ? { country } : {}), topics: s.topics.filter((t) => t.on).map((t) => t.code) };
}

/**
 * Owner 2026-11-02 "Yes, by topic": the admin a new ticket of this topic goes to, if he may work on it (active,
 * support.reply, covers the ticket: its zone, or for a zone-less ticket its country team); else nobody.
 */
export async function autoAssignee(ex: Executor, zoneId: string | null, category: string, country: string | null, permissionsOf: (role: string) => string[]): Promise<string | null> {
  const s = await settingsOf(ex, (await countryOfZone(ex, zoneId)) ?? country);
  const adminId = s.topics.find((t) => t.code === category)?.assignTo;
  if (!adminId) return null;
  const admin = await ex.selectFrom("admins").select(["admin_id", "role", "zone_ids", "active"]).where("admin_id", "=", adminId).executeTakeFirst();
  if (!admin || !admin.active || !permissionsOf(admin.role).includes("support.reply")) return null;
  // S4 B1.33 (v0.18.79): a zone-less ticket goes to the chosen admin of its country team too.
  const covers = await coversTicket(ex, admin.zone_ids ?? null, zoneId, (await countryOfZone(ex, zoneId)) ?? country);
  return covers ? admin.admin_id : null;
}

/** POST /support/tickets with a topic that is off for the zone's country. */
export async function assertTopicOn(ex: Executor, zoneId: string | null, category: string, fallbackCountry: string | null = null): Promise<void> {
  const s = await settingsOf(ex, (await countryOfZone(ex, zoneId)) ?? fallbackCountry);
  if (s.topics.find((t) => t.code === category)?.on === false) throw badRequest(`Topic ${category} is off.`, "topic_off");
}

/**
 * v0.18.112 BQ-A04 (contract.json#supportDesk.inboxOrder.waitingSince, migration 0112): while the ticket is open, the
 * time of the first rider / driver message with no support answer after it (ticket_messages.n gives the order); else
 * NULL. An automatic message is never an answer (v0.18.231). 0.18.323: nobody waits for staff while the AI has the ticket, but in danger;
 * after the hand-over he waits from then. Called after every message and status change, so the inbox reads it from one indexed column.
 */
export async function refreshWaiting(trx: Executor, ticketId: string): Promise<void> {
  await trx
    .updateTable("support_tickets")
    .set({
      waiting_since: sql<Date | null>`CASE WHEN support_tickets.status = 'open' AND (support_tickets.ai_danger OR coalesce(support_tickets.ai_state, '') NOT IN ('thinking', 'talking', 'asked')) THEN (
        SELECT greatest(min(m.at), CASE WHEN NOT support_tickets.ai_danger THEN support_tickets.handed_at END) FROM ticket_messages m
        WHERE m.ticket_id = support_tickets.ticket_id AND m.sender <> 'support'
          AND m.n > coalesce((SELECT max(s.n) FROM ticket_messages s WHERE s.ticket_id = support_tickets.ticket_id AND s.sender = 'support' AND s.auto IS NULL), 0)
        HAVING count(*) > 0
      ) END`,
    })
    .where("ticket_id", "=", ticketId)
    .execute();
}

/* ---------------------------------------------------------------- admin commands */

type Row = { ticket_id: string; zone_id: string | null; country: string | null; trip_id: string | null; status: "open" | "pending" | "resolved" | "closed"; category: string; assigned_admin_id: string | null; taken_at?: Date | null; incident_id: string | null };
const SOLVED = new Set(["resolved", "closed"]);

export async function claim(trx: Trx, who: Principal, row: Row, now: Date) {
  // Checker LOW: a solved or closed ticket is not claimed (it is reopened first).
  if (SOLVED.has(row.status)) throw new ApiError("invalid_transition", "This ticket is not open.", { reason: "ticket_not_open" });
  // v0.18.231 (autoFree, before: "Never"): a claim stays until the ticket is solved, handed over, left or freed.
  const other = row.assigned_admin_id && row.assigned_admin_id !== who.subjectId ? row.assigned_admin_id : null;
  // Owner 2026-11-03: a Super admin can take over a ticket another admin claimed (audited); nobody else.
  if (other && who.role !== "super") throw new ApiError("conflict", "Another admin works on this ticket.", { reason: "ticket_claimed", details: await holderDetails(trx, other) });
  await trx.updateTable("support_tickets").set({ ...givenTo(who.subjectId, now, row), updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await audit(trx, { adminId: who.subjectId, action: other ? "ticket.takeover" : "ticket.claim", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: other ? { from: other } : {}, at: now });
}

/** Owner 2026-11-02 "Leave ticket": the admin who works on it gives it back to the queue, not finished. */
export async function leave(trx: Trx, who: Principal, row: Row, now: Date) {
  if (row.assigned_admin_id !== who.subjectId) throw new ApiError("conflict", "Only the admin who works on this ticket can leave it.", { reason: "ticket_not_yours", ...(row.assigned_admin_id ? { details: await holderDetails(trx, row.assigned_admin_id) } : {}) });
  await trx.updateTable("support_tickets").set({ ...leftBy(who.subjectId, "left", now), updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await audit(trx, { adminId: who.subjectId, action: "ticket.leave", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: {}, at: now });
}

export async function assign(trx: Trx, who: Principal, row: Row, body: { adminId: string | null; reason: string }, now: Date, permissionsOf: (role: string) => string[]) {
  if (body.adminId !== null) {
    // As claim and waiting: an ended conversation gets no new holder; it is reopened first.
    if (SOLVED.has(row.status)) throw new ApiError("invalid_transition", "This ticket is not open.", { reason: "ticket_not_open" });
    const target = await trx.selectFrom("admins").select(["admin_id", "role", "zone_ids", "active"]).where("admin_id", "=", body.adminId).executeTakeFirst();
    // S4 B1.33 (owner Q93, v0.18.79): a zone-less ticket can go to its country team (same rule as the list).
    const covers = target !== undefined && (await coversTicket(trx, target.zone_ids ?? null, row.zone_id, row.country));
    if (!target || !target.active || !permissionsOf(target.role).includes("support.reply") || !covers) {
      throw badRequest("That admin cannot work on this ticket.", "assignee_not_allowed");
    }
  }
  await trx.updateTable("support_tickets").set({ ...(body.adminId !== null ? givenTo(body.adminId, now, row) : row.assigned_admin_id ? leftBy(row.assigned_admin_id, "left", now) : {}), updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await audit(trx, { adminId: who.subjectId, action: "ticket.assign", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { before: row.assigned_admin_id, after: body.adminId, reason: body.reason }, at: now });
}

export async function setTopic(trx: Trx, who: Principal, row: Row, category: string, now: Date) {
  if (!CATEGORIES.includes(category)) throw badRequest(`Unknown category ${category}.`, "invalid_body");
  await trx.updateTable("support_tickets").set({ category, updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await audit(trx, { adminId: who.subjectId, action: "ticket.topic", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { before: row.category, after: category }, at: now });
}

export async function setWaiting(trx: Trx, who: Principal, row: Row, waiting: boolean, now: Date) {
  if (SOLVED.has(row.status)) throw new ApiError("invalid_transition", "This ticket is not open.", { reason: "ticket_not_open" });
  const status = waiting ? "pending" : "open";
  await trx.updateTable("support_tickets").set({ status, updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await refreshWaiting(trx, row.ticket_id);
  await audit(trx, { adminId: who.subjectId, action: "ticket.waiting", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { before: row.status, after: status }, at: now });
}

/** Owner "until solved or handed over": solving ends the claim, so any support admin of the country can reopen. */
export async function solve(trx: Trx, who: Principal, row: Row, note: string | undefined, now: Date) {
  if (row.status === "closed") throw new ApiError("invalid_transition", "This ticket is closed.", { reason: "ticket_closed" });
  await trx.updateTable("support_tickets").set({ status: "resolved", solved_by: who.subjectId, solved_at: now, ...CLAIM_OVER, updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await refreshWaiting(trx, row.ticket_id);
  // The note is private: only in the audit log, never on the ticket the person reads.
  await audit(trx, { adminId: who.subjectId, action: "ticket.solve", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { before: row.status, ...(note ? { note } : {}) }, at: now });
}

/** v0.18.317 (contract.json#supportDesk.note): a private note, as solve's: only in the audit log. The ticket itself is not written. */
export async function saveNote(trx: Trx, who: Principal, row: Row, note: string, now: Date) {
  if (row.status === "closed") throw new ApiError("invalid_transition", "This ticket is closed.", { reason: "ticket_closed" });
  await audit(trx, { adminId: who.subjectId, action: "ticket.note", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { note }, at: now });
}

/** v0.18.231 (contract.json#supportDesk.finish): the end of a conversation; the caller has sent the answer, if any. */
export async function finish(trx: Trx, who: Principal, row: Row, answered: boolean, now: Date) {
  await trx.updateTable("support_tickets").set({ status: "resolved", solved_by: who.subjectId, solved_at: now, ...CLAIM_OVER, updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await refreshWaiting(trx, row.ticket_id);
  await audit(trx, { adminId: who.subjectId, action: "ticket.finish", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { before: row.status, answered }, at: now });
}

export async function reopen(trx: Trx, who: Principal, row: Row, reason: string, now: Date) {
  if (!SOLVED.has(row.status)) throw new ApiError("invalid_transition", "This ticket is not solved.", { reason: "ticket_not_solved" });
  await trx.updateTable("support_tickets").set({ status: "open", solved_by: null, solved_at: null, updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await refreshWaiting(trx, row.ticket_id);
  await audit(trx, { adminId: who.subjectId, action: "ticket.reopen", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { before: row.status, reason }, at: now });
}

export async function openCase(trx: Trx, who: Principal, row: Row, reason: string, now: Date) {
  if (!row.trip_id) throw new ApiError("invalid_transition", "This ticket has no trip.", { reason: "ticket_without_trip" });
  const trip = await lockTrip(trx, row.trip_id);
  const kind = DESK.caseIncidentKind;
  const incident = (await openOf(trx, trip.trip_id, kind)) ?? (await openIncident(trx, trip, { kind, raisedBy: "system", alarm: false }, now));
  await trx.updateTable("support_tickets").set({ incident_id: incident.incident_id, updated_at: now }).where("ticket_id", "=", row.ticket_id).execute();
  await audit(trx, { adminId: who.subjectId, action: "ticket.case", targetType: "ticket", targetId: row.ticket_id, zoneId: row.zone_id, detail: { incidentId: incident.incident_id, reason }, at: now });
}
