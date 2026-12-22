import { describe, expect, it } from "vitest";
import { contract } from "../../src/contract/contract.js";
import { KEPT_KEYS } from "../../src/config/keptKeys.js";
import type { DispatchDoc } from "../../src/dispatch/engine.js";
import { gateCandidates, REOFFER_KEY, reofferGate, reofferOf, type ReofferRow, type ReofferRules } from "../../src/dispatch/reoffer.js";

/** Job 34 A1 "the offer comes back": the pure part, and its words from contract.json#dispatchReoffer. */
const T0 = new Date("2026-12-22T12:00:00Z");
const words = (contract as unknown as { dispatchReoffer: { asValues: string[]; defaults: NonNullable<DispatchDoc["reoffer"]>; ranges: { othersFirstDrivers: [number, number]; waitSeconds: [number, number] } } }).dispatchReoffer;
const row = (driver_id: string, kind: string, status: string, agoSec: number, answerSec = 1): ReofferRow => {
  const sent = new Date(T0.getTime() - agoSec * 1000);
  return { driver_id, kind, status, sent_at: sent, answered_at: status === "open" ? null : new Date(sent.getTime() + answerSec * 1000), expires_at: new Date(sent.getTime() + 15_000) };
};
const rules = (more: Partial<ReofferRules> = {}): ReofferRules => ({ afterExclusive: true, afterRadar: true, as: "either", othersFirst: 0, waitSeconds: 0, ...more });

describe("the offer comes back: the gate", () => {
  it("names, choices, ranges and defaults are the words of the contract", () => {
    expect(words.asValues).toEqual(["either", "exclusive", "radar"]);
    expect(words.ranges).toEqual({ othersFirstDrivers: [1, 10], waitSeconds: [0, 600] });
    expect(reofferOf({ reoffer: words.defaults })).toEqual(rules());
    expect(reofferOf({ reoffer: {} })).toEqual(rules());
    expect(reofferOf({})).toBeNull();
    expect(KEPT_KEYS.dispatch).toContain(REOFFER_KEY);
    expect(KEPT_KEYS.dispatch).toContain("searchStopAfterMin");
  });
  it("an offer that ran out is a no like a decline; one taken back or still open is not", () => {
    const g = reofferGate(rules({ afterExclusive: false }), [row("a", "exclusive", "expired", 30), row("b", "exclusive", "withdrawn", 30), row("c", "exclusive", "open", 5), row("d", "exclusive", "declined", 9)], T0);
    expect([...g.held]).toEqual(["a", "d"]);
    expect([...g.othersAfter]).toEqual([]);
  });
  it("a No for either kind he let go wins over the other kind's Yes", () => {
    const g = reofferGate(rules({ afterRadar: false }), [row("a", "exclusive", "declined", 50), row("a", "radar", "declined", 20)], T0);
    expect(g.held.has("a")).toBe(true);
  });
  it("others count once each, only after his LAST no; the offer sent the moment his ran out counts", () => {
    const g = reofferGate(rules({ othersFirst: 1 }), [row("a", "exclusive", "declined", 90), row("b", "exclusive", "declined", 80), row("a", "exclusive", "expired", 60, 15), row("c", "exclusive", "declined", 45), row("c", "radar", "declined", 30)], T0);
    expect(g.othersAfter.get("a")).toBe(1);
    expect(g.othersAfter.get("b")).toBe(2);
    expect(g.othersAfter.get("c")).toBe(0);
  });
  it("the wait counts from his last no; nextAt is the soonest end and skips drivers at the ask limit", () => {
    const rows = [row("a", "radar", "declined", 71), row("b", "radar", "declined", 40), row("c", "radar", "declined", 50)];
    const g = reofferGate(rules({ waitSeconds: 60 }), rows, T0);
    expect([...g.held].sort()).toEqual(["b", "c"]);
    expect(g.nextAt).toBe(T0.getTime() + 11_000);
    expect(reofferGate(rules({ waitSeconds: 60 }), rows, T0, new Set(["c"])).nextAt).toBe(T0.getTime() + 21_000);
  });
  it("a comeback carries its kind; a driver who never said no is untouched", () => {
    const c = [{ driverId: "a", km: 1 }, { driverId: "b", km: 2 }, { driverId: "x", km: 3 }];
    const rows = [row("a", "exclusive", "declined", 9), row("b", "radar", "declined", 5)];
    const g = (as: ReofferRules["as"]) => reofferGate(rules({ as, othersFirst: 1 }), rows, T0);
    expect(gateCandidates(c, g("exclusive"), 1)).toEqual([{ driverId: "a", km: 1, onlyAs: "exclusive", again: true }, { driverId: "x", km: 3 }]);
    expect(gateCandidates(c, g("radar"), 0)).toEqual([{ driverId: "a", km: 1, onlyAs: "radar" }, { driverId: "b", km: 2, onlyAs: "radar" }, { driverId: "x", km: 3 }]);
    expect(gateCandidates(c, g("either"), 0)).toEqual(c);
  });
});
