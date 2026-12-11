import { E7, FLAG_DRIVE, type RoadData } from "./format.js";

/**
 * Map cars on roads: turns OpenStreetMap ways into the road file of one area (format.ts). Offline only (the build
 * script, src/maps/roads/buildCli.ts); the server never runs this. The same input always gives the same file.
 *  - kept: the roads cars drive on (motorway .. residential, unclassified, living_street and the link roads);
 *  - dropped: service roads, tracks, paths, roads under construction, areas, access / motor_vehicle / motorcar no or private;
 *  - clipped to the area's box; shape points are thinned to about 2 m (junctions and ends are always kept).
 */
export type Box = { south: number; west: number; north: number; east: number };
/** `points` in the way's order; null = a node the reader has no position for (outside the box): the road is cut there. */
export type OsmWay = { tags: Record<string, string>; points: ({ id: number; lat: number; lng: number } | null)[] };

export const KEPT_HIGHWAYS: ReadonlySet<string> = new Set([
  "motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street",
  "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link",
]);
const CLOSED = new Set(["no", "private"]);

/** Is this way a road the map may put a car on? */
export function keptWay(tags: Record<string, string>): boolean {
  const highway = tags["highway"];
  if (highway === undefined || !KEPT_HIGHWAYS.has(highway)) return false;
  if (tags["area"] === "yes") return false;
  if (CLOSED.has(tags["access"] ?? "") && !["yes", "designated", "permissive"].includes(tags["motor_vehicle"] ?? tags["motorcar"] ?? "")) return false;
  if (CLOSED.has(tags["motor_vehicle"] ?? "") || CLOSED.has(tags["motorcar"] ?? "")) return false;
  return true;
}

/** 1 = along the way only, -1 = against it only, 0 = both ways. */
export function onewayOf(tags: Record<string, string>): -1 | 0 | 1 {
  const v = tags["oneway"];
  if (v === "yes" || v === "true" || v === "1") return 1;
  if (v === "-1" || v === "reverse") return -1;
  if (v === "no" || v === "false" || v === "0") return 0;
  return tags["highway"] === "motorway" || tags["highway"] === "motorway_link" || tags["junction"] === "roundabout" || tags["junction"] === "circular" ? 1 : 0;
}

const M_PER_DEG = 111_320;
type P = { id: number; lat: number; lng: number };

/** Douglas–Peucker on local flat metres: the indexes of the points to keep between `lo` and `hi` (both kept). */
function thin(points: P[], lo: number, hi: number, tolerance: number, keep: boolean[]): void {
  keep[lo] = true;
  keep[hi] = true;
  const stack: [number, number][] = [[lo, hi]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    if (b - a < 2) continue;
    const pa = points[a]!;
    const pb = points[b]!;
    const cos = Math.cos((pa.lat * Math.PI) / 180);
    const bx = (pb.lng - pa.lng) * cos * M_PER_DEG;
    const by = (pb.lat - pa.lat) * M_PER_DEG;
    const len2 = bx * bx + by * by;
    let worst = -1;
    let far = tolerance;
    for (let i = a + 1; i < b; i++) {
      const px = (points[i]!.lng - pa.lng) * cos * M_PER_DEG;
      const py = (points[i]!.lat - pa.lat) * M_PER_DEG;
      const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, (px * bx + py * by) / len2));
      const d = Math.hypot(px - bx * t, py - by * t);
      if (d > far) {
        far = d;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = true;
      stack.push([a, worst], [worst, b]);
    }
  }
}

export type BuildOptions = { box: Box; toleranceMeters?: number; cellMeters?: number; sourceDate?: number };
export type BuildStats = { waysSeen: number; waysKept: number; nodes: number; segments: number };

export class RoadBuilder {
  private readonly ways: { points: P[]; oneway: -1 | 0 | 1 }[] = [];
  private readonly uses = new Map<number, number>();
  private seen = 0;
  constructor(private readonly options: BuildOptions) {
    const b = options.box;
    if (!(b.south < b.north && b.west < b.east) || b.south < -90 || b.north > 90 || b.west < -180 || b.east > 180) throw new Error("the box is not valid");
  }

  private inside(p: P): boolean {
    const b = this.options.box;
    return p.lat >= b.south && p.lat <= b.north && p.lng >= b.west && p.lng <= b.east;
  }

  /** One OpenStreetMap way with the positions of its nodes. */
  add(way: OsmWay): void {
    this.seen += 1;
    if (!keptWay(way.tags)) return;
    const oneway = onewayOf(way.tags);
    // Cut into the runs that lie inside the box.
    let run: P[] = [];
    const flush = (): void => {
      if (run.length >= 2) {
        this.ways.push({ points: run, oneway });
        // A point used by two roads, or twice by one, is a junction; so is every end of a run.
        for (const p of run) this.uses.set(p.id, (this.uses.get(p.id) ?? 0) + 1);
        for (const end of [run[0]!, run[run.length - 1]!]) this.uses.set(end.id, (this.uses.get(end.id) ?? 0) + 1);
      }
      run = [];
    };
    for (const p of way.points) {
      if (p === null || !Number.isFinite(p.lat) || !Number.isFinite(p.lng) || !this.inside(p)) flush();
      else if (run.length === 0 || run[run.length - 1]!.id !== p.id) run.push(p);
    }
    flush();
  }

  build(): { data: RoadData; stats: BuildStats } {
    const tolerance = this.options.toleranceMeters ?? 2;
    // 1. Thin every run between its junctions; collect the pieces (a < b by OSM id for now) and their oneway flags.
    const pieces = new Map<string, { a: P; b: P; ab: boolean; ba: boolean }>();
    for (const way of this.ways) {
      const keep: boolean[] = new Array<boolean>(way.points.length).fill(false);
      let last = 0;
      for (let i = 1; i < way.points.length; i++) {
        if (i === way.points.length - 1 || (this.uses.get(way.points[i]!.id) ?? 0) > 1) {
          thin(way.points, last, i, tolerance, keep);
          last = i;
        }
      }
      const kept = way.points.filter((_p, i) => keep[i]);
      for (let i = 1; i < kept.length; i++) {
        const from = kept[i - 1]!;
        const to = kept[i]!;
        if (from.id === to.id || (from.lat === to.lat && from.lng === to.lng)) continue;
        const [a, b, along] = from.id < to.id ? [from, to, true] : [to, from, false];
        const key = `${a.id}:${b.id}`;
        const piece = pieces.get(key) ?? { a, b, ab: false, ba: false };
        // Along the way = from→to. A two-way road allows both; a oneway road its own direction only.
        const forward = way.oneway >= 0;
        const backward = way.oneway <= 0;
        if (along) {
          piece.ab ||= forward;
          piece.ba ||= backward;
        } else {
          piece.ba ||= forward;
          piece.ab ||= backward;
        }
        pieces.set(key, piece);
      }
    }
    if (pieces.size === 0) throw new Error("no road inside the box");
    // 2. Nodes in OSM id order (stable), then the pieces in node order.
    const points = new Map<number, P>();
    for (const piece of pieces.values()) {
      points.set(piece.a.id, piece.a);
      points.set(piece.b.id, piece.b);
    }
    const ids = [...points.keys()].sort((x, y) => x - y);
    const indexOf = new Map<number, number>(ids.map((id, i) => [id, i]));
    const n = ids.length;
    const nodeLat = new Int32Array(n);
    const nodeLng = new Int32Array(n);
    ids.forEach((id, i) => {
      nodeLat[i] = Math.round(points.get(id)!.lat * E7);
      nodeLng[i] = Math.round(points.get(id)!.lng * E7);
    });
    const segs = [...pieces.values()].map((piece) => ({ a: indexOf.get(piece.a.id)!, b: indexOf.get(piece.b.id)!, ab: piece.ab, ba: piece.ba })).sort((x, y) => x.a - y.a || x.b - y.b);
    const s = segs.length;
    const segA = new Uint32Array(s);
    const segB = new Uint32Array(s);
    const degree = new Uint32Array(n);
    segs.forEach((seg, i) => {
      segA[i] = seg.a;
      segB[i] = seg.b;
      degree[seg.a]! += 1;
      degree[seg.b]! += 1;
    });
    // 3. Neighbour lists (CSR), each list in node order.
    const adjOff = new Uint32Array(n + 1);
    for (let i = 0; i < n; i++) adjOff[i + 1] = adjOff[i]! + degree[i]!;
    const adjTo = new Uint32Array(2 * s);
    const adjFlags = new Uint8Array(2 * s);
    const fill = new Uint32Array(n);
    const half: { from: number; to: number; drive: boolean }[] = [];
    for (const seg of segs) half.push({ from: seg.a, to: seg.b, drive: seg.ab }, { from: seg.b, to: seg.a, drive: seg.ba });
    half.sort((x, y) => x.from - y.from || x.to - y.to);
    for (const h of half) {
      const at = adjOff[h.from]! + fill[h.from]!;
      fill[h.from]! += 1;
      adjTo[at] = h.to;
      adjFlags[at] = h.drive ? FLAG_DRIVE : 0;
    }
    // 4. Bounds = the box; the grid of about cellMeters covers it.
    const box = this.options.box;
    const south = Math.floor(box.south * E7);
    const west = Math.floor(box.west * E7);
    const north = Math.ceil(box.north * E7);
    const east = Math.ceil(box.east * E7);
    const cellMeters = this.options.cellMeters ?? 200;
    const midCos = Math.max(0.01, Math.cos((((box.south + box.north) / 2) * Math.PI) / 180));
    const cellLat = Math.max(1, Math.round((cellMeters / M_PER_DEG) * E7));
    const cellLng = Math.max(1, Math.round((cellMeters / (M_PER_DEG * midCos)) * E7));
    const rows = Math.max(1, Math.ceil((north - south) / cellLat));
    const cols = Math.max(1, Math.ceil((east - west) / cellLng));
    const cellsOf = (i: number): [number, number, number, number] => {
      const a = segA[i]!;
      const b = segB[i]!;
      const row = (lat: number) => Math.min(rows - 1, Math.max(0, Math.floor((lat - south) / cellLat)));
      const col = (lng: number) => Math.min(cols - 1, Math.max(0, Math.floor((lng - west) / cellLng)));
      return [row(Math.min(nodeLat[a]!, nodeLat[b]!)), row(Math.max(nodeLat[a]!, nodeLat[b]!)), col(Math.min(nodeLng[a]!, nodeLng[b]!)), col(Math.max(nodeLng[a]!, nodeLng[b]!))];
    };
    const count = new Uint32Array(rows * cols + 1);
    for (let i = 0; i < s; i++) {
      const [r0, r1, c0, c1] = cellsOf(i);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) count[r * cols + c + 1]! += 1;
    }
    const gridOff = new Uint32Array(rows * cols + 1);
    for (let i = 0; i < rows * cols; i++) gridOff[i + 1] = gridOff[i]! + count[i + 1]!;
    const gridSeg = new Uint32Array(gridOff[rows * cols]!);
    const put = new Uint32Array(rows * cols);
    for (let i = 0; i < s; i++) {
      const [r0, r1, c0, c1] = cellsOf(i);
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const cell = r * cols + c;
          gridSeg[gridOff[cell]! + put[cell]!] = i;
          put[cell]! += 1;
        }
      }
    }
    const data: RoadData = { nodeLat, nodeLng, adjOff, adjTo, adjFlags, segA, segB, gridOff, gridSeg, cols, rows, south, west, north, east, cellLat, cellLng, sourceDate: this.options.sourceDate ?? 0 };
    return { data, stats: { waysSeen: this.seen, waysKept: this.ways.length, nodes: n, segments: s } };
  }
}

/** An Overpass-style JSON document ({ elements: [node.., way..] }) as ways with positions; the test fixture's format. */
export function waysOfOsmJson(document: unknown): OsmWay[] {
  const elements = (document as { elements?: unknown[] } | null)?.elements;
  if (!Array.isArray(elements)) throw new Error("the OSM JSON has no elements");
  const nodes = new Map<number, { lat: number; lng: number }>();
  for (const e of elements as { type?: string; id?: number; lat?: number; lon?: number }[]) {
    if (e.type === "node" && typeof e.id === "number" && typeof e.lat === "number" && typeof e.lon === "number") nodes.set(e.id, { lat: e.lat, lng: e.lon });
  }
  const ways: OsmWay[] = [];
  for (const e of elements as { type?: string; nodes?: number[]; tags?: Record<string, string> }[]) {
    if (e.type !== "way" || !Array.isArray(e.nodes)) continue;
    const points = e.nodes.map((id) => {
      const at = nodes.get(id);
      return at === undefined ? null : { id, lat: at.lat, lng: at.lng };
    });
    ways.push({ tags: e.tags ?? {}, points });
  }
  return ways;
}
