import type { Trx } from "../../db/db.js";
import type { TripRow } from "../../db/tripLog.js";
import { ApiError } from "../../http/errors.js";
import { haversineKm } from "../../maps/routing.js";
import { tripProjection } from "../projection.js";
import { ARRIVE_MAX_METERS, positionMaxAge, type ArrivedOnWide, type Place } from "./shared.js";
import { RESENT_MAX_AGE_MS } from "../../drivers/fixAge.js";
import { hasGoodPlace, heardAtOf, placeMeasuredAt, WIDE_METERS } from "../../drivers/sendAge.js";

/**
 * A driver tap's position check: the pickup Arrived (steps.ts) and, v0.18.108 (job C9b, contract.json#autoArrive.stops.tap /
 * back), the stop tap. Deep fix 2026-11-02 (MED stale / fake GPS for arrive): a position counts only while it is at most
 * the zone's DriverAppConfig.waiting.positionMaxAgeSeconds old (default 60): the one sent with the tap when it says when it
 * was measured, else the server's latest fix. Only an old one → 409 position_stale (turn on location); none, or farther
 * than `maxMeters` from `target` → 409 invalid_transition with `reason` (not_at_pickup / not_at_stop).
 * LOC-3 (contract.json#arriveWide, 0.18.310): a place sent with the tap and its age, but not known to be at most
 * WIDE_METERS wide, is judged by onWidePlace below; the answer then carries `wide`, the admin's mark.
 */
export async function tapPosition(
  trx: Trx,
  trip: TripRow,
  driverId: string,
  now: Date,
  location: Place | undefined,
  options: { legacyPosition?: boolean },
  target: { place: Place; maxMeters?: number; reason: string; message: string },
): Promise<TapPlace> {
  const maxAge = options.legacyPosition ? Number.POSITIVE_INFINITY : await positionMaxAge(trx, trip.zone_id);
  const fresh = (at: unknown) => options.legacyPosition || (typeof at === "string" || at instanceof Date ? Math.abs(now.getTime() - new Date(at).getTime()) <= maxAge * 1000 : false);
  // LOC-9 (contract.json#sendAge.server): the place's age on the server's clock when the app sent its age at sending
  // (the tap's own position: received - ageAtSendMs; the stored one: good_at), else by the phone's date as before.
  // LOC-5: a stored row with wide positions only holds no place of the car: refused as too old, so the app asks again.
  const heard = location ? heardAtOf(location as { ageAtSendMs?: unknown }, now) : null;
  const width = Number((location as { accuracy?: unknown } | undefined)?.accuracy);
  if (location && heard && !(width > 0 && width <= WIDE_METERS)) return { here: location, wide: await onWidePlace(trx, trip, driverId, now, { place: location, width, old: now.getTime() - heard.getTime() > maxAge * 1000 }, target) };
  const sentAt = heard ?? (location as (Place & { measuredAt?: string }) | undefined)?.measuredAt;
  const sent = location && fresh(sentAt) ? location : null;
  const stored = sent ? undefined : await trx.selectFrom("driver_locations").select(["lat", "lng", "measured_at", "heard_at", "good_at", "wide"]).where("driver_id", "=", driverId).executeTakeFirst();
  const here = sent ?? (stored && hasGoodPlace(stored) && fresh(placeMeasuredAt(stored)) ? stored : null);
  if (!here && (location || stored)) throw new ApiError("invalid_transition", "Your position is too old. Turn on location and try again.", { reason: "position_stale", projection: tripProjection(trip, "driver") });
  if (!here || haversineKm(here, target.place) * 1000 > (target.maxMeters ?? ARRIVE_MAX_METERS)) {
    throw new ApiError("invalid_transition", target.message, { reason: target.reason, projection: tripProjection(trip, "driver") });
  }
  return { here };
}

/** Where the tap was made; `wide` when it was taken on a wide place (contract.json#arriveWide.mark). */
export type TapPlace = { here: Place; wide?: ArrivedOnWide };

/** contract.json#arriveWide.numbers: the widest place that counts (= ARRIVE_MAX_METERS), and centre + width at most. */
const MAX_COUNT_METERS = ARRIVE_MAX_METERS;
const CENTRE_PLUS_WIDTH_MAX_METERS = ARRIVE_MAX_METERS + WIDE_METERS;

/**
 * LOC-3 (contract.json#arriveWide.wide; the boss 2026-12-24 14:20 and 14:34 UTC): Arrived in a garage or under a roof. A
 * wide place counts only when its width is known and at most 300 m, it is fresh by the zone's limit on the server's clock,
 * its centre is within the tap's limit with centre + width at most 400 m, AND the driver's last good place is within the
 * same limit and at most 10 minutes old. A good place that is far refuses, whatever its age. The refusals are today's.
 * Reads only: a wide place never moves the stored place.
 */
async function onWidePlace(trx: Trx, trip: TripRow, driverId: string, now: Date, tap: { place: Place; width: number; old: boolean }, target: { place: Place; maxMeters?: number; reason: string; message: string }): Promise<ArrivedOnWide> {
  const refuse = (message: string, reason: string) => new ApiError("invalid_transition", message, { reason, projection: tripProjection(trip, "driver") });
  if (tap.old) throw refuse("Your position is too old. Turn on location and try again.", "position_stale");
  const max = target.maxMeters ?? ARRIVE_MAX_METERS;
  const centre = haversineKm(tap.place, target.place) * 1000;
  const reaches = tap.width > 0 && tap.width <= MAX_COUNT_METERS && centre <= max && centre + tap.width <= CENTRE_PLUS_WIDTH_MAX_METERS;
  const good = reaches ? await trx.selectFrom("driver_locations").select(["lat", "lng", "good_at"]).where("driver_id", "=", driverId).executeTakeFirst() : undefined;
  if (!good?.good_at) throw refuse(target.message, target.reason);
  const goodMeters = haversineKm(good, target.place) * 1000;
  const goodAgeMs = Math.max(0, now.getTime() - good.good_at.getTime());
  if (goodMeters > max || goodAgeMs > RESENT_MAX_AGE_MS) throw refuse(target.message, target.reason);
  return { accuracy: Math.ceil(tap.width), goodPlaceMeters: Math.round(goodMeters), goodPlaceAgeSeconds: Math.floor(goodAgeMs / 1000) };
}
