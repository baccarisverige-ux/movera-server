import { describe, expect, it } from "vitest";
import { encodePolyline } from "../../src/maps/polyline.js";
import { followRoute, type EtaRoute } from "../../src/trips/etaRoute.js";

// route-eta-2026-12-01 (owner 2026-12-01: "when the driver drives to pick up the rider and goes a wrong way, the route
// is NOT recalculated"): driving away from the target ON the line (U-turn, wrong direction of the same road) re-routes.
const S = { offRouteMeters: 200, offRouteSeconds: 30, behindMinutes: 5 };
const LINE = [{ lat: 59.3, lng: 18.05 }, { lat: 59.309, lng: 18.05 }, { lat: 59.318, lng: 18.05 }];
const at = new Date("2026-12-01T08:00:00Z");
const route: EtaRoute = { target: "pickup", polyline: encodePolyline(LINE), meters: 2000, seconds: 400, at: at.toISOString(), offSince: null, calls: 1 };
const plus = (s: number) => new Date(at.getTime() + s * 1000);

describe("followRoute: wrong way on the line", () => {
  it("remaining distance growing > offRouteMeters for > offRouteSeconds asks for a new route", () => {
    const ahead = followRoute(route, { lat: 59.309, lng: 18.05 }, plus(10), S); // 1,000 m left
    expect(ahead.recall).toBe(false);
    const back = followRoute(ahead.route, { lat: 59.3045, lng: 18.05 }, plus(20), S); // ~1,500 m left: away, timer starts
    expect(back.recall).toBe(false);
    expect(back.route.offSince).toBe(plus(20).toISOString());
    expect(followRoute(back.route, { lat: 59.304, lng: 18.05 }, plus(55), S).recall).toBe(true);
  });
  it("driving the right way never counts as away", () => {
    let r = route;
    for (const [i, lat] of [59.302, 59.305, 59.308, 59.311].entries()) {
      const f = followRoute(r, { lat, lng: 18.05 }, plus(10 + i * 40), S);
      expect(f.recall).toBe(false);
      expect(f.route.offSince).toBeNull();
      r = f.route;
    }
  });
});

import { REROUTES_PER_TRIP_DEFAULT, tripCallCap } from "../../src/maps/liveTraffic.js";
describe("re-route allowance (owner 2026-12-01 \"More Google calls\")", () => {
  // Fable round 6 (owner "Yes, OK" to reversing old tests): the trip cap is the safety ceiling maxCallsPerTrip
  // (default 20, 10-50) on all calls; re-routes are counted on their own (was: 4 + 8 = 12).
  it("the trip cap is the safety ceiling (default 20); 8 re-routes by default", async () => {
    const { MAX_CALLS_PER_TRIP_DEFAULT, MAX_CALLS_PER_TRIP_RANGE } = await import("../../src/maps/liveTraffic.js");
    expect(REROUTES_PER_TRIP_DEFAULT).toBe(8);
    expect(MAX_CALLS_PER_TRIP_DEFAULT).toBe(20);
    expect(MAX_CALLS_PER_TRIP_RANGE).toEqual([10, 50]);
    expect(tripCallCap({ on: true, maxCallsPerTrip: 20, reroutesPerTrip: 8 })).toBe(20);
  });
});

import { nextStopEta } from "../../src/trips/etaRoute.js";
describe("next-stop ETA (route-eta-2026-12-01)", () => {
  it("the time to the next stop along the route at the route's speed", () => {
    // Car at the start, stop half way (1,000 m of 2,000 m at 5 m/s): about 200 s.
    const r = nextStopEta(route, LINE[0]!, LINE[1]!);
    expect(r).not.toBeNull();
    expect(Math.abs(r!.etaSeconds - 200)).toBeLessThanOrEqual(3);
    expect(nextStopEta(route, LINE[0]!, { lat: 59.309, lng: 18.07 })).toBeNull();
  });
});
