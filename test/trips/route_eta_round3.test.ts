import { describe, expect, it } from "vitest";
import { budgetAllows } from "../../src/maps/googleBudget.js";
import { encodePolyline } from "../../src/maps/polyline.js";
import { followRoute, type EtaRoute } from "../../src/trips/etaRoute.js";

// Review round 3 (route-eta-2026-12-01).
const S = { offRouteMeters: 200, offRouteSeconds: 30, behindMinutes: 5 };
const at = new Date("2026-12-01T08:00:00Z");
const plus = (s: number) => new Date(at.getTime() + s * 1000);

describe("daily budget: prices never starve the road lines", () => {
  const budget = { dailyLimit: 2000, quotesPerDay: 1000 };
  it("1,990 quotes asked: quotes stop at 1,000; the pickup route and re-routes still go out", () => {
    expect(budgetAllows(budget, { day: "d", quotes: 1000, roadLines: 10 }, { kind: "quote" })).toBe(false);
    expect(budgetAllows(budget, { day: "d", quotes: 1000, roadLines: 10 }, { kind: "road_line", stage: "pickup" })).toBe(true);
    expect(budgetAllows(budget, { day: "d", quotes: 1000, roadLines: 10 }, { kind: "road_line", stage: "reroute" })).toBe(true);
    expect(budgetAllows(budget, { day: "d", quotes: 999, roadLines: 0 }, { kind: "quote" })).toBe(true);
  });
});

describe("re-route timing and the wrong-way guard", () => {
  const LINE = [{ lat: 59.3, lng: 18.05 }, { lat: 59.309, lng: 18.05 }, { lat: 59.318, lng: 18.05 }];
  const route: EtaRoute = { target: "pickup", polyline: encodePolyline(LINE), meters: 2000, seconds: 400, at: at.toISOString(), offSince: null, calls: 1 };
  it("off the route for exactly offRouteSeconds (30 s): re-route", () => {
    const off = { lat: 59.309, lng: 18.056 };
    const first = followRoute(route, off, plus(100), S);
    expect(followRoute(first.route, off, plus(129), S).recall).toBe(false);
    expect(followRoute(first.route, off, plus(130), S).recall).toBe(true);
  });
  it("a route that runs back alongside itself: a snap jump is no wrong way", () => {
    // Out 1 km north on 18.0500, back south on 18.0503 (about 17 m east), ending south of the start.
    const U = [{ lat: 59.3, lng: 18.05 }, { lat: 59.309, lng: 18.05 }, { lat: 59.309, lng: 18.0503 }, { lat: 59.296, lng: 18.0503 }];
    const u: EtaRoute = { ...route, polyline: encodePolyline(U), meters: 2470, seconds: 500 };
    // On the way back, well along the return leg.
    let r = followRoute(u, { lat: 59.302, lng: 18.0503 }, plus(10), S).route;
    // Between both legs (the snap may jump to the outgoing leg: remaining grows), but closer to the end in a line.
    for (const s of [40, 75]) {
      const f = followRoute(r, { lat: 59.3015, lng: 18.05015 }, plus(s), S);
      expect(f.recall).toBe(false);
      r = f.route;
    }
  });
});
