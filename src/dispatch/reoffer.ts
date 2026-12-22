import { contract } from "../contract/contract.js";
import type { Candidate, DispatchDoc, Mode, Reoffer } from "./engine.js";

/**
 * "The offer comes back" (job 34 A1, owner 2026-12-22; DispatchDocument.reoffer, contract.json#dispatchReoffer, v0.18.241). Pure: the offers of
 * this search in, who may come back and how out.
 *
 * A no = an offer of this ride he declined or let run out; one that was taken back is not a no. In this order:
 *  (a) "Ask one driver at most" (reaskLimit) reached: never again in this search (rounds.ts `spent`; wins always);
 *  (b) he let an Exclusive go and afterExclusive is false, or a Radar offer and afterRadar is false: never again;
 *  (c) waitSeconds since his last no are not over: not in this round;
 *  (d) othersFirst: not before that many OTHER drivers got the ride AFTER his last no. A driver asked before his no, or
 *      at the same moment (one Radar round), does not count. When no other driver can be asked, he may come back: the
 *      number falls one by one until somebody can be asked, so the driver with the most others after him comes first;
 *  (e) else he may come back, only as reoffer.as: "either" = as without the setting (Radar rounds show him, an Exclusive
 *      does not ask him again except the ask-again cycle with Radar off), "radar", or "exclusive" (asked again, best first).
 * No setting = the rounds as they were: nothing is held back and rounds.ts does not even read the offers for it.
 * The search limit is above all of this: a round never runs after the end of the search.
 */
export const REOFFER_KEY = "reoffer";
const words = (contract as unknown as { dispatchReoffer: { asValues: string[]; ranges: { othersFirstDrivers: [number, number]; waitSeconds: [number, number] } } }).dispatchReoffer;
const RANGES = words.ranges;

const whole = (v: unknown, [min, max]: readonly [number, number]): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The check on PUT / publish of a dispatch document; null = fine (a missing field is fine: its default counts). */
export function reofferProblem(document: unknown): string | null {
  if (!isObject(document) || !(REOFFER_KEY in document)) return null;
  const r = document[REOFFER_KEY];
  if (!isObject(r)) return "reoffer must be an object";
  for (const key of ["afterExclusive", "afterRadar"]) if (key in r && typeof r[key] !== "boolean") return `reoffer.${key} must be true or false`;
  if ("as" in r && !(words.asValues as unknown[]).includes(r["as"])) return `reoffer.as must be one of ${words.asValues.join(", ")}`;
  if ("othersFirst" in r) {
    const o = r["othersFirst"];
    const [min, max] = RANGES.othersFirstDrivers;
    if (!isObject(o) || typeof o["on"] !== "boolean") return "reoffer.othersFirst.on must be true or false";
    if (!whole(o["drivers"], RANGES.othersFirstDrivers)) return `reoffer.othersFirst.drivers must be a whole number from ${min} to ${max}`;
  }
  const [min, max] = RANGES.waitSeconds;
  if ("waitSeconds" in r && !whole(r["waitSeconds"], RANGES.waitSeconds)) return `reoffer.waitSeconds must be a whole number from ${min} to ${max}`;
  return null;
}

export type ReofferRules = { afterExclusive: boolean; afterRadar: boolean; as: "either" | Mode; othersFirst: number; waitSeconds: number };

/** The rules with the defaults filled in (a value that is not valid reads as its default); null = no setting. */
export function reofferOf(doc: Pick<DispatchDoc, "reoffer">): ReofferRules | null {
  const r: unknown = doc.reoffer;
  if (!isObject(r)) return null;
  const o = r["othersFirst"];
  return {
    afterExclusive: r["afterExclusive"] !== false,
    afterRadar: r["afterRadar"] !== false,
    as: r["as"] === "radar" || r["as"] === "exclusive" ? r["as"] : "either",
    othersFirst: isObject(o) && o["on"] === true && whole(o["drivers"], RANGES.othersFirstDrivers) ? o["drivers"] : 0,
    waitSeconds: whole(r["waitSeconds"], RANGES.waitSeconds) ? r["waitSeconds"] : 0,
  } satisfies Required<Omit<Reoffer, "othersFirst">> & { othersFirst: number };
}

export type ReofferRow = { driver_id: string; kind: string; status: string; sent_at: Date; answered_at: Date | null; expires_at: Date };

export type ReofferGate = {
  rules: ReofferRules;
  /** (b) and (c): not in this round, whoever else there is. */
  held: Set<string>;
  /** (d): per driver who may come back, how many other drivers got the ride after his last no. */
  othersAfter: Map<string, number>;
  /** The soonest time (ms) a (c) wait ends; null = nobody waits. */
  nextAt: number | null;
};

/** `skip`: drivers at the "Ask one driver at most" limit (they never come back, so their wait wakes nobody). */
export function reofferGate(rules: ReofferRules, rows: ReofferRow[], now: Date, skip: ReadonlySet<string> = new Set()): ReofferGate {
  const gate: ReofferGate = { rules, held: new Set(), othersAfter: new Map(), nextAt: null };
  const noAt = (row: ReofferRow) => (row.answered_at ?? row.expires_at).getTime();
  const noes = new Map<string, ReofferRow[]>();
  for (const row of rows) {
    if ((row.status !== "declined" && row.status !== "expired") || skip.has(row.driver_id)) continue;
    const mine = noes.get(row.driver_id);
    if (mine) mine.push(row);
    else noes.set(row.driver_id, [row]);
  }
  for (const [driverId, mine] of noes) {
    if (mine.some((n) => (n.kind === "exclusive" ? !rules.afterExclusive : !rules.afterRadar))) {
      gate.held.add(driverId);
      continue;
    }
    const last = mine.reduce((m, n) => (noAt(n) > noAt(m) ? n : m));
    const waitEnd = noAt(last) + rules.waitSeconds * 1000;
    if (now.getTime() < waitEnd) {
      gate.held.add(driverId);
      gate.nextAt = gate.nextAt === null ? waitEnd : Math.min(gate.nextAt, waitEnd);
      continue;
    }
    // An offer that ran out and the next round share one moment (the round expires it, then sends): that one is after.
    const after = rows.filter((o) => o.driver_id !== driverId && o.sent_at.getTime() >= noAt(last) && o.sent_at.getTime() > last.sent_at.getTime());
    gate.othersAfter.set(driverId, new Set(after.map((o) => o.driver_id)).size);
  }
  return gate;
}

/** The round's candidates when a comeback needs `others` other drivers first: held ones out, comebacks marked with their kind. */
export function gateCandidates<T extends Candidate>(candidates: T[], gate: ReofferGate, others: number): T[] {
  const { as } = gate.rules;
  const out: T[] = [];
  for (const c of candidates) {
    if (gate.held.has(c.driverId)) continue;
    const after = gate.othersAfter.get(c.driverId);
    if (after !== undefined && after < others) continue;
    out.push(after === undefined || as === "either" ? c : { ...c, onlyAs: as, ...(as === "exclusive" ? { again: true } : {}) });
  }
  return out;
}
