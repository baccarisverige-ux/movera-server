import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fable rounds 1-5 (route-eta-2026-12-01): every server BLOCKER has a named regression test. This index fails if one
 * of them is renamed or deleted, so a blocker can never lose its guard silently. The behaviour itself is asserted in
 * the named test (each fails before its fix).
 */
const BLOCKERS: Array<[string, string, string]> = [
  ["R1-1 multi-stop: car -> next stop got empty geometry", "test/maps/route_eta_review.test.ts", "multi-stop: the driver's ask car -> next stop gets the stored road line cut at the stop (never empty)"],
  ["R1-2 POST /routes drained the re-route budget", "test/trips/route_eta_round3.test.ts", "1,990 quotes asked: quotes stop at 1,000; the pickup route and re-routes still go out"],
  ["R1 wrong-way only unit-tested (tick-driven now)", "test/maps/route_eta_review.test.ts", "wrong way ON the line (U-turn), driven by the real ETA ticks: a new Google route and a new leg version"],
  ["R1 POST /routes straight line (no Google)", "test/maps/route_eta_post_routes_google.test.ts", "answers the Google road line (more than 2 points), once per leg"],
  ["R2 old apps must still get points", "test/maps/route_eta_post_routes_google.test.ts", "an older app build (X-Contract-Version < 0.18.194) still gets the asked points, never an empty list it may index"],
  ["R3 reroutesPerTrip counts re-routes only", "test/maps/route_eta_review.test.ts", "round 3: reroutesPerTrip counts re-routes ONLY: 0 = no re-route even with base calls left"],
  ["R3 driver's route write lost to the tick", "test/maps/route_eta_review.test.ts", "round 3: the driver's route ask keeps its write when the tick rewrote the follow fields meanwhile"],
  ["R4 re-route count restarted at boarding", "test/maps/route_eta_review.test.ts", "round 4: cap 1, one re-route before boarding: the re-route after boarding is refused"],
  ["R4 re-route count restarted at a driver change", "test/maps/route_eta_review.test.ts", "round 4: the trip's re-route count survives an eta_route reset (driver change)"],
  ["R5 new driver got no pickup route after 2 re-routes", "test/maps/route_eta_review.test.ts", "round 5: 2 re-routes, then a driver change: the new driver gets a Google pickup route"],
  ["R5 4th driver got no pickup route", "test/maps/route_eta_review.test.ts", "round 5: a 4th driver after 3 driver changes still gets a pickup route"],
  ["R6 no safety ceiling on a runaway trip", "test/maps/route_eta_review.test.ts", "round 6: the safety ceiling stops call 21 (first routes included)"],
  ["R6 parallel re-routes overshot the cap", "test/maps/route_eta_review.test.ts", "round 6: parallel re-route claims at 7 of 8 make exactly 1 call"],
  ["R7 an old maxCallsPerTrip 4 broke publish", "test/config/config.test.ts", "publish an old draft with maxCallsPerTrip 4: 200, effective 20"],
  ["R7 an old maxCallsPerTrip 4 broke restore", "test/config/config.test.ts", "restore an old published version with maxCallsPerTrip 4: 200, effective 20"],
  ["R7 an answered call lost to the store was given back", "test/maps/route_eta_review.test.ts", "round 7: a Google call whose store loses the race still counts under the ceiling"],
  ["E2E whole trip scenario", "test/e2e/trip_scenario_route_eta.test.ts", "quote to drop-off: road line always, version grows, google ETA, re-routes per trip, cap kept"],
];

describe("Fable blockers: each has its named regression test", () => {
  for (const [blocker, file, title] of BLOCKERS) {
    it(blocker, () => {
      const src = readFileSync(file, "utf8");
      const at = src.indexOf(JSON.stringify(title).slice(1, -1));
      expect(at, `${file} must keep: ${title}`).toBeGreaterThan(-1);
      // Fable round 6: the named test runs (no .skip / .todo / .only-elsewhere marker on it) and asserts something.
      const head = src.slice(Math.max(0, src.lastIndexOf("\n", at)), at);
      expect(head, `${title}: not skipped`).toMatch(/\bit\("$/);
      const next = src.slice(at).search(/\n\s*(it|test|describe)(\.\w+)?\(/);
      const body = next === -1 ? src.slice(at) : src.slice(at, at + next);
      expect((body.match(/\bexpect\(/g) ?? []).length, `${title}: at least 1 expect`).toBeGreaterThan(0);
    });
  }
});
