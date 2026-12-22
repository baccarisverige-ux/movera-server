/**
 * Plan job 21 (owner 2026-12-16 "20 m 30%", +50 % ceiling; 2026-12-22 km too, every number his own per zone): the rule
 * of the long-ride message. PURE and NOT WIRED: nothing calls it yet, no contract, no database, no clock. Every number is
 * an input (admin settings per zone later), and `on` must be exactly true.
 *
 * Every doubt means: no message and the agreed price.
 */

/** Used when the zone gives no own number (Fable 2026-12-22). */
export const LONG_RIDE_DEFAULTS = { minDelayMinutes: 10, maxAsks: 1 } as const;

export type LongRideSettings = {
  on: boolean;
  /** Minutes of traffic delay; null = this limit is not used. */
  extraMinutes: number | null;
  /** Traffic delay in percent of the planned TIME; null = not used. */
  extraPercent: number | null;
  /** The percent limit counts only ABOVE this delay (short rides: 30 % of 10 minutes is 3). Missing = 10; 0 = none. */
  minDelayMinutes?: number;
  /** Kilometres longer on the map; null = not used. */
  extraKm: number | null;
  /** The highest raise over the agreed price, in percent (0 = no raise). */
  maxRaisePercent: number;
  /** How often one ride may ask. Missing = 1. */
  maxAsks?: number;
  /**
   * OPEN QUESTION for the owner: does a normal traffic jam count as "unexpected"? true = every traffic delay counts;
   * false = only with a known incident. null or missing = not decided: NO message (why "traffic_jam_not_decided").
   */
  trafficJamCounts: boolean | null;
};

/** "End the ride" is not an answer about the price: it goes the way of the rider's early end. null = no answer. */
export type LongRideAnswer = "accept" | "continue" | null;

export type LongRideInput = {
  /** A ride booked ahead: never in version 1 (its planned time was asked with the traffic of the booking moment). */
  bookedAhead: boolean;
  plannedSeconds: number;
  /** trafficDelaySeconds() of a fresh live answer; null = not known. */
  trafficDelaySeconds: number | null;
  /** Where the map answer comes from: only "live" (live traffic) can prove anything. */
  mapSource: "live" | "estimate";
  /** The map's way for the rest minus the planned rest, in metres; null = no answer. */
  mapExtraMeters: number | null;
  /** The map was asked while the car was still ON the planned route. */
  mapAskedOnRoute: boolean;
  /** Any off-route event since boarding, also one that ended. */
  offRouteSinceBoarding: boolean;
  riderChangedRoute: boolean;
  /** An accident or a closed road known from a source other than the driver's word. */
  knownIncident: boolean;
  /** The answers to the asks already made on this ride, oldest first. */
  asks: readonly LongRideAnswer[];
};

export type LongRideCause = "unexpected" | "driver_detour" | "rider_change" | "unknown";
export type LongRideReason = "minutes" | "percent" | "km";
export type LongRideWhyNot = "off" | "bad_settings" | "traffic_jam_not_decided" | "booked_ahead" | "bad_plan" | Exclude<LongRideCause, "unexpected"> | "asked_enough" | "not_accepted" | "under_limits";
/** why: what stopped the message, for a log; null when it is due. */
export type LongRideResult = { due: boolean; reasons: LongRideReason[]; why: LongRideWhyNot | null };

const above0 = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const from0 = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const limitOk = (v: unknown): v is number | null => v === null || above0(v);
const amount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * The delay the traffic AHEAD gives: the live time for the rest of the way minus the planned time for that same rest
 * (planned time x metres left / planned metres). Time already lost is not in it, so a slow driver on a free road adds
 * nothing. Never below 0; null when a number is missing.
 */
export function trafficDelaySeconds(x: { plannedSeconds: number; plannedMeters: number; metersLeft: number; liveSecondsLeft: number }): number | null {
  if (![x.plannedSeconds, x.plannedMeters, x.metersLeft, x.liveSecondsLeft].every(above0)) return null;
  return Math.max(0, x.liveSecondsLeft - (x.plannedSeconds * x.metersLeft) / x.plannedMeters);
}

/** "unexpected" only when a live map answers, the car was never off the route and the rider changed nothing. */
export function longRideCause(ride: Pick<LongRideInput, "mapSource" | "offRouteSinceBoarding" | "riderChangedRoute">): LongRideCause {
  if (ride.offRouteSinceBoarding !== false) return "driver_detour"; // for the whole ride, also with a jam at the same time
  if (ride.riderChangedRoute !== false) return "rider_change";
  return ride.mapSource === "live" ? "unexpected" : "unknown";
}

/** Is the message due? The first limit reached is enough ("at" a limit counts). reasons names every limit reached. */
export function longRideDue(settings: LongRideSettings, ride: LongRideInput): LongRideResult {
  const no = (why: LongRideWhyNot): LongRideResult => ({ due: false, reasons: [], why });
  if (settings.on !== true) return no("off");
  const minDelay = settings.minDelayMinutes === undefined ? LONG_RIDE_DEFAULTS.minDelayMinutes : settings.minDelayMinutes;
  const maxAsks = settings.maxAsks === undefined ? LONG_RIDE_DEFAULTS.maxAsks : settings.maxAsks;
  if (![settings.extraMinutes, settings.extraPercent, settings.extraKm].every(limitOk) || !from0(minDelay) || !amount(maxAsks)) return no("bad_settings");
  if (typeof settings.trafficJamCounts !== "boolean") return no("traffic_jam_not_decided");
  if (ride.bookedAhead !== false) return no("booked_ahead");
  if (!above0(ride.plannedSeconds)) return no("bad_plan");
  const cause = longRideCause(ride);
  if (cause !== "unexpected") return no(cause);
  if (ride.asks.length >= maxAsks) return no("asked_enough");
  if (ride.asks.some((answer) => answer !== "accept")) return no("not_accepted");
  const reasons: LongRideReason[] = [];
  if (settings.trafficJamCounts || ride.knownIncident === true) {
    const delay = ride.trafficDelaySeconds;
    if (above0(delay)) {
      if (settings.extraMinutes !== null && delay >= settings.extraMinutes * 60) reasons.push("minutes");
      if (settings.extraPercent !== null && delay > minDelay * 60 && delay * 100 >= settings.extraPercent * ride.plannedSeconds) reasons.push("percent");
    }
    if (settings.extraKm !== null && ride.mapAskedOnRoute === true && above0(ride.mapExtraMeters) && ride.mapExtraMeters >= settings.extraKm * 1000) reasons.push("km");
  }
  return reasons.length > 0 ? { due: true, reasons, why: null } : no("under_limits");
}

/**
 * The "up to X" of the message in minor units: the price worked out for the longer ride, never above agreed + maxRaisePercent
 * (cut down to a whole minor unit, never rounded above it). A second ask passes the maximum already accepted: the new
 * one must be higher. Null = nothing to offer: no raise, or a wrong number.
 */
export function longRideMaxPrice(agreedMinor: number, longerRideMinor: number, maxRaisePercent: number, acceptedMaxMinor: number | null = null): number | null {
  if (acceptedMaxMinor !== null && !amount(acceptedMaxMinor)) return null;
  if (!amount(agreedMinor) || agreedMinor === 0 || !amount(longerRideMinor) || !above0(maxRaisePercent)) return null;
  // Hundredths of a percent, in whole numbers, so 50 % of an odd amount is exact.
  const raise = Number((BigInt(agreedMinor) * BigInt(Math.floor(maxRaisePercent * 100 + 1e-6))) / 10_000n);
  const max = Math.min(longerRideMinor, agreedMinor + raise);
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
