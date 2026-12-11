import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RoadBuilder, waysOfOsmJson, type Box } from "./build.js";
import { parseRoadFile, serializeRoadData, sha256Hex } from "./format.js";
import { readPbf } from "./pbf.js";

/**
 * Map cars on roads: the offline build script. `npm run roads:build -- --area se-stockholm --input sweden-latest.osm.pbf`
 * reads an OpenStreetMap extract (.osm.pbf from Geofabrik, or Overpass-style .json) and writes <out>/<area>.bin, then
 * prints the manifest entry (file, sha256, sizes). --write-manifest puts the entry into data/roads/manifest.json.
 * Options: --area <name in data/roads/areas.json> | --name <file name> --box south,west,north,east --country XX;
 * --out <directory, default roads-out>; --source-date yyyy-mm-dd (when the extract carries none); --margin-km <n>.
 * The server never runs this; nothing here touches the database or the network.
 */
const AREAS_URL = new URL("../../../data/roads/areas.json", import.meta.url);
const MANIFEST_URL = new URL("../../../data/roads/manifest.json", import.meta.url);

type Area = { name: string; country: string; zones: string[]; source?: string; box: Box };

export function widen(box: Box, km: number): Box {
  const dLat = km / 111.32;
  const dLng = km / (111.32 * Math.max(0.01, Math.cos((((box.south + box.north) / 2) * Math.PI) / 180)));
  return { south: Math.max(-90, box.south - dLat), west: Math.max(-180, box.west - dLng), north: Math.min(90, box.north + dLat), east: Math.min(180, box.east + dLng) };
}

export type BuildRun = { file: string; bytes: Uint8Array; entry: { file: string; sha256: string; bytes: number; country: string; zones: string[]; sourceDate: string; nodes: number; segments: number }; waysSeen: number; waysKept: number };

/** Builds one area's road file from an extract on disk. */
export function buildArea(input: string, area: Area, options: { marginKm: number; sourceDate?: string }): BuildRun {
  const box = widen(area.box, options.marginKm);
  const asNumber = (day: string | undefined): number => (day !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Number(day.replaceAll("-", "")) : 0);
  let sourceDate = asNumber(options.sourceDate);
  const builder = new RoadBuilder({ box, sourceDate });
  let waysSeen = 0;
  if (input.endsWith(".json")) {
    for (const way of waysOfOsmJson(JSON.parse(readFileSync(input, "utf8")))) builder.add(way);
  } else {
    const read = readPbf(input, box, (way) => builder.add(way));
    waysSeen = read.waysSeen;
    if (sourceDate === 0) sourceDate = read.sourceDate;
  }
  const { data, stats } = builder.build();
  data.sourceDate = sourceDate;
  const bytes = serializeRoadData(data);
  // The file must pass the same checks the server runs at boot.
  parseRoadFile(bytes);
  const day = String(sourceDate);
  const file = `${area.name}.bin`;
  return {
    file,
    bytes,
    entry: { file, sha256: sha256Hex(bytes), bytes: bytes.byteLength, country: area.country, zones: area.zones, sourceDate: sourceDate === 0 ? "unknown" : `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`, nodes: stats.nodes, segments: stats.segments },
    waysSeen: waysSeen || stats.waysSeen,
    waysKept: stats.waysKept,
  };
}

function main(argv: string[]): void {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const input = arg("input");
  if (input === undefined) throw new Error("--input <extract.osm.pbf | extract.json> is required");
  const config = JSON.parse(readFileSync(AREAS_URL, "utf8")) as { marginKm: number; areas: Area[] };
  let area: Area | undefined;
  if (arg("area") !== undefined) {
    area = config.areas.find((a) => a.name === arg("area"));
    if (area === undefined) throw new Error(`--area must be one of: ${config.areas.map((a) => a.name).join(", ")}`);
  } else {
    const box = (arg("box") ?? "").split(",").map(Number);
    const name = arg("name");
    if (name === undefined || !/^[a-z0-9][a-z0-9._-]{0,60}$/.test(name) || box.length !== 4 || box.some((v) => !Number.isFinite(v))) throw new Error("give --area <name>, or --name <file name> --box south,west,north,east");
    area = { name, country: arg("country") ?? "XX", zones: [], box: { south: box[0]!, west: box[1]!, north: box[2]!, east: box[3]! } };
  }
  const started = Date.now();
  const run = buildArea(input, area, { marginKm: arg("margin-km") !== undefined ? Number(arg("margin-km")) : config.marginKm, ...(arg("source-date") !== undefined ? { sourceDate: arg("source-date")! } : {}) });
  const out = arg("out") ?? "roads-out";
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, run.file), run.bytes);
  console.log(`${join(out, run.file)}: ${(run.bytes.byteLength / 1_048_576).toFixed(2)} MB, ${run.entry.nodes} nodes, ${run.entry.segments} segments, ${run.waysKept} of ${run.waysSeen} ways kept, ${((Date.now() - started) / 1000).toFixed(1)} s, peak memory ${(process.memoryUsage().rss / 1_048_576).toFixed(0)} MB`);
  console.log(JSON.stringify(run.entry, null, 2));
  if (argv.includes("--write-manifest")) {
    const manifest = JSON.parse(readFileSync(MANIFEST_URL, "utf8")) as { files: { file: string }[] };
    manifest.files = [...manifest.files.filter((f) => f.file !== run.file), run.entry].sort((a, b) => (a.file < b.file ? -1 : 1));
    writeFileSync(MANIFEST_URL, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log("data/roads/manifest.json updated");
  }
}

if (process.argv[1] !== undefined && /buildCli\.[tj]s$/.test(process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
