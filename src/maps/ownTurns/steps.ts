/**
 * contract.json#ownTurns.steps: the ONE function every step of our own route server passes through before it goes to
 * the driver (design point 11). Only what the driver app reads goes out (name, distance, geometry, maneuver, driving
 * side, the lanes of an intersection); never the route server's seconds or weights (point 5).
 *
 * Point 12 (the owner: names are French, English or Swedish only): every text a driver could read that holds a letter
 * outside the Latin script, or an Arabic-Indic digit, is emptied whole; the step, its turn and its length stay. Latin letters with accents,
 * digits, spaces and punctuation are kept.
 */
type Json = Record<string, unknown>;

const LETTER = /\p{L}/u;
const LATIN = /\p{Script=Latin}/u;
/** Arabic-Indic and Extended Arabic-Indic digits (the boss, 26 Dec 20:11 UTC: emptied like Arabic letters). */
const ARABIC_DIGIT = /[\u0660-\u0669\u06F0-\u06F9]/u;

/** True when every letter of the text is a Latin letter and it holds no Arabic-Indic digit. */
export function latinOnly(text: string): boolean {
  for (const ch of text) if ((LETTER.test(ch) && !LATIN.test(ch)) || ARABIC_DIGIT.test(ch)) return false;
  return true;
}

const readable = (value: unknown): unknown => (typeof value === "string" && !latinOnly(value) ? "" : value);

/** The texts of a step a driver could read; passed on only when the route server sent them. */
const TEXTS = ["name", "ref", "destinations", "exits"] as const;
const MANEUVER = ["type", "modifier", "exit", "location", "bearing_before", "bearing_after"] as const;

export function stepForDriver(step: Json): Json {
  const out: Json = {};
  for (const key of TEXTS) if (key in step) out[key] = readable(step[key]);
  if (typeof step["distance"] === "number") out["distance"] = step["distance"];
  if (step["geometry"] !== undefined) out["geometry"] = step["geometry"];
  if (typeof step["driving_side"] === "string") out["driving_side"] = step["driving_side"];
  const maneuver = (step["maneuver"] ?? {}) as Json;
  const m: Json = {};
  for (const key of MANEUVER) if (maneuver[key] !== undefined) m[key] = maneuver[key];
  out["maneuver"] = m;
  if (Array.isArray(step["intersections"])) {
    out["intersections"] = (step["intersections"] as Json[]).map((x) => {
      const kept: Json = {};
      if (Array.isArray(x["classes"])) kept["classes"] = x["classes"];
      if (Array.isArray(x["lanes"])) kept["lanes"] = x["lanes"];
      return kept;
    });
  }
  return out;
}
