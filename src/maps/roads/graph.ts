import { E7, FLAG_DRIVE, type RoadData } from "./format.js";

/**
 * Map cars on roads: the road graph of one area in memory (typed arrays only) and the few questions the nearby cars
 * ask it: the nearest road to a point, a walk along the road until a straight-line distance from a point is reached,
 * the road's bearing, and the road behind a point. Pure functions of the file: every server copy answers the same.
 */
export type LatLng = { lat: number; lng: number };
const M_PER_DEG = 111_320;
const RAD = Math.PI / 180;

/** A place on the road: on the piece from node `from` to node `to`, `t` of the way (0 = from, 1 = to). */
export type RoadPoint = { from: number; to: number; t: number; lat: number; lng: number };
export type Snap = RoadPoint & { meters: number };
export type WalkEnd = RoadPoint & { roadMeters: number };
/** Picks the next road at a junction: `options` are the neighbour nodes (never the one the walk came from). */
export type Chooser = (node: number, options: number[], straightest: number) => number;

export const bearingDeg = (a: LatLng, b: LatLng): number => {
  const x = (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * RAD);
  const y = b.lat - a.lat;
  return (Math.atan2(x, y) / RAD + 360) % 360;
};

/** Straight-line metres on a local flat map (fine for the few hundred metres used here). */
export const flatMeters = (a: LatLng, b: LatLng): number => {
  const x = (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * RAD) * M_PER_DEG;
  const y = (b.lat - a.lat) * M_PER_DEG;
  return Math.hypot(x, y);
};

/** The smallest angle between two bearings, 0..180. */
export const turnDeg = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

export class RoadGraph {
  readonly nodes: number;
  readonly segments: number;
  constructor(readonly data: RoadData) {
    this.nodes = data.nodeLat.length;
    this.segments = data.segA.length;
  }

  node(i: number): LatLng {
    return { lat: this.data.nodeLat[i]! / E7, lng: this.data.nodeLng[i]! / E7 };
  }

  get bounds(): { south: number; west: number; north: number; east: number } {
    const d = this.data;
    return { south: d.south / E7, west: d.west / E7, north: d.north / E7, east: d.east / E7 };
  }

  covers(p: LatLng): boolean {
    const b = this.bounds;
    return p.lat >= b.south && p.lat <= b.north && p.lng >= b.west && p.lng <= b.east;
  }

  neighbours(node: number): number[] {
    const out: number[] = [];
    for (let i = this.data.adjOff[node]!; i < this.data.adjOff[node + 1]!; i++) out.push(this.data.adjTo[i]!);
    return out;
  }

  /** May a car drive from `from` to `to` (oneway streets)? False also when the two are not neighbours. */
  drivable(from: number, to: number): boolean {
    for (let i = this.data.adjOff[from]!; i < this.data.adjOff[from + 1]!; i++) if (this.data.adjTo[i] === to) return (this.data.adjFlags[i]! & FLAG_DRIVE) !== 0;
    return false;
  }

  at(from: number, to: number, t: number): LatLng {
    const a = this.node(from);
    const b = this.node(to);
    return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
  }

  /**
   * The nearest road within `maxMeters`. With a heading (degrees), a road that runs across it counts as
   * `acrossPenalty` m further away, so a car on a bridge or beside a crossing street gets its own street.
   */
  nearest(p: LatLng, maxMeters: number, heading?: number | null, acrossPenalty = 15): Snap | null {
    const d = this.data;
    if (!(maxMeters > 0) || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return null;
    const cos = Math.max(0.01, Math.cos(p.lat * RAD));
    const dLat = (maxMeters / M_PER_DEG) * E7;
    const dLng = (maxMeters / (M_PER_DEG * cos)) * E7;
    const lat = p.lat * E7;
    const lng = p.lng * E7;
    const r0 = Math.max(0, Math.floor((lat - dLat - d.south) / d.cellLat));
    const r1 = Math.min(d.rows - 1, Math.floor((lat + dLat - d.south) / d.cellLat));
    const c0 = Math.max(0, Math.floor((lng - dLng - d.west) / d.cellLng));
    const c1 = Math.min(d.cols - 1, Math.floor((lng + dLng - d.west) / d.cellLng));
    let best: Snap | null = null;
    let bestScore = Infinity;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const cell = r * d.cols + c;
        for (let i = d.gridOff[cell]!; i < d.gridOff[cell + 1]!; i++) {
          const seg = d.gridSeg[i]!;
          const a = d.segA[seg]!;
          const b = d.segB[seg]!;
          // Local flat metres with p at the origin.
          const ax = ((d.nodeLng[a]! - lng) / E7) * cos * M_PER_DEG;
          const ay = ((d.nodeLat[a]! - lat) / E7) * M_PER_DEG;
          const bx = ((d.nodeLng[b]! - lng) / E7) * cos * M_PER_DEG;
          const by = ((d.nodeLat[b]! - lat) / E7) * M_PER_DEG;
          const vx = bx - ax;
          const vy = by - ay;
          const len2 = vx * vx + vy * vy;
          const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, -(ax * vx + ay * vy) / len2));
          const meters = Math.hypot(ax + vx * t, ay + vy * t);
          if (meters > maxMeters) continue;
          let score = meters;
          if (heading !== undefined && heading !== null && Number.isFinite(heading)) {
            const road = (Math.atan2(vx, vy) / RAD + 360) % 360;
            if (Math.min(turnDeg(road, heading), turnDeg((road + 180) % 360, heading)) > 45) score += acrossPenalty;
          }
          // Ties go to the lower segment number, so every copy picks the same road.
          if (score < bestScore || (score === bestScore && best !== null && (a < best.from || (a === best.from && b < best.to)))) {
            bestScore = score;
            const at = this.at(a, b, t);
            best = { from: a, to: b, t, lat: at.lat, lng: at.lng, meters };
          }
        }
      }
    }
    return best;
  }

  /** The neighbour of `node` that continues straightest from `from` (never back to `from`); null at a dead end. */
  private next(from: number, node: number, choose?: Chooser): number | null {
    const here = this.node(node);
    const inBearing = bearingDeg(this.node(from), here);
    const options: number[] = [];
    let straightest = -1;
    let bestTurn = Infinity;
    for (let i = this.data.adjOff[node]!; i < this.data.adjOff[node + 1]!; i++) {
      const n = this.data.adjTo[i]!;
      if (n === from) continue;
      const turn = turnDeg(inBearing, bearingDeg(here, this.node(n)));
      if (turn < bestTurn || (turn === bestTurn && n < options[straightest]!)) {
        bestTurn = turn;
        straightest = options.length;
      }
      options.push(n);
    }
    if (options.length === 0) return null;
    if (choose === undefined || options.length === 1) return options[straightest]!;
    const picked = choose(node, options, straightest);
    return options[Number.isInteger(picked) && picked >= 0 && picked < options.length ? picked : straightest]!;
  }

  /**
   * Walks the road from `start` towards node `first` (start.from or start.to) until the straight line from `origin`
   * is exactly `targetMeters` long, and gives that place; `to` of the answer is the node the walk was heading for.
   * At a junction the straightest road is taken unless `choose` picks another. Null when the road ends first or
   * `maxRoadMeters` of road were walked.
   */
  walk(start: RoadPoint, first: number, origin: LatLng, targetMeters: number, maxRoadMeters: number, choose?: Chooser): WalkEnd | null {
    if (first !== start.from && first !== start.to) return null;
    let from = first === start.to ? start.from : start.to;
    let to = first;
    let here: LatLng = { lat: start.lat, lng: start.lng };
    let road = 0;
    if (flatMeters(origin, here) >= targetMeters) return null;
    // A walk never needs more pieces than this; the bound also ends a walk round a loop of zero-length pieces.
    for (let steps = 0; steps < 10_000; steps++) {
      const end = this.node(to);
      const piece = flatMeters(here, end);
      if (flatMeters(origin, end) >= targetMeters) {
        const s = crossing(origin, here, end, targetMeters);
        const lat = here.lat + (end.lat - here.lat) * s;
        const lng = here.lng + (end.lng - here.lng) * s;
        const a = this.node(from);
        const whole = flatMeters(a, end);
        const t = whole === 0 ? 1 : Math.min(1, Math.max(0, flatMeters(a, { lat, lng }) / whole));
        return road + piece * s > maxRoadMeters ? null : { from, to, t, lat, lng, roadMeters: road + piece * s };
      }
      road += piece;
      if (road > maxRoadMeters) return null;
      const next = this.next(from, to, choose);
      if (next === null) return null;
      from = to;
      to = next;
      here = end;
    }
    return null;
  }

  /**
   * The road from `start` towards node `first`, `meters` of it (straightest at every junction), as points beginning
   * with `start`; shorter when the road ends. At most `maxPoints` points.
   */
  follow(start: RoadPoint, first: number, meters: number, maxPoints: number): LatLng[] {
    const out: LatLng[] = [{ lat: start.lat, lng: start.lng }];
    if ((first !== start.from && first !== start.to) || !(meters > 0)) return out;
    let from = first === start.to ? start.from : start.to;
    let to = first;
    let here = out[0]!;
    let left = meters;
    while (out.length < maxPoints) {
      const end = this.node(to);
      const piece = flatMeters(here, end);
      if (piece >= left) {
        const s = piece === 0 ? 0 : left / piece;
        out.push({ lat: here.lat + (end.lat - here.lat) * s, lng: here.lng + (end.lng - here.lng) * s });
        break;
      }
      if (piece > 0) out.push(end);
      left -= piece;
      const next = this.next(from, to);
      if (next === null) break;
      from = to;
      to = next;
      here = end;
    }
    return out;
  }
}

/** Where on the piece a→b the straight line from `o` first becomes `r` metres long (0..1). */
function crossing(o: LatLng, a: LatLng, b: LatLng, r: number): number {
  const cos = Math.cos(o.lat * RAD);
  const ax = (a.lng - o.lng) * cos * M_PER_DEG;
  const ay = (a.lat - o.lat) * M_PER_DEG;
  const dx = (b.lng - a.lng) * cos * M_PER_DEG;
  const dy = (b.lat - a.lat) * M_PER_DEG;
  const qa = dx * dx + dy * dy;
  if (qa === 0) return 1;
  const qb = 2 * (ax * dx + ay * dy);
  const qc = ax * ax + ay * ay - r * r;
  const disc = qb * qb - 4 * qa * qc;
  if (disc < 0) return 1;
  const root = Math.sqrt(disc);
  // The larger root is where the line leaves the circle of radius r round the origin.
  const s = (-qb + root) / (2 * qa);
  return Math.min(1, Math.max(0, s));
}

/** The loaded road graphs of all areas; a point is answered by the first graph whose bounds hold it. */
export class RoadSet {
  constructor(readonly graphs: readonly { name: string; graph: RoadGraph }[]) {}

  get empty(): boolean {
    return this.graphs.length === 0;
  }

  at(p: LatLng): RoadGraph | null {
    for (const g of this.graphs) if (g.graph.covers(p)) return g.graph;
    return null;
  }
}
