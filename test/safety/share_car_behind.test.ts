import { describe, expect, it } from "vitest";
import { haversineKm } from "../../src/maps/routing.js";
import { hiddenMeters, spotBehind } from "../../src/safety/shareCar.js";
import { shareKey } from "../../src/safety/tripShare.js";

/**
 * The shared trip page (contract.json#shareTrip.ridePage.car; owner 2026-12-26 "Say this is not exact location"): the
 * car is shown at a spot it passed, 100 to 200 m behind it in a straight line, never where it is.
 */
const metres = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => haversineKm(a, b) * 1000;
/** A straight road north, a point every 20 m, newest first. */
const north = (points: number) => Array.from({ length: points }, (_, i) => ({ lat: 59.34 - (i * 20) / 111_195, lng: 18.05 }));

describe("shared trip page: the car is shown behind where it is", () => {
  const key = shareKey("s".repeat(48));

  it("the distance is 100 to 200 m, the same for a trip every time, different from trip to trip", () => {
    const all = Array.from({ length: 500 }, (_, i) => hiddenMeters(key, `trp_${i}`));
    for (const m of all) {
      expect(m).toBeGreaterThanOrEqual(100);
      expect(m).toBeLessThanOrEqual(200);
    }
    expect(new Set(all.map((m) => Math.round(m))).size).toBeGreaterThan(50);
    expect(hiddenMeters(key, "trp_1")).toBe(hiddenMeters(key, "trp_1"));
    expect(hiddenMeters(shareKey("t".repeat(48)), "trp_1")).not.toBe(hiddenMeters(key, "trp_1"));
  });

  it("a spot on the driven road, exactly that far behind", () => {
    const trace = north(60);
    for (const m of [100, 137.5, 200]) {
      const spot = spotBehind(trace, trace[0]!, m)!;
      expect(metres(spot, trace[0]!)).toBeCloseTo(m, 0);
      expect(spot.lat).toBeLessThan(trace[0]!.lat);
      expect(spot.lng).toBeCloseTo(18.05, 6);
    }
  });

  it("round a corner and back it is still that far away in a straight line", () => {
    // 90 m north, then 300 m back along a road 30 m to the east: the drive is long, the car stays close by for a while.
    const lat = (m: number) => 59.34 + m / 111_195;
    const lng = (m: number) => 18.05 + m / (111_195 * Math.cos((59.34 * Math.PI) / 180));
    const trace = [{ lat: lat(0), lng: lng(0) }, { lat: lat(90), lng: lng(0) }, { lat: lat(90), lng: lng(30) }, { lat: lat(-210), lng: lng(30) }];
    const spot = spotBehind(trace, trace[0]!, 150)!;
    expect(metres(spot, trace[0]!)).toBeCloseTo(150, 0);
    expect(spot.lat).toBeLessThan(lat(-100));
  });

  it("nothing that far back yet, an empty trace or a broken number: no spot, never the car's own", () => {
    expect(spotBehind(north(4), north(4)[0]!, 100)).toBeNull();
    expect(spotBehind([], { lat: 59.34, lng: 18.05 }, 100)).toBeNull();
    expect(spotBehind([{ lat: Number.NaN, lng: 18.05 }, ...north(3)], north(1)[0]!, 100)).toBeNull();
    // A car that stands still has a trace of one place.
    expect(spotBehind(Array.from({ length: 50 }, () => ({ lat: 59.34, lng: 18.05 })), { lat: 59.34, lng: 18.05 }, 100)).toBeNull();
  });
});
