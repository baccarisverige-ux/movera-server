import { contract } from "../contract/contract.js";
import { liveDocument } from "../config/service.js";
import type { Executor } from "../db/db.js";
import type { Router } from "./routing.js";

/**
 * v0.18.163 (contract.json#liveTraffic.setting): DispatchDocument.liveTraffic { on } of the zone (or the country
 * standard it follows); without the field, the default for the zone's country (on for SE and FR, off elsewhere).
 */
type Recall = { offRouteMeters: number; offRouteSeconds: number; behindMinutes: number };
const LT = (contract as unknown as { liveTraffic: { defaultOnCountries: string[]; recall: { defaults: Recall; ranges: Record<keyof Recall, [number, number]> } } }).liveTraffic;
/** v0.18.163 (contract.json#liveTraffic.recall, owner 2026-11-25): when the ETA asks Google again during a trip. */
export const RECALL_DEFAULTS: Readonly<Recall> = LT.recall.defaults;
export const LIVE_TRAFFIC_DEFAULT_ON: readonly string[] = LT.defaultOnCountries;

export function liveTrafficDefault(country: string | null | undefined): boolean {
  return country != null && LIVE_TRAFFIC_DEFAULT_ON.includes(country);
}

/**
 * v0.18.194 Fable round 6 (contract.json#googleRoadLines.setting): DispatchDocument.liveTraffic.roadLines.maxCallsPerTrip
 * is now the trip's SAFETY CEILING on ALL Google calls (the quote, every first route of a leg, every re-route):
 * default 20, range 10-50 per zone. It never blocks a normal trip; it stops a runaway one. (Was v0.18.171: 4 calls a
 * trip, range 1-4; an old stored value out of the new range reads as the default 20.)
 */
export const MAX_CALLS_PER_TRIP_DEFAULT = 20;
export const MAX_CALLS_PER_TRIP_RANGE = [10, 50] as const;
/**
 * route-eta-2026-12-01 (owner 2026-12-01 "More Google calls"; Fable rounds 4-6): re-routes per TRIP
 * (trips.route_reroutes, kept over boarding and driver changes). Default 8, range 0-20, per zone:
 * DispatchDocument.liveTraffic.roadLines.reroutesPerTrip. The first route of each leg is never a re-route.
 */
export const REROUTES_PER_TRIP_DEFAULT = 8;
export const REROUTES_PER_TRIP_RANGE = [0, 20] as const;
export type RoadLines = { on: boolean; maxCallsPerTrip: number; reroutesPerTrip: number };

/** Fable round 6: the trip's safety ceiling on all Google calls (maxCallsPerTrip). */
export const tripCallCap = (roadLines: RoadLines): number => roadLines.maxCallsPerTrip;

export type LiveTrafficSettings = { on: boolean; roadLines: RoadLines } & Recall;

/** The zone's setting with the re-call thresholds; a missing or out-of-range value reads as its default. */
export async function liveTrafficSettings(ex: Executor, zoneId: string): Promise<LiveTrafficSettings> {
  const live = await liveDocument<{ liveTraffic?: Record<string, unknown> }>(ex, "dispatch", zoneId);
  const lt = live?.document.liveTraffic ?? {};
  const pick = (k: keyof Recall): number => {
    const v = lt[k];
    const [lo, hi] = LT.recall.ranges[k];
    return typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : RECALL_DEFAULTS[k];
  };
  let on = lt["on"];
  if (typeof on !== "boolean") {
    const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
    on = liveTrafficDefault(zone?.country ?? null);
  }
  const rl = (typeof lt["roadLines"] === "object" && lt["roadLines"] !== null ? lt["roadLines"] : {}) as Record<string, unknown>;
  const max = rl["maxCallsPerTrip"];
  const [lo, hi] = MAX_CALLS_PER_TRIP_RANGE;
  const roadLines: RoadLines = {
    // `on` follows liveTraffic.on unless set; never on while live traffic itself is off.
    on: (on as boolean) && (typeof rl["on"] === "boolean" ? rl["on"] : true),
    maxCallsPerTrip: typeof max === "number" && Number.isInteger(max) && max >= lo && max <= hi ? max : MAX_CALLS_PER_TRIP_DEFAULT,
    reroutesPerTrip: (() => {
      const r = rl["reroutesPerTrip"];
      const [rlo, rhi] = REROUTES_PER_TRIP_RANGE;
      return typeof r === "number" && Number.isInteger(r) && r >= rlo && r <= rhi ? r : REROUTES_PER_TRIP_DEFAULT;
    })(),
  };
  if (!(on as boolean) || !roadLines.on) noteSilentFallback(zoneId, !(on as boolean) ? "live_traffic_off" : "road_lines_off");
  return { on: on as boolean, roadLines, offRouteMeters: pick("offRouteMeters"), offRouteSeconds: pick("offRouteSeconds"), behindMinutes: pick("behindMinutes") };
}

export async function liveTrafficOn(ex: Executor, zoneId: string): Promise<boolean> {
  return (await liveTrafficSettings(ex, zoneId)).on;
}

/** The two routers: `roads` (OSRM, else the estimate) and `traffic` (Google with live traffic, falling back to `roads`). */
export type TrafficRouters = { roads: Router; traffic?: Router };

/** The router for a trip time in this zone: live traffic when the server has it and the zone's setting is on. */
export async function tripTimeRouter(ex: Executor, zoneId: string, routers: TrafficRouters): Promise<Router> {
  if (routers.traffic === undefined) return routers.roads;
  try {
    return (await liveTrafficOn(ex, zoneId)) ? routers.traffic : routers.roads;
  } catch {
    return routers.roads;
  }
}

/**
 * Review round 2 (silent fallbacks): one warn line per zone and reason per hour when a zone runs without Google road
 * lines (live traffic or road lines off), so "no line, estimate ETA" is never silent. app.ts sets the logger.
 */
type FallbackLog = { warn(data: Record<string, unknown>, message: string): void };
let fallbackLog: FallbackLog | undefined;
const lastNoted = new Map<string, number>();
export function setSilentFallbackLog(log: FallbackLog | undefined): void {
  fallbackLog = log;
}
export function noteSilentFallback(zoneId: string, reason: "live_traffic_off" | "road_lines_off" | "no_google_key", now = Date.now()): void {
  const key = `${zoneId}|${reason}`;
  const last = lastNoted.get(key);
  if (last !== undefined && now - last < 3_600_000) return;
  lastNoted.set(key, now);
  if (lastNoted.size > 1000) lastNoted.delete(lastNoted.keys().next().value!);
  fallbackLog?.warn({ googleRoutes: "silent_fallback", zoneId, reason }, "Google road lines are not used here: no road line is drawn and ETAs are estimates");
}
