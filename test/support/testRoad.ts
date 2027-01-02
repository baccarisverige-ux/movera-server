import { onTestFinished } from "vitest";
import { ROAD_ACCESS, type RoadAccess } from "../../src/auth/routeAccess.js";

/**
 * For this one test: a road that only the test adds is stated as open, in the list every road must be in (`road`:
 * "GET /api/v1/…"). Called after the app is built, whose start refuses a line without a road; gone when the test ends.
 */
export function openTestRoad(road: string): void {
  const list = ROAD_ACCESS as Record<string, RoadAccess>;
  list[road] = { kind: "open", why: "only in this test" };
  onTestFinished(() => void delete list[road]);
}
