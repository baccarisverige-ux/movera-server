import { createHash, createHmac } from "node:crypto";
import { audit } from "../admin/audit.js";
import { liveDocument } from "../config/service.js";
import { shareLastViewMinutes, shareStopAddressOn, shareTripOn } from "../config/shareTrip.js";
import { contract } from "../contract/contract.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { lockTrip } from "../db/tripLog.js";
import { ApiError, notFound } from "../http/errors.js";
import { newId } from "../ids.js";
import { TERMINAL, type TripStatus } from "../rules/transitions.js";
import { decodePolyline, encodePolyline } from "../maps/polyline.js";
import { haversineKm, type LatLng } from "../maps/routing.js";
import { statusTarget } from "../trips/etaNow.js";
import { maskPathForDriver } from "../trips/path.js";
import { tripProjection } from "../trips/projection.js";
import { shownSpot } from "./shareCar.js";

/**
 * Contract v0.18.116 §94 (contract.json#shareTrip; BQ-S10, owner 2026-11-02 Q1 "Build it for real", Rules
 * decisions/driver-g14.md:11, and the S10 answers Q1-Q7 of 2026-11-15): the rider's live trip link.
 *
 * Privacy rules this module keeps:
 * - Only the SHA-256 of a token is stored (trip_shares.token_hash). The token is made from the link's id with the
 *   server's secret (HMAC), so the stored idempotency answer needs no URL and a database copy opens no link.
 * - A token is never logged, never put in an error message and never written to the audit.
 * - The public answer is built field by field from the contract's allow-list (publicView), never from
 *   tripProjection (which carries addresses, names and money).
 */

type ShareContract = {
  statuses: string[];
  maxHours: number;
  retentionDays: number;
  link: { tokenPattern: string };
  public: { fields: string[]; car: string[]; phases: Record<string, string[]>; queuedPhase: string; refreshSeconds: number; positionMaxAgeSeconds: number; hideWithinMetersOfDropoff: number; positionLink: string };
  limits: { maxActivePerTrip: number; perAddressPerMinute: number; perTokenPerMinute: number };
  texts: Record<"sv" | "fr" | "en", Record<string, string>>;
  ridePage: { open: { carBeforePickup: boolean; lastViewMinutes: number; stopAddress: boolean }; stopped: string };
};
export const SHARE = (contract as unknown as { shareTrip: ShareContract }).shareTrip;

const LIVE_STATUSES: ReadonlySet<string> = new Set(SHARE.statuses);
const PHASE_OF: Record<string, string> = Object.fromEntries(Object.entries(SHARE.public.phases).flatMap(([phase, statuses]) => statuses.map((status) => [status, phase])));
const TOKEN = new RegExp(SHARE.link.tokenPattern);
const HOUR_MS = 3_600_000;
/** The rider is in the car (contract tripStatus.riderOnboard = the on_trip phase). */
const RIDER_IN_CAR: ReadonlySet<string> = new Set((contract as unknown as { tripStatus: { riderOnboard: string[] } }).tripStatus.riderOnboard);
/**
 * Owner Q-B 2026-11-15 "Hide last 500 m" (Rules decisions/driver-g14.md): within this many metres (straight line) of
 * the trip's drop-off the car's position is not sent. contract.json#shareTrip.public.hideWithinMetersOfDropoff.
 */
export const HIDE_NEAR_DROPOFF_METERS = SHARE.public.hideWithinMetersOfDropoff;
/** Round 3b: the same distance around every middle stop of the trip. */
export const HIDE_NEAR_STOP_METERS = HIDE_NEAR_DROPOFF_METERS;

/**
 * May the car's spot be sent? Only with the rider in the car (owner Q-A "Hide until rider is in": never on the way to
 * the pickup or waiting at it, which is often the rider's home) and farther than HIDE_NEAR_DROPOFF_METERS from the
 * drop-off (owner Q-B: protects "never the destination"). A drop-off without coordinates hides it (closed by default).
 * Only the yes / no leaves this function: the drop-off and the distance are never part of the answer.
 */
export function mayShowPosition(status: string, car: { lat: number; lng: number }, dropoff: unknown, stops: unknown, pickup: unknown): boolean {
  if (!RIDER_IN_CAR.has(status)) return false;
  // Round 3b (owner 2026-11-16 "Keep 500 m at stops", confirming the session decision of 2026-11-15): the same
  // distance around EVERY middle stop. Anything that is not a list of places hides the position.
  if (stops !== null && stops !== undefined && !Array.isArray(stops)) return false;
  // Round 3c Q-D (owner 2026-11-16 "Keep 500 m at pickup", confirming the session decision): the pickup too. rider_onboard is set
  // while the car still stands at the pickup (often the rider's home), which owner Q-A means to hide.
  for (const place of [pickup, dropoff, ...((stops as unknown[] | null | undefined) ?? [])]) {
    const to = place as { lat?: unknown; lng?: unknown } | null;
    // SF-9: NaN or Infinity would make every distance check false and so show the position: hide instead.
    if (!to || typeof to.lat !== "number" || typeof to.lng !== "number" || !Number.isFinite(to.lat) || !Number.isFinite(to.lng)) return false;
    if (haversineKm(car, { lat: to.lat, lng: to.lng }) * 1000 <= HIDE_NEAR_STOP_METERS) return false;
  }
  return true;
}

/**
 * Supervisor SF-3: the links have a key of their own, derived from the server's secret with a fixed label (the secret
 * itself signs nothing here). Made once per app (shareRoutes).
 */
export function shareKey(secret: string): Buffer {
  return createHmac("sha256", secret).update("movera-trip-share-key-v1").digest();
}
/** The link's token: 128 bits from the link's id and the link key. Never stored, never logged. */
export function shareToken(key: Buffer, shareId: string): string {
  return createHmac("sha256", key).update(`movera-trip-share-v1:${shareId}`).digest().subarray(0, 16).toString("base64url");
}
export const tokenHash = (token: string): Buffer => createHash("sha256").update(token).digest();
/** What a token looks like at all (22 base64url characters); anything else is a miss before any database work. */
export const looksLikeToken = (token: string): boolean => TOKEN.test(token);

export type ShareItem = { shareId: string; tripId: string; createdAt: string; expiresAt: string; endsAtDropoff: true };
type ShareRow = { share_id: string; trip_id: string; created_at: Date; expires_at: Date };
const itemOf = (row: ShareRow): ShareItem => ({ shareId: row.share_id, tripId: row.trip_id, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), endsAtDropoff: true });

/** A trip a link can be made for and read on: a driver is assigned and the rider is shown him (not a held booked ride). */
const shareable = (trip: { status: string; kind: string }): boolean => LIVE_STATUSES.has(trip.status) && !(trip.kind === "scheduled" && trip.status === "accepted");

/** The zone's switch: its live rider document (its own, else the country standard), else the default (on). */
export async function zoneShareOn(ex: Executor, zoneId: string): Promise<boolean> {
  return shareTripOn(await riderDocument(ex, zoneId));
}
const riderDocument = async (ex: Executor, zoneId: string) => (await liveDocument<Record<string, unknown>>(ex, "rider_app_config", zoneId))?.document;

/** Is the early end of this link still shown (contract.json#shareTrip.ridePage.stopped)? Its own expiry comes on top. */
const stopShown = (stoppedAt: Date | null, document: Record<string, unknown> | undefined, now: Date): stoppedAt is Date =>
  stoppedAt !== null && now.getTime() < stoppedAt.getTime() + shareLastViewMinutes(document) * 60_000;

const liveRows = (ex: Executor, tripId: string, now: Date) =>
  ex.selectFrom("trip_shares").select(["share_id", "trip_id", "created_at", "expires_at", "stopped_at"]).where("trip_id", "=", tripId).where("revoked_at", "is", null).where("expires_at", ">", now).orderBy("created_at").orderBy("share_id").execute();

async function ownTrip(trx: Trx, riderId: string, tripId: string) {
  const trip = await lockTrip(trx, tripId);
  if (trip.rider_id !== riderId) throw notFound("No such trip.", "trip_not_found");
  return trip;
}

/** POST /rider/trips/{tripId}/share. The answer has no url: the route adds it (so the idempotency store never holds it). */
export async function createShare(trx: Trx, riderId: string, tripId: string, key: Buffer, now: Date, showsRoute: boolean): Promise<ShareItem> {
  const trip = await ownTrip(trx, riderId, tripId);
  if (!shareable(trip)) throw new ApiError("invalid_transition", "A trip can be shared only while a driver is on it.", { reason: "trip_not_live", projection: tripProjection(trip, "rider") });
  if (!(await zoneShareOn(trx, trip.zone_id))) throw new ApiError("forbidden", "Trip sharing is switched off in this zone.", { reason: "share_trip_off" });
  const live = await liveRows(trx, tripId, now);
  if (live.length >= SHARE.limits.maxActivePerTrip) {
    throw new ApiError("invalid_transition", `A trip has at most ${SHARE.limits.maxActivePerTrip} live links. Stop sharing to make a new one.`, { reason: "too_many_shares", projection: tripProjection(trip, "rider") });
  }
  const shareId = newId("shr", now.getTime());
  const row = { share_id: shareId, trip_id: tripId, created_at: now, expires_at: new Date(now.getTime() + SHARE.maxHours * HOUR_MS) };
  await trx.insertInto("trip_shares").values({ ...row, token_hash: tokenHash(shareToken(key, shareId)), rider_id: riderId, zone_id: trip.zone_id, shows_route: showsRoute }).execute();
  await audit(trx, { adminId: null, action: "trip.share_started", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { tripId, count: live.length + 1 }, at: now });
  return itemOf(row);
}

/** GET /rider/trips/{tripId}/share: the links that still work, oldest first. Never a url. */
export async function listShares(db: Db, riderId: string, tripId: string, now: Date): Promise<{ items: ShareItem[] }> {
  const trip = await db.selectFrom("trips").select(["rider_id", "status", "kind", "zone_id"]).where("trip_id", "=", tripId).executeTakeFirst();
  if (trip === undefined || trip.rider_id !== riderId) throw notFound("No such trip.", "trip_not_found");
  // A trip with no driver right now keeps its links (they say "looking for a new car"); an ended trip has none.
  const document = await riderDocument(db, trip.zone_id);
  if (!shareTripOn(document)) return { items: [] };
  const rows = await liveRows(db, tripId, now);
  // An early end that is still shown can still be stopped by the rider, so its links stay in his list.
  return { items: (TERMINAL.has(trip.status as TripStatus) ? rows.filter((row) => stopShown(row.stopped_at, document, now)) : rows).map(itemOf) };
}

/** DELETE /rider/trips/{tripId}/share: every live link of the trip ends now. */
export async function revokeShares(trx: Trx, riderId: string, tripId: string, now: Date): Promise<void> {
  const trip = await ownTrip(trx, riderId, tripId);
  const ended = await trx.updateTable("trip_shares").set({ revoked_at: now }).where("trip_id", "=", tripId).where("revoked_at", "is", null).where("expires_at", ">", now).returning("share_id").execute();
  if (ended.length > 0) await audit(trx, { adminId: null, action: "trip.share_stopped", targetType: "trip", targetId: tripId, zoneId: trip.zone_id, detail: { tripId, count: ended.length }, at: now });
}

/** contract.json#shareTrip.public: PublicTripShare. Every field is named here; nothing else can leave. */
export type PublicShare = {
  state: "live";
  phase: string;
  car: { make: string; model: string; color: string; plate: string };
  eta: { minutes: number; target: "pickup" | "dropoff"; arriveAround: string } | null;
  position: { lat: number; lng: number; at: string } | null;
  updatedAt: string;
  refreshSeconds: number;
};
type Pin = { lat: number; lng: number };
type Places = { route: string | null; pickup: Pin | null; dropoff: Pin | null };
export type Step = "on_the_way" | "at_pickup" | "on_trip" | "arriving";
/** contract.json#shareTrip.ridePage: PublicTripShareRoute, a live link made with showsRoute. */
export type PublicShareRoute = PublicShare & Places & { step: Step };
/** contract.json#shareTrip.ridePage.stopped: PublicTripShareStopped. */
export type PublicStopped = Places & { state: "stopped"; stoppedAt: string; address: string | null; car: PublicShare["car"]; position: PublicShare["position"]; updatedAt: string; refreshSeconds: number };
/** contract.json#shareTrip.public.searching: no driver on the trip right now. Not ended; no trip data. */
export type PublicSearching = { state: "searching"; updatedAt: string; refreshSeconds: number };
export type ShareRead =
  | { state: "live"; view: PublicShare | PublicShareRoute; step: Step; /** The ride's bar on the page, 0 to 1; only for a link that shows the route. */ done: number | null; country: string; timeZone: string }
  | { state: "stopped"; view: PublicStopped; country: string; timeZone: string }
  | { state: "searching"; view: PublicSearching; country: string }
  | { state: "ended"; country: string }
  | { state: "not_found" };

const text = (value: unknown): string => (typeof value === "string" ? value.slice(0, 80) : "");
const round5 = (value: number): number => Math.round(value * 1e5) / 1e5;
/** HH:MM in the zone's time zone. */
export function clockTime(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${part("hour")}:${part("minute")}`;
}

/** contract.json#shareTrip.ridePage.steps. A queued ride is on the way too (its title says that the driver finishes another). */
const stepOf = (status: string, queued: boolean): Step =>
  status === "approaching_dropoff" ? "arriving" : queued || PHASE_OF[status] === "to_pickup" ? "on_the_way" : PHASE_OF[status] === "at_pickup" ? "at_pickup" : "on_trip";

const carOf = (summary: unknown): PublicShare["car"] => {
  const vehicle = ((summary as { vehicle?: Record<string, unknown> } | null)?.vehicle ?? {}) as Record<string, unknown>;
  return { make: text(vehicle["make"]), model: text(vehicle["model"]), color: text(vehicle["color"]), plate: text(vehicle["plate"]) };
};

/** contract.json#shareTrip.ridePage.pins: the driver's trip-history rule (pins about 100 m off, the line cut 150 m at both ends). */
function placesOf(trip: { route_polyline: string | null; pickup: unknown; dropoff: unknown }): Places {
  const usable = (p: unknown): p is LatLng => Number.isFinite((p as LatLng | null)?.lat) && Number.isFinite((p as LatLng | null)?.lng);
  if (!usable(trip.pickup) || !usable(trip.dropoff)) return { route: null, pickup: null, dropoff: null };
  const path = maskPathForDriver({ pickup: trip.pickup, dropoff: trip.dropoff, stops: [], points: trip.route_polyline ? decodePolyline(trip.route_polyline) : [] });
  return { route: path.points.length > 0 ? encodePolyline(path.points) : null, pickup: path.pickup, dropoff: path.dropoff };
}

/**
 * The public read of one token. One query; the end of the link is decided here, when it is read: a terminal trip
 * (drop-off, any cancel, no-show, expired, failed), a stopped link, the zone's switch off, or the 6 h cap.
 */
export async function readShare(db: Db, token: string, now: Date, key: Buffer): Promise<ShareRead> {
  if (!looksLikeToken(token)) return { state: "not_found" };
  const row = await db
    .selectFrom("trip_shares as s")
    .innerJoin("trips as t", "t.trip_id", "s.trip_id")
    .innerJoin("zones as z", "z.zone_id", "t.zone_id")
    .leftJoin("driver_locations as l", "l.driver_id", "t.driver_id")
    .select(["s.share_id", "s.expires_at", "s.revoked_at", "s.shows_route", "s.stopped_at", "s.stop_fix_at", "s.stop_address", "t.trip_id", "t.boarded_at", "t.route_polyline", "t.duration_seconds", "t.status", "t.kind", "t.driver_id", "t.zone_id", "t.driver_summary", "t.eta", "t.next_after_trip_id", "t.dropoff", "t.stops", "t.pickup", "z.country", "z.time_zone", "l.lat", "l.lng", "l.measured_at"])
    .where("s.token_hash", "=", tokenHash(token))
    .executeTakeFirst();
  if (row === undefined) return { state: "not_found" };
  const ended: ShareRead = { state: "ended", country: row.country };
  if (row.revoked_at !== null || row.expires_at.getTime() <= now.getTime()) return ended;
  const over = TERMINAL.has(row.status as TripStatus);
  if (over && row.stopped_at === null) return ended;
  const document = await riderDocument(db, row.zone_id);
  if (!shareTripOn(document)) {
    // Kept: a link seen while the switch is off stays ended when the switch is turned on again.
    await db.updateTable("trip_shares").set({ revoked_at: now }).where("share_id", "=", row.share_id).where("revoked_at", "is", null).execute();
    return ended;
  }
  if (over) {
    if (!stopShown(row.stopped_at, document, now)) return ended;
    // The place is read from the ride's own trace at the time kept with the end, so the car's next ride never shows.
    const fix = row.stop_fix_at === null ? undefined : await db.selectFrom("trip_locations").select(["lat", "lng"]).where("trip_id", "=", row.trip_id).where("measured_at", "=", row.stop_fix_at).limit(1).executeTakeFirst();
    const spot = fix && row.stop_fix_at ? await shownSpot(db, key, row, fix, row.stop_fix_at) : null;
    const view: PublicStopped = {
      state: "stopped",
      stoppedAt: row.stopped_at.toISOString(),
      address: shareStopAddressOn(document) ? row.stop_address : null,
      car: carOf(row.driver_summary),
      position: spot && row.stop_fix_at ? { lat: round5(spot.lat), lng: round5(spot.lng), at: row.stop_fix_at.toISOString() } : null,
      ...placesOf(row),
      updatedAt: now.toISOString(),
      refreshSeconds: SHARE.public.refreshSeconds,
    };
    return { state: "stopped", view, country: row.country, timeZone: row.time_zone };
  }
  // No driver on the trip right now (he cancelled and a new search runs): nothing of the trip is shown, but the link
  // is not ended (supervisor SF-1): "looking for a new car", and the page keeps reloading.
  if (row.driver_id === null || !shareable(row)) {
    return { state: "searching", view: { state: "searching", updatedAt: now.toISOString(), refreshSeconds: SHARE.public.refreshSeconds }, country: row.country };
  }
  // Supervisor MF-1: queued behind the driver's current trip, the car still carries ANOTHER rider. Its spot (and the
  // time it is free) is that rider's, never shown here; and it is not on the way to this pickup yet.
  const queued = row.next_after_trip_id !== null;

  const target = statusTarget(row.status);
  const stored = row.eta as { etaSeconds?: unknown; target?: unknown; at?: unknown } | null;
  let eta: PublicShare["eta"] = null;
  let done: number | null = null;
  if (!queued && target !== null && stored && stored.target === target && typeof stored.etaSeconds === "number" && typeof stored.at === "string" && Number.isFinite(Date.parse(stored.at))) {
    const left = Math.max(0, stored.etaSeconds - (now.getTime() - Date.parse(stored.at)) / 1000);
    eta = { minutes: Math.max(1, Math.ceil(left / 60)), target, arriveAround: clockTime(new Date(now.getTime() + left * 1000), row.time_zone) };
    if (row.shows_route && target === "dropoff" && row.duration_seconds) done = Math.min(1, Math.max(0, 1 - left / row.duration_seconds));
  }
  // The car's own place stays here: only the spot behind it is shown (shareCar.ts), and only with the rider in the car
  // (owner Q-A; open again with the owner). A link that did not say it shows the route also keeps the 500 m rules, for the
  // car AND for the shown spot.
  let spot: LatLng | null = null;
  if (!queued && RIDER_IN_CAR.has(row.status) && row.lat !== null && row.lng !== null && row.measured_at !== null && now.getTime() - row.measured_at.getTime() <= SHARE.public.positionMaxAgeSeconds * 1000) {
    const car = { lat: row.lat, lng: row.lng };
    const may = (at: LatLng) => row.shows_route || mayShowPosition(row.status, at, row.dropoff, row.stops, row.pickup);
    spot = may(car) ? await shownSpot(db, key, row, car, row.measured_at) : null;
    if (spot && !may(spot)) spot = null;
  }
  const view: PublicShare = {
    state: "live",
    phase: queued ? SHARE.public.queuedPhase : PHASE_OF[row.status]!,
    car: carOf(row.driver_summary),
    eta,
    position: spot && row.measured_at ? { lat: round5(spot.lat), lng: round5(spot.lng), at: row.measured_at.toISOString() } : null,
    updatedAt: now.toISOString(),
    refreshSeconds: SHARE.public.refreshSeconds,
  };
  const step = stepOf(row.status, queued);
  return { state: "live", view: row.shows_route ? { ...view, step, ...placesOf(row) } : view, step, done, country: row.country, timeZone: row.time_zone };
}
