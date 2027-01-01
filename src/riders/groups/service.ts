import { sql } from "kysely";
import type { Principal } from "../../auth/guard.js";
import { audit } from "../../admin/audit.js";
import type { Db, Executor, Trx } from "../../db/db.js";
import { scheduleTimerEarlier } from "../../jobs/timers.js";
import { ApiError, badRequest } from "../../http/errors.js";
import { newId } from "../../ids.js";
import { countryCurrency, readSettings, RIDER_GROUP_RECOUNT, type Settings } from "./recount.js";
import { inCountriesOf } from "../../promotions/scope.js";
import { checkRules, matchSql, type GroupRule } from "./rules.js";

/**
 * v0.18.210 (contract.json#riderGroups): Admin > Riders > Promotions > Groups. Built-ins are read-only (409 built_in_group);
 * archive, never delete (Rule 21); a group an active promotion uses keeps its rules (409 group_in_use); every write in the
 * admin audit with the rules, never rider ids. Rider names only for admins with riders.viewSensitive (fix 5).
 */

type Row = {
  group_id: string; name: string; country: string | null; built_in_key: string | null; hint: string | null; rules: GroupRule[];
  max_riders: number | null; status: "active" | "archived"; members: number; waiting: number; last_counted_at: Date | null;
  recount_state: "idle" | "requested" | "running" | "partial"; recount_started_at: Date | null; recount_riders_read: number;
  version: number; created_at: Date; updated_at: Date;
};
const COLS = sql`group_id, name, country, built_in_key, hint, rules, max_riders, status, members, waiting, last_counted_at,
  recount_state, recount_started_at, recount_riders_read, version, created_at, updated_at`;
const BUILT_IN_ORDER = sql`CASE built_in_key WHEN 'new' THEN 0 WHEN 'loyal' THEN 1 WHEN 'inactive' THEN 2 ELSE 3 END`;

export const PREVIEW_PER_MINUTE = 5;
export const PREVIEW_TIMEOUT_MS = 3000;

const seesNames = (who: Principal) => (who.perms ?? []).includes("riders.viewSensitive");
const conflict = (reason: string, message: string, details?: string[]) => new ApiError("conflict", message, { reason, ...(details ? { details } : {}) });

/** The promotions that use the group; `his`: the promotion is of one of the admin's countries (another one is never named). */
async function uses(ex: Executor, who: Principal, groupId: string) {
  return (await sql<{ promotion_id: string; promotion_name: string; active: boolean; his: boolean }>`
    SELECT u.promotion_id, u.promotion_name, u.active, ${inCountriesOf(who, sql`(SELECT p.country FROM promotions p WHERE p.promotion_id = u.promotion_id)`)} IS TRUE AS his
    FROM rider_group_uses u WHERE u.group_id = ${groupId} ORDER BY u.promotion_name, u.promotion_id`.execute(ex)).rows;
}

async function view(ex: Executor, who: Principal, r: Row) {
  return {
    groupId: r.group_id,
    name: r.name,
    country: r.country === null ? null : r.country.trim(),
    builtIn: r.built_in_key !== null,
    ...(r.built_in_key ? { builtInKey: r.built_in_key } : {}),
    ...(r.hint ? { hint: r.hint } : {}),
    rules: r.rules,
    maxRiders: r.max_riders,
    whenFull: "wait_list" as const,
    members: Number(r.members),
    waiting: Number(r.waiting),
    lastCountedAt: r.last_counted_at ? r.last_counted_at.toISOString() : null,
    recount: {
      state: r.recount_state,
      ...(r.recount_started_at ? { startedAt: r.recount_started_at.toISOString() } : {}),
      ...(r.recount_state === "running" || r.recount_state === "partial" ? { ridersRead: Number(r.recount_riders_read) } : {}),
    },
    status: r.status,
    usedBy: (await uses(ex, who, r.group_id)).filter((u) => u.his).map((u) => ({ promotionId: u.promotion_id, name: u.promotion_name, active: u.active })),
    version: Number(r.version),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** Admin scope: '*' or at least one zone of the country. */
async function coversCountry(ex: Executor, who: Principal, country: string): Promise<boolean> {
  if (who.zones.includes("*")) return true;
  if (who.zones.length === 0) return false;
  const hit = await sql<{ one: number }>`SELECT 1 AS one FROM zones WHERE country = ${country} AND zone_id = ANY(${who.zones}::text[]) LIMIT 1`.execute(ex);
  return hit.rows.length > 0;
}
async function mustCover(ex: Executor, who: Principal, country: string) {
  if (!(await coversCountry(ex, who, country))) throw new ApiError("forbidden", "This country is outside your zones.", { reason: "zone_out_of_scope" });
}

async function readRow(ex: Executor, groupId: string, lock = false): Promise<Row> {
  const row = lock
    ? (await sql<Row>`SELECT ${COLS} FROM rider_groups WHERE group_id = ${groupId} FOR UPDATE`.execute(ex)).rows[0]
    : (await sql<Row>`SELECT ${COLS} FROM rider_groups WHERE group_id = ${groupId}`.execute(ex)).rows[0];
  if (!row) throw new ApiError("not_found", "No such rider group.", { reason: "group_not_found" });
  return row;
}

async function readVisible(ex: Executor, who: Principal, groupId: string, lock = false): Promise<Row> {
  const row = await readRow(ex, groupId, lock);
  if (row.country !== null && !(await coversCountry(ex, who, row.country.trim()))) throw new ApiError("not_found", "No such rider group.", { reason: "group_not_found" });
  return row;
}

export async function listGroups(ex: Executor, who: Principal, q: { country?: string; includeArchived?: boolean }) {
  const rows = (await sql<Row>`SELECT ${COLS} FROM rider_groups
    WHERE (built_in_key IS NOT NULL OR ${q.country ?? null}::text IS NULL OR country = ${q.country ?? null})
      AND (${q.includeArchived === true} OR status = 'active')
    ORDER BY ${BUILT_IN_ORDER}, name, group_id`.execute(ex)).rows;
  const items = [];
  for (const r of rows) if (r.country === null || (await coversCountry(ex, who, r.country.trim()))) items.push(await view(ex, who, r));
  return { items };
}

/**
 * v0.18.213 (contract.json#promotions.onePerRider, groupSide; owner 2026-12-11 "nothing is refused"): for each OTHER
 * promotion that holds members of this group while a promotion using it (rider_group_uses active, not ended) wants them,
 * how many it holds. Those riders stay on it and join the group's promotion when it ends or their rides on it are used
 * (promotions/handover.ts). One query; [] when no running or paused promotion uses the group. Counts only, no rider ids;
 * only promotions of the admin's countries.
 */
export async function heldByPromotions(ex: Executor, who: Principal, groupId: string): Promise<Array<{ promotionId: string; name: string; riders: number }>> {
  const rows = (await sql<{ promotion_id: string; names: Record<string, string>; riders: string }>`
    SELECT s.promotion_id, p.names, count(DISTINCT m.rider_id) AS riders
    FROM rider_group_members m
    JOIN rider_group_uses u ON u.group_id = m.group_id AND u.active
    JOIN promotions gp ON gp.promotion_id = u.promotion_id AND gp.status IN ('running', 'paused')
    JOIN promotion_rider_slots s ON s.rider_id = m.rider_id AND s.country = gp.country AND s.released_at IS NULL AND s.promotion_id <> gp.promotion_id
    JOIN promotions p ON p.promotion_id = s.promotion_id
    WHERE m.group_id = ${groupId} AND m.state = 'member' AND ${inCountriesOf(who, sql`p.country`)}
    GROUP BY s.promotion_id, p.names, p.created_at
    ORDER BY p.created_at, s.promotion_id`.execute(ex)).rows;
  return rows.map((r) => ({ promotionId: r.promotion_id, name: r.names.en || r.names.sv || r.names.fr || r.promotion_id, riders: Number(r.riders) }));
}

export async function getGroup(ex: Executor, who: Principal, groupId: string) {
  const row = await readVisible(ex, who, groupId);
  return { ...(await view(ex, who, row)), heldByPromotions: await heldByPromotions(ex, who, groupId) };
}

export type CreateBody = { name: string; country: string; rules: unknown; maxRiders?: number | null };

export async function createGroup(trx: Trx, who: Principal, body: CreateBody, now: Date) {
  await mustCover(trx, who, body.country);
  const rules = checkRules(body.rules);
  const groupId = newId("rgp");
  await sql`INSERT INTO rider_groups (group_id, name, country, rules, max_riders, recount_state, created_by, created_at, updated_at)
    VALUES (${groupId}, ${body.name}, ${body.country}, ${JSON.stringify(rules)}::jsonb, ${body.maxRiders ?? null}, 'requested', ${who.subjectId}, ${now}, ${now})`.execute(trx);
  await audit(trx, { adminId: who.subjectId, action: "rider_group.create", targetType: "rider_group", targetId: groupId, detail: { name: body.name, country: body.country, rules, maxRiders: body.maxRiders ?? null }, at: now });
  await wakeRecount(trx, now);
  return view(trx, who, await readRow(trx, groupId));
}

function assertEditable(row: Row) {
  if (row.built_in_key !== null) throw conflict("built_in_group", "A built-in group cannot be changed.");
  if (row.status === "archived") throw conflict("group_archived", "This group is archived.");
}
async function assertUnused(ex: Executor, who: Principal, row: Row) {
  const active = (await uses(ex, who, row.group_id)).filter((u) => u.active);
  const names = active.filter((u) => u.his).map((u) => u.promotion_name);
  if (active.length) throw conflict("group_in_use", `Used by an active promotion${names.length ? `: ${names.join(", ")}` : ""}.`, names);
}

export type UpdateBody = { expectedVersion: number; name?: string; rules?: unknown; maxRiders?: number | null };

export async function updateGroup(trx: Trx, who: Principal, groupId: string, body: UpdateBody, now: Date) {
  const row = await readVisible(trx, who, groupId, true);
  assertEditable(row);
  if (Number(row.version) !== body.expectedVersion) throw new ApiError("version_mismatch", "The group changed; reload it.", { reason: "version_mismatch" });
  const rules = body.rules === undefined ? undefined : checkRules(body.rules);
  const countChanges = rules !== undefined || body.maxRiders !== undefined;
  if (countChanges) await assertUnused(trx, who, row);
  await sql`UPDATE rider_groups SET
      name = ${body.name ?? row.name},
      rules = ${JSON.stringify(rules ?? row.rules)}::jsonb,
      max_riders = ${body.maxRiders === undefined ? row.max_riders : body.maxRiders},
      recount_state = CASE WHEN ${countChanges} THEN 'requested' ELSE recount_state END,
      version = version + 1, updated_at = ${now}
    WHERE group_id = ${groupId}`.execute(trx);
  await audit(trx, { adminId: who.subjectId, action: "rider_group.update", targetType: "rider_group", targetId: groupId, detail: { name: body.name, rules, maxRiders: body.maxRiders }, at: now });
  if (countChanges) await wakeRecount(trx, now);
  return view(trx, who, await readRow(trx, groupId));
}

export async function archiveGroup(trx: Trx, who: Principal, groupId: string, expectedVersion: number, now: Date) {
  const row = await readVisible(trx, who, groupId, true);
  assertEditable(row);
  if (Number(row.version) !== expectedVersion) throw new ApiError("version_mismatch", "The group changed; reload it.", { reason: "version_mismatch" });
  await assertUnused(trx, who, row);
  await sql`DELETE FROM rider_group_members WHERE group_id = ${groupId}`.execute(trx);
  await sql`DELETE FROM rider_group_recount_hits WHERE group_id = ${groupId}`.execute(trx);
  await sql`UPDATE rider_groups SET status = 'archived', archived_at = ${now}, members = 0, waiting = 0, recount_state = 'idle', recount_cursor = NULL,
    version = version + 1, updated_at = ${now} WHERE group_id = ${groupId}`.execute(trx);
  await audit(trx, { adminId: who.subjectId, action: "rider_group.archive", targetType: "rider_group", targetId: groupId, detail: { name: row.name }, at: now });
  return view(trx, who, await readRow(trx, groupId));
}

async function wakeRecount(ex: Executor, now: Date) {
  await scheduleTimerEarlier(ex, { kind: RIDER_GROUP_RECOUNT, refId: "all", dueAt: now });
}

/** "Recount now" (works with the nightly switch off). Built-ins too: one definition, counted by the server. */
export async function requestRecount(trx: Trx, who: Principal, groupId: string, now: Date) {
  const row = await readVisible(trx, who, groupId, true);
  if (row.status === "archived") throw conflict("group_archived", "This group is archived.");
  if (row.recount_state === "idle") await sql`UPDATE rider_groups SET recount_state = 'requested' WHERE group_id = ${groupId}`.execute(trx);
  await audit(trx, { adminId: who.subjectId, action: "rider_group.recount", targetType: "rider_group", targetId: groupId, detail: {}, at: now });
  await wakeRecount(trx, now);
  return view(trx, who, await readRow(trx, groupId));
}

/** 5 previews a minute per admin (fix 2); counted before the preview runs, so a failed one counts too. */
async function previewLimit(db: Db, who: Principal, now: Date) {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const hits = (await sql<{ hits: number }>`INSERT INTO rider_group_preview_hits (admin_id, minute, hits) VALUES (${who.subjectId}, ${minute}, 1)
    ON CONFLICT (admin_id, minute) DO UPDATE SET hits = rider_group_preview_hits.hits + 1 RETURNING hits`.execute(db)).rows[0]!.hits;
  await sql`DELETE FROM rider_group_preview_hits WHERE minute < ${new Date(minute.getTime() - 3_600_000)}`.execute(db);
  if (hits > PREVIEW_PER_MINUTE) {
    throw new ApiError("rate_limited", "Too many previews; wait a moment.", { reason: "preview_rate_limited", retryAfterSeconds: Math.max(1, Math.ceil((minute.getTime() + 60_000 - now.getTime()) / 1000)) });
  }
}

const tooBroad = () => badRequest("Too broad: add a rule.", "group_too_broad");
const shortName = (first: string) => {
  const words = first.trim().split(/\s+/).filter(Boolean);
  return words.length > 1 ? `${words[0]} ${words[words.length - 1]![0]!.toUpperCase()}.` : (words[0] ?? "");
};

export type PreviewBody = { country: string; rules: unknown; maxRiders?: number | null };

export async function previewGroup(db: Db, who: Principal, body: PreviewBody, now: Date, timeoutMs = PREVIEW_TIMEOUT_MS) {
  await mustCover(db, who, body.country);
  const rules = checkRules(body.rules, true);
  await previewLimit(db, who, now);
  if (rules.length === 0) throw tooBroad();
  const currency = await countryCurrency(db, body.country);
  const where = matchSql(body.country, rules, { now, currency });
  const since30 = new Date(now.getTime() - 30 * 86_400_000);
  type Out = { matches: string; avg_rides: string | null; avg_spent: string | null; avg_rating: string | null };
  try {
    return await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`.execute(trx);
      // Query plans (PR #377, 50k riders / 200k trips): JIT compiling took 0.68 s of a 1.09 s preview; this short query never gains from it.
      await sql`SELECT set_config('jit', 'off', true)`.execute(trx);
      const m = sql`(SELECT r.rider_id, r.first_name, r.rating_sum, r.rating_count,
          (SELECT count(*) FROM trips t WHERE t.rider_id = r.rider_id AND t.status = 'completed' AND t.ended_at >= ${since30} AND t.ended_at <= ${now}) AS rides30,
          (SELECT coalesce(sum(t.fare_minor), 0) FROM trips t WHERE t.rider_id = r.rider_id AND t.status = 'completed' AND t.ended_at >= ${since30} AND t.ended_at <= ${now} AND t.currency = ${currency ?? ""}) AS spent30
        FROM riders r WHERE ${where})`;
      const out = (await sql<Out>`SELECT count(*) AS matches, avg(rides30) AS avg_rides, avg(spent30) AS avg_spent,
          avg(CASE WHEN rating_count > 0 THEN rating_sum::numeric / rating_count END) AS avg_rating FROM ${m} AS m`.execute(trx)).rows[0]!;
      const matches = Number(out.matches);
      const max = body.maxRiders ?? null;
      const examples = seesNames(who) && matches > 0
        ? (await sql<{ rider_id: string; first_name: string; rides30: string; rating_sum: number; rating_count: number }>`
            SELECT rider_id, first_name, rides30, rating_sum, rating_count FROM ${m} AS m ORDER BY rides30 DESC, rider_id LIMIT 3`.execute(trx)).rows
            .map((e) => ({ riderId: e.rider_id, name: shortName(e.first_name), rides30: Number(e.rides30), rating: e.rating_count > 0 ? Math.round((e.rating_sum / e.rating_count) * 100) / 100 : null }))
        : undefined;
      const round2 = (x: string | null) => (x === null ? null : Math.round(Number(x) * 100) / 100);
      return {
        matches,
        placesLeft: max === null ? null : Math.max(0, max - matches),
        waiting: max === null ? 0 : Math.max(0, matches - max),
        avgRidesPerMonth: matches ? round2(out.avg_rides) : null,
        avgSpentPerMonth: matches && currency ? { amountMinor: Math.round(Number(out.avg_spent)), currency } : null,
        avgRating: round2(out.avg_rating),
        ...(examples ? { examples } : {}),
        countedAt: now.toISOString(),
      };
    });
  } catch (error) {
    if ((error as { code?: string }).code === "57014") throw tooBroad();
    throw error;
  }
}

export async function listMembers(ex: Executor, who: Principal, groupId: string, q: { state?: "member" | "waiting"; cursor?: string; limit: number }) {
  await readVisible(ex, who, groupId);
  const after = q.cursor && /^\d{1,9}$/.test(q.cursor) ? Number(q.cursor) : 0;
  const rows = (await sql<{ rider_id: string; state: "member" | "waiting"; first_matched_at: Date; n: string; first_name: string }>`
    SELECT o.rider_id, o.state, o.first_matched_at, o.n, r.first_name FROM (
      SELECT rider_id, state, first_matched_at, row_number() OVER (ORDER BY first_matched_at, rider_id) AS n FROM rider_group_members WHERE group_id = ${groupId}) o
    JOIN riders r ON r.rider_id = o.rider_id
    WHERE o.n > ${after} AND (${q.state ?? null}::text IS NULL OR o.state = ${q.state ?? null})
    ORDER BY o.n LIMIT ${q.limit + 1}`.execute(ex)).rows;
  const page = rows.slice(0, q.limit);
  const names = seesNames(who);
  return {
    items: page.map((r) => ({ riderId: r.rider_id, state: r.state, position: Number(r.n), firstMatchedAt: r.first_matched_at.toISOString(), ...(names ? { name: shortName(r.first_name) } : {}) })),
    nextCursor: rows.length > q.limit ? String(page[page.length - 1]!.n) : null,
  };
}

export async function getSettings(ex: Executor): Promise<Settings> {
  return readSettings(ex);
}

export async function updateSettings(trx: Trx, who: Principal, body: { expectedVersion: number; nightlyRecountOn?: boolean; recountHourLocal?: number; runSeconds?: number }, now: Date): Promise<Settings> {
  const current = await readSettings(trx);
  if (current.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The settings changed; reload them.", { reason: "version_mismatch" });
  await sql`UPDATE rider_group_settings SET nightly_recount_on = ${body.nightlyRecountOn ?? current.nightlyRecountOn},
    recount_hour_local = ${body.recountHourLocal ?? current.recountHourLocal}, run_seconds = ${body.runSeconds ?? current.runSeconds},
    version = version + 1, updated_at = ${now}, updated_by = ${who.subjectId} WHERE id = 1`.execute(trx);
  await audit(trx, { adminId: who.subjectId, action: "rider_group.settings", targetType: "rider_group_settings", targetId: "1", detail: { nightlyRecountOn: body.nightlyRecountOn, recountHourLocal: body.recountHourLocal, runSeconds: body.runSeconds }, at: now });
  return readSettings(trx);
}
