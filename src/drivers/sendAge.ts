/**
 * LOC-9 (contract.json#sendAge, v0.18.267 / v0.18.269): the server's own reading of a position's age at sending and width.
 * A module of its own with no imports, so the tap, the live share and the location intake read the same rule without an
 * import loop through drivers/service.ts.
 */

/** sendAge.width: the server's ONE number for a wide position (metres). Accuracy 0 is unknown: wide too when the app sends its age (isWide). */
export const WIDE_METERS = 100;

/** sendAge.server: when the place was heard on the server's clock (received - ageAtSendMs), or null when the app sent no age. */
export const heardAtOf = (fix: { ageAtSendMs?: unknown }, now: Date): Date | null =>
  typeof fix.ageAtSendMs === "number" && Number.isInteger(fix.ageAtSendMs) && fix.ageAtSendMs >= 0 ? new Date(now.getTime() - fix.ageAtSendMs) : null;

/** sendAge.noWidth: accuracy 0 (or less) is unknown, but only from an app that sends its age; from one that does not, it counts as before. */
export const noWidth = (fix: { accuracy: number; ageAtSendMs?: unknown }): boolean => fix.accuracy <= 0 && fix.ageAtSendMs !== undefined;

/** sendAge.width / noWidth: a position too wide to be the car's place, or with no known width. */
export const isWide = (fix: { accuracy: number; ageAtSendMs?: unknown }): boolean => fix.accuracy > WIDE_METERS || noWidth(fix);

/**
 * LOC-5: how long an app WITHOUT ageAtSendMs had kept a place it marks as sent again: resentAt - measuredAt, both by the
 * phone's one clock, so a wrong clock does no harm. 0 without a usable mark.
 */
export function resendAgeMs(fix: { resentAt?: string | undefined; measuredAt: string }): number {
  const age = fix.resentAt === undefined ? 0 : Date.parse(fix.resentAt) - Date.parse(fix.measuredAt);
  return Number.isFinite(age) ? Math.max(0, age) : 0;
}

/** The parts of a driver_locations row that say whose place it is and from when (migration 0234). */
export type StoredPlace = { wide?: boolean | undefined; good_at?: Date | null | undefined; heard_at?: Date | null | undefined; measured_at: Date; received_at: Date };

/** LOC-5: the row holds a place of the car; false when only wide positions were ever heard (its lat / lng are then no place). */
export const hasGoodPlace = (row: Pick<StoredPlace, "wide" | "good_at">): boolean => row.wide !== true || (row.good_at ?? null) !== null;

/** The place's time where the phone's date counted before: the server's clock when the app sends its age, else measured_at. */
export const placeMeasuredAt = (row: Pick<StoredPlace, "good_at" | "heard_at" | "measured_at">): Date => (row.heard_at ? (row.good_at ?? row.measured_at) : row.measured_at);

/** The place's time where the received time counted before (money): when it was the car's place, never when it was sent again. */
export const placeReceivedAt = (row: Pick<StoredPlace, "good_at" | "received_at">): Date => row.good_at ?? row.received_at;
