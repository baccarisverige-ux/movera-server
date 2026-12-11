import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseRoadFile, ROAD_LIMITS, sha256Hex } from "./format.js";
import { RoadGraph, RoadSet } from "./graph.js";

/**
 * Map cars on roads: loads the road files at boot. ROADS_DIR holds the files; the manifest in the repo
 * (data/roads/manifest.json, shipped in the image) names each file with its sha256. A file is used only when its
 * name is in the manifest, its bytes match the sha256 and every check of format.ts passes. Anything else — no
 * ROADS_DIR, no file, a wrong checksum, a cut or changed file — leaves that area without roads: the boot never
 * fails and the nearby cars fall back to the plain blur. Nothing here reads the network or writes anything.
 */
export const ROADS_MANIFEST_URL = new URL("../../../data/roads/manifest.json", import.meta.url);

export type ManifestFile = { file: string; sha256: string; bytes: number; country: string; zones: string[]; sourceDate: string; nodes?: number; segments?: number };
export type RoadManifest = { version: number; attribution: string; files: ManifestFile[] };
export type LoadedRoadFile = { file: string; country: string; zones: string[]; sourceDate: string; bytes: number; nodes: number; segments: number; bounds: { south: number; west: number; north: number; east: number } };
export type RoadsLoad = { roads: RoadSet; loaded: LoadedRoadFile[]; problems: string[]; attribution: string };

const SHA = /^[0-9a-f]{64}$/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,80}\.bin$/;

/** The manifest as written in the repo; anything not shaped right is a problem, never a crash. */
export function readManifest(document: unknown): { manifest: RoadManifest; problems: string[] } {
  const problems: string[] = [];
  const raw = (typeof document === "object" && document !== null ? document : {}) as { version?: unknown; attribution?: unknown; files?: unknown };
  if (raw.version !== 1) problems.push("the road manifest is missing or not version 1");
  const files: ManifestFile[] = [];
  for (const entry of Array.isArray(raw.files) && raw.version === 1 ? raw.files : []) {
    const f = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const ok =
      typeof f["file"] === "string" && NAME.test(f["file"]) && typeof f["sha256"] === "string" && SHA.test(f["sha256"]) && typeof f["bytes"] === "number" && Number.isInteger(f["bytes"]) && f["bytes"] > 0 && f["bytes"] <= ROAD_LIMITS.maxBytes && typeof f["country"] === "string" && Array.isArray(f["zones"]) && f["zones"].every((z) => typeof z === "string") && typeof f["sourceDate"] === "string";
    if (ok) files.push(f as unknown as ManifestFile);
    else problems.push(`a road manifest entry is not valid (${typeof f["file"] === "string" ? basename(f["file"]).slice(0, 80) : "no file name"})`);
  }
  return { manifest: { version: 1, attribution: typeof raw.attribution === "string" ? raw.attribution : "© OpenStreetMap contributors", files }, problems };
}

export function defaultManifest(): unknown {
  try {
    return JSON.parse(readFileSync(ROADS_MANIFEST_URL, "utf8"));
  } catch {
    return null;
  }
}

/** Never throws. `dir` undefined = the feature is off (no problem reported). */
export function loadRoads(dir: string | undefined, manifestDocument: unknown = defaultManifest(), read: (path: string) => Uint8Array = readFileSync): RoadsLoad {
  const { manifest, problems } = readManifest(manifestDocument);
  const loaded: LoadedRoadFile[] = [];
  const graphs: { name: string; graph: RoadGraph }[] = [];
  if (dir === undefined || dir === "") return { roads: new RoadSet([]), loaded, problems: [], attribution: manifest.attribution };
  for (const entry of manifest.files) {
    try {
      // The name pattern has no path separator; basename() again so a manifest can never point outside ROADS_DIR.
      const bytes = read(join(dir, basename(entry.file)));
      if (bytes.byteLength !== entry.bytes) throw new Error(`is ${bytes.byteLength} bytes, the manifest says ${entry.bytes}`);
      if (sha256Hex(bytes) !== entry.sha256) throw new Error("does not match the manifest's sha256");
      const graph = new RoadGraph(parseRoadFile(bytes));
      graphs.push({ name: entry.file, graph });
      loaded.push({ file: entry.file, country: entry.country, zones: entry.zones, sourceDate: entry.sourceDate, bytes: bytes.byteLength, nodes: graph.nodes, segments: graph.segments, bounds: graph.bounds });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      problems.push(`road file ${entry.file} ${code === "ENOENT" ? "is not in ROADS_DIR" : code !== undefined ? `could not be read (${code})` : (error as Error).message}: cars there use the plain blur`);
    }
  }
  return { roads: new RoadSet(graphs), loaded, problems, attribution: manifest.attribution };
}
