import { createHash } from "node:crypto";
import { endianness } from "node:os";

/**
 * Map cars on roads (owner 2026-12-10, docs/contract-notes/map-cars-roads.md): the binary road file of one area, built
 * offline from an OpenStreetMap extract (src/maps/roads/build.ts) and read at boot from ROADS_DIR.
 *
 * Layout (little-endian, every section 4-byte aligned):
 *   header, 64 bytes: "MVRD", version, N nodes, S segments, M half-edges, grid cols, grid rows, G grid items,
 *                     south, west, north, east, cell height, cell width (all 1e-7 degrees), source date (yyyymmdd), 0
 *   nodeLat Int32[N], nodeLng Int32[N]            1e-7 degrees
 *   adjOff  Uint32[N + 1], adjTo Uint32[M]        neighbours of node i are adjTo[adjOff[i] .. adjOff[i + 1])
 *   segA    Uint32[S], segB Uint32[S]             one straight piece of road between two nodes (A < B)
 *   gridOff Uint32[cols * rows + 1], gridSeg Uint32[G]   the segments that touch each grid cell (about 200 m)
 *   adjFlags Uint8[M] (+ padding)                 bit 0: a car may drive from the node to this neighbour (oneway)
 *
 * A road file can place cars anywhere on the map, so nothing in it is trusted: the size, every count and every index
 * are checked before use (parseRoadFile throws RoadFileError), and the loader checks the sha256 against the manifest
 * in the repo (src/maps/roads/load.ts).
 */
export const ROAD_MAGIC = 0x4452564d; // "MVRD" read as a little-endian uint32
export const ROAD_VERSION = 1;
export const HEADER_BYTES = 64;
export const E7 = 1e7;
export const FLAG_DRIVE = 1;

/** Hard ceilings: a file past any of them is refused before a single array is built (a bad file cannot hang the boot). */
export const ROAD_LIMITS = { maxBytes: 512 * 1024 * 1024, maxNodes: 20_000_000, maxSegments: 30_000_000, maxCells: 8_000_000, maxGridItems: 120_000_000 } as const;

export class RoadFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoadFileError";
  }
}

export type RoadData = {
  nodeLat: Int32Array;
  nodeLng: Int32Array;
  adjOff: Uint32Array;
  adjTo: Uint32Array;
  adjFlags: Uint8Array;
  segA: Uint32Array;
  segB: Uint32Array;
  gridOff: Uint32Array;
  gridSeg: Uint32Array;
  cols: number;
  rows: number;
  /** 1e-7 degrees. */
  south: number;
  west: number;
  north: number;
  east: number;
  cellLat: number;
  cellLng: number;
  /** yyyymmdd of the OpenStreetMap extract, 0 = not known. */
  sourceDate: number;
};

const pad4 = (n: number): number => (n + 3) & ~3;

export function roadFileBytes(counts: { nodes: number; segments: number; halfEdges: number; cells: number; gridItems: number }): number {
  return HEADER_BYTES + 4 * (2 * counts.nodes + (counts.nodes + 1) + counts.halfEdges + 2 * counts.segments + (counts.cells + 1) + counts.gridItems) + pad4(counts.halfEdges);
}

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The file bytes of a graph (the build script's output). The same data always gives the same bytes. */
export function serializeRoadData(d: RoadData): Uint8Array {
  if (endianness() !== "LE") throw new RoadFileError("road files are written on little-endian machines only");
  const n = d.nodeLat.length;
  const s = d.segA.length;
  const m = d.adjTo.length;
  const cells = d.cols * d.rows;
  const g = d.gridSeg.length;
  const out = new ArrayBuffer(roadFileBytes({ nodes: n, segments: s, halfEdges: m, cells, gridItems: g }));
  const head = new DataView(out);
  const u = [ROAD_MAGIC, ROAD_VERSION, n, s, m, d.cols, d.rows, g];
  u.forEach((v, i) => head.setUint32(i * 4, v, true));
  [d.south, d.west, d.north, d.east, d.cellLat, d.cellLng].forEach((v, i) => head.setInt32(32 + i * 4, v, true));
  head.setUint32(56, d.sourceDate, true);
  let at = HEADER_BYTES;
  const put = (a: Int32Array | Uint32Array): void => {
    new Uint8Array(out, at, a.byteLength).set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
    at += a.byteLength;
  };
  put(d.nodeLat);
  put(d.nodeLng);
  put(d.adjOff);
  put(d.adjTo);
  put(d.segA);
  put(d.segB);
  put(d.gridOff);
  put(d.gridSeg);
  new Uint8Array(out, at, m).set(d.adjFlags);
  return new Uint8Array(out);
}

/** A CSR offsets array: starts at 0, never goes down, ends at `total`. */
function checkOffsets(name: string, off: Uint32Array, total: number): void {
  if (off[0] !== 0) throw new RoadFileError(`${name} does not start at 0`);
  let prev = 0;
  for (let i = 1; i < off.length; i++) {
    const v = off[i]!;
    if (v < prev) throw new RoadFileError(`${name} goes down at ${i}`);
    prev = v;
  }
  if (prev !== total) throw new RoadFileError(`${name} ends at ${prev}, not ${total}`);
}

function checkBelow(name: string, a: Uint32Array, limit: number): void {
  for (let i = 0; i < a.length; i++) if (a[i]! >= limit) throw new RoadFileError(`${name}[${i}] is out of range`);
}

/** Reads and checks a road file. Throws RoadFileError on anything that is not exactly a valid file. */
export function parseRoadFile(bytes: Uint8Array): RoadData {
  if (endianness() !== "LE") throw new RoadFileError("road files are read on little-endian machines only");
  if (bytes.byteLength < HEADER_BYTES) throw new RoadFileError("the file is shorter than its header");
  if (bytes.byteLength > ROAD_LIMITS.maxBytes) throw new RoadFileError("the file is larger than the limit");
  // An own, aligned copy: typed arrays need 4-byte alignment and a Buffer from fs may sit anywhere in a pool.
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const head = new DataView(buffer);
  if (head.getUint32(0, true) !== ROAD_MAGIC) throw new RoadFileError("not a road file (magic)");
  if (head.getUint32(4, true) !== ROAD_VERSION) throw new RoadFileError(`road file version ${head.getUint32(4, true)} is not supported`);
  const n = head.getUint32(8, true);
  const s = head.getUint32(12, true);
  const m = head.getUint32(16, true);
  const cols = head.getUint32(20, true);
  const rows = head.getUint32(24, true);
  const g = head.getUint32(28, true);
  const [south, west, north, east, cellLat, cellLng] = [0, 1, 2, 3, 4, 5].map((i) => head.getInt32(32 + i * 4, true)) as [number, number, number, number, number, number];
  const sourceDate = head.getUint32(56, true);
  if (n < 2 || n > ROAD_LIMITS.maxNodes) throw new RoadFileError("node count out of range");
  if (s < 1 || s > ROAD_LIMITS.maxSegments) throw new RoadFileError("segment count out of range");
  if (m !== 2 * s) throw new RoadFileError("half-edge count is not twice the segment count");
  if (cols < 1 || rows < 1 || cols * rows > ROAD_LIMITS.maxCells) throw new RoadFileError("grid size out of range");
  if (g > ROAD_LIMITS.maxGridItems) throw new RoadFileError("grid item count out of range");
  if (!(south < north && west < east) || south < -90 * E7 || north > 90 * E7 || west < -180 * E7 || east > 180 * E7) throw new RoadFileError("bounds are not valid");
  if (cellLat <= 0 || cellLng <= 0) throw new RoadFileError("grid cell size is not valid");
  // The grid must cover the bounds, and not be absurdly larger than them.
  if (cellLat * rows < north - south || cellLng * cols < east - west || cellLat * (rows - 1) > north - south || cellLng * (cols - 1) > east - west) throw new RoadFileError("the grid does not match the bounds");
  const cells = cols * rows;
  const expected = roadFileBytes({ nodes: n, segments: s, halfEdges: m, cells, gridItems: g });
  if (bytes.byteLength !== expected) throw new RoadFileError(`the file is ${bytes.byteLength} bytes, its header says ${expected}`);
  let at = HEADER_BYTES;
  const i32 = (count: number): Int32Array => {
    const a = new Int32Array(buffer, at, count);
    at += count * 4;
    return a;
  };
  const u32 = (count: number): Uint32Array => {
    const a = new Uint32Array(buffer, at, count);
    at += count * 4;
    return a;
  };
  const nodeLat = i32(n);
  const nodeLng = i32(n);
  const adjOff = u32(n + 1);
  const adjTo = u32(m);
  const segA = u32(s);
  const segB = u32(s);
  const gridOff = u32(cells + 1);
  const gridSeg = u32(g);
  const adjFlags = new Uint8Array(buffer, at, m);
  for (let i = 0; i < n; i++) {
    const lat = nodeLat[i]!;
    const lng = nodeLng[i]!;
    if (lat < south || lat > north || lng < west || lng > east) throw new RoadFileError(`node ${i} is outside the bounds`);
  }
  checkOffsets("adjOff", adjOff, m);
  checkBelow("adjTo", adjTo, n);
  checkBelow("segA", segA, n);
  checkBelow("segB", segB, n);
  for (let i = 0; i < s; i++) if (segA[i]! >= segB[i]!) throw new RoadFileError(`segment ${i} is not ordered`);
  checkOffsets("gridOff", gridOff, g);
  checkBelow("gridSeg", gridSeg, s);
  return { nodeLat, nodeLng, adjOff, adjTo, adjFlags, segA, segB, gridOff, gridSeg, cols, rows, south, west, north, east, cellLat, cellLng, sourceDate };
}
