import type { Trx } from "../db/db.js";
import { appendTripEvent, type TripRow } from "../db/tripLog.js";
import { lockTripNow } from "../dispatch/runtime.js";
import { scheduleTimer, type Timer, type TimerHandler } from "../jobs/timers.js";
import { hasGoodPlace, isWide } from "../drivers/sendAge.js";
import { haversineKm, prepareLegs, preparedRouter, type LatLng, type Router } from "../maps/routing.js";
import { isTripStatus, TERMINAL } from "../rules/transitions.js";
import { tripProjection } from "../trips/projection.js";
import { decodePolyline } from "../maps/polyline.js";
import { asRoute } from "../trips/etaRoute.js";
import { rideCheckSettings, type RideCheckSettings } from "../trips/onTripSettings.js";
import { queueRideCheckPush } from "./rideCheckPush.js";
// v0.18.108 (job C9b): the shared stop visit (arrivedBy / away / pausedSeconds / pauseCount on top of arrivedAt / leftAt).
import type { StopVisit } from "../trips/ride/stopClock.js";

/**
 * v0.18.9 (contract.json#onTrip.rideCheck, owner G7 decisions 1 + 2): the server starts ride checks itself from the
 * driver's GPS and asks BOTH the rider and the driver "Is everything OK?". Every number is the zone's live
 * DriverAppConfig.rideCheck. The answers come through the §22 endpoint (safety/rideCheck.ts), whose no-answer timer
 * alerts the safety team.
 *
 * This module imports nothing from trips/ride.ts (ride.ts calls askUnexpectedEnd), and uses imported values only
 * inside functions, so it is safe in the existing ride ↔ projection import cycle.
 */

export const RIDE_CHECK_SCAN = "ride_check_scan";
/** The §22 no-answer timer kind (safety/rideCheck.ts), repeated here as a plain string to keep the module order free. */
const NO_ANSWER_KIND = "ride_check_no_answer";
export const ONBOARD: ReadonlySet<string> = new Set(["rider_onboard", "in_trip", "approaching_dropoff"]);
const STILL_METERS = 50;
/** Long stop is not asked this near the drop-off, or a middle stop the car has not left. */
const NEAR_PLACE_KM = 0.3;
const MAX_ACCURACY_M = 50;

type Side = "rider" | "driver";
export type ServerRideCheck = { checkId: string; trigger: string; askedAt: string; answerBy: string; answers: Partial<Record<Side, "ok" | "need_help">>; alertedAt?: string };
type Fix = LatLng & { measured_at: Date; moving?: boolean; speed_mps?: number | null };
/** Off route: the two positions in a row are at least this far apart in time. */
const TWO_FIXES_APART_MS = 10_000;
/** Unexpected end: how much farther the car may have come for each minute since its last good position. */
const KM_PER_MINUTE_OF_AGE = 1;
/** Row L-FAR-FINISH-OLD-POSITION (M31, yes 19:52): the room an old position gets for its age, never more than this in all. */
const MAX_AGE_ROOM_KM = 5;

const pointOf = (p: unknown): LatLng => ({ lat: Number((p as LatLng).lat), lng: Number((p as LatLng).lng) });

/** Is the trip's current server check still waiting for an answer from someone? */
export function openServerCheck(trip: Pick<TripRow, "ride_check">, now: Date): ServerRideCheck | null {
  const check = trip.ride_check as ServerRideCheck | null;
  if (!check) return null;
  if (check.answers.rider && check.answers.driver) return null;
  return Date.parse(check.answerBy) > now.getTime() ? check : null;
}

/**
 * v0.18.100 (BQ-V37, contract.json#onTrip.rideCheck.detection.cadence): the earliest time of the trip's next scan, kept in
 * trips.ride_check_log under this key by each scan (scan time + the zone's scanEverySeconds). Not a trigger name.
 */
export const NEXT_SCAN_KEY = "nextScanAt";

/**
 * Called for each position batch of a driver on a trip: the check runs in a job right after (never inside the request).
 * v0.18.100 (BQ-V37, owner W1 Q66 = Q-B6): at most one scan per trip every scanEverySeconds: a batch that comes sooner
 * books the scan for `nextScanAt` (read with the trip in the same statement) instead of now. The first scan is not delayed.
 */
export async function scheduleRideCheckScan(trx: Trx, trip: Pick<TripRow, "trip_id" | "status"> & { next_scan_at?: string | null }, now: Date, repeated?: RepeatedFix): Promise<void> {
  if (!ONBOARD.has(trip.status)) return;
  const next = trip.next_scan_at ? Date.parse(trip.next_scan_at) : Number.NaN;
  const dueAt = Number.isFinite(next) && next > now.getTime() ? new Date(next) : now;
  // E6: a pending scan keeps its due time and attempts (a GPS backlog cannot push it back or un-park a failing one).
  await scheduleTimer(trx, { kind: RIDE_CHECK_SCAN, refId: trip.trip_id, dueAt, ...(repeated ? { payload: { repeated } } : {}) }, { keepDue: true });
}

/** The phone still sends the position the server holds, although it is too old to be stored again (drivers/service.ts). */
export type RepeatedFix = { key: string; at: string };
/** One measured position: its time and place. */
export const sameFixKey = (fix: { measured_at: Date; lat: number; lng: number }): string => `${fix.measured_at.toISOString()} ${fix.lat} ${fix.lng}`;

/**
 * Long stop on the same fix (owner 2026-11-15 "Yes, detect it (Rec.)", GPS supervisor SF-2): which fix the scan last saw
 * as the driver's stored position (`sameFix` = its measured time and place) and the server time it was first seen from
 * (`sameFixSince`). Kept in trips.ride_check_log next to nextScanAt. Not trigger names.
 */
export const SAME_FIX_KEY = "sameFix";
export const SAME_FIX_SINCE_KEY = "sameFixSince";
/** Round 2 (supervisor MF-1): the stored position's received_at as the last scan saw it. Not a trigger name. */
export const SAME_FIX_SEEN_KEY = "sameFixSeen";
/**
 * Owner 2026-11-16 "Skip if car was moving" (tunnel): a repeated fix that said the car was moving is not standing time.
 * 1 m/s is the driver app's own line (lib/core/live/live_driver_services.dart:1115 `moving: speed >= 1`).
 */
const MOVING_MPS = 1;

const saidMoving = (fix: { moving?: boolean; speed_mps?: number | null }): boolean => fix.moving === true || (fix.speed_mps ?? 0) >= MOVING_MPS;

/**
 * A phone that keeps sending exactly the SAME fix (a frozen GPS, or a native phone standing still that re-sends the same
 * OS fix) adds no trace row (trip_locations is one row per measured time), so the trace alone never shows the stop. But
 * each of those sends refreshes driver_locations.received_at (G5). So the scan reads the stored position (one statement,
 * in the scan job, nothing added to the GPS write) and keeps since when it is this same fix; the time the phone went on
 * sending it is received_at - since. Both are the SERVER's clock (never the phone's measured time against the server's:
 * a phone clock that is minutes off, or a fix delivered late, must not look like a stop). That time is put on the
 * phone's own time line as two more fixes at the same place: the fix itself, and "still there" that much later.
 *
 * - A phone that stopped sending: received_at stands still, so no standing time is added (the silence check, not this).
 * - Silence BETWEEN two sends of the same fix (round 2, supervisor MF-1) is not standing time either: the second send
 *   is the same measurement, it proves nothing about where the car was meanwhile (a tunnel, the app held in the
 *   background). The scan keeps the received_at it saw (`sameFixSeen`); every send books a scan and scans are at most
 *   scanEverySeconds apart, so a received_at more than 2 x scanEverySeconds after the one the last scan saw means the
 *   phone did not keep sending: the count starts again from that received_at.
 * - Owner 2026-11-16 "Skip if car was moving" (tunnel: the GPS freezes while the car drives on): a repeated fix that
 *   said the car was moving (`moving` true, or speed >= 1 m/s) adds no standing time. A fix with no speed counts as
 *   standing. The owner accepted the other side: a car that stops right after the GPS froze is not found by this check.
 * - A new fix (other time or place): the count starts again from that scan.
 * - `since` is taken at the first scan that saw the fix, so the stop is found at most scanEverySeconds late, never early.
 * - A position too old to be stored again counts too, while the phone keeps sending it (`repeated`, the scan's payload).
 * - No duplicate trace rows (the trace feeds the paid distance and the admin trace).
 */
async function sameFixRun(trx: Trx, trip: TripRow, settings: RideCheckSettings, repeated: RepeatedFix | undefined): Promise<{ log: Record<string, string>; held: Fix[] }> {
  const stored = await trx.selectFrom("driver_locations").select(["lat", "lng", "accuracy", "measured_at", "received_at", "moving", "speed_mps"]).where("driver_id", "=", trip.driver_id!).executeTakeFirst();
  if (!stored) return { log: {}, held: [] };
  const kept = (trip.ride_check_log as Record<string, string> | null) ?? {};
  const key = sameFixKey(stored);
  const again = repeated && repeated.key === key ? Date.parse(repeated.at) : Number.NaN;
  // Never back in time: a scan booked with another payload in between still knows the last send it saw.
  const seenBefore = kept[SAME_FIX_KEY] === key ? Date.parse(kept[SAME_FIX_SEEN_KEY] ?? "") : Number.NaN;
  const received = Math.max(stored.received_at.getTime(), ...[again, seenBefore].filter(Number.isFinite));
  const keptSince = kept[SAME_FIX_KEY] === key ? Date.parse(kept[SAME_FIX_SINCE_KEY] ?? "") : Number.NaN;
  // MF-1: the phone kept sending = the received_at moved on by no more than 2 scan intervals since the last scan.
  const seen = Date.parse(kept[SAME_FIX_SEEN_KEY] ?? "");
  const keptSending = Number.isFinite(seen) && received - seen <= 2 * settings.scanEverySeconds * 1000;
  const since = Number.isFinite(keptSince) && keptSince <= received && keptSending ? keptSince : received;
  const log = { [SAME_FIX_KEY]: key, [SAME_FIX_SINCE_KEY]: new Date(since).toISOString(), [SAME_FIX_SEEN_KEY]: new Date(received).toISOString() };
  const sentForMs = received - since;
  if (sentForMs <= 0 || isWide(stored.accuracy) || stored.accuracy > MAX_ACCURACY_M || saidMoving(stored)) return { log, held: [] };
  const at = { lat: stored.lat, lng: stored.lng };
  return { log, held: [{ ...at, measured_at: stored.measured_at }, { ...at, measured_at: new Date(stored.measured_at.getTime() + sentForMs) }] };
}

/**
 * v0.18.100 (BQ-V37): the scan keeps when the next one may run (the trip row is already locked by the scan).
 * `more`: the same-fix keys of this scan (sameFixRun), written by the same statement.
 */
async function keepNextScan(trx: Trx, trip: TripRow, settings: RideCheckSettings, now: Date, more: Record<string, string> = {}): Promise<void> {
  const log = { ...((trip.ride_check_log as Record<string, string> | null) ?? {}), ...more, [NEXT_SCAN_KEY]: new Date(now.getTime() + settings.scanEverySeconds * 1000).toISOString() };
  // askRideCheck below spreads trip.ride_check_log, so it keeps this key.
  (trip as { ride_check_log: unknown }).ride_check_log = log;
  await trx.updateTable("trips").set({ ride_check_log: JSON.stringify(log) }).where("trip_id", "=", trip.trip_id).execute();
}

/** Distance (km) from a point to a line through the points (flat earth around the point: fine for a few km). */
export function kmFromRoute(at: LatLng, route: readonly LatLng[]): number {
  if (route.length === 0) return Infinity;
  if (route.length === 1) return haversineKm(at, route[0]!);
  const kx = 111.32 * Math.cos((at.lat * Math.PI) / 180);
  const ky = 110.574;
  const xy = (p: LatLng) => ({ x: (p.lng - at.lng) * kx, y: (p.lat - at.lat) * ky });
  let best = Infinity;
  for (let i = 1; i < route.length; i++) {
    const a = xy(route[i - 1]!);
    const b = xy(route[i]!);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = dx * dx + dy * dy;
    const t = len === 0 ? 0 : Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / len));
    best = Math.min(best, Math.hypot(a.x + t * dx, a.y + t * dy));
  }
  return best;
}

/** How long (minutes) the car has stood within 50 m of the newest fix, from the fixes given. */
export function stoppedMinutes(fixes: readonly Fix[]): number {
  const newest = fixes[fixes.length - 1];
  if (!newest) return 0;
  let since = newest.measured_at.getTime();
  for (let i = fixes.length - 1; i >= 0 && haversineKm(fixes[i]!, newest) * 1000 <= STILL_METERS; i--) since = fixes[i]!.measured_at.getTime();
  return (newest.measured_at.getTime() - since) / 60_000;
}

/** The fixes that cover the last stopMinutes (from the last one before that time on), or null when they do not reach back so far. */
function stopWindow(fixes: readonly Fix[], stopMinutes: number): readonly Fix[] | null {
  if (fixes.length < 2) return null;
  const newest = fixes[fixes.length - 1]!;
  const windowStart = newest.measured_at.getTime() - stopMinutes * 60_000;
  let from = -1;
  for (let i = 0; i < fixes.length; i++) if (fixes[i]!.measured_at.getTime() <= windowStart) from = i;
  return from < 0 ? null : fixes.slice(from);
}

/** Long stop: the fixes cover the last stopMinutes and all stay within 50 m of the newest one. */
export function isLongStop(fixes: readonly Fix[], stopMinutes: number): boolean {
  const window = stopWindow(fixes, stopMinutes);
  return window !== null && window.every((f) => haversineKm(f, window[window.length - 1]!) * 1000 <= STILL_METERS);
}

/**
 * A place frozen while the car drove (a tunnel; the driver's browser app stamps the old place with a new time): the fixes
 * that said the car was moving go on for longer than `maxMs`. One stray speed reading of a standing phone does not count.
 */
export function drivingWhileFrozen(fixes: readonly Fix[], maxMs: number): boolean {
  let still: number | null = null;
  let first: number | null = null;
  for (const f of fixes) {
    const at = f.measured_at.getTime();
    if (!saidMoving(f)) {
      still = at;
      first = null;
      continue;
    }
    first ??= still ?? at;
    if (at - first > maxMs) return true;
  }
  return false;
}

const lineOf = (encoded: string | null | undefined): LatLng[] | null => {
  const points = encoded ? decodePolyline(encoded) : [];
  return points.length >= 2 ? points : null;
};

/**
 * The trip's road line for the off-route check: the booked route (trips.route_polyline); after a route change, which
 * clears it, the first new line to the drop-off (the ETA's Google route), kept on the trip so a later re-route of a car
 * that left the road does not move the line under it. null = the trip has no road line.
 */
async function roadLineOf(trx: Trx, trip: TripRow, router: Router | undefined): Promise<LatLng[] | null> {
  const booked = lineOf(trip.route_polyline);
  if (booked) return booked;
  const kept = trip.planned_route as LatLng[] | null;
  if (Array.isArray(kept) && kept.length >= 2) return kept;
  const leg = asRoute(trip.eta_route);
  const changed = leg?.target === "dropoff" ? lineOf(leg.polyline) : null;
  if (changed) {
    await trx.updateTable("trips").set({ planned_route: JSON.stringify(changed) }).where("trip_id", "=", trip.trip_id).execute();
    return changed;
  }
  const points = [trip.pickup, ...((trip.stops as unknown[]) ?? []), trip.dropoff].map(pointOf);
  if (router) {
    try {
      const leg = await router.route(points);
      // E13 (audit S02 A2): only a real road route (OSRM) is kept; the estimate's points are straight lines, no road.
      if (leg.source === "osrm" && leg.points && leg.points.length >= 2) {
        const shape = leg.points.map(pointOf);
        await trx.updateTable("trips").set({ planned_route: JSON.stringify(shape) }).where("trip_id", "=", trip.trip_id).execute();
        return shape;
      }
    } catch {
      // No road route now: the rule without a road line (kmOffRoute).
    }
  }
  return null;
}

/**
 * With no road line: where the trip starts from. After an accepted route change the trip starts from where the car was
 * at that moment, not from the old pickup. `known` = false: a route change with no good position before it (the start
 * is then the old pickup, which may not be on the new way at all).
 */
async function startOf(trx: Trx, trip: TripRow): Promise<{ start: LatLng; known: boolean }> {
  let start = pointOf(trip.pickup);
  let known = true;
  const change = trip.route_change as { status?: string; answeredAt?: string } | null;
  if (change?.status === "accepted" && change.answeredAt) {
    known = false;
    const then = await trx
      .selectFrom("trip_locations")
      .select(["lat", "lng"])
      .where("trip_id", "=", trip.trip_id)
      .where("measured_at", "<=", new Date(change.answeredAt))
      .where("accuracy", ">", 0)
      .where("accuracy", "<=", MAX_ACCURACY_M)
      .orderBy("measured_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (then) {
      start = pointOf(then);
      known = true;
    }
  }
  return { start, known };
}

/**
 * D14 (L-OFFROUTE-SIDEWAYS): with no road line, the straight line start → stops → drop-off is also measured, less this
 * much for roads that bend away from it. A car more than offRouteKm + 1 km beside that line is off, even when it is
 * not farther from the drop-off than the start was. With a road line this is not used.
 */
export const STRAIGHT_LINE_SLACK_KM = 1;

/** The newest positions that make "two in a row": the last one at least 10 s before the newest, and all after it. */
export function lastTwo(fixes: readonly Fix[]): readonly Fix[] | null {
  const newest = fixes[fixes.length - 1];
  if (!newest) return null;
  for (let i = fixes.length - 2; i >= 0; i--) if (newest.measured_at.getTime() - fixes[i]!.measured_at.getTime() >= TWO_FIXES_APART_MS) return fixes.slice(i);
  return null;
}

/** How far (km) the car is off its route, when the last two positions both are; null = on the route, or not known yet. */
async function kmOffRoute(trx: Trx, trip: TripRow, settings: RideCheckSettings, fixes: readonly Fix[], router: Router | undefined): Promise<number | null> {
  const last = lastTwo(fixes);
  if (!last) return null;
  const line = await roadLineOf(trx, trip, router);
  let off: (at: LatLng) => number;
  if (line) off = (at) => kmFromRoute(at, line);
  else {
    // No road line, two rules, the larger counts. (1) Farther from the drop-off than the farthest place the trip starts
    // from or passes, so a road that swings away from the straight line is never "off". (2) D14: beside the straight
    // line start → stops → drop-off by more than STRAIGHT_LINE_SLACK_KM, so a car driven sideways is seen too.
    const dropoff = pointOf(trip.dropoff);
    const { start, known } = await startOf(trx, trip);
    const stops = ((trip.stops as unknown[]) ?? []).map(pointOf);
    const farthest = Math.max(...[start, ...stops].map((p) => haversineKm(p, dropoff)));
    const straight = [start, ...stops, dropoff];
    // A route change with no known start: only rule (1), as before D14 (the old pickup is no start for the new way).
    off = (at) => Math.max(haversineKm(at, dropoff) - farthest, known ? kmFromRoute(at, straight) - STRAIGHT_LINE_SLACK_KM : -Infinity);
  }
  return last.every((f) => off(f) > settings.offRouteKm) ? off(last[last.length - 1]!) : null;
}

/**
 * v0.18.233 (contract.json#onTrip.rideCheck.detection.once): the sides that answered OK to the same reason within
 * repeatMinutes, to the server or in the app's own card, are not asked again. The other side always is: one side's OK
 * never closes the other's question.
 */
async function saidOk(trx: Trx, tripId: string, trigger: string, settings: RideCheckSettings, now: Date): Promise<Set<Side>> {
  const rows = await trx
    .selectFrom("ride_checks")
    .select("side")
    .where("trip_id", "=", tripId)
    .where("trigger", "=", trigger)
    .where("answer", "=", "ok")
    .where("answered_at", ">", new Date(now.getTime() - settings.repeatMinutes * 60_000))
    .execute();
  return new Set(rows.map((r) => r.side as Side));
}

/**
 * Ask both sides: one ride_checks row per side (origin server, counted as shown now), the §22 no-answer timer per side,
 * TripProjection.rideCheck, and one event without a version change (trip_projection; payment_updated once the trip
 * ended, so the apps' after-terminal gate lets it through).
 */
export async function askRideCheck(trx: Trx, trip: TripRow, trigger: string, settings: RideCheckSettings, now: Date, position?: LatLng, measured?: number): Promise<ServerRideCheck | null> {
  const checkId = `srv_${trigger}_${now.getTime().toString(36)}`;
  const answerBy = new Date(now.getTime() + settings.noAnswerSeconds * 1000);
  const sides: Array<[Side, string | null]> = [["rider", trip.rider_id], ["driver", trip.driver_id]];
  const saidOkSides = await saidOk(trx, trip.trip_id, trigger, settings, now);
  // Nobody left to ask: the reason is not counted as asked, so it is looked at again when an answer is old enough.
  if (sides.every(([side, subject]) => !subject || saidOkSides.has(side))) return null;
  for (const [side, subject] of sides) {
    if (!subject || saidOkSides.has(side)) continue;
    await trx
      .insertInto("ride_checks")
      .values({ trip_id: trip.trip_id, side, check_id: checkId, trigger, subject_id: subject, shown_at: now, origin: "server", position: position ? JSON.stringify({ ...position, at: now.toISOString(), ...measuredFields(trigger, measured), answerSeconds: settings.noAnswerSeconds }) : null, created_at: now })
      .onConflict((c) => c.doNothing())
      .execute();
    await scheduleTimer(trx, { kind: NO_ANSWER_KIND, refId: `${trip.trip_id}|${side}|${checkId}`, dueAt: answerBy });
    // Owner rule 16 (G7 open question 3): always a push too, so a locked phone still asks.
    await queueRideCheckPush(trx, trip, side, subject, { checkId, trigger, answerBy: answerBy.toISOString() }, now);
  }
  const check: ServerRideCheck = { checkId, trigger, askedAt: now.toISOString(), answerBy: answerBy.toISOString(), answers: Object.fromEntries([...saidOkSides].map((side) => [side, "ok"])) };
  const log = { ...((trip.ride_check_log as Record<string, string> | null) ?? {}), [trigger]: now.toISOString() };
  await trx.updateTable("trips").set({ ride_check: JSON.stringify(check), ride_check_log: JSON.stringify(log) }).where("trip_id", "=", trip.trip_id).execute();
  await sendRideCheckEvent(trx, trip.trip_id, now);
  return check;
}

/**
 * G7 live fix (contract.json#onTrip.rideCheck.adminList): what the trigger measured, kept with the position so the admin
 * shows the real numbers: long_stop minutes stopped, off_route km from the route, dropped_far metres from the drop-off.
 */
export function measuredFields(trigger: string, measured: number | undefined): { measured?: { value: number; unit: "min" | "km" | "m" } } {
  if (measured === undefined || !Number.isFinite(measured)) return {};
  if (trigger === "long_stop") return { measured: { value: Math.max(1, Math.round(measured)), unit: "min" } };
  if (trigger === "off_route") return { measured: { value: Math.round(measured * 10) / 10, unit: "km" } };
  if (trigger === "dropped_far") return { measured: { value: Math.round(measured), unit: "m" } };
  return {};
}

/** One event with the trip as it is now, without a version change. */
export async function sendRideCheckEvent(trx: Trx, tripId: string, now: Date): Promise<void> {
  const updated = await trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  const ended = isTripStatus(updated.status) && TERMINAL.has(updated.status);
  await appendTripEvent(trx, { tripId, kind: ended ? "payment_updated" : "trip_projection", version: updated.version, occurredAt: now, projection: tripProjection(updated, "admin", { forEvent: true, sequence: Number(updated.sequence) + 1, now }) });
}

const recentlyAsked = (trip: TripRow, trigger: string, settings: RideCheckSettings, now: Date) => {
  const at = (trip.ride_check_log as Record<string, string> | null)?.[trigger];
  return at !== undefined && now.getTime() - Date.parse(at) < settings.repeatMinutes * 60_000;
};

/**
 * What the latest fixes say: long_stop, off_route or nothing. Exported for the tests.
 * `held` (sameFixRun): the stored fix and how long the phone went on sending it, as fixes after the trace's.
 */
export async function detect(trx: Trx, trip: TripRow, settings: RideCheckSettings, now: Date, router?: Router, held: readonly Fix[] = []): Promise<{ trigger: string; at: LatLng; measured: number } | null> {
  const since = new Date(now.getTime() - (settings.stopMinutes * 60 + 120) * 1000);
  const fixes = (await trx
    .selectFrom("trip_locations")
    .select(["lat", "lng", "measured_at", "moving", "speed_mps"])
    .where("trip_id", "=", trip.trip_id)
    .where("measured_at", ">=", since)
    .where("accuracy", ">", 0)
    .where("accuracy", "<=", MAX_ACCURACY_M)
    .orderBy("measured_at")
    .execute()) as Fix[];
  // The same fix sent again and again: it is the newest fix of the trace (or the trace's window no longer reaches it).
  const last = fixes[fixes.length - 1];
  if (held.length > 0 && (!last || last.measured_at.getTime() <= held[0]!.measured_at.getTime())) fixes.push(...held);
  const newest = fixes[fixes.length - 1];
  if (!newest) return null;
  // Supervisor SF-5: the position kept with the check carries the real time of the fix, never the "still there" time.
  const at: Fix = held.length > 0 && newest === held[held.length - 1] ? held[0]! : newest;
  const boardedLongEnough = trip.boarded_at !== null && now.getTime() - trip.boarded_at.getTime() >= settings.stopMinutes * 60_000;
  // v0.18.108 supervisor M2 (job C9b): an open stop counts as "at the stop" only while the driver is not away from it
  // (stops[i].away), so a stop arrived (also automatically) and never left does not switch long_stop off for the trip.
  const visits = (trip.stop_visits as StopVisit[] | null) ?? [];
  const atStop = visits.some((v) => !v.leftAt && !v.away);
  // Waiting beside a middle stop, "arrived" not tapped and too far for the automatic arrival, is no unexpected stop.
  const left = new Set(visits.filter((v) => v.leftAt).map((v) => v.stopIndex));
  const waitingPlaces = [...((trip.stops as unknown[]) ?? []).filter((_, index) => !left.has(index)), trip.dropoff].map(pointOf);
  const nearPlace = waitingPlaces.some((p) => haversineKm(newest, p) <= NEAR_PLACE_KM);
  if (settings.stopCheckOn && boardedLongEnough && !atStop && !nearPlace && isLongStop(fixes, settings.stopMinutes) && !drivingWhileFrozen(stopWindow(fixes, settings.stopMinutes) ?? [], 2 * settings.scanEverySeconds * 1000)) {
    return { trigger: "long_stop", at, measured: Math.max(settings.stopMinutes, stoppedMinutes(fixes)) };
  }
  if (!settings.routeCheckOn) return null;
  const offKm = await kmOffRoute(trx, trip, settings, fixes, router);
  return offKm === null ? null : { trigger: "off_route", at, measured: offKm };
}

/** The scan job: one open server check per trip; each trigger again only after repeatMinutes. */
export const rideCheckScanHandler = (router?: Router): TimerHandler => {
  const handler: TimerHandler = async (trx, timer) => scan(trx, timer, router ? preparedRouter(timer.prepared) : undefined);
  // Job 1 (fix plan R1 b): the trip's road route (asked once, then kept on the trip) is fetched before the transaction.
  handler.prepare = async (db, timer) => {
    if (!router) return null;
    const trip = await db.selectFrom("trips").selectAll().where("trip_id", "=", timer.refId).executeTakeFirst();
    if (!trip || !ONBOARD.has(trip.status)) return null;
    const kept = trip.planned_route as LatLng[] | null;
    if (trip.route_polyline || (Array.isArray(kept) && kept.length >= 2)) return null;
    return prepareLegs(router, [[trip.pickup, ...((trip.stops as unknown[]) ?? []), trip.dropoff].map(pointOf)]);
  };
  return handler;
};

async function scan(trx: Trx, timer: Timer, router: Router | undefined): Promise<void> {
  const trip = await lockTripNow(trx, timer.refId);
  if (!trip || !ONBOARD.has(trip.status) || !trip.driver_id) return;
  const now = timer.firedAt;
  const settings = await rideCheckSettings(trx, trip.zone_id);
  const same = await sameFixRun(trx, trip, settings, (timer.payload as { repeated?: RepeatedFix } | null)?.repeated);
  await keepNextScan(trx, trip, settings, now, same.log);
  if (openServerCheck(trip, now)) return;
  if (!settings.on) return;
  const found = await detect(trx, trip, settings, now, router, same.held);
  if (!found || recentlyAsked(trip, found.trigger, settings, now)) return;
  await askRideCheck(trx, trip, found.trigger, settings, now, found.at, found.measured);
}

/**
 * Unexpected end (trigger dropped_far): the driver completed or cancelled with the rider on board farther than
 * endFarMeters from the drop-off. Called by trips/ride.ts right after the trip ended. Measured from his last position with
 * accuracy up to 50 m; an old one gives the car 1 km more for each minute since then (a tunnel, the app closed), at most
 * 5 km in all (M31). With no
 * good position the server does not ask.
 */
export async function askUnexpectedEnd(trx: Trx, ended: TripRow, now: Date): Promise<void> {
  if (!ended.driver_id) return;
  const settings = await rideCheckSettings(trx, ended.zone_id);
  if (!settings.on || !settings.farCheckOn || recentlyAsked(ended, "dropped_far", settings, now)) return;
  // LOC-5: the place is the last good one, so its own width counts, not the width of a wide position heard after it.
  const held = await trx.selectFrom("driver_locations").select(["lat", "lng", "measured_at", "wide", "good_at", "accuracy", "good_accuracy"]).where("driver_id", "=", ended.driver_id).executeTakeFirst();
  const width = held ? (held.good_accuracy ?? held.accuracy) : 0;
  const stored = held && hasGoodPlace(held) && !isWide(width) && width <= MAX_ACCURACY_M ? held : undefined;
  const traced = await trx
    .selectFrom("trip_locations")
    .select(["lat", "lng", "measured_at"])
    .where("trip_id", "=", ended.trip_id)
    .where("driver_id", "=", ended.driver_id)
    .where("accuracy", ">", 0)
    .where("accuracy", "<=", MAX_ACCURACY_M)
    .orderBy("measured_at", "desc")
    .limit(1)
    .executeTakeFirst();
  const fix = stored && traced ? (stored.measured_at.getTime() >= traced.measured_at.getTime() ? stored : traced) : (stored ?? traced);
  if (!fix) return;
  const farMeters = haversineKm(fix, pointOf(ended.dropoff)) * 1000;
  const ageMinutes = Math.max(0, now.getTime() - fix.measured_at.getTime()) / 60_000;
  if (farMeters <= settings.endFarMeters + Math.min(ageMinutes * KM_PER_MINUTE_OF_AGE, MAX_AGE_ROOM_KM) * 1000) return;
  await askRideCheck(trx, ended, "dropped_far", settings, now, { lat: fix.lat, lng: fix.lng }, farMeters);
}
