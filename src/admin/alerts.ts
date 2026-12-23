import { contract } from "../contract/contract.js";
import { adminCoversZone, type Principal } from "../auth/guard.js";
import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { audit } from "./audit.js";
import { isAdminRole, permissionsOf } from "./permissions.js";
import { closeLiveAlert, liveAlertRow } from "../alerts/detector.js";

/**
 * Alerts full flow (contract v0.18.15 §38, contract.json#alertDesk; owner 2026-11-02 Q5 "FULL FLOW": take — the
 * others see who has it, pass on, snooze, mute types, quiet hours, done). The admin panel finds the alerts from the
 * live data; the server keeps who works on each one, the history, and per country the mutes, settings and rules.
 * Every admin sees and acts only on alerts of their zones and of the groups their permissions cover.
 */

type Group = "safety" | "dispatch" | "drivers" | "money" | "riders" | "system" | "rules";
const DESK = (contract as unknown as {
  alertDesk: { incidentKinds: string[]; kindGroups: Record<string, Group>; permissions: { see: Record<Group, string>; act: Record<Group, string> } };
}).alertDesk;
const INCIDENT_KINDS: readonly string[] = DESK.incidentKinds;
const KEEP_DONE_DAYS = 30;
const MAX_DOC_BYTES = 256 * 1024;

type Event = { at: string; by: string; kind: "take" | "done" | "snooze" | "pass" | "reopen"; text: string; to?: string };
type RecordRow = { alert_id: string; kind: string; level: "critical" | "important" | "info"; title: string; zone_id: string | null; country: string | null; since: Date; status: "new" | "taken" | "done" | "snoozed"; owner: string | null; snooze_until: Date | null; events: unknown; updated_at: Date };
export type AlertInput = { kind: string; level: "critical" | "important" | "info"; title: string; zoneId?: string | undefined; since: string };

const groupOf = (kind: string): Group | undefined => DESK.kindGroups[kind];
const has = (who: Principal, permission: string) => (who.perms ?? []).includes(permission);
export const maySee = (who: Principal, kind: string) => {
  const group = groupOf(kind);
  return group !== undefined && has(who, DESK.permissions.see[group]);
};
const mayAct = (perms: readonly string[], kind: string) => {
  const group = groupOf(kind);
  return group !== undefined && (perms.includes(DESK.permissions.act[group]) || perms.includes("alerts.manage"));
};
/**
 * v0.18.231 (contract.json#alertDesk.noZoneTickets): the alerts of a ticket without a zone are its country team's (every
 * admin with a zone in that country) and the Super admins'.
 */
const COUNTRY_TEAM_KINDS: readonly string[] = ["ticket_open", "deletion_follow_up"];
type Where = { kind: string; zone_id: string | null; country: string | null };
/** `countries`: the countries where the admin has a zone. Any other alert without a zone: Super admins only. */
const coversAlert = (who: Principal, a: Where, countries: readonly string[]) =>
  who.zones.includes("*") || (a.zone_id !== null ? adminCoversZone(who, a.zone_id) : a.country !== null && COUNTRY_TEAM_KINDS.includes(a.kind) && countries.includes(a.country));

async function zonesOfCountry(ex: Executor, country: string): Promise<string[]> {
  return (await ex.selectFrom("zones").select("zone_id").where("country", "=", country).execute()).map((z) => z.zone_id);
}

/** The countries where the admin has a zone. */
async function countriesOf(ex: Executor, who: Principal): Promise<string[]> {
  if (who.zones.length === 0) return [];
  return (await ex.selectFrom("zones").select("country").distinct().where("zone_id", "in", who.zones).execute()).map((z) => z.country);
}

/** Super admin, or an admin with at least one zone in that country. */
export async function assertCountry(ex: Executor, who: Principal, country: string): Promise<string[]> {
  const zones = await zonesOfCountry(ex, country);
  if (!who.zones.includes("*") && !zones.some((z) => who.zones.includes(z))) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
  return zones;
}

/** Active admins with a zone in the country (Super admins included), each with what they may do. */
async function colleagues(ex: Executor, countryZones: readonly string[]) {
  const rows = await ex.selectFrom("admins").select(["admin_id", "first_name", "role", "zone_ids"]).where("active", "=", true).orderBy("name").execute();
  return rows
    .filter((r) => r.zone_ids === null || r.zone_ids.includes("*") || r.zone_ids.some((z) => countryZones.includes(z)))
    .map((r) => ({ adminId: r.admin_id, ...(r.first_name ? { name: r.first_name } : {}), zones: r.zone_ids ?? ["*"], perms: isAdminRole(r.role) ? permissionsOf(r.role) : [] }));
}

function recordView(r: RecordRow, names: Map<string, string>) {
  const events = (Array.isArray(r.events) ? r.events : []) as Event[];
  return {
    alertId: r.alert_id,
    kind: r.kind,
    level: r.level,
    title: r.title,
    ...(r.zone_id ? { zoneId: r.zone_id } : {}),
    since: r.since.toISOString(),
    status: r.status,
    ...(r.owner ? { owner: r.owner, ...(names.get(r.owner) ? { ownerName: names.get(r.owner) } : {}) } : {}),
    ...(r.snooze_until ? { snoozeUntil: r.snooze_until.toISOString() } : {}),
    events: events.map((e) => ({ ...e, ...(names.get(e.by) ? { byName: names.get(e.by) } : {}), ...(e.to && names.get(e.to) ? { toName: names.get(e.to) } : {}) })),
  };
}

async function namesOf(ex: Executor): Promise<Map<string, string>> {
  // v0.18.18 (owner "Real name from Team"): the first name only; never the e-mail.
  const rows = await ex.selectFrom("admins").select(["admin_id", "first_name"]).execute();
  return new Map(rows.filter((r) => r.first_name).map((r) => [r.admin_id, r.first_name!]));
}

/** The records an admin may see in a country: their zones there, the groups they may read; no-zone ones for Super. */
async function visibleRecords(ex: Executor, who: Principal, country: string, countryZones: readonly string[], q: { since?: Date; from?: Date; to?: Date; limit: number }) {
  const zones = who.zones.includes("*") ? [...countryZones] : countryZones.filter((z) => who.zones.includes(z));
  let query = ex.selectFrom("admin_alert_records").selectAll().where("status", "!=", "new");
  query = query.where((eb) => (who.zones.includes("*") ? eb.or([eb("zone_id", "in", zones.length ? zones : ["-"]), eb("zone_id", "is", null)]) : eb.or([eb("zone_id", "in", zones.length ? zones : ["-"]), eb.and([eb("zone_id", "is", null), eb("country", "=", country), eb("kind", "in", [...COUNTRY_TEAM_KINDS])])])));
  if (q.since) {
    const since = q.since;
    query = query.where((eb) => eb.or([eb("status", "!=", "done"), eb("updated_at", ">=", since)]));
  }
  if (q.from) query = query.where("since", ">=", q.from);
  if (q.to) query = query.where("since", "<", q.to);
  const rows = (await query.orderBy("updated_at", "desc").limit(q.limit).execute()) as RecordRow[];
  return rows.filter((r) => maySee(who, r.kind));
}

async function bookRow(ex: Executor, country: string, lock = false) {
  if (lock) await (ex as Trx).insertInto("admin_alert_book").values({ country }).onConflict((oc) => oc.column("country").doNothing()).execute();
  let q = ex.selectFrom("admin_alert_book").selectAll().where("country", "=", country);
  if (lock) q = q.forUpdate();
  return (await q.executeTakeFirst()) ?? { country, rev: 1, settings: {}, rules: [], mutes: {}, updated_at: new Date(0) };
}

type LiveRow = { alert_id: string; cause_key: string; kind: string; country: string; zone_id: string | null; level: string; title: string; title_t: unknown; detail: string; detail_t: unknown; since: Date; state: string; solved_at: Date | null; solved_t: unknown; ref: unknown; old_since: Date | null };

const render = (text: unknown) => {
  const t = text as { t?: string; a?: unknown[] } | null;
  return t?.t ? t.t.replace(/\{(\d+)\}/g, (_, i: string) => String(t.a?.[Number(i)] ?? "")) : undefined;
};

/**
 * S7 alert cap: how many SOLVED (green) alerts one alert book carries. Open alerts are never capped.
 * Solved alerts stay until an admin marks them done (owner A2) and auto_offline makes one per offline event, so their
 * number has no upper bound; the newest solved ones are kept.
 */
export const SOLVED_ALERTS_CAP = 1000;
/**
 * v0.18.131 (MF3, contract.json#alertDesk.serverDetection.liveList.openOtherCap): at most this many OPEN alerts of the
 * non-safety kinds (Critical first, then the newest). Open safety alerts (sos, car_lost, ride_check, sos_slow) are never
 * cut. When either part is cut the book carries `alertsMore`.
 */
export const OPEN_OTHER_ALERTS_CAP = 1000;
const SAFETY_KINDS: readonly string[] = Object.keys(DESK.kindGroups).filter((kind) => DESK.kindGroups[kind] === "safety");
const LEVEL_RANK: Record<string, number> = { critical: 0, important: 1, info: 2 };
const safetyRank = (kind: string) => (SAFETY_KINDS.includes(kind) ? 0 : 1);

/**
 * v0.18.23 (contract.json#alertDesk.serverDetection): the alerts the server found in the country, open or solved by
 * itself (owner A2: shown green until an admin marks them done), with the same zone and group filter as the records.
 *
 * S7 alert cap (Rules plan/S7-RECHECK-2026-11-15.md row 1; the contract sets no order and no cap). Before: one read,
 * oldest first, LIMIT 1000 over open + solved, so past 1000 not-done alerts every NEW alert (an SOS, a ride check) was
 * cut from the list the admin alert bar and its sound read. Now:
 *   open   → every one, never cut: safety kinds first, then Critical / Important / Info, the newest first;
 *   solved → after the open ones: safety kinds first, then the newest solved first, at most SOLVED_ALERTS_CAP.
 */
async function liveAlerts(ex: Executor, who: Principal, country: string): Promise<{ alerts: Record<string, unknown>[]; more?: { open: boolean; solved: boolean } }> {
  // Checker LOW: the zone and group filter runs in SQL, before the limit.
  const kinds = Object.keys(DESK.kindGroups).filter((kind) => maySee(who, kind));
  if (!kinds.length) return { alerts: [] };
  const safety = [...SAFETY_KINDS];
  const all = who.zones.includes("*");
  const zones = who.zones.length ? [...who.zones] : ["-"];
  // N1 (Rules audits/impact/alert-cap-safety-supervisor.md): open and solved are read in ONE statement, so both parts see
  // the same moment. As two reads, an alert that turned solved between them came twice and one that opened again came
  // in neither, for one poll.
  // Open: no LIMIT. An open alert is a cause that is there now; the index (country, state) finds them.
  // Solved: the newest per kind, read in index order (migration 0113: country, kind, solved_at DESC, only solved rows),
  // so the read stays small however many solved rows the table holds; then the newest SOLVED_ALERTS_CAP over all kinds.
  // MF3 (v0.18.131): both solved limits read one row more, only to know that the part was cut (alertsMore.solved).
  const zoneOf = (alias: "o" | "a") => (all ? sql`true` : sql`(${sql.ref(`${alias}.zone_id`)} = ANY(${zones}::text[]) OR (${sql.ref(`${alias}.zone_id`)} IS NULL AND ${sql.ref(`${alias}.kind`)} = ANY(${[...COUNTRY_TEAM_KINDS]}::text[])))`);
  // MF3 (v0.18.131): open safety alerts have no LIMIT; open other alerts at most OPEN_OTHER_ALERTS_CAP (one more is read
  // to know that the part was cut), Critical first, then the newest since.
  const read = (
    await sql<LiveRow>`
      SELECT o.* FROM admin_alerts_live o
       WHERE o.country = ${country} AND o.state = 'open' AND o.kind = ANY(${kinds}::text[]) AND o.kind = ANY(${safety}::text[]) AND ${zoneOf("o")}
      UNION ALL
      SELECT p.* FROM (
        SELECT o.* FROM admin_alerts_live o
         WHERE o.country = ${country} AND o.state = 'open' AND o.kind = ANY(${kinds}::text[]) AND NOT (o.kind = ANY(${safety}::text[])) AND ${zoneOf("o")}
         ORDER BY CASE o.level WHEN 'critical' THEN 0 WHEN 'important' THEN 1 WHEN 'info' THEN 2 ELSE 9 END, o.since DESC, o.alert_id
         LIMIT ${OPEN_OTHER_ALERTS_CAP + 1}) p
      UNION ALL
      SELECT c.* FROM (
        SELECT s.*
          FROM unnest(${kinds}::text[]) AS k(kind)
         CROSS JOIN LATERAL (
                SELECT a.* FROM admin_alerts_live a
                 WHERE a.country = ${country} AND a.state = 'solved' AND a.kind = k.kind AND ${zoneOf("a")}
                 ORDER BY a.solved_at DESC NULLS LAST
                 LIMIT ${SOLVED_ALERTS_CAP + 1}) s
         ORDER BY (s.kind = ANY(${[...SAFETY_KINDS]}::text[])) DESC, s.solved_at DESC NULLS LAST, s.alert_id
         LIMIT ${SOLVED_ALERTS_CAP + 1}) c`.execute(ex)
  ).rows;
  // UNION ALL keeps no order, so both parts are put in order here.
  const byOpen = (a: LiveRow, b: LiveRow) => safetyRank(a.kind) - safetyRank(b.kind) || (LEVEL_RANK[a.level] ?? 9) - (LEVEL_RANK[b.level] ?? 9) || b.since.getTime() - a.since.getTime() || a.alert_id.localeCompare(b.alert_id);
  const openOther = read.filter((r) => r.state === "open" && !SAFETY_KINDS.includes(r.kind));
  const cutOpen = openOther.length > OPEN_OTHER_ALERTS_CAP;
  const dropOpen = cutOpen ? new Set([openOther.sort(byOpen)[OPEN_OTHER_ALERTS_CAP]!.alert_id]) : new Set<string>();
  const open = read
    .filter((r) => r.state === "open" && !dropOpen.has(r.alert_id))
    .sort(byOpen);
  const solvedTime = (r: LiveRow) => r.solved_at?.getTime() ?? -Infinity;
  const solvedAll = read
    .filter((r) => r.state !== "open")
    .sort((a, b) => safetyRank(a.kind) - safetyRank(b.kind) || solvedTime(b) - solvedTime(a) || a.alert_id.localeCompare(b.alert_id));
  const cutSolved = solvedAll.length > SOLVED_ALERTS_CAP;
  const solved = solvedAll.slice(0, SOLVED_ALERTS_CAP);
  const rows = [...open, ...solved];
  const alerts = rows
    .filter((r) => coversAlert(who, r, [country]) && maySee(who, r.kind))
    .map((r) => ({
      alertId: r.alert_id,
      causeKey: r.cause_key,
      kind: r.kind,
      level: r.level,
      title: r.title,
      titleT: r.title_t,
      detail: r.detail,
      ...(r.detail_t ? { detailT: r.detail_t } : {}),
      ...(r.zone_id ? { zoneId: r.zone_id } : {}),
      country: r.country,
      since: r.since.toISOString(),
      state: r.state,
      ...(r.solved_at ? { solvedAt: r.solved_at.toISOString() } : {}),
      ...(r.solved_t ? { solvedText: render(r.solved_t), solvedT: r.solved_t } : {}),
      // v0.18.31 contract.json#alertsOldList: an old SOS / safety case (trip ended + 24 h), still open.
      ...(r.old_since ? { old: true, oldSince: r.old_since.toISOString() } : {}),
      ref: r.ref ?? {},
    }));
  return cutOpen || cutSolved ? { alerts, more: { open: cutOpen, solved: cutSolved } } : { alerts };
}

async function liveBook(ex: Executor, who: Principal, country: string) {
  const live = await liveAlerts(ex, who, country);
  // v0.18.131 contract.json#alertDesk.serverDetection.liveList.more: present only when a part was cut.
  return { alerts: live.alerts, ...(live.more ? { alertsMore: live.more } : {}) };
}

export async function alertBook(ex: Executor, who: Principal, country: string, now: Date) {
  const countryZones = await assertCountry(ex, who, country);
  const book = await bookRow(ex, country);
  const rows = await visibleRecords(ex, who, country, countryZones, { since: new Date(now.getTime() - KEEP_DONE_DAYS * 86_400_000), limit: 500 });
  const quiet = await ex.selectFrom("admin_alert_quiet").selectAll().where("admin_id", "=", who.subjectId).executeTakeFirst();
  const names = await namesOf(ex);
  const mutes = Object.fromEntries(Object.entries((book.mutes ?? {}) as Record<string, { until: string; by: string }>).filter(([, m]) => Date.parse(m.until) > now.getTime()));
  return {
    country,
    rev: book.rev,
    settings: book.settings ?? {},
    rules: book.rules ?? [],
    records: rows.map((r) => recordView(r, names)),
    mutes,
    quiet: quiet ? { on: quiet.quiet_on, from: quiet.from_hm, to: quiet.to_hm } : { on: false, from: "22:00", to: "07:00" },
    people: (await colleagues(ex, countryZones)).map((p) => ({ adminId: p.adminId, ...(p.name ? { name: p.name } : {}) })),
    ...(await liveBook(ex, who, country)),
  };
}

export async function alertHistory(ex: Executor, who: Principal, input: { country: string; from?: string | undefined; to?: string | undefined }) {
  const countryZones = await assertCountry(ex, who, input.country);
  const rows = await visibleRecords(ex, who, input.country, countryZones, { ...(input.from ? { from: new Date(input.from) } : {}), ...(input.to ? { to: new Date(input.to) } : {}), limit: 5000 });
  const names = await namesOf(ex);
  return { items: rows.map((r) => recordView(r, names)) };
}

export type AlertCommand =
  | { verb: "take" }
  | { verb: "done"; note?: string | undefined }
  | { verb: "snooze"; minutes: number }
  | { verb: "pass"; to: string };

export async function alertCommand(trx: Trx, who: Principal, alertId: string, input: AlertInput, command: AlertCommand, now: Date) {
  if (INCIDENT_KINDS.includes(input.kind)) throw new ApiError("invalid_transition", "Take, pass and solve this alert in Incidents.", { reason: "alert_in_incidents" });
  if (!groupOf(input.kind)) throw badRequest(`Unknown alert kind ${input.kind}.`, "unknown_alert_kind");
  // v0.18.23: a server-found alert's kind, zone, level, title and start are the server's, never what the call sends.
  const found = await liveAlertRow(trx, alertId);
  if (found) input = { kind: found.kind, level: found.level, title: found.title, since: found.since.toISOString(), ...(found.zone_id ? { zoneId: found.zone_id } : {}) };
  // Row L-ALERT-KIND-FROM-CALL (K's M12 point 6): only an alert the server found itself (or one already recorded) can be
  // acted on, by every role; an id and kind the call makes up would store a record with the call's kind and block the
  // real alert for the people it belongs to. Refused before anything is written.
  if (!found && !(await trx.selectFrom("admin_alert_records").select("alert_id").where("alert_id", "=", alertId).executeTakeFirst())) {
    throw new ApiError("forbidden", "You may not act on this kind of alert.", { reason: "permission_missing" });
  }
  if (INCIDENT_KINDS.includes(input.kind)) throw new ApiError("invalid_transition", "Take, pass and solve this alert in Incidents.", { reason: "alert_in_incidents" });
  // Only the server says whose country an alert without a zone is.
  const country = found && !found.zone_id && COUNTRY_TEAM_KINDS.includes(found.kind) ? found.country : null;
  // The row exists before anyone acts, so two admins acting at once queue on its lock (checker HIGH).
  await trx
    .insertInto("admin_alert_records")
    .values({ alert_id: alertId, kind: input.kind, level: input.level, title: input.title, zone_id: input.zoneId ?? null, country, since: new Date(input.since), status: "new", owner: null, events: "[]", updated_at: now })
    .onConflict((oc) => oc.column("alert_id").doNothing())
    .execute();
  const row = (await trx.selectFrom("admin_alert_records").selectAll().where("alert_id", "=", alertId).forUpdate().executeTakeFirstOrThrow()) as RecordRow;
  // The zone and kind the server stored first are the alert's; what a later call sends is not trusted.
  const kind = row.kind;
  if (!coversAlert(who, row, row.country !== null ? await countriesOf(trx, who) : [])) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
  // v0.18.246 (contract.json#alertDesk.permissions.ticketOpen, order M12): support.reply may TAKE a ticket_open alert, take only.
  // K's rights order: only an alert the server found itself as ticket_open (liveAlertRow), never the kind a call says or
  // a record a call made; a refusal writes nothing (the transaction rolls back).
  const supportTakes = command.verb === "take" && found?.kind === "ticket_open" && kind === "ticket_open" && has(who, "support.reply");
  if (!supportTakes && !mayAct(who.perms ?? [], kind)) throw new ApiError("forbidden", "You may not act on this kind of alert.", { reason: "permission_missing" });
  const at = now.toISOString();
  const me = who.subjectId;
  const live = row.status === "taken" || row.status === "snoozed";
  const owner = live ? row.owner : null;
  // Someone else works on it: only they act, or they pass it on.
  if (owner && owner !== me) throw new ApiError("conflict", "Another admin works on this alert.", { reason: "alert_taken" });
  // Checker MED4: a done alert that comes back keeps its whole history; the new steps are added after it.
  const events = (Array.isArray(row.events) ? row.events : []) as Event[];
  let next: { status: RecordRow["status"]; owner: string | null; snooze_until: Date | null };
  switch (command.verb) {
    case "take":
      next = { status: "taken", owner: me, snooze_until: null };
      events.push({ at, by: me, kind: "take", text: "Working on it" });
      break;
    case "done":
      if (!owner) events.push({ at, by: me, kind: "take", text: "Working on it" });
      next = { status: "done", owner: me, snooze_until: null };
      events.push({ at, by: me, kind: "done", text: command.note?.trim() || "Solved" });
      if (found) await closeLiveAlert(trx, alertId, now);
      break;
    case "snooze":
      next = { status: "snoozed", owner, snooze_until: new Date(now.getTime() + command.minutes * 60_000) };
      events.push({ at, by: me, kind: "snooze", text: `Remind in ${command.minutes} min` });
      break;
    case "pass": {
      if (command.to === me) throw badRequest("Pick another admin.", "assignee_not_allowed");
      const passCountry = row.zone_id ? (await trx.selectFrom("zones").select("country").where("zone_id", "=", row.zone_id).executeTakeFirst())?.country : row.country;
      const pool = passCountry ? await colleagues(trx, await zonesOfCountry(trx, passCountry)) : (await colleagues(trx, [])).filter((p) => p.zones.includes("*"));
      const target = pool.find((p) => p.adminId === command.to);
      const covers = target && (target.zones.includes("*") || (row.zone_id === null ? row.country !== null : target.zones.includes(row.zone_id)));
      if (!target || !covers || !mayAct(target.perms, kind)) throw badRequest("That admin cannot get this alert.", "assignee_not_allowed");
      next = { status: "taken", owner: command.to, snooze_until: null };
      events.push({ at, by: me, kind: "pass", text: `Passed to ${target.name ?? "Admin"}`, to: command.to });
      break;
    }
  }
  await trx
    .updateTable("admin_alert_records")
    .set({ level: input.level, title: input.title, ...(live ? {} : { since: new Date(input.since) }), ...next, events: JSON.stringify(events), updated_at: now })
    .where("alert_id", "=", alertId)
    .execute();
  await audit(trx, { adminId: me, action: `alert.${command.verb}`, targetType: "alert", targetId: alertId, zoneId: row.zone_id, detail: { kind, ...(command.verb === "pass" ? { to: command.to } : {}), ...(command.verb === "snooze" ? { minutes: command.minutes } : {}) }, at: now });
  // Checker LOW: an alert without a zone answers with its own country's book (server alerts carry it).
  const book = row.zone_id ? (await trx.selectFrom("zones").select("country").where("zone_id", "=", row.zone_id).executeTakeFirst())?.country ?? "SE" : row.country ?? found?.country ?? "SE";
  return alertBook(trx, who, book, now);
}

export async function setMute(trx: Trx, who: Principal, country: string, kind: string, minutes: number | null, now: Date) {
  await assertCountry(trx, who, country);
  const book = await bookRow(trx, country, true);
  const mutes = { ...((book.mutes ?? {}) as Record<string, { until: string; by: string }>) };
  if (minutes === null) delete mutes[kind];
  else mutes[kind] = { until: new Date(now.getTime() + minutes * 60_000).toISOString(), by: who.subjectId };
  await trx.updateTable("admin_alert_book").set({ mutes: JSON.stringify(mutes), updated_at: now }).where("country", "=", country).execute();
  await audit(trx, { adminId: who.subjectId, action: minutes === null ? "alert.unmute" : "alert.mute", targetType: "alert_kind", targetId: kind, detail: { country, ...(minutes === null ? {} : { minutes }) }, at: now });
  return alertBook(trx, who, country, now);
}

export async function setQuiet(trx: Trx, who: Principal, country: string, body: { on: boolean; from: string; to: string }, now: Date) {
  const values = { quiet_on: body.on, from_hm: body.from, to_hm: body.to, updated_at: now };
  await trx.insertInto("admin_alert_quiet").values({ admin_id: who.subjectId, ...values }).onConflict((oc) => oc.column("admin_id").doUpdateSet(values)).execute();
  await audit(trx, { adminId: who.subjectId, action: "alert.quiet", targetType: "admin", targetId: who.subjectId, detail: body, at: now });
  return alertBook(trx, who, country, now);
}

const plainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * v0.18.123 job 6 (owner Q-SCS-1 "Keep values, save rest (Rec.)", contract.json#alertDesk.commands.settingsKeepKinds): a
 * settings.kinds entry the stored settings have and the sent ones lack is kept (a stale tab that does not know the kind);
 * sent entries are saved as sent; sent settings without a kinds object keep the stored kinds. Never refuses.
 */
export function withStoredKinds(stored: unknown, sent: unknown): { settings: unknown; keptKinds: string[] } {
  const storedKinds = plainObject(stored) && plainObject(stored["kinds"]) ? stored["kinds"] : undefined;
  if (storedKinds === undefined || !plainObject(sent) || (sent["kinds"] !== undefined && !plainObject(sent["kinds"]))) return { settings: sent, keptKinds: [] };
  const sentKinds = (sent["kinds"] ?? {}) as Record<string, unknown>;
  const keptKinds = Object.keys(storedKinds).filter((kind) => !(kind in sentKinds));
  if (keptKinds.length === 0) return { settings: sent, keptKinds };
  const kinds: Record<string, unknown> = { ...sentKinds };
  for (const kind of keptKinds) kinds[kind] = storedKinds[kind];
  return { settings: { ...sent, kinds }, keptKinds };
}

export async function saveDoc(trx: Trx, who: Principal, country: string, which: "settings" | "rules", expectedRev: number, doc: unknown, now: Date) {
  if (JSON.stringify(doc).length > MAX_DOC_BYTES) throw badRequest("Too large.", "invalid_body");
  await assertCountry(trx, who, country);
  const book = await bookRow(trx, country, true);
  if (book.rev !== expectedRev) throw new ApiError("version_mismatch", "Someone saved the alert settings first. Load them again.");
  const { settings: saved, keptKinds } = which === "settings" ? withStoredKinds(book.settings, doc) : { settings: doc, keptKinds: [] };
  const set = which === "settings" ? { settings: JSON.stringify(saved), rev: book.rev + 1, updated_at: now } : { rules: JSON.stringify(doc), rev: book.rev + 1, updated_at: now };
  await trx.updateTable("admin_alert_book").set(set).where("country", "=", country).execute();
  await audit(trx, { adminId: who.subjectId, action: `alert.${which}`, targetType: "alert_book", targetId: `${country}:${which}`, detail: { rev: book.rev + 1, ...(keptKinds.length > 0 ? { keptKinds } : {}) }, at: now });
  return alertBook(trx, who, country, now);
}
