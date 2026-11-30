import { describe, expect, it } from "vitest";
import { gateCandidates, reofferGate, reofferOf, type ReofferRow } from "../../src/dispatch/reoffer.js";

/** v0.18.190 (contract.json#dispatchReoffer): the pure gate behind "Coming back to a driver". */
const T0 = new Date("2026-11-30T12:00:00Z");
const row = (driver_id: string, kind: string, status: string, agoSec: number): ReofferRow => {
  const sent = new Date(T0.getTime() - agoSec * 1000);
  return { driver_id, kind, status, sent_at: sent, answered_at: status === "open" ? null : new Date(sent.getTime() + 1000), expires_at: new Date(sent.getTime() + 15_000) };
};

describe("v0.18.190 reoffer gate", () => {
  it("missing reoffer = nothing gated (today)", () => {
    expect(reofferOf({})).toBeNull();
    const g = reofferGate({}, [row("a", "exclusive", "declined", 10)], T0);
    expect([...g.blocked]).toEqual([]);
    expect([...g.back]).toEqual([]);
  });
  it("bad values read as the defaults; ranges are clamped", () => {
    expect(reofferOf({ reoffer: { as: "x" as never, othersFirst: { on: true, drivers: 99 }, waitSeconds: 9999 } })).toEqual({ afterExclusive: true, afterRadar: true, as: "either", othersFirst: 10, waitSeconds: 600 });
    expect(reofferOf({ reoffer: { othersFirst: { on: false, drivers: 3 }, waitSeconds: -5 } })).toMatchObject({ othersFirst: 0, waitSeconds: 0 });
  });
  it("an ignored (expired) offer counts as a pass like a decline; withdrawn and open do not", () => {
    const g = reofferGate({ reoffer: { afterExclusive: false } }, [row("a", "exclusive", "expired", 30), row("b", "exclusive", "withdrawn", 30), row("c", "exclusive", "open", 5)], T0);
    expect([...g.blocked]).toEqual(["a"]);
  });
  it("a No on either kind he passed wins over the other kind's Yes", () => {
    const g = reofferGate({ reoffer: { afterRadar: false } }, [row("a", "exclusive", "declined", 50), row("a", "radar", "declined", 20)], T0);
    expect(g.blocked.has("a")).toBe(true);
  });
  it("othersFirst and wait must BOTH be met; nextAt is the soonest wait end", () => {
    const doc = { reoffer: { othersFirst: { on: true, drivers: 1 }, waitSeconds: 60 } };
    const g = reofferGate(doc, [row("a", "radar", "declined", 70), row("b", "radar", "declined", 30), row("c", "radar", "open", 2)], T0);
    expect(g.back.has("a")).toBe(true); // c and b after him, 69 s since his answer
    expect(g.blocked.has("b")).toBe(true); // c after him, but only 29 s
    expect(g.nextAt).toBe(T0.getTime() - 29_000 + 60_000);
  });
  it("gateCandidates marks the comeback kind", () => {
    const c = [{ driverId: "a", km: 1 }, { driverId: "b", km: 2 }, { driverId: "x", km: 3 }];
    const ex = gateCandidates(c, reofferGate({ reoffer: { as: "exclusive", afterRadar: false } }, [row("a", "exclusive", "declined", 9), row("b", "radar", "declined", 9)], T0));
    expect(ex).toEqual([{ driverId: "a", km: 1, onlyAs: "exclusive", again: true }, { driverId: "x", km: 3 }]);
  });
});
