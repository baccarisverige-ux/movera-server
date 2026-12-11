import { describe, expect, it } from "vitest";
import { bearingDeg, flatMeters, RoadSet, turnDeg, type RoadPoint } from "../../../src/maps/roads/graph.js";
import { fixtureGraph, town, townXY } from "../../support/roadFixture.js";

/** Map cars on roads: the road graph's answers on the made-up test town (a 200 m street grid round the centre). */
const graph = fixtureGraph();
/** The end of a road piece that lies in the given compass direction from its other end. */
const endTowards = (p: RoadPoint, bearing: number): number => (turnDeg(bearingDeg(graph.node(p.from), graph.node(p.to)), bearing) < 90 ? p.to : p.from);

describe("nearest road", () => {
  it("snaps a point to the closest street within the limit", () => {
    const snap = graph.nearest(town(50, 12), 40)!;
    expect(snap.meters).toBeCloseTo(12, 0);
    expect(townXY(snap).x).toBeCloseTo(50, 0);
    expect(townXY(snap).y).toBeCloseTo(0, 0);
    expect(graph.nearest(town(100, 60), 40)).toBeNull();
    expect(graph.nearest(town(100, 60), 80)!.meters).toBeCloseTo(60, 0);
    // Far outside the file's box, not a number, a zero limit: no road, no error.
    expect(graph.nearest({ lat: 48.85, lng: 2.35 }, 500)).toBeNull();
    expect(graph.nearest({ lat: Number.NaN, lng: 18 }, 40)).toBeNull();
    expect(graph.nearest(town(0, 0), 0)).toBeNull();
  });

  it("with a heading, prefers the street that runs that way near a corner", () => {
    // 6 m north of the east-west street and 9 m east of the north-south avenue.
    const corner = town(9, 6);
    expect(Math.abs(townXY(graph.nearest(corner, 40)!).y)).toBeLessThan(0.5);
    const northbound = graph.nearest(corner, 40, 2)!;
    expect(Math.abs(townXY(northbound).x)).toBeLessThan(0.5);
    const southbound = graph.nearest(corner, 40, 181)!;
    expect(Math.abs(townXY(southbound).x)).toBeLessThan(0.5);
    expect(Math.abs(townXY(graph.nearest(corner, 40, 92)!).y)).toBeLessThan(0.5);
  });

  it("gives the same answer every time (ties included)", () => {
    const junction = town(200, 200);
    const first = graph.nearest(junction, 40)!;
    for (let i = 0; i < 20; i++) expect(graph.nearest(junction, 40)).toEqual(first);
  });
});

describe("walking along the road", () => {
  it("stops exactly at the asked straight-line distance, straight through junctions", () => {
    const start = graph.nearest(town(-150, 0), 10)!;
    for (const meters of [100, 137.5, 200, 399]) {
      const end = graph.walk(start, endTowards(start, 90), start, meters, 1200)!;
      expect(flatMeters(start, end)).toBeCloseTo(meters, 1);
      expect(townXY(end).y).toBeCloseTo(0, 0);
      expect(townXY(end).x).toBeCloseTo(-150 + meters, 0);
      expect(end.roadMeters).toBeCloseTo(meters, 0);
      const west = graph.walk(start, endTowards(start, 270), start, meters, 1200)!;
      expect(townXY(west).x).toBeCloseTo(-150 - meters, 0);
    }
  });

  it("measures the straight line from the given point, not from the road", () => {
    // The car is 30 m off the street; 150 m straight-line is 147 m along it.
    const car = town(-150, 30);
    const start = graph.nearest(car, 40)!;
    const end = graph.walk(start, endTowards(start, 90), car, 150, 1200)!;
    expect(flatMeters(car, end)).toBeCloseTo(150, 1);
    expect(end.roadMeters).toBeCloseTo(Math.sqrt(150 ** 2 - 30 ** 2), 0);
  });

  it("follows a curve and still ends at the exact straight-line distance", () => {
    const start = graph.nearest(town(600, 560), 10)!;
    const end = graph.walk(start, endTowards(start, 0), start, 180, 1200)!;
    expect(flatMeters(start, end)).toBeCloseTo(180, 1);
    // 40 m to the corner, then on to the curve (the straightest way on): the road is longer than the straight line.
    expect(end.roadMeters).toBeGreaterThan(181);
    expect(townXY(end).x).toBeGreaterThan(605);
  });

  it("takes the straightest road at a junction unless a chooser picks another", () => {
    const start = graph.nearest(town(-50, 0), 10)!;
    const asked: number[] = [];
    const turnLeft = graph.walk(start, endTowards(start, 90), start, 150, 1200, (node, options, straightest) => {
      asked.push(options.length);
      const here = graph.node(node);
      const north = options.findIndex((n) => turnDeg(bearingDeg(here, graph.node(n)), 0) < 10);
      return north >= 0 ? north : straightest;
    })!;
    // 50 m east to the junction, then north until 150 m from the start.
    expect(asked[0]).toBe(3);
    expect(townXY(turnLeft).x).toBeCloseTo(0, 0);
    expect(townXY(turnLeft).y).toBeCloseTo(Math.sqrt(150 ** 2 - 50 ** 2), 0);
    // A chooser that answers nonsense gets the straightest road.
    const nonsense = graph.walk(start, endTowards(start, 90), start, 150, 1200, () => 99)!;
    expect(townXY(nonsense).y).toBeCloseTo(0, 0);
  });

  it("gives up at a dead end, past the road limit, or when the start is already too far", () => {
    const lone = graph.nearest(town(2575, 0), 10)!;
    expect(graph.walk(lone, lone.to, lone, 100, 1200)).toBeNull();
    expect(graph.walk(lone, lone.from, lone, 100, 1200)).toBeNull();
    expect(graph.walk(lone, lone.to, lone, 60, 1200)).not.toBeNull();
    const sac = graph.nearest(town(0, 630), 10)!;
    expect(graph.walk(sac, endTowards(sac, 0), sac, 100, 1200)).toBeNull();
    const start = graph.nearest(town(-150, 0), 10)!;
    expect(graph.walk(start, endTowards(start, 90), start, 300, 250)).toBeNull();
    expect(graph.walk(start, endTowards(start, 90), town(-150, 500), 100, 1200)).toBeNull();
    expect(graph.walk(start, 999_999, start, 100, 1200)).toBeNull();
  });

  it("gives the road behind a point as a short line", () => {
    const start = graph.nearest(town(-150, 0), 10)!;
    const line = graph.follow(start, endTowards(start, 270), 120, 8);
    expect(line[0]).toEqual({ lat: start.lat, lng: start.lng });
    const last = townXY(line.at(-1)!);
    expect(last.x).toBeCloseTo(-270, 0);
    expect(last.y).toBeCloseTo(0, 0);
    expect(line.length).toBeLessThanOrEqual(8);
    // On the curve the point limit holds, and a blind end stops the line early.
    const curve = graph.nearest(town(600, 600), 10)!;
    expect(graph.follow(curve, endTowards(curve, 45), 400, 4)).toHaveLength(4);
    const sac = graph.nearest(town(0, 630), 10)!;
    const short = graph.follow(sac, endTowards(sac, 0), 120, 8);
    expect(flatMeters(short[0]!, short.at(-1)!)).toBeCloseTo(30, 0);
    expect(graph.follow(start, endTowards(start, 270), 0, 8)).toHaveLength(1);
  });
});

describe("several areas", () => {
  it("answers a point from the area whose box holds it", () => {
    const set = new RoadSet([{ name: "town", graph }]);
    expect(set.empty).toBe(false);
    expect(set.at(town(0, 0))).toBe(graph);
    expect(set.at({ lat: 48.85, lng: 2.35 })).toBeNull();
    expect(new RoadSet([]).empty).toBe(true);
    expect(new RoadSet([]).at(town(0, 0))).toBeNull();
  });
});
