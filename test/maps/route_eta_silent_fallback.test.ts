import { describe, expect, it } from "vitest";
import { noteSilentFallback, setSilentFallbackLog } from "../../src/maps/liveTraffic.js";

// Review round 2 (silent fallbacks): a zone without Google road lines logs one warn line per hour, never silently.
describe("silent fallback log", () => {
  it("one line per zone and reason per hour", () => {
    const lines: unknown[] = [];
    setSilentFallbackLog({ warn: (data) => lines.push(data) });
    noteSilentFallback("Zx", "live_traffic_off", 1_000);
    noteSilentFallback("Zx", "live_traffic_off", 2_000);
    noteSilentFallback("Zx", "road_lines_off", 2_000);
    noteSilentFallback("Zx", "live_traffic_off", 3_700_000);
    expect(lines).toEqual([
      { googleRoutes: "silent_fallback", zoneId: "Zx", reason: "live_traffic_off" },
      { googleRoutes: "silent_fallback", zoneId: "Zx", reason: "road_lines_off" },
      { googleRoutes: "silent_fallback", zoneId: "Zx", reason: "live_traffic_off" },
    ]);
    setSilentFallbackLog(undefined);
  });
});
