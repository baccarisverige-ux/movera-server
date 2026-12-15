import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { lockConditions, lockDistanceMeters, lockResult, pickupLockMetersOf, riderPays, type LockAsk, type LockRootFacts } from "../../src/quotes/pickupLock.js";
import type { PricingDocument } from "../../src/rules/fare.js";

/**
 * v0.18.222 (contract.json#pickupLock): the lock's decisions replayed on fixtures/pickup_lock.json with the fixture's
 * own numbers (the e2e replay, test/e2e/41_pickup_lock_cases.test.ts, runs them through POST /quotes), and the property
 * that a locked price is never above the root's nor above the fresh one.
 */

type Pin = { lat: number; lng: number };
const FIXTURE = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/pickup_lock.json`, "utf8")) as {
  root: { quoteId: string; riderId: string; categories: Record<string, { totalMinor: number; discountMinor: number }>; kind: string; scheduledAt: string | null; pickup: Pin; dropoff: Pin; stops: Pin[]; fixedRouteId: string | null; zoneId: string; pickupInAirportZone: boolean; used: boolean; expiresAt: string; pricingPickupLockMeters: number };
  freshExpiresAt: string;
  cases: Array<{
    name: string;
    request: { pickup: Pin; dropoff: Pin; stops: Pin[]; kind: string; lockFromQuoteId: string; riderId: string; at: string; zoneId: string; zoneOpen: boolean; pickupInAirportZone: boolean; fresh: Record<string, { totalMinor: number; discountMinor: number }> };
    expect: Record<string, { result: "kept" | "lowered" | null; why?: string; rootQuoteId?: string; meters?: number; totalMinor?: number; discountMinor?: number; expiresAt?: string }>;
    rootUsed?: boolean;
    pricingPickupLockMeters?: number;
  }>;
};
const ROOT = FIXTURE.root;

describe("fixtures/pickup_lock.json, decision by decision", () => {
  for (const c of FIXTURE.cases) {
    it(c.name, () => {
      const facts: LockRootFacts = {
        rootQuoteId: ROOT.quoteId,
        riderId: ROOT.riderId,
        kind: ROOT.kind,
        scheduledAt: ROOT.scheduledAt === null ? null : Date.parse(ROOT.scheduledAt),
        pickup: ROOT.pickup,
        dropoff: ROOT.dropoff,
        stops: ROOT.stops,
        extras: ROOT.fixedRouteId === null ? {} : { fixedRouteId: ROOT.fixedRouteId },
        zoneId: ROOT.zoneId,
        pickupInAirportZone: ROOT.pickupInAirportZone,
        expiresAt: Date.parse(ROOT.expiresAt),
        used: c.rootUsed ?? ROOT.used,
        maxMeters: c.pricingPickupLockMeters ?? ROOT.pricingPickupLockMeters,
      };
      const ask: LockAsk = { ...c.request, scheduledAt: null, extras: {}, now: Date.parse(c.request.at) };
      const check = lockConditions(facts, ask);
      for (const [categoryId, want] of Object.entries(c.expect)) {
        const fresh = c.request.fresh[categoryId]!;
        const root = ROOT.categories[categoryId];
        if (want.result === null) {
          if (want.why === "category_not_in_root") {
            expect(check.held).toBe(true);
            expect(root).toBeUndefined();
          } else {
            expect(check).toEqual({ held: false, why: want.why });
          }
          continue;
        }
        expect(check.held).toBe(true);
        if (!check.held || root === undefined) throw new Error("unreachable");
        expect(Math.round(check.meters)).toBe(want.meters);
        const result = lockResult(riderPays(root.totalMinor, root.discountMinor), riderPays(fresh.totalMinor, fresh.discountMinor));
        expect(result).toBe(want.result);
        const chosen = result === "kept" ? { ...root, expiresAt: ROOT.expiresAt } : { ...fresh, expiresAt: FIXTURE.freshExpiresAt };
        expect(chosen).toEqual({ totalMinor: want.totalMinor, discountMinor: want.discountMinor, expiresAt: want.expiresAt });
      }
    });
  }
});

describe("the radius setting", () => {
  it("default 300 when absent or unreadable; 0 is off; 0-1000 kept as published", () => {
    const doc = (pickupLock?: unknown) => ({ pickupLock }) as unknown as PricingDocument;
    expect(pickupLockMetersOf(null)).toBe(300);
    expect(pickupLockMetersOf(doc())).toBe(300);
    expect(pickupLockMetersOf(doc({ meters: 0 }))).toBe(0);
    expect(pickupLockMetersOf(doc({ meters: 1000 }))).toBe(1000);
    expect(pickupLockMetersOf(doc({ meters: 1001 }))).toBe(300);
    expect(pickupLockMetersOf(doc({ meters: 12.5 }))).toBe(300);
  });

  it("own stored value, else the country standard's stored value, else 300", () => {
    const doc = (pickupLock?: unknown) => (pickupLock === undefined ? {} : { pickupLock });
    expect(pickupLockMetersOf(doc({ meters: 120 }), doc({ meters: 0 }))).toBe(120);
    expect(pickupLockMetersOf(doc(), doc({ meters: 0 }))).toBe(0);
    expect(pickupLockMetersOf(doc(), doc({ meters: 150 }))).toBe(150);
    expect(pickupLockMetersOf(doc(), doc())).toBe(300);
    expect(pickupLockMetersOf(doc(), null)).toBe(300);
    expect(pickupLockMetersOf(doc({ meters: 0 }), doc({ meters: 500 }))).toBe(0);
  });

  it("the distance is haversine with R = 6371008.8 m (the fixture's)", () => {
    const R = 6371008.8;
    const a = { lat: 59.33, lng: 18.06 };
    const b = { lat: 59.331349, lng: 18.0612 };
    const rad = Math.PI / 180;
    const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
    expect(lockDistanceMeters(a, b)).toBeCloseTo(2 * R * Math.asin(Math.sqrt(h)), 6);
  });
});

describe("property", () => {
  it("kept or lowered: the rider never pays more than the root's price nor more than the fresh one (10 000 draws)", () => {
    let seed = 2_220_222;
    const next = () => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed / 2147483648);
    for (let i = 0; i < 10_000; i++) {
      const rootTotal = Math.floor(next() * 100_000);
      const freshTotal = Math.floor(next() * 100_000);
      const rootPays = riderPays(rootTotal, Math.floor(next() * rootTotal * 0.5));
      const freshPays = riderPays(freshTotal, next() < 0.5 ? 0 : Math.floor(next() * freshTotal * 0.5));
      const result = lockResult(rootPays, freshPays);
      const pays = result === "kept" ? rootPays : freshPays;
      expect(pays).toBeLessThanOrEqual(rootPays);
      expect(pays).toBeLessThanOrEqual(freshPays);
      // A tie is kept (no needless "price changed").
      if (rootPays === freshPays) expect(result).toBe("kept");
    }
  });
});
