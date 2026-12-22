import { describe, expect, it } from "vitest";
import { longRideCause, longRideDue, longRideFinalPrice, longRideMaxPrice, trafficDelaySeconds, type LongRideInput, type LongRideSettings } from "../../src/rules/longRide.js";

/** Plan job 21: the owner's rule (20 min or 30 %, whichever first, or 5 km; at most +50 %) with Fable's changes 1-6. */
const OWNER: LongRideSettings = { on: true, extraMinutes: 20, extraPercent: 30, extraKm: 5, maxRaisePercent: 50, trafficJamCounts: true };
/** A ride planned at `plannedMin`, on its route, delayed `delayMin` by traffic; the map sends it `mapKm` longer. */
const ride = (plannedMin: number, delayMin: number, mapKm = 0, more: Partial<LongRideInput> = {}): LongRideInput => ({
  bookedAhead: false,
  plannedSeconds: plannedMin * 60,
  trafficDelaySeconds: delayMin * 60,
  mapSource: "live",
  mapExtraMeters: mapKm * 1000,
  mapAskedOnRoute: true,
  offRouteSinceBoarding: false,
  riderChangedRoute: false,
  knownIncident: false,
  asks: [],
  ...more,
});
const LONG = ride(30, 120, 60);

describe("1 the delay is the traffic ahead, not the time the ride has taken", () => {
  const plan = { plannedSeconds: 3600, plannedMeters: 30_000 };
  it("live time for the rest minus the planned time for that same rest", () => {
    // Half the way left: 30 planned minutes; the map says 50.
    expect(trafficDelaySeconds({ ...plan, metersLeft: 15_000, liveSecondsLeft: 3000 })).toBe(1200);
  });
  it("a slow driver on a free road adds nothing, however late he is", () => {
    expect(trafficDelaySeconds({ ...plan, metersLeft: 15_000, liveSecondsLeft: 1800 })).toBe(0);
    expect(longRideDue(OWNER, ride(60, 0)).due).toBe(false);
  });
  it("a faster road ahead is no delay; a wrong or missing number is unknown", () => {
    expect(trafficDelaySeconds({ ...plan, metersLeft: 15_000, liveSecondsLeft: 900 })).toBe(0);
    for (const bad of [0, -1, NaN, Infinity, undefined]) {
      expect(trafficDelaySeconds({ ...plan, metersLeft: 15_000, liveSecondsLeft: bad as number })).toBeNull();
      expect(trafficDelaySeconds({ ...plan, plannedMeters: bad as number, metersLeft: 15_000, liveSecondsLeft: 900 })).toBeNull();
      expect(trafficDelaySeconds({ ...plan, metersLeft: bad as number, liveSecondsLeft: 900 })).toBeNull();
    }
    expect(longRideDue(OWNER, ride(30, 0, 0, { trafficDelaySeconds: null })).due).toBe(false);
  });
});

describe("the limits", () => {
  it.each([
    ["40 min ride: 30 % (12 min) comes before 20 min", ride(40, 12), ["percent"]],
    ["1 s under 30 %", ride(40, 0, 0, { trafficDelaySeconds: 719 }), []],
    ["100 min ride: 20 min comes before 30 %", ride(100, 20), ["minutes"]],
    ["1 s under 20 min", ride(100, 0, 0, { trafficDelaySeconds: 1199 }), []],
    ["both", ride(60, 25), ["minutes", "percent"]],
    ["5 km longer on the map", ride(60, 0, 5), ["km"]],
    ["1 m under 5 km", ride(60, 0, 0, { mapExtraMeters: 4999 }), []],
    ["all three", ride(60, 30, 8), ["minutes", "percent", "km"]],
    ["as planned", ride(60, 0), []],
  ])("%s", (_name, input, reasons) => {
    expect(longRideDue(OWNER, input)).toMatchObject({ due: reasons.length > 0, reasons });
  });
  it("every number is the zone's own; null switches one limit off", () => {
    expect(longRideDue({ ...OWNER, extraMinutes: 50, extraPercent: null }, ride(100, 49)).due).toBe(false);
    expect(longRideDue({ ...OWNER, extraMinutes: 50, extraPercent: null }, ride(100, 50)).reasons).toEqual(["minutes"]);
    expect(longRideDue({ ...OWNER, extraKm: 2 }, ride(60, 0, 2)).reasons).toEqual(["km"]);
    expect(longRideDue({ ...OWNER, extraMinutes: null, extraPercent: null, extraKm: null }, LONG).due).toBe(false);
  });
});

describe("2 unexpected only when everything holds", () => {
  it.each([
    ["all holds", {}, "unexpected"],
    ["the map gave only an estimate", { mapSource: "estimate" }, "unknown"],
    ["the map source is missing", { mapSource: undefined }, "unknown"],
    ["off the route once since boarding", { offRouteSinceBoarding: true }, "driver_detour"],
    ["off the route is not known", { offRouteSinceBoarding: undefined }, "driver_detour"],
    ["the rider changed the route", { riderChangedRoute: true }, "rider_change"],
    ["a rider's change is not known", { riderChangedRoute: undefined }, "rider_change"],
    ["off the route AND a jam", { offRouteSinceBoarding: true, knownIncident: true }, "driver_detour"],
  ] as const)("%s", (_name, more, cause) => {
    const input = { ...LONG, ...more } as LongRideInput;
    expect(longRideCause(input)).toBe(cause);
    expect(longRideDue(OWNER, input)).toMatchObject(cause === "unexpected" ? { due: true, why: null } : { due: false, reasons: [], why: cause });
  });
});

describe("3 km count only from a map answer taken on the route", () => {
  it("taken off the route, not known, or no answer: the km do not count", () => {
    expect(longRideDue(OWNER, ride(60, 0, 40, { mapAskedOnRoute: false })).due).toBe(false);
    expect(longRideDue(OWNER, ride(60, 0, 40, { mapAskedOnRoute: undefined as never })).due).toBe(false);
    expect(longRideDue(OWNER, ride(60, 0, 0, { mapExtraMeters: null })).due).toBe(false);
  });
});

describe("4 the smallest delay for the percent limit", () => {
  it("default 10 minutes: a 10-minute ride is not asked at 3 minutes, nor at exactly 10", () => {
    expect(longRideDue(OWNER, ride(10, 3)).due).toBe(false);
    expect(longRideDue(OWNER, ride(10, 10)).due).toBe(false);
    expect(longRideDue(OWNER, ride(10, 0, 0, { trafficDelaySeconds: 601 })).reasons).toEqual(["percent"]);
  });
  it("the zone's own number, 0 = no smallest delay; it never touches the minutes or the km limit", () => {
    expect(longRideDue({ ...OWNER, minDelayMinutes: 0 }, ride(10, 3)).reasons).toEqual(["percent"]);
    expect(longRideDue({ ...OWNER, minDelayMinutes: 15 }, ride(40, 14)).due).toBe(false);
    expect(longRideDue({ ...OWNER, minDelayMinutes: 60 }, ride(100, 20)).reasons).toEqual(["minutes"]);
    expect(longRideDue({ ...OWNER, minDelayMinutes: 60 }, ride(100, 0, 5)).reasons).toEqual(["km"]);
  });
});

describe("5 how often it asks", () => {
  it("default once", () => {
    for (const answer of ["accept", "continue", null] as const) expect(longRideDue(OWNER, { ...LONG, asks: [answer] })).toMatchObject({ due: false, why: "asked_enough" });
  });
  it("with 2: again only after an Accept, never after Continue or no answer", () => {
    const two = { ...OWNER, maxAsks: 2 };
    expect(longRideDue(two, { ...LONG, asks: ["accept"] }).due).toBe(true);
    expect(longRideDue(two, { ...LONG, asks: ["continue"] })).toMatchObject({ due: false, why: "not_accepted" });
    expect(longRideDue(two, { ...LONG, asks: [null] })).toMatchObject({ due: false, why: "not_accepted" });
    expect(longRideDue(two, { ...LONG, asks: ["accept", "accept"] })).toMatchObject({ due: false, why: "asked_enough" });
    expect(longRideDue({ ...OWNER, maxAsks: 0 }, LONG)).toMatchObject({ due: false, why: "asked_enough" });
  });
  it("a second ask needs a higher maximum than the accepted one, still at most +50 % of the AGREED price", () => {
    expect(longRideMaxPrice(30_000, 40_000, 50, 38_000)).toBe(40_000);
    expect(longRideMaxPrice(30_000, 38_000, 50, 38_000)).toBeNull();
    expect(longRideMaxPrice(30_000, 90_000, 50, 45_000)).toBeNull();
  });
});

describe("6 rides booked ahead, the switch, wrong settings", () => {
  it("booked ahead (or not known): never in version 1", () => {
    expect(longRideDue(OWNER, { ...LONG, bookedAhead: true })).toMatchObject({ due: false, why: "booked_ahead" });
    expect(longRideDue(OWNER, { ...LONG, bookedAhead: undefined as never }).due).toBe(false);
  });
  it("switched off, or not exactly true: never", () => {
    for (const on of [false, undefined, "true", 1]) expect(longRideDue({ ...OWNER, on } as unknown as LongRideSettings, LONG)).toMatchObject({ due: false, why: "off" });
  });
  it("a wrong setting or a missing plan: no message", () => {
    for (const bad of [-1, NaN, Infinity, "5"]) {
      for (const key of ["extraMinutes", "extraPercent", "extraKm", "minDelayMinutes", "maxAsks"]) expect(longRideDue({ ...OWNER, [key]: bad } as LongRideSettings, LONG), `${key} ${bad}`).toMatchObject({ due: false, why: "bad_settings" });
      expect(longRideDue(OWNER, { ...LONG, plannedSeconds: bad } as LongRideInput).due).toBe(false);
    }
  });
});

describe("the owner's open question: does a normal traffic jam count?", () => {
  it("not answered = no message, and the result says so", () => {
    const { trafficJamCounts: _open, ...rest } = OWNER;
    void _open;
    expect(longRideDue(rest as LongRideSettings, LONG)).toMatchObject({ due: false, why: "traffic_jam_not_decided" });
    expect(longRideDue({ ...OWNER, trafficJamCounts: null }, LONG)).toMatchObject({ due: false, why: "traffic_jam_not_decided" });
  });
  it("no: a delay counts only with a known incident; yes: every delay counts", () => {
    const no = { ...OWNER, trafficJamCounts: false };
    expect(longRideDue(no, ride(60, 30)).due).toBe(false);
    expect(longRideDue(no, ride(60, 30, 0, { knownIncident: true })).due).toBe(true);
    expect(longRideDue(OWNER, ride(60, 30)).due).toBe(true);
  });
  it("no: the map's longer way may only go around a jam, so the km need the incident too", () => {
    const no = { ...OWNER, trafficJamCounts: false };
    expect(longRideDue(no, ride(60, 0, 8)).due).toBe(false);
    expect(longRideDue(no, ride(60, 0, 8, { knownIncident: true })).reasons).toEqual(["km"]);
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
  ])("%s", (_name, agreed, longer, pct, max) => {
    expect(longRideMaxPrice(agreed, longer, pct)).toBe(max);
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
