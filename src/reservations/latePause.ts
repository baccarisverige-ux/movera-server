import { sql } from "kysely";
import { contract } from "../contract/contract.js";
import { liveDocument } from "../config/service.js";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";

/**
 * v0.18.292 (contract.json#bookLater.driver.latePause; job W1-11): too many late give-backs of booked rides pause new
 * ones for the driver. No row of its own: worked out from driver_cancels each time, so a changed setting counts at once.
 * Off (the default) = the server as before: nothing is read and nothing is refused.
 */

export type LatePauseRule = { on: boolean; hours: number; limit: number; periodDays: number; pauseDays: number };
export type LatePause = { lateCancels: number; pausedUntil: Date | null };

const D = (contract as unknown as { configDefaults: { reservations: { driverLateCancelHours: number; lateCancelLimit: number; lateCancelPeriodDays: number; pauseDays: number } } }).configDefaults.reservations;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A driver leaves a ride late only before the rider is on board. */
const BEFORE_BOARDING = ["accepted", "driver_to_pickup", "arrived"];
/** The newest late cancels looked at (Rule 33): far more than any limit (at most 20). */
const MOST = 200;

/** DriverAppConfig.reservations: a missing or wrong value reads as the contract's default. */
export function latePauseRuleOf(raw: unknown): LatePauseRule {
  const r = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const num = (key: string, min: number, max: number, fallback: number, whole = true) => {
    const value = r[key];
    return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max && (!whole || Number.isInteger(value)) ? value : fallback;
  };
  return {
    on: r["latePause"] === true,
    hours: num("driverLateCancelHours", 0.5, 72, D.driverLateCancelHours, false),
    limit: num("lateCancelLimit", 1, 20, D.lateCancelLimit),
    periodDays: num("lateCancelPeriodDays", 1, 90, D.lateCancelPeriodDays),
    pauseDays: num("pauseDays", 1, 365, D.pauseDays),
  };
}

/** The rule on the times of his late cancels: each one that makes the limit within the period pauses pauseDays from then. */
export function latePauseFrom(lateAt: Date[], rule: LatePauseRule, now: Date): LatePause {
  const at = lateAt.map((d) => d.getTime()).sort((a, b) => a - b);
  const period = rule.periodDays * DAY_MS;
  let until = 0;
  for (const [i, t] of at.entries()) {
    const from = i - rule.limit + 1;
    if (from >= 0 && at[from]! > t - period) until = t + rule.pauseDays * DAY_MS;
  }
  return { lateCancels: at.filter((t) => t > now.getTime() - period).length, pausedUntil: until > now.getTime() ? new Date(until) : null };
}

/** His late cancels and the pause now; null when the setting is off in his first zone (or its country standard). */
export async function latePauseOf(ex: Executor, driver: { driver_id: string; zone_ids: string[] }, now: Date): Promise<LatePause | null> {
  const zoneId = driver.zone_ids[0];
  if (!zoneId) return null;
  const rule = latePauseRuleOf((await liveDocument<{ reservations?: unknown }>(ex, "driver_app_config", zoneId))?.document.reservations);
  if (!rule.on) return null;
  const since = new Date(now.getTime() - (rule.periodDays + rule.pauseDays) * DAY_MS);
  // The pickup time as it was then: every step writes a trip event in the same transaction, at the same time, with the
  // ride's projection; the ride's own time only when there is none. Index driver_cancels_driver, then the trip's own rows.
  const rows = await sql<{ at: Date }>`
    SELECT c.at FROM driver_cancels c
      JOIN trips t ON t.trip_id = c.trip_id AND t.kind = 'scheduled'
      LEFT JOIN LATERAL (
        SELECT (e.projection->>'scheduledAt')::timestamptz AS pickup_at FROM trip_events e
         WHERE e.trip_id = c.trip_id AND e.occurred_at = c.at AND e.projection->>'scheduledAt' IS NOT NULL LIMIT 1) e ON true
     WHERE c.driver_id = ${driver.driver_id} AND c.at > ${since}::timestamptz AND c.at <= ${now}::timestamptz
       AND c.from_status IN (${sql.join(BEFORE_BOARDING)})
       AND coalesce(e.pickup_at, t.scheduled_at) <= c.at + make_interval(secs => ${rule.hours * 3600}::double precision)
     ORDER BY c.at DESC LIMIT ${MOST}`.execute(ex);
  return latePauseFrom(rows.rows.map((r) => r.at), rule, now);
}

/**
 * Dispatch: the drivers of `drivers` whose pause runs, with the very rule of latePauseOf, in one read for all of them.
 * Nothing is read when the setting is off in all their first zones. Per driver on driver_cancels_driver (OFFSET 0 keeps it
 * so); the rides are looked up only for a driver with at least as many cancels as the limit: fewer can never pause him.
 */
export async function driversLatePaused(ex: Executor, drivers: Array<{ driver_id: string; zone_ids: string[] }>, now: Date): Promise<Set<string>> {
  const ruleOf = new Map<string, LatePauseRule>();
  for (const zoneId of new Set(drivers.flatMap((d) => d.zone_ids.slice(0, 1)))) {
    const rule = latePauseRuleOf((await liveDocument<{ reservations?: unknown }>(ex, "driver_app_config", zoneId))?.document.reservations);
    if (rule.on) ruleOf.set(zoneId, rule);
  }
  const asked = drivers.flatMap((d) => {
    const rule = d.zone_ids[0] ? ruleOf.get(d.zone_ids[0]) : undefined;
    return rule ? [{ id: d.driver_id, rule, since: new Date(now.getTime() - (rule.periodDays + rule.pauseDays) * DAY_MS).toISOString() }] : [];
  });
  if (asked.length === 0) return new Set();
  const rows = await sql<{ driver_id: string; at: Date }>`
    SELECT d.driver_id, l.at
      FROM unnest(${asked.map((a) => a.id)}::text[], ${asked.map((a) => a.since)}::timestamptz[], ${asked.map((a) => a.rule.hours * 3600)}::double precision[], ${asked.map((a) => a.rule.limit)}::int[]) AS d(driver_id, since, late_seconds, least)
     CROSS JOIN LATERAL (
      SELECT c.at FROM (SELECT trip_id, at, count(*) OVER () AS n FROM driver_cancels
                         WHERE driver_id = d.driver_id AND at > d.since AND at <= ${now}::timestamptz AND from_status IN (${sql.join(BEFORE_BOARDING)}) OFFSET 0) c
        JOIN trips t ON t.trip_id = c.trip_id AND t.kind = 'scheduled'
        LEFT JOIN LATERAL (
          SELECT (e.projection->>'scheduledAt')::timestamptz AS pickup_at FROM trip_events e
           WHERE e.trip_id = c.trip_id AND e.occurred_at = c.at AND e.projection->>'scheduledAt' IS NOT NULL LIMIT 1) e ON true
       WHERE c.n >= d.least AND coalesce(e.pickup_at, t.scheduled_at) <= c.at + make_interval(secs => d.late_seconds)
       ORDER BY c.at DESC LIMIT ${MOST}) l`.execute(ex);
  const lateOf = new Map<string, Date[]>();
  for (const r of rows.rows) lateOf.set(r.driver_id, [...(lateOf.get(r.driver_id) ?? []), r.at]);
  return new Set(asked.filter((a) => latePauseFrom(lateOf.get(a.id) ?? [], a.rule, now).pausedUntil !== null).map((a) => a.id));
}

/** What DriverReservationPage tells him; nothing while the setting is off. */
export const latePauseFields = (pause: LatePause | null): { lateCancels?: number; pausedUntil?: string } =>
  pause ? { lateCancels: pause.lateCancels, ...(pause.pausedUntil ? { pausedUntil: pause.pausedUntil.toISOString() } : {}) } : {};

/** Accept: refused while the pause runs. */
export async function checkLatePause(ex: Executor, driver: { driver_id: string; zone_ids: string[] }, now: Date): Promise<void> {
  const until = (await latePauseOf(ex, driver, now))?.pausedUntil;
  if (until) throw new ApiError("conflict", "Booked rides are paused for you after too many late cancels.", { reason: "reservations_paused", details: [`pausedUntil:${until.toISOString()}`] });
}
