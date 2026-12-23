import { describe, expect, it } from "vitest";
import { LONG_RIDE_DEFAULTS, longRideDue, longRideFinalPrice, longRideMaxPrice, type LongRideInput, type LongRideSettings } from "../../src/rules/longRide.js";

/**
 * Plan job 21, the owner's rule of 2026-12-22: "It's count by time. Or by kilometer. [...] by traffic jam, by accident, by
 * whatever happened, by the driver get problem with his car. We don't care." More than 35 minutes or more than 10 km
 * longer than booked, whatever the reason; at most +50 %.
 */
const ON: LongRideSettings = { on: true };
/** Planned `min` minutes and `km` km; so far on board + what is left. */
const ride = (min: number, km: number, soFar: { min: number; km: number }, left: { min: number; km: number }, more: Partial<LongRideInput> = {}): LongRideInput => ({
  bookedAhead: false,
  plannedSeconds: min * 60,
  plannedMeters: km * 1000,
  secondsOnBoard: soFar.min * 60,
  metersOnBoard: soFar.km * 1000,
  secondsLeft: left.min * 60,
  metersLeft: left.km * 1000,
  riderWaitSeconds: 0,
  driverLeftRoute: false,
  asks: [],
  ...more,
});
/** A 60-minute, 40 km ride, half way, that will be `min` minutes and `km` km longer. */
const longer = (min: number, km = 0, more: Partial<LongRideInput> = {}) => ride(60, 40, { min: 30, km: 20 }, { min: 30 + min, km: 20 + km }, more);

describe("whatever the reason: only the time and the distance count", () => {
  it.each([
    ["a traffic jam ahead: the rest takes longer", longer(40), ["minutes"], false],
    ["a traffic jam already behind: the time is lost", ride(60, 40, { min: 70, km: 20 }, { min: 30, km: 20 }), ["minutes"], false],
    ["a breakdown: the car stands still for 40 minutes", ride(60, 40, { min: 70, km: 20 }, { min: 30, km: 20 }), ["minutes"], false],
    ["a slow driver on a free road", ride(60, 40, { min: 66, km: 20 }, { min: 30, km: 20 }), ["minutes"], false],
    ["a detour, also the driver's own", ride(60, 40, { min: 40, km: 31 }, { min: 25, km: 20 }, { driverLeftRoute: true }), ["km"], true],
    ["both", longer(50, 15), ["minutes", "km"], false],
  ] as const)("%s", (_name, input, reasons, left) => {
    expect(longRideDue(ON, input)).toEqual({ due: true, reasons, why: null, driverLeftRoute: left });
  });
  it("'the driver left the route' is only told (ride log, admin): it never blocks and never triggers", () => {
    expect(longRideDue(ON, longer(40, 0, { driverLeftRoute: true }))).toMatchObject({ due: true, driverLeftRoute: true });
    expect(longRideDue(ON, longer(5, 1, { driverLeftRoute: true }))).toMatchObject({ due: false, driverLeftRoute: true });
    expect(longRideDue({ on: false }, longer(40, 0, { driverLeftRoute: true }))).toMatchObject({ due: false, driverLeftRoute: true });
  });
});

describe("the owner's limits: MORE than 35 minutes, or MORE than 10 km", () => {
  it.each([
    ["35 minutes exactly", longer(35), []],
    ["35 minutes and 1 second", { ...longer(35), secondsLeft: 65 * 60 + 1 }, ["minutes"]],
    ["36 minutes", longer(36), ["minutes"]],
    ["10.0 km exactly", longer(0, 10), []],
    ["10.1 km", longer(0, 10.1), ["km"]],
    ["10.1 km but quicker than planned", longer(-5, 10.1), ["km"]],
    ["as planned", longer(0), []],
    ["shorter", longer(-10, -5), []],
    ["40 % on a short ride with 12 minutes", ride(30, 15, { min: 10, km: 5 }, { min: 32, km: 10 }), []],
  ] as const)("%s", (_name, input, reasons) => {
    expect(longRideDue(ON, input)).toMatchObject({ due: reasons.length > 0, reasons, why: reasons.length > 0 ? null : "under_limits" });
  });
  it("the defaults: 35 min, 10 km, percent off (10 min when it is on), +50 %, asked once", () => {
    expect(LONG_RIDE_DEFAULTS).toEqual({ extraMinutes: 35, extraPercent: null, minDelayMinutes: 10, extraKm: 10, maxRaisePercent: 50, maxAsks: 1 });
  });
  it("every number is the zone's own; null switches one limit off", () => {
    expect(longRideDue({ on: true, extraMinutes: 20 }, longer(21)).reasons).toEqual(["minutes"]);
    expect(longRideDue({ on: true, extraMinutes: 50 }, longer(40)).due).toBe(false);
    expect(longRideDue({ on: true, extraMinutes: null }, longer(400)).due).toBe(false);
    expect(longRideDue({ on: true, extraKm: 5 }, longer(0, 5.1)).reasons).toEqual(["km"]);
    expect(longRideDue({ on: true, extraKm: null }, longer(0, 100)).due).toBe(false);
  });
  it("the percent limit, switched on by a zone: more than 30 %, and only above the smallest delay (10 minutes)", () => {
    const pct: LongRideSettings = { on: true, extraPercent: 30 };
    expect(longRideDue(pct, longer(18)).due).toBe(false);
    expect(longRideDue(pct, longer(19)).reasons).toEqual(["percent"]);
    const short = (min: number) => ride(20, 10, { min: 10, km: 5 }, { min: 10 + min, km: 5 });
    expect(longRideDue(pct, short(10)).due).toBe(false);
    expect(longRideDue(pct, short(11)).reasons).toEqual(["percent"]);
    expect(longRideDue({ ...pct, minDelayMinutes: 0 }, short(7)).reasons).toEqual(["percent"]);
    expect(longRideDue({ ...pct, minDelayMinutes: 60 }, longer(36)).reasons).toEqual(["minutes"]);
  });
});

describe("not counted: what the rider caused has its own price", () => {
  it("the rider's own stop: 40 minutes of waiting there give no message", () => {
    const stopped = ride(60, 40, { min: 70, km: 20 }, { min: 30, km: 20 }, { riderWaitSeconds: 40 * 60 });
    expect(longRideDue(ON, stopped)).toMatchObject({ due: false, why: "under_limits" });
  });
  it("only the waiting is taken out: 36 minutes of other delay on top still give the message", () => {
    expect(longRideDue(ON, ride(60, 40, { min: 106, km: 20 }, { min: 30, km: 20 }, { riderWaitSeconds: 40 * 60 })).reasons).toEqual(["minutes"]);
  });
  it("a new stop or destination: compared with the updated plan (90 min, 60 km), not the first one (60 min, 40 km)", () => {
    expect(longRideDue(ON, ride(90, 60, { min: 30, km: 20 }, { min: 70, km: 45 })).due).toBe(false);
    expect(longRideDue(ON, ride(90, 60, { min: 30, km: 20 }, { min: 96, km: 40 })).reasons).toEqual(["minutes"]);
  });
});

describe("how often, booked ahead, the switch, wrong numbers", () => {
  it("asked once by default; with 2, again only after an Accept", () => {
    for (const answer of ["accept", "continue", null] as const) expect(longRideDue(ON, longer(60, 0, { asks: [answer] }))).toMatchObject({ due: false, why: "asked_enough" });
    const two: LongRideSettings = { on: true, maxAsks: 2 };
    expect(longRideDue(two, longer(60, 0, { asks: ["accept"] })).due).toBe(true);
    expect(longRideDue(two, longer(60, 0, { asks: ["continue"] }))).toMatchObject({ due: false, why: "not_accepted" });
    expect(longRideDue(two, longer(60, 0, { asks: [null] }))).toMatchObject({ due: false, why: "not_accepted" });
    expect(longRideDue(two, longer(60, 0, { asks: ["accept", "accept"] }))).toMatchObject({ due: false, why: "asked_enough" });
  });
  it("booked ahead (or not known): never in version 1", () => {
    expect(longRideDue(ON, longer(60, 0, { bookedAhead: true }))).toMatchObject({ due: false, why: "booked_ahead" });
    expect(longRideDue(ON, longer(60, 0, { bookedAhead: undefined as never })).due).toBe(false);
  });
  it("off unless exactly true", () => {
    for (const on of [false, undefined, "true", 1]) expect(longRideDue({ on } as unknown as LongRideSettings, longer(60, 60))).toMatchObject({ due: false, why: "off" });
  });
  it("a wrong setting: no message", () => {
    for (const bad of [-1, NaN, Infinity, "5"]) {
      for (const key of ["extraMinutes", "extraPercent", "extraKm", "minDelayMinutes", "maxAsks"]) expect(longRideDue({ on: true, [key]: bad } as LongRideSettings, longer(60, 60)), `${key} ${bad}`).toMatchObject({ due: false, why: "bad_settings" });
    }
  });
  it("a number that is missing or wrong takes out its own line only", () => {
    for (const bad of [-1, NaN, Infinity, null, undefined]) {
      for (const key of ["secondsOnBoard", "secondsLeft", "riderWaitSeconds"]) expect(longRideDue(ON, { ...longer(60, 60), [key]: bad } as LongRideInput).reasons, `${key} ${bad}`).toEqual(["km"]);
      for (const key of ["metersOnBoard", "metersLeft", "plannedMeters"]) expect(longRideDue(ON, { ...longer(60, 60), [key]: bad } as LongRideInput).reasons, `${key} ${bad}`).toEqual(["minutes"]);
    }
    expect(longRideDue(ON, { ...longer(60, 60), plannedSeconds: 0, plannedMeters: 0 })).toMatchObject({ due: false, why: "not_known" });
  });
});

describe("the new price", () => {
  it.each([
    ["under the ceiling", 30_000, 38_000, 50, 38_000],
    ["at the ceiling", 30_000, 45_000, 50, 45_000],
    ["above the ceiling", 30_000, 90_000, 50, 45_000],
    ["an odd amount is cut down, never above +50 %", 333, 900, 50, 499],
    ["another ceiling", 30_000, 90_000, 12.5, 33_750],
    ["1.1 % is exact", 10_000, 90_000, 1.1, 10_110],
  ])("%s", (_name, agreed, more, pct, max) => {
    expect(longRideMaxPrice(agreed, more, pct)).toBe(max);
  });
  it("nothing to offer: no raise, the ceiling at 0, or a wrong number", () => {
    expect(longRideMaxPrice(30_000, 30_000, 50)).toBeNull();
    expect(longRideMaxPrice(30_000, 40_000, 0)).toBeNull();
    for (const bad of [-1, 1.5, NaN, Infinity]) {
      expect(longRideMaxPrice(bad, 40_000, 50)).toBeNull();
      expect(longRideMaxPrice(30_000, bad, 50)).toBeNull();
      expect(longRideMaxPrice(30_000, 40_000, 50, bad)).toBeNull();
    }
    expect(longRideMaxPrice(30_000, 40_000, NaN)).toBeNull();
  });
  it("a second ask needs a higher maximum than the accepted one, still at most +50 % of the AGREED price", () => {
    expect(longRideMaxPrice(30_000, 40_000, 50, 38_000)).toBe(40_000);
    expect(longRideMaxPrice(30_000, 38_000, 50, 38_000)).toBeNull();
    expect(longRideMaxPrice(30_000, 90_000, 50, 45_000)).toBeNull();
  });
  it("no answer or Continue the ride: the agreed price, whatever the ride really cost", () => {
    expect(longRideFinalPrice(30_000, null, 45_000, 60_000)).toBe(30_000);
    expect(longRideFinalPrice(30_000, "continue", 45_000, 60_000)).toBe(30_000);
    expect(longRideFinalPrice(30_000, "yes" as never, 45_000, 60_000)).toBe(30_000);
  });
  it("accepted: the real price, never above the accepted maximum, never below the agreed price", () => {
    expect(longRideFinalPrice(30_000, "accept", 45_000, 38_000)).toBe(38_000);
    expect(longRideFinalPrice(30_000, "accept", 45_000, 60_000)).toBe(45_000);
    expect(longRideFinalPrice(30_000, "accept", 45_000, 25_000)).toBe(30_000);
    expect(longRideFinalPrice(30_000, "accept", null, 38_000)).toBe(30_000);
    expect(longRideFinalPrice(30_000, "accept", 45_000, NaN)).toBe(30_000);
  });
});
