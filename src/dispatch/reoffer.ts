import type { Candidate, DispatchDoc, Mode, Reoffer } from "./engine.js";

/**
 * v0.18.190 (owner 2026-11-29 "if driver decline exclusive can come back on radar or not and if decline radar can come
 * back or not and how come back and must go others first how many and if come back can add time to come back or not";
 * 2026-11-30 "Yes, build"; contract.json#dispatchReoffer). Pure: the offers of this search in, the gate per driver out.
 *
 * Precedence, in order (the admin "How they combine" note):
 *  (a) reaskLimit reached → never again (rounds.ts `spent`, unchanged, wins always);
 *  (b) he let an Exclusive pass and afterExclusive is No, or a Radar offer and afterRadar is No → never again;
 *  (c) othersFirst (N other drivers got an offer of this trip since his last pass) or waitSeconds (since his last pass)
 *      not met yet → not this round;
 *  (d) else he may come back, only as reoffer.as ("either" = as today: Radar rounds show him, Exclusive does not re-ask
 *      him except the Radar-off ask-again cycle; "radar" = Radar rounds only; "exclusive" = Exclusive only, re-asked).
 * Missing `reoffer` = today's behaviour exactly: nothing is gated (rounds.ts does not even read the offers for it).
 */

export type ReofferRow = { driver_id: string; kind: string; status: string; sent_at: Date; answered_at: Date | null; expires_at: Date };

export type ReofferGate = {
  /** (b) and (c): left out of this round. */
  blocked: Set<string>;
  /** (d): drivers who passed and may come back, with the kind they come back as (null = either). */
  back: Map<string, Mode | null>;
  /** The soonest time (ms) a (c) driver becomes eligible by the wait alone; null = none waits on time. */
  nextAt: number | null;
};

const PASSED = new Set(["declined", "expired"]);

export function reofferOf(doc: Pick<DispatchDoc, "reoffer">): Required<Pick<Reoffer, "afterExclusive" | "afterRadar" | "as">> & { othersFirst: number; waitSeconds: number } | null {
  const r = doc.reoffer;
  if (!r || typeof r !== "object") return null;
  const others = r.othersFirst?.on === true && Number.isInteger(r.othersFirst.drivers) && r.othersFirst.drivers >= 1 ? Math.min(10, r.othersFirst.drivers) : 0;
  const wait = typeof r.waitSeconds === "number" && r.waitSeconds > 0 ? Math.min(600, Math.floor(r.waitSeconds)) : 0;
  return { afterExclusive: r.afterExclusive !== false, afterRadar: r.afterRadar !== false, as: r.as === "radar" || r.as === "exclusive" ? r.as : "either", othersFirst: others, waitSeconds: wait };
}

export function reofferGate(doc: Pick<DispatchDoc, "reoffer">, rows: ReofferRow[], now: Date): ReofferGate {
  const gate: ReofferGate = { blocked: new Set(), back: new Map(), nextAt: null };
  const r = reofferOf(doc);
  if (!r) return gate;
  const byDriver = new Map<string, ReofferRow[]>();
  for (const row of rows) if (PASSED.has(row.status)) byDriver.set(row.driver_id, [...(byDriver.get(row.driver_id) ?? []), row]);
  for (const [driverId, passes] of byDriver) {
    if ((!r.afterExclusive && passes.some((p) => p.kind === "exclusive")) || (!r.afterRadar && passes.some((p) => p.kind === "radar"))) {
      gate.blocked.add(driverId);
      continue;
    }
    const last = passes.reduce((m, p) => (p.sent_at.getTime() > m.sent_at.getTime() ? p : m));
    const lastAt = (last.answered_at ?? last.expires_at).getTime();
    if (r.othersFirst > 0) {
      const others = new Set(rows.filter((o) => o.driver_id !== driverId && o.sent_at.getTime() >= last.sent_at.getTime()).map((o) => o.driver_id));
      if (others.size < r.othersFirst) {
        gate.blocked.add(driverId);
        continue;
      }
    }
    if (r.waitSeconds > 0 && now.getTime() < lastAt + r.waitSeconds * 1000) {
      gate.blocked.add(driverId);
      const at = lastAt + r.waitSeconds * 1000;
      gate.nextAt = gate.nextAt === null ? at : Math.min(gate.nextAt, at);
      continue;
    }
    gate.back.set(driverId, r.as === "either" ? null : r.as);
  }
  return gate;
}

/** Applies the gate to a round's candidates: (b)/(c) left out, (d) marked with the kind they come back as. */
export function gateCandidates<T extends Candidate>(candidates: T[], gate: ReofferGate): T[] {
  const out: T[] = [];
  for (const c of candidates) {
    if (gate.blocked.has(c.driverId)) continue;
    const as = gate.back.get(c.driverId);
    out.push(as ? { ...c, onlyAs: as, ...(as === "exclusive" ? { again: true } : {}) } : c);
  }
  return out;
}
