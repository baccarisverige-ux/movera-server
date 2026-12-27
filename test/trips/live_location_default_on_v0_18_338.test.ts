import { describe, expect, it } from "vitest";
import contract from "../../contracts/contract.json" with { type: "json" };
import { LIVE_LOCATION_DEFAULTS, liveLocationSetting } from "../../src/trips/liveLocation.js";

// v0.18.338 (owner 2026-12-27 "Rider + all places on"; Rules plan/PRIORITY.md T20 part 4 decided):
// share my location is ON by default. Only the default: a zone's own saved share is kept.
describe("v0.18.338 live location share default ON", () => {
  it("the default is ON and matches the contract copy", () => {
    expect(LIVE_LOCATION_DEFAULTS.share).toBe(true);
    expect((contract as unknown as { configDefaults: { liveLocationShare: boolean } }).configDefaults.liveLocationShare).toBe(true);
  });

  it("a zone without its own share gets ON; a zone's own saved value is kept", () => {
    expect(liveLocationSetting({}).share).toBe(true);
    expect(liveLocationSetting({ liveLocation: { adjustPickupMeters: 50 } }).share).toBe(true);
    expect(liveLocationSetting({ liveLocation: { share: "yes" } }).share).toBe(true);
    expect(liveLocationSetting({ liveLocation: { share: false } }).share).toBe(false);
    expect(liveLocationSetting({ liveLocation: { share: true } }).share).toBe(true);
  });
});
