import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRoadFile, sha256Hex } from "../../src/maps/roads/format.js";
import { RoadGraph } from "../../src/maps/roads/graph.js";

/**
 * Map cars on roads: what the built road files cost the server (the "Road files" workflow). Loads each file of the
 * given directory the way the server does (checks included) and prints its size, the time to load and check it, and
 * the memory the process holds before and after, one by one and all together. Reads only; no network.
 */
const dir = process.argv[2] ?? "roads-out";
const mb = (bytes: number): string => (bytes / 1_048_576).toFixed(1);
const held = (): number => {
  global.gc?.();
  return process.memoryUsage().rss;
};
const kept: RoadGraph[] = [];
const base = held();
console.log(`before any road file: ${mb(base)} MB in use by the process`);
for (const file of readdirSync(dir).filter((f) => f.endsWith(".bin")).sort()) {
  const bytes = readFileSync(join(dir, file));
  const before = held();
  const started = Date.now();
  const graph = new RoadGraph(parseRoadFile(bytes));
  kept.push(graph);
  const ms = Date.now() - started;
  // One lookup, so the file is really usable.
  const b = graph.bounds;
  const snap = graph.nearest({ lat: (b.south + b.north) / 2, lng: (b.west + b.east) / 2 }, 5000);
  console.log(`${file}: ${mb(bytes.byteLength)} MB on disk, sha256 ${sha256Hex(bytes)}, ${graph.nodes} nodes, ${graph.segments} road pieces, loaded and checked in ${ms} ms, +${mb(held() - before)} MB memory, a road near the middle: ${snap === null ? "none within 5 km" : `${snap.meters.toFixed(0)} m away`}`);
}
console.log(`all ${kept.length} files loaded together: +${mb(held() - base)} MB memory over the start`);
