import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoadBuilder, waysOfOsmJson, type Box } from "../../src/maps/roads/build.js";
import { serializeRoadData, sha256Hex } from "../../src/maps/roads/format.js";
import { RoadGraph } from "../../src/maps/roads/graph.js";

/**
 * The made-up test town of test/fixtures/roads (make_fixture.mjs): a 1.2 km street grid round Sergels torg (a street
 * every 200 m), a oneway west avenue, a curved blind road in the north-east, a cul-de-sac, a lone short road 2.5 km east.
 */
export const FIXTURE_JSON = new URL("../fixtures/roads/fixture-town.osm.json", import.meta.url);
export const FIXTURE_BIN = new URL("../fixtures/roads/fixture-town.bin", import.meta.url);
export const CENTRE = { lat: 59.3326, lng: 18.0649 };
export const FIXTURE_BOX: Box = { south: 59.30, west: 18.00, north: 59.37, east: 18.13 };
const M = 111_320;

/** The point x metres east and y metres north of the town's centre. */
export const town = (x: number, y: number): { lat: number; lng: number } => ({ lat: CENTRE.lat + y / M, lng: CENTRE.lng + x / (M * Math.cos((CENTRE.lat * Math.PI) / 180)) });
/** Metres east / north of the centre. */
export const townXY = (p: { lat: number; lng: number }): { x: number; y: number } => ({ x: (p.lng - CENTRE.lng) * M * Math.cos((CENTRE.lat * Math.PI) / 180), y: (p.lat - CENTRE.lat) * M });

export const fixtureDocument = (): unknown => JSON.parse(readFileSync(FIXTURE_JSON, "utf8"));

export function fixtureBytes(box: Box = FIXTURE_BOX): Uint8Array {
  const builder = new RoadBuilder({ box, sourceDate: 20261210 });
  for (const way of waysOfOsmJson(fixtureDocument())) builder.add(way);
  return serializeRoadData(builder.build().data);
}

export function fixtureGraph(): RoadGraph {
  const builder = new RoadBuilder({ box: FIXTURE_BOX, sourceDate: 20261210 });
  for (const way of waysOfOsmJson(fixtureDocument())) builder.add(way);
  return new RoadGraph(builder.build().data);
}

/** A ROADS_DIR holding the fixture file, and the manifest that names it. */
export function fixtureRoadsDir(): { dir: string; manifest: { version: 1; attribution: string; files: { file: string; sha256: string; bytes: number; country: string; zones: string[]; sourceDate: string }[] } } {
  const dir = mkdtempSync(join(tmpdir(), "movera-roads-"));
  const bytes = fixtureBytes();
  writeFileSync(join(dir, "fixture-town.bin"), bytes);
  return { dir, manifest: { version: 1, attribution: "© OpenStreetMap contributors", files: [{ file: "fixture-town.bin", sha256: sha256Hex(bytes), bytes: bytes.byteLength, country: "SE", zones: ["Z001"], sourceDate: "2026-12-10" }] } };
}
