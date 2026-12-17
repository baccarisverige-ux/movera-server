/**
 * Step 2E (orchestrator ruling after the owner's "hide exact addresses in the driver's trip history"): the places of an
 * ENDED trip on GET /driver/trips and the driver's receipt — the same rule as driverTripDetails.places.mask.
 * maskedAddress / driverPlace and their helpers below are a copy of P1c tripDetails.ts @8ac237d8; at integration
 * tripDetails.ts imports from here, one copy stays. Do not edit the copied part: report a case to Fable instead.
 */
type Place = { address?: string; lat?: number; lng?: number; [k: string]: unknown };

// ---- copy of P1c src/trips/ride/tripDetails.ts @8ac237d8, lines 57-142 (unchanged) ----
const COUNTRIES = new Set(["sverige", "sweden", "norge", "norway", "danmark", "denmark", "suomi", "finland", "france", "frankrike", "tunisie", "tunisia", "tunisien", "deutschland", "germany", "tyskland"]);
const REGION_SUFFIXES = [" kommun", " län", " municipality", " county", " region", " governorate", " gouvernorat", " département"];
const REGION_PREFIXES = ["gouvernorat ", "département ", "région ", "délégation "];
const POSTAL = /^[A-Z]{0,2}[-\s]?\d{3,5}(\s?\d{2,3})?$/;
const POSTAL_FIRST = /^(?:[A-Z]{1,2}[-\s]?)?\d{3}\s?\d{2}\s+|^\d{4,5}\s+/;
const BIS_TER = /^(?:bis|ter|quater)$/i;
/** A flat / door word and the token after it ("lgh 1101", "appt 3"): dropped with it. */
const FLAT_WORDS = new Set(["lgh", "lgh.", "lägenhet", "apt", "apt.", "appt", "appt.", "apartment", "porte", "bâtiment", "bat", "bât."]);
/** Month names: a day before a month or a year after one is part of a street NAME ("Avenue du 8 Mai 1945"). */
const MONTHS = new Set(["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti", "september", "oktober", "november", "december", "janvier", "février", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre", "january", "february", "march", "may", "june", "july", "august"]);

/** A road code (letters then digits): E4, A6, N7, D906, RN7. Upper-case only, so "nr12" never passes as one. */
const ROAD_CODE = /^[A-Z]{1,3}\d{1,4}$/;
/** A number label ("N° 12", "nr 5", "no. 3"): dropped with the number after it. */
const NUMBER_LABELS = new Set(["n°", "nº", "no", "no.", "nr", "nr.", "num", "num."]);
const hasDigit = (w: string) => /\d/.test(w);

/**
 * The words of one address part without any house / flat number (supervisor 1b: a token that CONTAINS a digit never
 * passes: "12", "12B", "12bis", "12:a", "12A-C", "N°12", "nr12", "3tr", "4:e"), except a road code (E4, D906) and a date
 * in a street name (a 1-2 digit day before a month, a 4-digit year after one: "Avenue du 8 Mai 1945").
 */
function withoutNumbers(part: string): string {
  const words = part.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const lower = w.toLowerCase();
    if (FLAT_WORDS.has(lower) || (NUMBER_LABELS.has(lower) && words[i + 1] !== undefined && hasDigit(words[i + 1]!))) {
      i++; // the flat / door / labelled number after it
      continue;
    }
    if (BIS_TER.test(w) && i > 0 && hasDigit(words[i - 1]!)) continue;
    if (hasDigit(w)) {
      const next = words[i + 1]?.toLowerCase();
      const prev = words[i - 1]?.toLowerCase();
      const day = /^\d{1,2}$/.test(w) && next !== undefined && MONTHS.has(next);
      const year = /^\d{4}$/.test(w) && prev !== undefined && MONTHS.has(prev);
      if (!day && !year && !ROAD_CODE.test(w)) continue;
    }
    out.push(w);
  }
  return out.join(" ");
}

/**
 * driverTripDetails.places.mask (owner 2026-12-16 Q1 "the driver's trip history hides exact addresses"): an ended trip's
 * place for the driver's history: the street WITHOUT its house number, and the town (country, region and postal code
 * dropped), e.g. "Storgatan 12, 151 72 Södertälje, Sverige" -> "Storgatan, Södertälje"; the app writes "Nära" before it.
 */
export function maskedAddress(address: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const raw of address.split(",")) {
    let part = raw.trim();
    if (!part) continue;
    const lower = part.toLowerCase();
    if (COUNTRIES.has(lower) || REGION_SUFFIXES.some((x) => lower.endsWith(x)) || REGION_PREFIXES.some((x) => lower.startsWith(x)) || POSTAL.test(part)) continue;
    part = part.replace(POSTAL_FIRST, "").trim();
    part = withoutNumbers(part).trim();
    if (!part || seen.has(part.toLowerCase())) continue;
    seen.add(part.toLowerCase());
    parts.push(part);
  }
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts[0]}, ${parts[parts.length - 1]}`;
}
/** About 100 m: 3 decimals. */
const round3 = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : undefined);

/**
 * driverTripDetails.places: THE one place where a past trip's pickup, stops and drop-off are shaped for the driver's
 * history (owner Q1; the route answers ended trips only): maskedAddress + the point rounded to 3 decimals. Only address,
 * lat and lng go out. The waybill part keeps the full address text.
 */
export function driverPlace(place: unknown): Place | null {
  if (!place || typeof place !== "object") return null;
  const p = place as Place;
  const out: Place = {};
  if (typeof p.address === "string") out.address = maskedAddress(p.address);
  const lat = round3(p.lat);
  const lng = round3(p.lng);
  if (lat !== undefined) out.lat = lat;
  if (lng !== undefined) out.lng = lng;
  return out;
}
// ---- end of the copy ----

/** Every place of a trip-shaped object (pickup, dropoff, stops, routeChange.{pickup, dropoff, stops}) via driverPlace. */
export function maskTripPlaces<T extends Record<string, unknown>>(view: T): T {
  const out: Record<string, unknown> = { ...view };
  if ("pickup" in out) out["pickup"] = driverPlace(out["pickup"]);
  if ("dropoff" in out) out["dropoff"] = driverPlace(out["dropoff"]);
  if (Array.isArray(out["stops"])) out["stops"] = (out["stops"] as unknown[]).map(driverPlace);
  const change = out["routeChange"];
  if (change && typeof change === "object") out["routeChange"] = maskTripPlaces(change as Record<string, unknown>);
  return out as T;
}
