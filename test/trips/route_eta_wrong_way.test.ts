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
  it("the trip cap is the base calls plus 8 re-routes by default", () => {
    expect(REROUTES_PER_TRIP_DEFAULT).toBe(8);
    expect(tripCallCap({ on: true, maxCallsPerTrip: 4, reroutesPerTrip: 8 })).toBe(12);
    expect(tripCallCap({ on: true, maxCallsPerTrip: 4, reroutesPerTrip: 0 })).toBe(4);
  });
});
