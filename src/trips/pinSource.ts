import type { BookingRules } from "./ride.js";

/**
 * Contract v0.18.175 (contract.json#pinPerZone.bookingRule / pinSource; owner 2026-11-28): a trip needs a PIN when the
 * zone's pickupPin.required is on OR the rider asked for a PIN on all his rides (riders.pin_always). Tries and lock stay
 * the zone's (defaults 5 / 5 min when the zone is off). The reason is kept as booking_rules.pin.source.
 */
export type PinSource = "zone" | "rider" | "both";
export type KeptPin = BookingRules["pin"] & { source?: PinSource };

export function withRiderPin<T extends { pin: BookingRules["pin"] }>(rules: T, riderPin: boolean): T {
  const zone = rules.pin.required;
  if (!zone && !riderPin) return rules;
  const source: PinSource = zone && riderPin ? "both" : zone ? "zone" : "rider";
  return { ...rules, pin: { ...rules.pin, required: true, source } };
}

/** TripProjection.pinSource of a trip that needs a PIN: kept at booking; a trip booked before v0.18.175 reads "zone". */
export function pinSourceOf(bookingRules: unknown): PinSource {
  const kept = (bookingRules as { pin?: { source?: unknown } } | null)?.pin?.source;
  return kept === "rider" || kept === "both" || kept === "zone" ? kept : "zone";
}
