import { contract } from "../contract/contract.js";

/**
 * The search limit (owner 2026-12-22: "We need to make a limit for the search so it close automatically"; it replaces N2
 * of 2026-11-05, "search keeps going until the rider cancels"): a ride "now" with no driver ends by itself this many
 * minutes after its search started. DispatchDocument.searchStopAfterMin, per zone, a whole number from 5 to 120,
 * default 15. Kept here as a small local type until the contract copy carries the field.
 */
export const SEARCH_STOP_KEY = "searchStopAfterMin";
export const SEARCH_STOP = { min: 5, max: 120, default: 15 } as const;

const valid = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= SEARCH_STOP.min && v <= SEARCH_STOP.max;

/** The zone's limit in minutes; missing or not valid = the default. */
export function searchStopAfterMinOf(doc: unknown): number {
  const v = (doc as Record<string, unknown> | null | undefined)?.[SEARCH_STOP_KEY];
  return valid(v) ? v : SEARCH_STOP.default;
}

/** The check on PUT / publish of a dispatch document; null = fine (a missing field is fine: the default counts). */
export function searchStopProblem(document: unknown): string | null {
  if (typeof document !== "object" || document === null || !(SEARCH_STOP_KEY in document)) return null;
  return valid((document as Record<string, unknown>)[SEARCH_STOP_KEY]) ? null : `${SEARCH_STOP_KEY} must be a whole number from ${SEARCH_STOP.min} to ${SEARCH_STOP.max}`;
}

const PUSH = (contract as unknown as { riderTripPush: { texts: { no_driver_found: { title: { en: string }; body: { en: string } } } } }).riderTripPush.texts.no_driver_found;
/** searchStep.message of a ride "now" that ended with no driver: the words of its push (the contract's other text says "booked ride"). */
export const LIVE_NO_DRIVER_FOUND_TEXT = `${PUSH.title.en}. ${PUSH.body.en}`;
