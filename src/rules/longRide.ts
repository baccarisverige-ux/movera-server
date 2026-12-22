/**
 * Plan job 21 (owner 2026-12-16 "20 m 30%", +50 % ceiling; 2026-12-22 km too, every number his own per zone): the rule
 * of the long-ride message. PURE and NOT WIRED: nothing calls it yet, no contract, no database, no clock. Every number is
 * an input (admin settings per zone later), and `on` must be exactly true.
 *
 * Every doubt means: no message and the agreed price.
 */

/**
 * Why the ride is longer. Only "unexpected" (a closed road, an accident) ever gives the message. The caller must KNOW it:
 * "unknown" is the honest value while the server cannot tell the causes apart.
 */
export type LongRideCause = "unexpected" | "driver_detour" | "rider_change" | "unknown";

export type LongRideSettings = {
  on: boolean;
  /** Minutes longer than planned; null = this limit is not used. */
  extraMinutes: number | null;
  /** Percent longer than the planned TIME; null = not used. */
  extraPercent: number | null;
  /** Kilometres longer than planned; null = not used. */
  extraKm: number | null;
  /** The highest raise over the agreed price, in percent (0 = no raise). */
  maxRaisePercent: number;
};

export type LongRideInput = {
  plannedSeconds: number;
  plannedMeters: number;
  /** The whole ride as it looks now: already driven + what is left. */
  expectedSeconds: number;
  expectedMeters: number;
  cause: LongRideCause;
};

export type LongRideReason = "minutes" | "percent" | "km";
export type LongRideResult = { due: boolean; reasons: LongRideReason[] };

const above0 = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const limitOk = (v: unknown): v is number | null => v === null || above0(v);
const amount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Is the message due? The first limit reached is enough ("at" the limit counts). reasons names every limit reached. */
export function longRideDue(settings: LongRideSettings, ride: LongRideInput): LongRideResult {
  const none: LongRideResult = { due: false, reasons: [] };
  if (settings.on !== true || ride.cause !== "unexpected") return none;
  if (![settings.extraMinutes, settings.extraPercent, settings.extraKm].every(limitOk)) return none;
  if (![ride.plannedSeconds, ride.plannedMeters, ride.expectedSeconds, ride.expectedMeters].every(above0)) return none;
  const seconds = ride.expectedSeconds - ride.plannedSeconds;
  const meters = ride.expectedMeters - ride.plannedMeters;
  const reasons: LongRideReason[] = [];
  if (settings.extraMinutes !== null && seconds >= settings.extraMinutes * 60) reasons.push("minutes");
  if (settings.extraPercent !== null && seconds * 100 >= settings.extraPercent * ride.plannedSeconds) reasons.push("percent");
  if (settings.extraKm !== null && meters >= settings.extraKm * 1000) reasons.push("km");
  return { due: reasons.length > 0, reasons };
}

/**
 * The "up to X" of the message in minor units: the price worked out for the longer ride, never above agreed + maxRaisePercent
 * (cut down to a whole minor unit, never rounded above it). Null = nothing to offer: no raise, or a wrong number.
 */
export function longRideMaxPrice(agreedMinor: number, longerRideMinor: number, maxRaisePercent: number): number | null {
  if (!amount(agreedMinor) || agreedMinor === 0 || !amount(longerRideMinor) || !above0(maxRaisePercent)) return null;
  // Hundredths of a percent, in whole numbers, so 50 % of an odd amount is exact.
  const raise = Number((BigInt(agreedMinor) * BigInt(Math.floor(maxRaisePercent * 100 + 1e-6))) / 10_000n);
  const max = Math.min(longerRideMinor, agreedMinor + raise);
  return max > agreedMinor ? max : null;
}

/** "End the ride" is not an answer about the price: it goes the way of the rider's early end. */
export type LongRideAnswer = "accept" | "continue" | null;

/**
 * What the rider pays at the end. Accepted: the real price, never above the accepted maximum and never below the agreed
 * price. No answer, "Continue the ride" or anything else: the agreed price.
 */
export function longRideFinalPrice(agreedMinor: number, answer: LongRideAnswer, acceptedMaxMinor: number | null, realMinor: number): number {
  if (answer !== "accept" || !amount(acceptedMaxMinor) || !amount(realMinor)) return agreedMinor;
  return Math.max(agreedMinor, Math.min(acceptedMaxMinor, realMinor));
}
