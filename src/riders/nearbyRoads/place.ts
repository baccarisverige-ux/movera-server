import { createHmac } from "node:crypto";
import { encodePolyline } from "../../maps/polyline.js";
import { bearingDeg, flatMeters, turnDeg, type Chooser, type LatLng, type RoadGraph, type RoadPoint } from "../../maps/roads/graph.js";

/**
 * Map cars on roads: where one free car is shown. Pure functions of (the car's position, the driver, the clock's
 * slot, the road file, the server secret), so every server copy gives the same answer and nothing is stored.
 *
 * The rule (owner 2026-12-10): the shown point is on a road, the straight line from the real position is inside the
 * band (100–200 m; wider in a sparse area), never shorter.
 *  - Which way along the road: an HMAC of the driver gives a fixed compass axis; the walk leaves the car towards the
 *    end of its street that points into that half of the compass. Fixed per driver on purpose: two shown points of
 *    one real place on opposite sides would give the place away as their middle.
 *  - How far: a moving car takes the slot's distance (HMAC of driver and 10-minute slot, as the blur always did); a
 *    standing car takes one distance per parking place for good (HMAC of driver and place), measured from the place's
 *    grid point, so the shown point of a parked car never changes and cannot be averaged or intersected over time.
 *  - Heading: the road's bearing at the shown point (owner 2026-12-10: every car on a road lies along it). A moving
 *    car is turned the way it drives: the phone's GPS heading only picks the street and which of its two directions,
 *    and is never sent. A standing car, or one whose driving direction is not known, takes one of the two directions
 *    by a seeded coin of its own (per driver and place), so the heading never points at the real car.
 *  - Trail: the road behind the shown point, worked out from the shown point, its heading and the road file alone.
 */
const M_PER_DEG = 111_320;
const RAD = Math.PI / 180;

const hmac = (secret: string, text: string): Buffer => createHmac("sha256", secret).update(text).digest();
/** 0 <= value < 1 from 4 bytes of a digest. */
const unit = (digest: Buffer, offset: number): number => digest.readUInt32BE(offset) / 0x1_0000_0000;

export type Band = { min: number; max: number };
/** Kept clear of the band's edges so that rounding the shown point never crosses them. */
export const EDGE_METERS = 1.5;

/** The driver's fixed compass axis, degrees 0..360. */
export const driverAxis = (secret: string, driverId: string): number => unit(hmac(secret, `nearby-road-axis|${driverId}`), 0) * 360;

/** A moving car: the slot's distance inside the band and the slot's angle (the plain blur's direction). */
export function slotDraw(secret: string, driverId: string, slot: number, band: Band): { meters: number; angle: number } {
  const h = hmac(secret, `nearby-blur|${slot}|${driverId}`);
  return { meters: band.min + EDGE_METERS + unit(h, 0) * (band.max - band.min - 2 * EDGE_METERS), angle: unit(h, 4) * 2 * Math.PI };
}

/** The grid a parking place is rounded to (about 11 m): a car that parks at the same spot again gets the same place. */
export const PLACE_LAT = 0.0001;
export const PLACE_LNG = 0.0002;
/** The furthest a place's grid point can be from a position inside it, metres (half the diagonal at the equator, the worst case). */
export const PLACE_REACH_METERS = Math.hypot(PLACE_LAT * M_PER_DEG, PLACE_LNG * M_PER_DEG) / 2;

export function placeOf(p: LatLng): { key: string; centre: LatLng } {
  const row = Math.floor(p.lat / PLACE_LAT);
  const col = Math.floor(p.lng / PLACE_LNG);
  return { key: `${row}:${col}`, centre: { lat: (row + 0.5) * PLACE_LAT, lng: (col + 0.5) * PLACE_LNG } };
}

/**
 * A standing car: one distance and angle per (driver, place) for good. The distance leaves `slack` metres to both
 * edges of the band, because it is measured from the place's grid point and the car may be `slack` away from it.
 */
export function standDraw(secret: string, driverId: string, placeKey: string, band: Band, slack: number): { meters: number; angle: number } {
  const h = hmac(secret, `nearby-road-stand|${band.min}-${band.max}|${placeKey}|${driverId}`);
  const lo = band.min + slack + EDGE_METERS;
  const hi = band.max - slack - EDGE_METERS;
  return { meters: hi > lo ? lo + unit(h, 0) * (hi - lo) : (band.min + band.max) / 2, angle: unit(h, 4) * 2 * Math.PI };
}

/** A seeded whole number below `n` (junction branches, delays). */
export const seeded = (secret: string, label: string, n: number): number => (n <= 1 ? 0 : Math.floor(unit(hmac(secret, label), 0) * n));

/** The plain blur: `meters` from `origin` at `angle` (radians from north). */
export function vectorPoint(origin: LatLng, meters: number, angle: number): LatLng {
  return { lat: origin.lat + (meters * Math.cos(angle)) / M_PER_DEG, lng: origin.lng + (meters * Math.sin(angle)) / (M_PER_DEG * Math.max(0.01, Math.cos(origin.lat * RAD))) };
}

export type RoadPlacement = { lat: number; lng: number; heading: number; via: "osm" | "osmNearby" };
export type PlaceInput = {
  /** Where the distance is measured from: the real position (moving) or the parking place's grid point (standing). */
  origin: LatLng;
  meters: number;
  /** The plain-blur point of the same draw: the target of the second try. */
  blurPoint: LatLng;
  axis: number;
  /** Only for a moving car; never part of the answer. */
  gpsHeading: number | null;
  standing: boolean;
  snapMaxMeters: number;
  /** The second try accepts a road this far from the blur point when the distance from `origin` stays inside `accept`. */
  accept: Band;
  maxRoadMeters: number;
  choose?: Chooser;
  /**
   * Which of the road's two directions the heading takes when the driving direction is not known (a standing car, a
   * car without a GPS heading): a seeded coin of its own, so the heading never tells on which side the real car is.
   */
  coin: boolean;
};

const NEARBY_ROAD_METERS = 150;

/** The shown point on the road graph, or null when this car cannot be put on a road here. */
export function placeOnRoad(graph: RoadGraph, input: PlaceInput): RoadPlacement | null {
  const snap = graph.nearest(input.origin, input.snapMaxMeters, input.standing ? null : input.gpsHeading);
  if (snap !== null) {
    const along = bearingDeg(graph.node(snap.from), graph.node(snap.to));
    const first = (along - input.axis + 360) % 360 < 180 ? snap.to : snap.from;
    const other = first === snap.to ? snap.from : snap.to;
    let walked = first;
    // The driver's side of the street first; the other way only when the road ends before the distance is reached.
    let end = graph.walk(snap, first, input.origin, input.meters, input.maxRoadMeters, input.choose);
    if (end === null) {
      walked = other;
      end = graph.walk(snap, other, input.origin, input.meters, input.maxRoadMeters, input.choose);
    }
    if (end !== null) {
      const along = bearingDeg(graph.node(end.from), graph.node(end.to));
      const driven = input.standing ? null : shownHeading(graph, snap, walked, end, input.gpsHeading);
      return { lat: end.lat, lng: end.lng, heading: driven ?? Math.round(input.coin ? along : (along + 180) % 360) % 360, via: "osm" };
    }
  }
  // Second try: the road nearest to the plain-blur point, when the distance rule still holds there.
  const near = graph.nearest(input.blurPoint, NEARBY_ROAD_METERS);
  if (near !== null) {
    const meters = flatMeters(input.origin, near);
    if (meters >= input.accept.min && meters <= input.accept.max) {
      const along = bearingDeg(graph.node(near.from), graph.node(near.to));
      const gps = input.standing || input.gpsHeading === null || !Number.isFinite(input.gpsHeading) ? null : ((input.gpsHeading % 360) + 360) % 360;
      const forward = gps === null ? input.coin : turnDeg(along, gps) <= 90;
      return { lat: near.lat, lng: near.lng, heading: Math.round(forward ? along : (along + 180) % 360) % 360, via: "osmNearby" };
    }
  }
  return null;
}

/** The road's bearing at the walk's end, turned the way the car drives; null when the driving direction is not known. */
function shownHeading(graph: RoadGraph, snap: RoadPoint, walkedTowards: number, end: RoadPoint, gpsHeading: number | null): number | null {
  const toBearing = bearingDeg(graph.node(snap.from), graph.node(snap.to));
  let drivesTo: number | null = null;
  if (gpsHeading !== null && Number.isFinite(gpsHeading)) drivesTo = turnDeg(toBearing, ((gpsHeading % 360) + 360) % 360) <= 90 ? snap.to : snap.from;
  else if (graph.drivable(snap.from, snap.to) !== graph.drivable(snap.to, snap.from)) drivesTo = graph.drivable(snap.from, snap.to) ? snap.to : snap.from;
  if (drivesTo === null) return null;
  const walkBearing = bearingDeg(graph.node(end.from), graph.node(end.to));
  const bearing = drivesTo === walkedTowards ? walkBearing : (walkBearing + 180) % 360;
  return Math.round(bearing) % 360;
}

export const round5 = (v: number): number => Math.round(v * 1e5) / 1e5;

/**
 * The road just behind a shown car, ending at it, as an encoded polyline — from the shown item and the road file
 * only, so it carries nothing the map does not. Undefined when the point is not on a road or the line is too short.
 */
export function trailOf(graph: RoadGraph, shown: { lat: number; lng: number; heading: number }, meters: number, maxPoints: number): string | undefined {
  if (!(meters > 0) || maxPoints < 2) return undefined;
  const snap = graph.nearest(shown, 3, shown.heading, 3);
  if (snap === null) return undefined;
  const toBearing = bearingDeg(graph.node(snap.from), graph.node(snap.to));
  const behind = turnDeg(toBearing, shown.heading) <= 90 ? snap.from : snap.to;
  // From the car backwards; a point less than 2 m after the one before it adds nothing the app can draw.
  const back = graph.follow({ ...snap, lat: shown.lat, lng: shown.lng }, behind, meters, maxPoints).filter((p, i, all) => i === 0 || flatMeters(all[i - 1]!, p) >= 2);
  const line = back.reverse();
  if (line.length < 2 || flatMeters(line[0]!, line[line.length - 1]!) < 5) return undefined;
  return encodePolyline(line);
}
