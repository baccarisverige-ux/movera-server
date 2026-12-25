import { sql, type RawBuilder } from "kysely";
import { hasGoodPlace, placeMeasuredAt } from "./sendAge.js";

/**
 * v0.18.218 (contract.json#staleFix; owner "A: stay visible", default 20 min): does a stored driver position count where
 * the PLACE matters (riders' nearby cars, dispatch candidates, the pickup time, admin offers and pickers)?
 *
 * The bug: a driver app in the background on a phone that stands still gets no new position from the phone and sends its
 * last one again with its real measured time. received_at stays fresh (so the driver is never set offline) while
 * measured_at grows past 300 s, and every place-based read dropped him: online, and no offers.
 *
 * The rule (one place, read by every site): a position counts when
 *   (a) it was measured in the last POSITION_FRESH_SECONDS (300; the rule of before, unchanged), OR
 *   (b) it was sent with resentAt, the car stands still (moving is not true), the server received it in the last
 *       RECEIVED_WITHIN_SECONDS (120) and it was measured in the last CountryRules.staleFixMaxMinutes (default 20; the owner set 20, range 5-60).
 * (b) is worked out when the fix is stored (driver_locations.stale_until = measured_at + the country's minutes, NULL when
 * it does not apply), so a read needs no country lookup. A driver app that sends no resentAt never has stale_until:
 * exactly the behaviour of before. A driver who was moving when the phone went quiet keeps the 300 s rule.
 */

/** A position measured in this window always counts (= DISPATCH_FIX_MAX_AGE_SECONDS, drivers/service.ts). */
export const POSITION_FRESH_SECONDS = 300;
/** A re-sent position only counts while the phone keeps sending (= STALE_AFTER_SECONDS, drivers/service.ts). */
export const RECEIVED_WITHIN_SECONDS = 120;
/** CountryRules.staleFixMaxMinutes: default and range (contract.json#staleFix.defaultMinutes / rangeMinutes). */
export const STALE_FIX_DEFAULT_MINUTES = 20;
export const STALE_FIX_RANGE: readonly [number, number] = [5, 60];
/** A resentAt further from the server's clock than this is not used (contract.json#staleFix.server). */
export const RESENT_AHEAD_MS = 60 * 1000;
export const RESENT_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * v0.18.220 (contract.json#silentWhileOnline): the driver is not silent. silent_after is written with every stored
 * position (received_at + the zone's silentExcludeSeconds, default 35), so this is decided at the read and a new position
 * brings him back at once. A row from before the column (NULL) keeps the RECEIVED_WITHIN_SECONDS rule of before.
 */
export function notSilent(now: Date): RawBuilder<boolean> {
  const receivedAfter = new Date(now.getTime() - RECEIVED_WITHIN_SECONDS * 1000);
  return sql<boolean>`(CASE WHEN driver_locations.silent_after IS NULL THEN driver_locations.received_at > ${receivedAfter} ELSE driver_locations.silent_after > ${now} END)`;
}
/** The same for one row already read. */
export function notSilentRow(fix: { received_at: Date; silent_after?: Date | null }, now: Date): boolean {
  if (fix.silent_after === null || fix.silent_after === undefined) return now.getTime() - fix.received_at.getTime() < RECEIVED_WITHIN_SECONDS * 1000;
  return fix.silent_after.getTime() > now.getTime();
}

/** The SQL condition on `driver_locations` (the table must be in the query under that name). */
export function positionCounts(now: Date): RawBuilder<boolean> {
  // v0.18.220 (contract.json#silentWhileOnline.exclude): and the driver is not silent, at every place this rule is read.
  return sql<boolean>`(${notSilent(now)} AND ${placeCounts(now)})`;
}

/** The part of positionCounts about the PLACE alone, for a reader with its own rule of how long ago the driver was heard. */
export function placeCounts(now: Date): RawBuilder<boolean> {
  const measuredAfter = new Date(now.getTime() - POSITION_FRESH_SECONDS * 1000);
  const receivedAfter = new Date(now.getTime() - RECEIVED_WITHIN_SECONDS * 1000);
  // LOC-5 / LOC-9 (sendAge.ts): and it is a place of the car (never one from wide positions only), whose age is read on the
  // server's clock when the app sends its age (good_at), else by the phone's date as before.
  return sql<boolean>`((driver_locations.good_at IS NOT NULL OR NOT driver_locations.wide) AND ((CASE WHEN driver_locations.heard_at IS NULL THEN driver_locations.measured_at ELSE coalesce(driver_locations.good_at, driver_locations.measured_at) END) > ${measuredAfter} OR (driver_locations.stale_until > ${now} AND driver_locations.received_at > ${receivedAfter})))`;
}

/** v0.18.219 (contract.json#oldPositionOffers.oldPosition): a position that counts only by rule (b): measured more than 300 s ago. */
export const isOldPosition = (measuredAt: Date, now: Date): boolean => now.getTime() - measuredAt.getTime() >= POSITION_FRESH_SECONDS * 1000;

type PlaceRow = { measured_at: Date; received_at: Date; stale_until?: Date | null; wide?: boolean; good_at?: Date | null; heard_at?: Date | null };

/** The same rule for one row already read. */
export function positionCountsRow(fix: PlaceRow & { silent_after?: Date | null }, now: Date): boolean {
  return notSilentRow(fix, now) && placeCountsRow(fix, now);
}

/** placeCounts for one row already read. */
export function placeCountsRow(fix: PlaceRow, now: Date): boolean {
  if (!hasGoodPlace(fix)) return false;
  if (now.getTime() - placeMeasuredAt(fix).getTime() < POSITION_FRESH_SECONDS * 1000) return true;
  return fix.stale_until !== null && fix.stale_until !== undefined && fix.stale_until.getTime() > now.getTime() && now.getTime() - fix.received_at.getTime() < RECEIVED_WITHIN_SECONDS * 1000;
}

const inRange = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= STALE_FIX_RANGE[0] && v <= STALE_FIX_RANGE[1];

/** The minutes of a stored value (CountryRules.staleFixMaxMinutes), read defensively: missing or wrong = the default. */
export function staleFixMinutesOf(value: unknown): number {
  const v = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return inRange(v) ? v : STALE_FIX_DEFAULT_MINUTES;
}

/** PUT / publish of country_rules: why its staleFixMaxMinutes is not valid (null = valid or absent). */
export function staleFixProblem(document: unknown): string | null {
  if (typeof document !== "object" || document === null || !("staleFixMaxMinutes" in document)) return null;
  return inRange((document as { staleFixMaxMinutes: unknown }).staleFixMaxMinutes) ? null : `staleFixMaxMinutes must be a whole number from ${STALE_FIX_RANGE[0]} to ${STALE_FIX_RANGE[1]}`;
}

/**
 * The usable resentAt of a fix, or null: a timestamp not before measuredAt, not more than RESENT_AHEAD_MS after the
 * server's clock and not more than RESENT_MAX_AGE_MS before it. Anything else is handled as a fix without resentAt.
 */
export function resentOf(fix: { resentAt?: string | undefined }, measuredAt: Date, now: Date): Date | null {
  if (fix.resentAt === undefined) return null;
  const at = new Date(fix.resentAt);
  const t = at.getTime();
  if (Number.isNaN(t) || t < measuredAt.getTime() || t - now.getTime() > RESENT_AHEAD_MS || now.getTime() - t > RESENT_MAX_AGE_MS) return null;
  return at;
}

/** Until when a fix counts by rule (b), or null when (b) does not apply (no usable resentAt, or the car is moving). */
export function staleUntilOf(fix: { moving?: boolean | undefined }, measuredAt: Date, resentAt: Date | null, minutes: number): Date | null {
  if (resentAt === null || fix.moving === true) return null;
  return new Date(measuredAt.getTime() + minutes * 60_000);
}
