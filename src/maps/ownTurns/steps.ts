/**
 * contract.json#ownTurns.steps: the ONE function every step of our own route server passes through before it goes to
 * the driver (design point 11). Only what the driver app reads goes out (name, distance, geometry, maneuver, driving
 * side, the lanes of an intersection); never the route server's seconds or weights (point 5).
 *
 * Point 12 (the owner: names are French, English or Swedish only): every text a driver could read that holds a letter
 * outside the Latin script, or an Arabic-Indic digit, is emptied whole; the step, its turn and its length stay. Latin letters with accents,
 * digits, spaces and punctuation are kept.
 *
 * contract.json#ownTurns.wrongSteps (row T5): stepsForDriver checks a leg's steps before they go out. A step the answer
 * cannot back is SILENCED: its arrow and words go, its piece of line and its metres join the step before, so the line
 * stays whole. A choice the answer passes without a word is REPAIRED: the step is cut there and the second part says
 * the turn with the step's own street name (words the app already has).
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

type Point = [number, number];
type Crossing = { location?: unknown; bearings?: unknown; entry?: unknown; in?: unknown; out?: unknown };

const ROUND = new Set(["roundabout", "rotary"]);
const ROUND_EXIT = new Set(["exit roundabout", "exit rotary"]);
/** A turn said on one side, while both its bearings and the line itself go the other way by more than this. */
export const WRONG_SIDE_DEGREES = 20;
/** How far along the line, before and after the step, its own turn is measured. */
export const LINE_TURN_METRES = 30;
/** A turn at a crossing inside a step is a choice when it turns at least this much... */
export const UNSAID_TURN_DEGREES = 45;
/** ...and another road the car may take goes on straighter by at least this much. */
export const UNSAID_STRAIGHTER_DEGREES = 20;

const typeOf = (step: Json): string => String(((step["maneuver"] ?? {}) as Json)["type"] ?? "");
const maneuverOf = (step: Json): Json => (step["maneuver"] ?? {}) as Json;
const coordinatesOf = (step: Json): Point[] => {
  const raw = (step["geometry"] as { coordinates?: unknown } | undefined)?.coordinates;
  return Array.isArray(raw) ? (raw.filter((p) => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number") as Point[]) : [];
};
const crossingsOf = (step: Json): Crossing[] => (Array.isArray(step["intersections"]) ? (step["intersections"] as Crossing[]) : []);
/** -180..180, plus = to the right. */
const turnOf = (from: number, to: number): number => ((((to - from) % 360) + 540) % 360) - 180;
const metres = (a: Point, b: Point): number => {
  const k = Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180);
  return Math.hypot((a[0] - b[0]) * k, a[1] - b[1]) * 111_195;
};
const heading = (a: Point, b: Point): number => {
  const k = Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180);
  return ((Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180) / Math.PI + 360) % 360;
};
const length = (pts: Point[]): number => pts.slice(1).reduce((sum, p, i) => sum + metres(pts[i]!, p), 0);
const sideOf = (modifier: unknown): -1 | 1 | 0 => (typeof modifier !== "string" ? 0 : modifier.includes("left") ? -1 : modifier.includes("right") ? 1 : 0);

/** The roads at a crossing the car may take, other than those listed. */
function waysOut(c: Crossing, but: number[]): number {
  const entry = Array.isArray(c.entry) ? (c.entry as unknown[]) : [];
  return entry.filter((open, k) => open === true && !but.includes(k)).length;
}

/**
 * Does the answer back the exit number said at the roundabout steps[i]? The points of the circle are its crossings: the
 * first is where the car comes in, then every point it passes; the point of the exit is the first crossing of the
 * exit step (or the last of the roundabout step when no exit step follows). Number = the roads out passed + 1. A road
 * at the very point of entry may be counted or not (the route server was right there in every place looked at); at the
 * point of the exit only the circle going on and the road taken may leave, else which comes first cannot be told.
 */
function exitConfirmed(steps: Json[], i: number): boolean {
  const said = maneuverOf(steps[i]!)["exit"];
  if (typeof said !== "number") return false;
  const own = crossingsOf(steps[i]!);
  if (own.length === 0) return false;
  const next = steps[i + 1];
  const hasExitStep = next !== undefined && ROUND_EXIT.has(typeOf(next));
  const exitNode = hasExitStep ? crossingsOf(next)[0] : own.length > 1 ? own.at(-1) : undefined;
  if (exitNode === undefined || typeof exitNode.in !== "number") return false;
  const passed = hasExitStep ? own.slice(1) : own.slice(1, -1);
  let number = 1;
  for (const c of passed) {
    if (typeof c.in !== "number" || typeof c.out !== "number") return false;
    number += waysOut(c, [c.in, c.out]);
  }
  const first = own[0]!;
  const atEntry = typeof first.out === "number" ? waysOut(first, [typeof first.in === "number" ? first.in : -1, first.out]) : 0;
  if (waysOut(exitNode, [exitNode.in]) > 2) return false;
  return said >= number && said <= number + atEntry;
}

/** The line's own turn at `at`, measured LINE_TURN_METRES before and after along the leg; null when too short. */
function lineTurnAt(line: Point[], at: Point): number | null {
  if (line.length < 3) return null;
  let c = 0;
  for (let k = 1; k < line.length; k++) if (metres(line[k]!, at) < metres(line[c]!, at)) c = k;
  let a = c, b = c;
  while (a > 0 && metres(line[a]!, at) < LINE_TURN_METRES) a--;
  while (b < line.length - 1 && metres(line[b]!, at) < LINE_TURN_METRES) b++;
  if (a === c || b === c) return null;
  return turnOf(heading(line[a]!, at), heading(at, line[b]!));
}

/** A side said that both the bearings and the line contradict (never a joining: its side tells where roads join). */
function saidOnWrongSide(step: Json, line: Point[]): boolean {
  const m = maneuverOf(step);
  const type = typeOf(step);
  if (type === "merge" || type === "depart" || type === "arrive" || ROUND.has(type) || ROUND_EXIT.has(type) || type === "roundabout turn") return false;
  const side = sideOf(m["modifier"]);
  if (side === 0 || typeof m["bearing_before"] !== "number" || typeof m["bearing_after"] !== "number" || !Array.isArray(m["location"])) return false;
  const byBearings = turnOf(m["bearing_before"], m["bearing_after"]);
  const byLine = lineTurnAt(line, m["location"] as Point);
  if (byLine === null || Math.abs(byBearings) >= 170 || Math.abs(byLine) >= 170) return false;
  return -side * byBearings > WRONG_SIDE_DEGREES && -side * byLine > WRONG_SIDE_DEGREES;
}

const modifierFor = (turn: number): string => `${Math.abs(turn) >= 135 ? "sharp " : ""}${turn < 0 ? "left" : "right"}`;

/** Cut a step at every crossing where it turns while another road the car may take goes on straighter. */
function withUnsaidChoices(step: Json): Json[] {
  const type = typeOf(step);
  if (ROUND.has(type) || type === "roundabout turn" || type === "arrive") return [step];
  const crossings = crossingsOf(step);
  for (let k = 1; k < crossings.length; k++) {
    const c = crossings[k]!;
    const bearings = Array.isArray(c.bearings) ? (c.bearings as unknown[]) : [];
    if (typeof c.in !== "number" || typeof c.out !== "number" || !Array.isArray(c.location)) continue;
    const comeIn = bearings[c.in], goOut = bearings[c.out];
    if (typeof comeIn !== "number" || typeof goOut !== "number") continue;
    const ahead = (comeIn + 180) % 360;
    const turn = turnOf(ahead, goOut);
    if (Math.abs(turn) < UNSAID_TURN_DEGREES) continue;
    const entry = Array.isArray(c.entry) ? (c.entry as unknown[]) : [];
    const straighter = bearings.some((b, j) => j !== c.in && j !== c.out && entry[j] === true && typeof b === "number" && Math.abs(turnOf(ahead, b)) <= Math.abs(turn) - UNSAID_STRAIGHTER_DEGREES);
    if (!straighter) continue;
    const pts = coordinatesOf(step);
    const at = c.location as Point;
    let cut = -1;
    for (let j = 1; j < pts.length - 1; j++) if (cut === -1 || metres(pts[j]!, at) < metres(pts[cut]!, at)) cut = j;
    if (cut === -1 || metres(pts[cut]!, at) > 5) continue;
    const before = pts.slice(0, cut + 1), after = pts.slice(cut);
    const whole = length(pts);
    const distance = typeof step["distance"] === "number" ? step["distance"] : whole;
    const share = whole > 0 ? length(before) / whole : 0.5;
    const first: Json = { ...step, distance: distance * share, geometry: { type: "LineString", coordinates: before }, intersections: crossings.slice(0, k) };
    const second: Json = {
      ...step,
      distance: distance * (1 - share),
      geometry: { type: "LineString", coordinates: after },
      maneuver: { type: "turn", modifier: modifierFor(turn), location: at, bearing_before: Math.round(ahead), bearing_after: goOut },
      intersections: crossings.slice(k),
    };
    return [first, ...withUnsaidChoices(second)];
  }
  return [step];
}

/** The steps of one leg as they go to the driver: unsaid choices said, wrong steps silenced, each through stepForDriver. */
export function stepsForDriver(raw: Json[]): Json[] {
  const steps = raw.flatMap(withUnsaidChoices);
  const line: Point[] = steps.flatMap((s, i) => coordinatesOf(s).slice(i === 0 ? 0 : 1));
  const silent = steps.map(() => false);
  steps.forEach((step, i) => {
    if (ROUND.has(typeOf(step)) && !exitConfirmed(steps, i)) {
      silent[i] = true;
      if (steps[i + 1] !== undefined && ROUND_EXIT.has(typeOf(steps[i + 1]!))) silent[i + 1] = true;
    } else if (saidOnWrongSide(step, line)) silent[i] = true;
  });
  const out: Json[] = [];
  steps.forEach((step, i) => {
    const previous = out.at(-1);
    if (!silent[i] || previous === undefined) {
      out.push(stepForDriver(step));
      return;
    }
    // Silenced: the piece of line and the metres join the step before; its arrow, words and lanes go.
    const joined = [...coordinatesOf(previous), ...coordinatesOf(step).slice(1)];
    previous["geometry"] = { type: "LineString", coordinates: joined };
    previous["distance"] = (typeof previous["distance"] === "number" ? previous["distance"] : 0) + (typeof step["distance"] === "number" ? step["distance"] : 0);
  });
  return out;
}
