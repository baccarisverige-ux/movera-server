import { describe, expect, it } from "vitest";
import { longRideDue, longRideFinalPrice, longRideMaxPrice, type LongRideCause, type LongRideInput, type LongRideSettings } from "../../src/rules/longRide.js";

/** Plan job 21: the owner's rule of the long-ride message (20 min or 30 %, whichever first, or 5 km; at most +50 %). */
const OWNER: LongRideSettings = { on: true, extraMinutes: 20, extraPercent: 30, extraKm: 5, maxRaisePercent: 50 };
const ride = (plannedMin: number, extraMin: number, plannedKm = 20, extraKm = 0, cause: LongRideCause = "unexpected"): LongRideInput => ({
  plannedSeconds: plannedMin * 60,
  plannedMeters: plannedKm * 1000,
  expectedSeconds: (plannedMin + extraMin) * 60,
  expectedMeters: (plannedKm + extraKm) * 1000,
  cause,
});

describe("long ride: when the message is due", () => {
  it.each([
    ["40 min ride: 30 % (12 min) comes before 20 min", ride(40, 12), ["percent"]],
    ["40 min ride, 1 s under 30 %", { ...ride(40, 12), expectedSeconds: 52 * 60 - 1 }, []],
    ["100 min ride: 20 min comes before 30 % (30 min)", ride(100, 20), ["minutes"]],
    ["100 min ride, 1 s under 20 min", { ...ride(100, 20), expectedSeconds: 120 * 60 - 1 }, []],
    ["both time limits", ride(60, 25), ["minutes", "percent"]],
    ["5 km longer, no extra time", ride(60, 0, 20, 5), ["km"]],
    ["5 km longer but quicker than planned", ride(60, -5, 20, 5), ["km"]],
    ["1 m under 5 km", { ...ride(60, 0, 20, 5), expectedMeters: 24_999 }, []],
    ["all three", ride(60, 30, 20, 8), ["minutes", "percent", "km"]],
    ["as planned", ride(60, 0), []],
    ["shorter than planned", ride(60, -20, 20, -5), []],
  ])("%s", (_name, input, reasons) => {
    expect(longRideDue(OWNER, input)).toEqual({ due: reasons.length > 0, reasons });
  });

  it.each(["driver_detour", "rider_change", "unknown"] as const)("never for the cause %s, however long", (cause) => {
    expect(longRideDue(OWNER, ride(30, 120, 20, 60, cause))).toEqual({ due: false, reasons: [] });
  });

  it("switched off, or not exactly true: never", () => {
    for (const on of [false, undefined, "true", 1]) expect(longRideDue({ ...OWNER, on } as unknown as LongRideSettings, ride(30, 120, 20, 60)).due).toBe(false);
  });

  it("every number is the zone's own; null switches one limit off", () => {
    expect(longRideDue({ ...OWNER, extraMinutes: 50, extraPercent: null }, ride(100, 49)).due).toBe(false);
    expect(longRideDue({ ...OWNER, extraMinutes: 50, extraPercent: null }, ride(100, 50)).reasons).toEqual(["minutes"]);
    expect(longRideDue({ ...OWNER, extraPercent: 12.5, extraMinutes: null }, ride(40, 5)).reasons).toEqual(["percent"]);
    expect(longRideDue({ ...OWNER, extraKm: 2 }, ride(60, 0, 20, 2)).reasons).toEqual(["km"]);
    expect(longRideDue({ ...OWNER, extraMinutes: null, extraPercent: null, extraKm: null }, ride(30, 120, 20, 60)).due).toBe(false);
  });

  it("a wrong setting or a missing plan: no message", () => {
    for (const bad of [0, -1, NaN, Infinity, undefined]) {
      expect(longRideDue({ ...OWNER, extraMinutes: bad } as LongRideSettings, ride(30, 120, 20, 60)).due).toBe(false);
      expect(longRideDue(OWNER, { ...ride(30, 120, 20, 60), plannedSeconds: bad } as LongRideInput).due).toBe(false);
      expect(longRideDue(OWNER, { ...ride(30, 120, 20, 60), expectedMeters: bad } as LongRideInput).due).toBe(false);
    }
  });
});

describe("long ride: the new price", () => {
  it.each([
    ["under the ceiling", 30_000, 38_000, 50, 38_000],
    ["at the ceiling", 30_000, 45_000, 50, 45_000],
    ["above the ceiling", 30_000, 90_000, 50, 45_000],
    ["an odd amount is cut down, never above +50 %", 333, 900, 50, 499],
    ["another ceiling", 30_000, 90_000, 12.5, 33_750],
    ["1.1 % is exact", 10_000, 90_000, 1.1, 10_110],
  ])("%s", (_name, agreed, longer, pct, max) => {
    expect(longRideMaxPrice(agreed, longer, pct)).toBe(max);
  });
  it("nothing to offer: no raise, the ceiling at 0, or a wrong number", () => {
    expect(longRideMaxPrice(30_000, 30_000, 50)).toBeNull();
    expect(longRideMaxPrice(30_000, 20_000, 50)).toBeNull();
    expect(longRideMaxPrice(30_000, 40_000, 0)).toBeNull();
    for (const bad of [-1, 1.5, NaN, Infinity]) {
      expect(longRideMaxPrice(bad, 40_000, 50)).toBeNull();
      expect(longRideMaxPrice(30_000, bad, 50)).toBeNull();
    }
    expect(longRideMaxPrice(30_000, 40_000, NaN)).toBeNull();
  });
});

describe("long ride: what the rider pays", () => {
  it("no answer or Continue the ride: the agreed price, whatever the ride really cost", () => {
    expect(longRideFinalPrice(30_000, null, 45_000, 60_000)).toBe(30_000);
    expect(longRideFinalPrice(30_000, "continue", 45_000, 60_000)).toBe(30_000);
    expect(longRideFinalPrice(30_000, "yes" as never, 45_000, 60_000)).toBe(30_000);
  });
  it("accepted: the real price, never above the accepted maximum, never below the agreed price", () => {
    expect(longRideFinalPrice(30_000, "accept", 45_000, 38_000)).toBe(38_000);
    expect(longRideFinalPrice(30_000, "accept", 45_000, 60_000)).toBe(45_000);
    expect(longRideFinalPrice(30_000, "accept", 45_000, 25_000)).toBe(30_000);
  });
  it("accepted but the maximum or the real price is missing or wrong: the agreed price", () => {
    expect(longRideFinalPrice(30_000, "accept", null, 38_000)).toBe(30_000);
    expect(longRideFinalPrice(30_000, "accept", 45_000, NaN)).toBe(30_000);
  });
});
