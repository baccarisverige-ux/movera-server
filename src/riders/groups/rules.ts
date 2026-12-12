import { sql, type RawBuilder } from "kysely";
import { contract } from "../../contract/contract.js";
import { badRequest } from "../../http/errors.js";

/**
 * v0.18.210 (contract.json#riderGroups.ruleKeys / .valueTypes / .privacy): a group's rules. Only the contract's allowed keys
 * exist here; any other key (age, gender, Home, an unknown one) is 400 filter_not_allowed. Each key turns into one SQL
 * condition on the rider row `r` (riders) at the instant `now`. Place keys read only the zone of past rides (trips.zone_id
 * and the drop-off's zone), never a saved place or a coordinate the rider typed.
 */

type KeySpec = { group: string; valueType: string; ops: string[]; period: boolean; needs?: string };
type RG = {
  ruleKeys: Record<string, KeySpec>; periodDays: number[]; limits: { rulesMin: number; rulesMax: number; categoryIdsMax: number; nameMin: number; nameMax: number; maxRidersMin: number; maxRidersMax: number };
  builtIns: Record<string, { name: string; hint: string; rules: GroupRule[] } | string>;
};
export const RIDER_GROUPS = (contract as unknown as { riderGroups: RG }).riderGroups;
const LANGUAGES = (contract as unknown as { languages: { values: string[] } }).languages.values;
export const RULE_KEYS: readonly string[] = Object.keys(RIDER_GROUPS.ruleKeys);

export type GroupRule = { key: string; op: "gte" | "lte" | "eq" | "in"; value: unknown; periodDays?: number | null; categoryIds?: string[] };

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isWhole = (v: unknown) => isNum(v) && v >= 0 && Number.isInteger(v);
const twoDecimals = (v: number) => Math.abs(Math.round(v * 100) - v * 100) < 1e-9;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** null = fine; else the 400 reason (filter_not_allowed | invalid_group_rule). The admin's groupRules.ts does the same. */
export function ruleProblem(rule: unknown): "filter_not_allowed" | "invalid_group_rule" | null {
  if (typeof rule !== "object" || rule === null || Array.isArray(rule)) return "invalid_group_rule";
  const r = rule as Record<string, unknown>;
  const key = r.key;
  if (typeof key !== "string" || !Object.hasOwn(RIDER_GROUPS.ruleKeys, key)) return "filter_not_allowed";
  const spec = RIDER_GROUPS.ruleKeys[key]!;
  if (Object.keys(r).some((k) => !["key", "op", "value", "periodDays", "categoryIds"].includes(k))) return "invalid_group_rule";
  if (typeof r.op !== "string" || !spec.ops.includes(r.op)) return "invalid_group_rule";
  if (r.periodDays !== undefined && r.periodDays !== null && (!spec.period || !RIDER_GROUPS.periodDays.includes(r.periodDays as number))) return "invalid_group_rule";
  const wantsCats = spec.needs === "categoryIds";
  if ((r.categoryIds !== undefined) !== wantsCats) return "invalid_group_rule";
  if (wantsCats) {
    const c = r.categoryIds;
    if (!Array.isArray(c) || c.length < 1 || c.length > RIDER_GROUPS.limits.categoryIdsMax || new Set(c).size !== c.length || !c.every((x) => typeof x === "string" && ID.test(x))) return "invalid_group_rule";
  }
  const v = r.value;
  const list = (ok: (x: unknown) => boolean, max: number) => Array.isArray(v) && v.length >= 1 && v.length <= max && new Set(v).size === v.length && v.every(ok);
  const ok = (() => {
    switch (spec.valueType) {
      case "count": case "money": case "days": return isWhole(v);
      case "number": return isNum(v) && v >= 0 && twoDecimals(v);
      case "rating": return isNum(v) && v >= 1 && v <= 5 && twoDecimals(v);
      case "boolean": return typeof v === "boolean";
      case "zoneIds": return list((x) => typeof x === "string" && ID.test(x), 50);
      case "languages": return list((x) => typeof x === "string" && LANGUAGES.includes(x), LANGUAGES.length);
      case "platform": return r.op === "eq" ? v === "ios" || v === "android" : list((x) => x === "ios" || x === "android", 2);
      case "version": return typeof v === "string" && /^\d{1,6}(\.\d{1,6}){0,3}$/.test(v);
      default: return false;
    }
  })();
  return ok ? null : "invalid_group_rule";
}

/** Validates a rules list (1..10 unless `allowEmpty`, for a preview); throws 400 with the first problem's reason. */
export function checkRules(rules: unknown, allowEmpty = false): GroupRule[] {
  const L = RIDER_GROUPS.limits;
  if (!Array.isArray(rules) || rules.length > L.rulesMax || (!allowEmpty && rules.length < L.rulesMin)) throw badRequest("A group has 1 to 10 rules.", "invalid_group_rule");
  for (const rule of rules) {
    const problem = ruleProblem(rule);
    if (problem === "filter_not_allowed") throw badRequest("This filter is not allowed for rider groups.", problem);
    if (problem) throw badRequest("A rule is not valid for its filter.", problem);
  }
  return (rules as GroupRule[]).map((r) => ({ ...r, ...(r.periodDays === null ? { periodDays: undefined } : {}) }));
}

export type RuleContext = { now: Date; currency: string | null };

const DAY_S = 86_400;
function compare(left: RawBuilder<unknown>, op: string, value: unknown): RawBuilder<boolean> {
  if (op === "gte") return sql<boolean>`(${left}) >= ${value}`;
  if (op === "lte") return sql<boolean>`(${left}) <= ${value}`;
  return sql<boolean>`(${left}) = ${value}`;
}

/** One rule as a condition on the rider row `r`. Every value goes in as a parameter. */
export function ruleSql(rule: GroupRule, ctx: RuleContext): RawBuilder<boolean> {
  const now = ctx.now;
  const since = rule.periodDays ? new Date(now.getTime() - rule.periodDays * DAY_S * 1000) : null;
  const sinceSql = since ? sql`${since}::timestamptz` : sql`'-infinity'::timestamptz`;
  const done = sql`t.rider_id = r.rider_id AND t.status = 'completed' AND t.ended_at >= ${sinceSql} AND t.ended_at <= ${now}::timestamptz`;
  const count = (extra: RawBuilder<unknown> = sql`TRUE`) => sql`(SELECT count(*) FROM trips t WHERE ${done} AND ${extra})`;
  const currency = ctx.currency ?? "";
  const v = rule.value;
  const arr = (x: unknown) => sql`${Array.isArray(x) ? x : [x]}::text[]`;
  switch (rule.key) {
    case "rides": return compare(count(), rule.op, v);
    case "rides_category": return compare(count(sql`t.category_id = ANY(${rule.categoryIds ?? []}::text[])`), rule.op, v);
    case "airport_rides": return compare(count(sql`(t.price_extras ? 'pickupInAirportZone' OR t.price_extras ? 'dropoffInAirportZone')`), rule.op, v);
    case "night_rides":
      return compare(sql`(SELECT count(*) FROM trips t JOIN zones z ON z.zone_id = t.zone_id WHERE ${done}
        AND (extract(hour FROM coalesce(t.started_at, t.ended_at) AT TIME ZONE z.time_zone) >= 22 OR extract(hour FROM coalesce(t.started_at, t.ended_at) AT TIME ZONE z.time_zone) < 6))`, rule.op, v);
    case "booked_ahead_rides": return compare(count(sql`t.kind = 'scheduled'`), rule.op, v);
    case "rides_with_stops": return compare(count(sql`jsonb_array_length(t.stops) > 0`), rule.op, v);
    case "money_spent": return compare(sql`(SELECT coalesce(sum(t.fare_minor), 0) FROM trips t WHERE ${done} AND t.currency = ${currency})`, rule.op, v);
    case "avg_price": return compare(sql`(SELECT avg(t.fare_minor) FROM trips t WHERE ${done} AND t.currency = ${currency})`, rule.op, v);
    // v0.18.213 (contract.json#riderGroups.ruleKeys.promotions_used): the rider's counted promotion discounts, one per
    // paid ride with a promotion discount (promotion_holds state counted, settled in the period).
    case "promotions_used": return compare(sql`(SELECT count(*) FROM promotion_holds h WHERE h.rider_id = r.rider_id AND h.state = 'counted'
      AND h.settled_at >= ${sinceSql} AND h.settled_at <= ${now}::timestamptz)`, rule.op, v);
    case "tips_given": return compare(count(sql`t.tip IS NOT NULL AND t.tip <> 'null'::jsonb`), rule.op, v);
    case "unpaid_balance": return compare(sql`CASE WHEN r.outstanding_currency = ${currency} THEN r.outstanding_minor ELSE 0 END`, rule.op, v);
    case "joined_days_ago": return compare(sql`floor(extract(epoch FROM (${now}::timestamptz - r.created_at)) / ${DAY_S})`, rule.op, v);
    case "last_ride_days_ago": {
      const days = sql`(SELECT floor(extract(epoch FROM (${now}::timestamptz - max(t.ended_at))) / ${DAY_S}) FROM trips t WHERE ${done})`;
      // A rider who never rode has no last ride: matches gte (long ago), never lte or eq.
      return rule.op === "gte" ? sql<boolean>`coalesce((${days}) >= ${v}, TRUE)` : compare(days, rule.op, v);
    }
    case "days_without_ride": {
      const from = since ? sql`greatest(${since}::timestamptz, r.created_at)` : sql`r.created_at`;
      return compare(sql`(SELECT floor(coalesce(max(g.gap), 0) / ${DAY_S}) FROM (
          SELECT extract(epoch FROM (lead(p.at) OVER (ORDER BY p.at) - p.at)) AS gap FROM (
            SELECT ${from} AS at UNION ALL SELECT t.ended_at FROM trips t WHERE ${done} UNION ALL SELECT ${now}::timestamptz) p) g)`, rule.op, v);
    }
    case "rides_per_week": {
      const weeks = rule.periodDays ? sql`${rule.periodDays / 7}::numeric` : sql`greatest(extract(epoch FROM (${now}::timestamptz - r.created_at)) / ${DAY_S * 7}, 1)::numeric`;
      return compare(sql`(${count()})::numeric / ${weeks}`, rule.op, v);
    }
    case "rating": return compare(sql`CASE WHEN r.rating_count > 0 THEN r.rating_sum::numeric / r.rating_count END`, rule.op, v);
    case "cancellations":
      return compare(sql`(SELECT count(*) FROM trips t WHERE t.rider_id = r.rider_id AND t.status = 'cancelled_by_rider' AND coalesce(t.ended_at, t.updated_at) >= ${sinceSql} AND coalesce(t.ended_at, t.updated_at) <= ${now}::timestamptz)`, rule.op, v);
    case "no_shows":
      return compare(sql`(SELECT count(*) FROM trips t WHERE t.rider_id = r.rider_id AND t.status = 'no_show' AND coalesce(t.ended_at, t.updated_at) >= ${sinceSql} AND coalesce(t.ended_at, t.updated_at) <= ${now}::timestamptz)`, rule.op, v);
    case "complaints":
      return compare(sql`(SELECT count(*) FROM support_tickets s WHERE s.rider_id = r.rider_id AND s.opened_by = 'rider' AND s.created_at >= ${sinceSql} AND s.created_at <= ${now}::timestamptz)`, rule.op, v);
    case "zone": return sql<boolean>`EXISTS (SELECT 1 FROM trips t WHERE ${done} AND t.zone_id = ANY(${arr(v)}))`;
    case "top_pickup_zone":
      return sql<boolean>`(SELECT t.zone_id FROM trips t WHERE ${done} GROUP BY t.zone_id ORDER BY count(*) DESC, max(t.ended_at) DESC LIMIT 1) = ANY(${arr(v)})`;
    case "top_dropoff_zone":
      return sql<boolean>`(SELECT z.zone_id FROM trips t JOIN zones z
          ON (t.dropoff->>'lat')::float8 BETWEEN z.south AND z.north AND (t.dropoff->>'lng')::float8 BETWEEN z.west AND z.east
        WHERE ${done} GROUP BY z.zone_id ORDER BY count(*) DESC, max(t.ended_at) DESC, z.zone_id LIMIT 1) = ANY(${arr(v)})`;
    case "language": return sql<boolean>`r.language = ANY(${arr(v)})`;
    case "platform":
      return sql<boolean>`(SELECT d.platform FROM push_devices d WHERE d.actor = 'rider' AND d.subject_id = r.rider_id ORDER BY d.updated_at DESC LIMIT 1) = ANY(${arr(v)})`;
    case "app_version": {
      const want = String(v).split(".").map(Number);
      const have = sql`(SELECT string_to_array(substring(d.app_version FROM '^[0-9]+(?:\\.[0-9]+){0,3}'), '.')::int[] FROM push_devices d
        WHERE d.actor = 'rider' AND d.subject_id = r.rider_id AND d.app_version ~ '^[0-9]' ORDER BY d.updated_at DESC LIMIT 1)`;
      return compare(have, rule.op, sql`${want}::int[]`);
    }
    case "notifications_on": return sql<boolean>`EXISTS (SELECT 1 FROM push_devices d WHERE d.actor = 'rider' AND d.subject_id = r.rider_id) = ${v === true}`;
    default: throw badRequest("This filter is not allowed for rider groups.", "filter_not_allowed");
  }
}

/**
 * contract.json#riderGroups.riderCountry: a country group holds only riders of that country (zone of the newest trip, else
 * the phone prefix); built-ins (null) every country. Erased accounts never.
 */
export function riderCountrySql(country: string | null): RawBuilder<boolean> {
  if (country === null) return sql<boolean>`r.erased_at IS NULL`;
  return sql<boolean>`r.erased_at IS NULL AND coalesce(
    (SELECT z.country FROM trips t JOIN zones z ON z.zone_id = t.zone_id WHERE t.rider_id = r.rider_id ORDER BY t.created_at DESC LIMIT 1),
    CASE WHEN r.phone LIKE '+46%' THEN 'SE' WHEN r.phone LIKE '+33%' THEN 'FR' WHEN r.phone LIKE '+216%' THEN 'TN' END) = ${country}`;
}

/** Every rule AND the country: the WHERE of a match on `riders r`. */
export function matchSql(country: string | null, rules: readonly GroupRule[], ctx: RuleContext): RawBuilder<boolean> {
  return sql<boolean>`${sql.join([riderCountrySql(country), ...rules.map((rule) => ruleSql(rule, ctx))], sql` AND `)}`;
}
