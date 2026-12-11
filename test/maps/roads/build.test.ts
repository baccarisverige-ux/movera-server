import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { keptWay, onewayOf, RoadBuilder, waysOfOsmJson } from "../../../src/maps/roads/build.js";
import { buildArea, widen } from "../../../src/maps/roads/buildCli.js";
import { parseRoadFile, serializeRoadData, sha256Hex } from "../../../src/maps/roads/format.js";
import { flatMeters, RoadGraph } from "../../../src/maps/roads/graph.js";
import { readPbf } from "../../../src/maps/roads/pbf.js";
import { writePbf, type PbfNode, type PbfWay } from "../../support/pbfWriter.js";
import { FIXTURE_BIN, FIXTURE_BOX, FIXTURE_JSON, fixtureBytes, fixtureDocument, fixtureGraph, town } from "../../support/roadFixture.js";

/** Map cars on roads: the offline build (src/maps/roads/build.ts, pbf.ts, buildCli.ts) on the made-up test town. */

describe("which ways become roads", () => {
  it("keeps the roads cars drive on and drops the rest", () => {
    for (const highway of ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street", "motorway_link", "primary_link"]) expect(keptWay({ highway })).toBe(true);
    for (const highway of ["service", "track", "pedestrian", "footway", "cycleway", "path", "construction", "proposed", "steps", "bus_guideway"]) expect(keptWay({ highway })).toBe(false);
    expect(keptWay({})).toBe(false);
    expect(keptWay({ highway: "residential", access: "private" })).toBe(false);
    expect(keptWay({ highway: "residential", access: "no" })).toBe(false);
    expect(keptWay({ highway: "residential", access: "no", motor_vehicle: "yes" })).toBe(true);
    expect(keptWay({ highway: "residential", motor_vehicle: "no" })).toBe(false);
    expect(keptWay({ highway: "residential", motorcar: "private" })).toBe(false);
    expect(keptWay({ highway: "residential", area: "yes" })).toBe(false);
    expect(keptWay({ highway: "residential", access: "destination" })).toBe(true);
  });

  it("reads oneway tags, and motorways and roundabouts as oneway", () => {
    expect(onewayOf({ highway: "residential" })).toBe(0);
    expect(onewayOf({ highway: "residential", oneway: "yes" })).toBe(1);
    expect(onewayOf({ highway: "residential", oneway: "-1" })).toBe(-1);
    expect(onewayOf({ highway: "motorway" })).toBe(1);
    expect(onewayOf({ highway: "motorway", oneway: "no" })).toBe(0);
    expect(onewayOf({ highway: "tertiary", junction: "roundabout" })).toBe(1);
  });
});

describe("the fixture town's road file", () => {
  const graph = fixtureGraph();

  it("has the junctions and road pieces of the town, with the shape points thinned away", () => {
    // 49 grid junctions + 9 more points of the curve (its first is a junction) + the cul-de-sac end + the lone road's 2 ends.
    expect(graph.nodes).toBe(49 + 9 + 1 + 2);
    // 84 grid blocks + 9 curve pieces + the cul-de-sac + the lone road (its 50 m shape points are thinned to one piece).
    expect(graph.segments).toBe(84 + 9 + 1 + 1);
  });

  it("drops the service road, the private road, the footway and the road under construction", () => {
    // Each of them ends 80–141 m from the nearest kept street.
    expect(graph.nearest(town(100, 80), 40)).toBeNull();
    expect(graph.nearest(town(300, 280), 40)).toBeNull();
    expect(graph.nearest(town(-100, -100), 40)).toBeNull();
    expect(graph.nearest(town(-300, 90), 40)).toBeNull();
    expect(graph.nearest(town(100, 10), 40)?.meters).toBeCloseTo(10, 0);
  });

  it("keeps oneway streets as one direction", () => {
    const south = graph.nearest(town(-600, -400), 5)!;
    const north = graph.nearest(town(-600, -200), 5)!;
    const a = south.t < 0.5 ? south.from : south.to;
    const b = north.t < 0.5 ? north.from : north.to;
    expect(graph.neighbours(a)).toContain(b);
    expect(graph.drivable(a, b)).toBe(true);
    expect(graph.drivable(b, a)).toBe(false);
    // An ordinary street goes both ways.
    const p = graph.nearest(town(0, 0), 5)!;
    const q = graph.nearest(town(200, 0), 5)!;
    const centre = p.t < 0.5 ? p.from : p.to;
    const east = q.t < 0.5 ? q.from : q.to;
    expect(graph.drivable(centre, east)).toBe(true);
    expect(graph.drivable(east, centre)).toBe(true);
  });

  it("finds every road piece through the grid index", () => {
    for (let s = 0; s < graph.segments; s++) {
      const a = graph.node(graph.data.segA[s]!);
      const b = graph.node(graph.data.segB[s]!);
      const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
      expect(graph.nearest(mid, 3)?.meters ?? 99).toBeLessThan(0.5);
    }
  });

  it("is the same file every time, and the committed file (format version 1)", () => {
    const bytes = fixtureBytes();
    expect(sha256Hex(fixtureBytes())).toBe(sha256Hex(bytes));
    expect(sha256Hex(bytes)).toBe(sha256Hex(readFileSync(FIXTURE_BIN)));
    expect(parseRoadFile(bytes).sourceDate).toBe(20261210);
    expect(bytes.byteLength).toBeLessThan(200_000);
  });

  it("cuts roads at the box", () => {
    // A box that ends 250 m east of the centre: the streets end at the avenue 200 m east, the lone road is gone.
    const east = town(250, 0).lng;
    const builder = new RoadBuilder({ box: { ...FIXTURE_BOX, east } });
    for (const way of waysOfOsmJson(fixtureDocument())) builder.add(way);
    const cut = new RoadGraph(builder.build().data);
    expect(cut.nearest(town(230, 0), 10)).toBeNull();
    expect(cut.nearest(town(150, 0), 10)).not.toBeNull();
    expect(cut.nearest(town(2550, 0), 50)).toBeNull();
    for (let i = 0; i < cut.nodes; i++) expect(cut.node(i).lng).toBeLessThanOrEqual(east + 1e-7);
    expect(cut.nodes).toBeLessThan(graph.nodes);
  });

  it("refuses a box that is not one, and a box with no road", () => {
    expect(() => new RoadBuilder({ box: { south: 1, west: 0, north: 0, east: 1 } })).toThrow();
    expect(() => new RoadBuilder({ box: { south: 0, west: 0, north: 1, east: 1 } }).build()).toThrow(/no road/);
  });

  it("keeps a curve within the tolerance", () => {
    // Every point of the drawn quarter circle (radius 300 m round (600, 900)) is within 2 m of the built road.
    for (let deg = 0; deg <= 90; deg += 5) {
      const p = town(600 + 300 * Math.sin((deg * Math.PI) / 180), 900 - 300 * Math.cos((deg * Math.PI) / 180));
      expect(graph.nearest(p, 10)!.meters).toBeLessThan(2);
    }
  });
});

describe("reading an .osm.pbf extract", () => {
  const document = fixtureDocument() as { elements: ({ type: "node"; id: number; lat: number; lon: number } | { type: "way"; id: number; nodes: number[]; tags: Record<string, string> })[] };
  const nodes: PbfNode[] = document.elements.flatMap((e) => (e.type === "node" ? [{ id: e.id, lat: e.lat, lng: e.lon }] : []));
  const ways: PbfWay[] = document.elements.flatMap((e) => (e.type === "way" ? [{ id: e.id, refs: e.nodes, tags: e.tags }] : []));
  const fileOf = (bytes: Uint8Array): string => {
    const path = join(mkdtempSync(join(tmpdir(), "movera-pbf-")), "town.osm.pbf");
    writeFileSync(path, bytes);
    return path;
  };

  it("gives the same road file as the JSON of the same town (zlib and raw blocks)", () => {
    for (const rawBlobs of [false, true]) {
      const builder = new RoadBuilder({ box: FIXTURE_BOX, sourceDate: 20261210 });
      const read = readPbf(fileOf(writePbf(nodes, ways, { rawBlobs })), FIXTURE_BOX, (way) => builder.add(way));
      expect(read.nodesKept).toBe(nodes.length);
      expect(read.waysSeen).toBe(ways.length);
      // 14 grid streets + the curve + the cul-de-sac + the lone road.
      expect(read.waysKept).toBe(17);
      expect(sha256Hex(serializeRoadData(builder.build().data))).toBe(sha256Hex(fixtureBytes()));
    }
  });

  it("reads the extract's date, large node ids and negative coordinates", () => {
    const far: PbfNode[] = [{ id: 12_345_678_901, lat: -33.9, lng: -70.65 }, { id: 12_345_678_950, lat: -33.901, lng: -70.651 }];
    const got: { id: number; lat: number; lng: number }[] = [];
    const read = readPbf(fileOf(writePbf(far, [{ id: 1, refs: far.map((n) => n.id), tags: { highway: "primary" } }], { replicationSeconds: Date.UTC(2026, 11, 8, 21, 20) / 1000 })), { south: -34, west: -71, north: -33, east: -70 }, (way) => got.push(...way.points.flatMap((p) => (p === null ? [] : [p]))));
    expect(read.sourceDate).toBe(20261208);
    expect(got.map((p) => p.id)).toEqual([12_345_678_901, 12_345_678_950]);
    expect(got[0]!.lat).toBeCloseTo(-33.9, 7);
    expect(got[1]!.lng).toBeCloseTo(-70.651, 7);
  });

  it("cuts a road where its nodes are outside the box, and refuses a file with nodes after ways or a cut file", () => {
    const box = { ...FIXTURE_BOX, east: town(250, 0).lng };
    const seen: (number | null)[][] = [];
    readPbf(fileOf(writePbf(nodes, ways)), box, (way) => seen.push(way.points.map((p) => (p === null ? null : p.id))));
    expect(seen.some((points) => points.includes(null))).toBe(true);
    expect(() => readPbf(fileOf(writePbf(nodes, ways, { waysFirst: true })), FIXTURE_BOX, () => undefined)).toThrow(/nodes after ways/);
    const whole = writePbf(nodes, ways);
    expect(() => readPbf(fileOf(whole.subarray(0, whole.length - 20)), FIXTURE_BOX, () => undefined)).toThrow(/pbf/);
  });

  it("the build command makes the same file from .json and .osm.pbf, with a manifest entry", () => {
    const area = { name: "fixture-town", country: "SE", zones: ["Z001"], box: FIXTURE_BOX };
    const fromJson = buildArea(FIXTURE_JSON.pathname, area, { marginKm: 0, sourceDate: "2026-12-10" });
    const fromPbf = buildArea(fileOf(writePbf(nodes, ways, { replicationSeconds: Date.UTC(2026, 11, 10) / 1000 })), area, { marginKm: 0 });
    expect(fromJson.entry.sha256).toBe(sha256Hex(fixtureBytes()));
    expect(fromPbf.entry).toEqual(fromJson.entry);
    expect(fromJson.entry).toMatchObject({ file: "fixture-town.bin", country: "SE", zones: ["Z001"], sourceDate: "2026-12-10", nodes: 61, segments: 95, bytes: fromJson.bytes.byteLength });
  });

  it("widens a box by the margin on every side", () => {
    const wide = widen({ south: 59, west: 18, north: 60, east: 19 }, 3);
    expect(flatMeters({ lat: wide.south, lng: 18 }, { lat: 59, lng: 18 })).toBeCloseTo(3000, -1);
    expect(flatMeters({ lat: 59.5, lng: wide.east }, { lat: 59.5, lng: 19 })).toBeCloseTo(3000, -1);
    expect(wide.north).toBeGreaterThan(60);
    expect(wide.west).toBeLessThan(18);
  });
});
