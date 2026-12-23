/**
 * Plan job 21, the long-ride message. Owner 2026-12-22: "It's count by time. Or by kilometer. [...] by traffic jam, by
 * accident, by whatever happened, by the driver get problem with his car. We don't care. We have a time. And distance."
 * The whole ride as it looks now (so far on board + what is left) against the booked time and km, whatever the reason.
 * PURE: no database, no clock (trips/longRide.ts calls it). Every number is an input (the zone's settings), and `on` must
 * be exactly true.
 */

/** The owner's start values (2026-12-22): MORE than 35 minutes or MORE than 10 km. The percent limit is off. */
export const LONG_RIDE_DEFAULTS = { extraMinutes: 35, extraPercent: null, minDelayMinutes: 10, extraKm: 10, maxRaisePercent: 50, maxAsks: 1 } as const;

/** A missing number = the default above; null = that limit is not used. */
export type LongRideSettings = {
  on: boolean;
  /** Due when the ride is MORE than this many minutes longer. */
  extraMinutes?: number | null;
  /** Due when it is MORE than this percent of the planned time longer, and only above minDelayMinutes. */
  extraPercent?: number | null;
  /** For the percent limit only (30 % of a 10-minute ride is 3 minutes). 0 = none. */
  minDelayMinutes?: number;
  /** Due when it is MORE than this many km longer. */
  extraKm?: number | null;
  /** How often one ride may ask. */
  maxAsks?: number;
  /** The highest raise over the agreed price, in percent (longRideMaxPrice). */
  maxRaisePercent?: number;
};

/** "End the ride" is not an answer about the price: it goes the way of the rider's early end. null = no answer. */
export type LongRideAnswer = "accept" | "continue" | null;

export type LongRideInput = {
  /** A ride booked ahead: never in version 1 (its planned time was asked with the traffic of the booking moment). */
  bookedAhead: boolean;
  /** The plan the rider has now: after a new stop or destination, the UPDATED plan (it has its own price). */
  plannedSeconds: number;
  plannedMeters: number;
  /** So far, measured over the same way as the plan. */
  secondsOnBoard: number;
  metersOnBoard: number;
  /** What is left to the drop-off. */
  secondsLeft: number;
  metersLeft: number;
  /** Waiting the rider caused (at stops): it has its own price, so it is taken out of the time. */
  riderWaitSeconds: number;
  /** Only told, for the ride log and the admin: it blocks nothing and triggers nothing. */
  driverLeftRoute: boolean;
  /** The answers to the asks already made on this ride, oldest first. */
  asks: readonly LongRideAnswer[];
};

export type LongRideReason = "minutes" | "percent" | "km";
export type LongRideWhyNot = "off" | "bad_settings" | "booked_ahead" | "asked_enough" | "not_accepted" | "not_known" | "under_limits";
/** reasons: every limit passed. why: what stopped the message (for a log), null when it is due. */
export type LongRideResult = { due: boolean; reasons: LongRideReason[]; why: LongRideWhyNot | null; driverLeftRoute: boolean };

const from0 = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const above0 = (v: unknown): v is number => from0(v) && v > 0;
const amount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Is the message due? The first limit passed is enough; exactly at a limit is not. */
export function longRideDue(settings: LongRideSettings, ride: LongRideInput): LongRideResult {
  const driverLeftRoute = ride.driverLeftRoute === true;
  const no = (why: LongRideWhyNot): LongRideResult => ({ due: false, reasons: [], why, driverLeftRoute });
  if (settings.on !== true) return no("off");
  const { extraMinutes = LONG_RIDE_DEFAULTS.extraMinutes, extraPercent = LONG_RIDE_DEFAULTS.extraPercent, extraKm = LONG_RIDE_DEFAULTS.extraKm, minDelayMinutes = LONG_RIDE_DEFAULTS.minDelayMinutes, maxAsks = LONG_RIDE_DEFAULTS.maxAsks } = settings;
  if (![extraMinutes, extraPercent, extraKm].every((v) => v === null || above0(v)) || !from0(minDelayMinutes) || !amount(maxAsks)) return no("bad_settings");
  if (ride.bookedAhead !== false) return no("booked_ahead");
  if (ride.asks.length >= maxAsks) return no("asked_enough");
  if (ride.asks.some((answer) => answer !== "accept")) return no("not_accepted");
  const timeKnown = above0(ride.plannedSeconds) && from0(ride.secondsOnBoard) && from0(ride.secondsLeft) && from0(ride.riderWaitSeconds);
  const wayKnown = above0(ride.plannedMeters) && from0(ride.metersOnBoard) && from0(ride.metersLeft);
  if (!timeKnown && !wayKnown) return no("not_known");
  const reasons: LongRideReason[] = [];
  if (timeKnown) {
    const more = Math.max(0, ride.secondsOnBoard - ride.riderWaitSeconds) + ride.secondsLeft - ride.plannedSeconds;
    if (extraMinutes !== null && more > extraMinutes * 60) reasons.push("minutes");
    if (extraPercent !== null && more > minDelayMinutes * 60 && more * 100 > extraPercent * ride.plannedSeconds) reasons.push("percent");
  }
  if (wayKnown && extraKm !== null && ride.metersOnBoard + ride.metersLeft - ride.plannedMeters > extraKm * 1000) reasons.push("km");
  return reasons.length > 0 ? { due: true, reasons, why: null, driverLeftRoute } : no("under_limits");
}

/** The agreed price + maxRaisePercent, cut down to a whole minor unit (hundredths of a percent in whole numbers: 50 % of an odd amount is exact). */
export const highestPrice = (agreedMinor: number, maxRaisePercent: number): number =>
  agreedMinor + Number((BigInt(agreedMinor) * BigInt(Math.floor(maxRaisePercent * 100 + 1e-6))) / 10_000n);

/**
 * The "up to X" of the message in minor units: the price worked out for the longer ride, never above agreed + maxRaisePercent
 * (cut down to a whole minor unit, never rounded above it). A second ask passes the maximum already accepted: the new
 * one must be higher. Null = nothing to offer: no raise, or a wrong number.
 */
export function longRideMaxPrice(agreedMinor: number, longerRideMinor: number, maxRaisePercent: number, acceptedMaxMinor: number | null = null): number | null {
  if (acceptedMaxMinor !== null && !amount(acceptedMaxMinor)) return null;
  if (!amount(agreedMinor) || agreedMinor === 0 || !amount(longerRideMinor) || !above0(maxRaisePercent)) return null;
  const max = Math.min(longerRideMinor, highestPrice(agreedMinor, maxRaisePercent));
  return max > Math.max(agreedMinor, acceptedMaxMinor ?? 0) ? max : null;
}

/**
 * What the rider pays at the end. Accepted: the real price, never above the accepted maximum and never below the agreed
 * price. No answer, "Continue the ride" or anything else: the agreed price.
 */
export function longRideFinalPrice(agreedMinor: number, answer: LongRideAnswer, acceptedMaxMinor: number | null, realMinor: number): number {
  if (answer !== "accept" || !amount(acceptedMaxMinor) || !amount(realMinor)) return agreedMinor;
  return Math.max(agreedMinor, Math.min(acceptedMaxMinor, realMinor));
}
