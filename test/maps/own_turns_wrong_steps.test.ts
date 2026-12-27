import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stepsForDriver } from "../../src/maps/ownTurns/steps.js";

/**
 * contract.json#ownTurns.wrongSteps (PRIORITY.md row T5): a wrong roundabout exit, a turn said on the wrong side and an
 * unsaid choice never reach the driver. Silenced = the step's arrow and words go and its piece of line joins the step
 * before (the line stays whole); repaired = an unsaid choice gets its own step, with the words the app already has.
 *
 * test/fixtures/ownTurns/osrm_steps.json: steps of answers recorded by the route server proof (OSRM v26.11.0, kept
 * in plan/reports/OSRM-PROOF-2026-12-26/2b-places.json.xz; names left out), © OpenStreetMap contributors (ODbL).
 * Every other answer here is a fake. No real route server is asked.
 */
type Json = Record<string, unknown>;
const recorded = JSON.parse(readFileSync(new URL("../fixtures/ownTurns/osrm_steps.json", import.meta.url), "utf8")) as Record<string, Json[]>;
const types = (steps: Json[]) => steps.map((s) => `${(s["maneuver"] as Json)["type"]}${(s["maneuver"] as Json)["modifier"] ? " " + String((s["maneuver"] as Json)["modifier"]) : ""}`);
const metres = (steps: Json[]) => Math.round(steps.reduce((sum, s) => sum + (s["distance"] as number), 0) * 10) / 10;
const points = (steps: Json[]) => steps.flatMap((s, i) => ((s["geometry"] as { coordinates: number[][] }).coordinates).slice(i === 0 ? 0 : 1));

// A small fake roundabout. Bearings in degrees; `in` = the road the car comes from, `out` = the road it takes.
const P = (lng: number, lat: number) => [lng, lat];
const line = (...pts: number[][]) => ({ type: "LineString", coordinates: pts });
const x = (location: number[], bearings: number[], entry: boolean[], inn: number | undefined, out: number) => ({ location, bearings, entry, ...(inn === undefined ? {} : { in: inn }), out });
const depart = { name: "Rue A", distance: 100, geometry: line(P(2.3, 48.8), P(2.3, 48.8009)), maneuver: { type: "depart", location: P(2.3, 48.8), bearing_before: 0, bearing_after: 0 }, intersections: [x(P(2.3, 48.8), [0], [true], undefined, 0)] };
const arrive = { name: "Rue C", distance: 0, geometry: line(P(2.3012, 48.8014), P(2.3012, 48.8014)), maneuver: { type: "arrive", location: P(2.3012, 48.8014), bearing_before: 90, bearing_after: 0 }, intersections: [x(P(2.3012, 48.8014), [270], [true], 0, 0)] };
/** Enter at a1, pass the points of `mids`, leave at the exit point; `exit` = the number said. */
function roundabout(exit: number, mids: ReturnType<typeof x>[], exitNode: ReturnType<typeof x>, entryNode = x(P(2.3, 48.8009), [180, 60], [false, true], 0, 1)) {
  return [
    depart,
    { name: "Place B", distance: 40, geometry: line(P(2.3, 48.8009), P(2.3004, 48.8012), P(2.3008, 48.8013)), maneuver: { type: "roundabout", modifier: "right", exit, location: P(2.3, 48.8009), bearing_before: 0, bearing_after: 60 }, intersections: [entryNode, ...mids] },
    { name: "Rue C", distance: 30, geometry: line(P(2.3008, 48.8013), P(2.3012, 48.8014)), maneuver: { type: "exit roundabout", modifier: "right", exit, location: P(2.3008, 48.8013), bearing_before: 90, bearing_after: 80 }, intersections: [exitNode] },
    arrive,
  ];
}
// On the circle: the circle comes in from 240 and goes on to 120; a road out at 30 is an exit; a road in only is not.
const passOut = x(P(2.3004, 48.8012), [240, 120, 30], [false, true, true], 0, 1);
const passIn = x(P(2.3004, 48.8012), [240, 120, 30], [false, true, false], 0, 1);
const passTwoOut = x(P(2.3004, 48.8012), [240, 120, 30, 10], [false, true, true, true], 0, 1);
const exitAt = x(P(2.3008, 48.8013), [270, 150, 80], [false, true, true], 0, 2);
const exitAtTwo = x(P(2.3008, 48.8013), [270, 150, 80, 40], [false, true, true, true], 0, 2);

describe("a roundabout exit is said only when the answer confirms it", () => {
  it("a confirmed number goes out unchanged (one exit passed, the second taken)", () => {
    expect(types(stepsForDriver(roundabout(2, [passOut], exitAt)))).toEqual(["depart", "roundabout right", "exit roundabout right", "arrive"]);
    expect(types(stepsForDriver(roundabout(1, [passIn], exitAt)))).toEqual(["depart", "roundabout right", "exit roundabout right", "arrive"]);
  });
  it("a road out that the number leaves out (a service road, OSRM's own count) silences the roundabout and its exit", () => {
    const out = stepsForDriver(roundabout(1, [passOut], exitAt));
    expect(types(out)).toEqual(["depart", "arrive"]);
    expect(metres(out)).toBe(170);
    expect(points(out)).toEqual(points(roundabout(1, [passOut], exitAt)));
  });
  it("two roads out at one point counted as one (Place de Wagram): silenced", () => {
    expect(types(stepsForDriver(roundabout(2, [passTwoOut], exitAt)))).toEqual(["depart", "arrive"]);
  });
  it("another road out at the point of the exit, which comes first cannot be told: silenced", () => {
    expect(types(stepsForDriver(roundabout(1, [], exitAtTwo)))).toEqual(["depart", "arrive"]);
  });
  it("a road the car may not take (a private driveway) counted in the number: silenced", () => {
    expect(types(stepsForDriver(roundabout(2, [passIn], exitAt)))).toEqual(["depart", "arrive"]);
  });
  it("a road at the very point where the car comes in may be counted or not, as the route server says (it was right in all 45 places)", () => {
    const entry = x(P(2.3, 48.8009), [180, 60, 300], [false, true, true], 0, 1);
    for (const exit of [1, 2]) expect(types(stepsForDriver(roundabout(exit, [], exitAt, entry)))).toEqual(["depart", "roundabout right", "exit roundabout right", "arrive"]);
    expect(types(stepsForDriver(roundabout(3, [], exitAt, entry)))).toEqual(["depart", "arrive"]);
  });
  it("without the points of the circle nothing can be confirmed: silenced", () => {
    const steps = roundabout(1, [], exitAt).map((s) => (String((s.maneuver as Json)["type"]).includes("roundabout") ? { ...s, intersections: undefined } : s));
    expect(types(stepsForDriver(steps as Json[]))).toEqual(["depart", "arrive"]);
  });
  it("a rotary the same; a roundabout turn (a small circle said as a turn) is not a number", () => {
    const rotary = roundabout(1, [passOut], exitAt).map((s) => ({ ...s, maneuver: { ...(s.maneuver as Json), type: String((s.maneuver as Json)["type"]).replace("roundabout", "rotary") } }));
    expect(types(stepsForDriver(rotary))).toEqual(["depart", "arrive"]);
    const turn = [depart, { ...roundabout(1, [], exitAt)[1]!, maneuver: { type: "roundabout turn", modifier: "left", location: P(2.3, 48.8009), bearing_before: 0, bearing_after: 270 }, intersections: [] }, arrive];
    expect(types(stepsForDriver(turn as Json[]))).toEqual(["depart", "roundabout turn left", "arrive"]);
  });
});

describe("a turn said on the wrong side is silenced", () => {
  it("Avenue de La Rabta (recorded): 'slight left' where the line and the bearings go right: silenced, the line stays", () => {
    const steps = recorded["rabta"]!;
    expect(types(steps)).toEqual(["turn right", "turn slight left", "new name straight"]);
    const out = stepsForDriver(steps);
    expect(types(out)).toEqual(["turn right", "new name straight"]);
    expect(metres(out)).toBe(metres(steps));
    expect(points(out)).toEqual(points(steps));
  });
  it("a side that only the bearings contradict, while the line agrees, stays (recorded, Tunis and Stockholm)", () => {
    expect(types(stepsForDriver(recorded["continueLine"]!))).toEqual(["new name straight", "continue slight left"]);
    expect(types(stepsForDriver(recorded["stoLeft"]!)).slice(1)).toEqual(["turn left"]);
  });
  it("a joining keeps its side: it tells where the roads join, not where the car turns (recorded)", () => {
    expect(types(stepsForDriver(recorded["merge"]!)).slice(1)).toEqual(["merge slight left"]);
  });
});

describe("an unsaid choice gets its own step", () => {
  // One step of 300 m along Rue V; 150 m in, the route turns left (bearing 0 -> 270) while a road goes straight on (0).
  const choice = (bearings: number[], entry: boolean[], out: number) => [
    depart,
    {
      name: "Rue V", distance: 300, geometry: line(P(2.3, 48.8009), P(2.3, 48.80225), P(2.298, 48.80225)),
      maneuver: { type: "turn", modifier: "left", location: P(2.3, 48.8009), bearing_before: 90, bearing_after: 0 },
      intersections: [x(P(2.3, 48.8009), [270, 0, 90], [true, true, false], 2, 1), x(P(2.3, 48.80225), bearings, entry, 0, out)],
    },
    arrive,
  ];
  it("a real choice 150 m after the last word (49.007409,1.899246): a turn left into the same street, where it is", () => {
    const out = stepsForDriver(choice([180, 0, 270], [false, true, true], 2));
    expect(types(out)).toEqual(["depart", "turn left", "turn left", "arrive"]);
    expect(out[2]).toMatchObject({ name: "Rue V", maneuver: { type: "turn", modifier: "left", location: P(2.3, 48.80225), bearing_before: 0, bearing_after: 270 } });
    expect(Math.round(out[1]!["distance"] as number) + Math.round(out[2]!["distance"] as number)).toBe(300);
    expect(points(out)).toEqual(points(choice([180, 0, 270], [false, true, true], 2)));
  });
  it("a bend with no other road, or another road the car may not take, stays one step", () => {
    expect(types(stepsForDriver(choice([180, 270], [false, true], 1)))).toEqual(["depart", "turn left", "arrive"]);
    expect(types(stepsForDriver(choice([180, 0, 270], [false, false, true], 2)))).toEqual(["depart", "turn left", "arrive"]);
  });
  it("a gentle bend (under 45 degrees) stays one step", () => {
    expect(types(stepsForDriver(choice([180, 0, 330], [false, true, true], 2)))).toEqual(["depart", "turn left", "arrive"]);
  });
});
