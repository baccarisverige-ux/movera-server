import { createHmac } from "node:crypto";
import { haversineKm } from "../../maps/routing.js";
import { flatMeters, type LatLng } from "../../maps/roads/graph.js";
import { RoadSet } from "../../maps/roads/graph.js";
import type { RoadsLoad } from "../../maps/roads/load.js";
import { GoogleRoadsFallback } from "./googleRoads.js";
import { NearbyLimits } from "./limits.js";
import { driverAxis, PLACE_REACH_METERS, placeOf, placeOnRoad, round5, seeded, slotDraw, standDraw, trailOf, vectorPoint, type Band } from "./place.js";
import { MapCarsSettingsCache, type MapCarsSettings } from "./settings.js";

/**
 * Map cars on roads (owner 2026-12-10; docs/contract-notes/map-cars-roads.md): what the rider's map shows of the free
 * cars of one map cell, with the privacy rules. One object per server process; everything it remembers is in memory
 * only and never reaches an answer except as the shown cars themselves.
 *
 * Per driver it remembers where the car last stopped (to tell standing from moving, and for how long), per cell the
 * cars it showed last (so a car that goes offline or takes a trip leaves the map a seeded few seconds later). Rules:
 *  - standing cars keep one shown point per parking place (place.ts); moving cars move along the road;
 *  - a new car in a watched cell appears a seeded 0..delayMaxSeconds late, a gone car leaves as late;
 *  - after the day key changes (Stockholm midnight) a standing car is left out for a seeded gap;
 *  - sparse area (fewer than sparseMinCars free cars within the nearby radius of the car): a wider band, and a car
 *    standing longer than hideStandingAfterMinutes is not shown;
 *  - last check on every car: the shown point is inside the band from the REAL position, else the car is left out.
 */
export type FreeCarRow = { driver_id: string; lat: number; lng: number; heading: number | null; moving?: boolean | null };
export type ShownCar = { key: string; lat: number; lng: number; heading?: number; trail?: string };
export type PlacedCounts = { osm: number; osmNearby: number; google: number; blur: number; hidden: number };

type Memory = { fix0: LatLng; placeKey: string; centre: LatLng; since: number; movedAt: number | null; appearAt: number; lastSeen: number };
type CellMemory = { at: number; shown: Map<string, { car: ShownCar; seenAt: number }> };

/** A cell read at most this long ago is "watched": a car new to it appears late, so its start is not seen to the second. */
const WATCHED_MS = 30_000;
const TRAIL_MAX_POINTS = 12;
const STOCKHOLM_CLOCK = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Stockholm", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

/** Milliseconds since the last Stockholm midnight (when the day key changed). */
export function msIntoStockholmDay(now: Date): number {
  const parts = Object.fromEntries(STOCKHOLM_CLOCK.formatToParts(now).map((p) => [p.type, Number(p.value)]));
  return ((parts["hour"]! * 60 + parts["minute"]!) * 60 + parts["second"]!) * 1000 + (now.getTime() % 1000);
}

export type CellInput = {
  cell: string;
  /** Free cars with their REAL positions: every car within `placeRadius + sparseRadius` of `centre`, or the nearest `rowLimit`. */
  rows: FreeCarRow[];
  rowLimit: number;
  centre: LatLng;
  /** Cars within this of the centre are shown; the rest of `rows` only count as neighbours. */
  placeRadius: number;
  sparseRadius: number;
  secret: string;
  now: Date;
  settings: MapCarsSettings;
  country: string;
  band: Band;
  stableMinutes: number;
  keyOf: (driverId: string) => string;
};

export class NearbyRoads {
  readonly settings = new MapCarsSettingsCache();
  readonly limits = new NearbyLimits();
  readonly google: GoogleRoadsFallback;
  readonly roads: RoadSet;
  private readonly drivers = new Map<string, Memory>();
  private readonly cells = new Map<string, CellMemory>();
  private readonly placed = new Map<number, PlacedCounts>();

  constructor(readonly load: RoadsLoad = { roads: new RoadSet([]), loaded: [], problems: [], attribution: "© OpenStreetMap contributors" }, google: GoogleRoadsFallback = new GoogleRoadsFallback()) {
    this.roads = load.roads;
    this.google = google;
  }

  private note(kind: keyof PlacedCounts, at: number): void {
    const minute = Math.floor(at / 60_000);
    let c = this.placed.get(minute);
    if (c === undefined) {
      this.placed.set(minute, (c = { osm: 0, osmNearby: 0, google: 0, blur: 0, hidden: 0 }));
      for (const k of this.placed.keys()) if (k < minute - 60) this.placed.delete(k);
    }
    c[kind] += 1;
  }

  /** Counts of the last hour on this copy (how each shown car was placed). Never a position. */
  placedLastHour(now: Date): PlacedCounts {
    const from = Math.floor(now.getTime() / 60_000) - 60;
    const total: PlacedCounts = { osm: 0, osmNearby: 0, google: 0, blur: 0, hidden: 0 };
    for (const [minute, c] of this.placed) if (minute > from) for (const k of Object.keys(total) as (keyof PlacedCounts)[]) total[k] += c[k];
    return total;
  }

  private observe(r: FreeCarRow, at: number, s: MapCarsSettings, watched: boolean, secret: string): Memory {
    const fix = { lat: r.lat, lng: r.lng };
    let m = this.drivers.get(r.driver_id);
    if (m === undefined) {
      if (this.drivers.size > 50_000) for (const [k, v] of this.drivers) if (at - v.lastSeen > 86_400_000) this.drivers.delete(k);
      const place = placeOf(fix);
      // First sight: standing unless the phone says the car moves (then it is a moving car until it has stood standAfterSeconds).
      m = { fix0: fix, placeKey: place.key, centre: place.centre, since: at, movedAt: r.moving === true ? at : null, appearAt: watched ? at + seeded(secret, `nearby-seen|${Math.floor(at / 60_000)}|${r.driver_id}`, s.delayMaxSeconds + 1) * 1000 : at, lastSeen: at };
      this.drivers.set(r.driver_id, m);
    } else if (flatMeters(m.fix0, fix) > s.standRadiusMeters) {
      const place = placeOf(fix);
      m.fix0 = fix;
      m.placeKey = place.key;
      m.centre = place.centre;
      m.since = at;
      m.movedAt = at;
    }
    m.lastSeen = at;
    return m;
  }

  /** The shown cars of one cell read. Synchronous: no engine is ever awaited here. */
  cellCars(input: CellInput): ShownCar[] {
    const { rows, secret, settings: s, now } = input;
    const at = now.getTime();
    const before = this.cells.get(input.cell);
    const watched = before !== undefined && at - before.at <= WATCHED_MS;
    const osm = s.engines.includes("osm");
    const google = s.engines.includes("google") && this.google.keySet && s.googleDailyCap > 0 && s.googleMonthlyCap > 0;
    const slot = Math.floor(at / (input.stableMinutes * 60_000));
    const intoDay = msIntoStockholmDay(now);
    const day = Math.floor((at - intoDay) / 1000);
    const slack = s.standRadiusMeters + PLACE_REACH_METERS;
    const out: ShownCar[] = [];
    const shown: CellMemory["shown"] = new Map();
    const present = new Set<string>();
    // The nearest `rowLimit` cars filled the read: the area is dense, whatever the count round one car says.
    const full = rows.length >= input.rowLimit;
    for (const r of rows) {
      present.add(r.driver_id);
      const real = { lat: r.lat, lng: r.lng };
      if (flatMeters(input.centre, real) > input.placeRadius) continue;
      const id = r.driver_id;
      const m = this.observe(r, at, s, watched, secret);
      if (at < m.appearAt) continue;
      let sparse = false;
      if (s.sparseMinCars > 0 && !full) {
        let count = 0;
        for (const o of rows) if (flatMeters(real, o) <= input.sparseRadius) count += 1;
        sparse = count < s.sparseMinCars;
      }
      const standing = m.movedAt === null || at - m.since >= s.standAfterSeconds * 1000;
      if (standing) {
        const gapSeconds = s.midnightGapMinMinutes * 60 + seeded(secret, `nearby-gap|${day}|${id}`, (s.midnightGapMaxMinutes - s.midnightGapMinMinutes) * 60 + 1);
        if (intoDay < gapSeconds * 1000 || (sparse && s.hideStandingAfterMinutes > 0 && at - m.since >= s.hideStandingAfterMinutes * 60_000)) {
          this.note("hidden", at);
          continue;
        }
      }
      const band: Band = sparse ? { min: s.sparseWalkMinMeters, max: s.sparseWalkMaxMeters } : input.band;
      const draw = standing ? standDraw(secret, id, m.placeKey, band, slack) : slotDraw(secret, id, slot, band);
      const origin = standing ? m.centre : real;
      const blurPoint = vectorPoint(origin, draw.meters, draw.angle);
      const graph = osm ? this.roads.at(real) : null;
      let car: { lat: number; lng: number; heading?: number; trail?: string } | null = null;
      let via: keyof PlacedCounts = "blur";
      if (graph !== null) {
        const seedOf = standing ? m.placeKey : String(slot);
        const placed = placeOnRoad(graph, {
          origin,
          meters: draw.meters,
          blurPoint,
          axis: driverAxis(secret, id),
          gpsHeading: r.heading,
          standing,
          snapMaxMeters: s.snapMaxMeters,
          accept: standing ? { min: band.min + slack + 1, max: band.max - slack - 1 } : { min: band.min + 1, max: band.max - 1 },
          maxRoadMeters: 3 * band.max,
          coin: seeded(secret, `nearby-road-coin|${standing ? m.placeKey : "moving"}|${id}`, 2) === 1,
          ...(s.junctionMode === "seeded" ? { choose: (node: number, options: number[]) => seeded(secret, `nearby-branch|${seedOf}|${id}|${node}`, options.length) } : {}),
        });
        if (placed !== null) {
          via = placed.via;
          car = { lat: round5(placed.lat), lng: round5(placed.lng) };
          car.heading = placed.heading;
          // A trail is for a car that drives: the road it came along.
          if (!standing) {
            const trail = trailOf(graph, { lat: car.lat, lng: car.lng, heading: placed.heading }, s.trailMeters, TRAIL_MAX_POINTS);
            if (trail !== undefined) car.trail = trail;
          }
        }
      }
      if (car === null && google && standing) {
        // Google only ever sees the blurred point of a standing car; its answer serves a later read.
        const asked = { lat: round5(blurPoint.lat), lng: round5(blurPoint.lng) };
        const kept = this.google.kept5(asked, now);
        if (kept === undefined) this.google.ask(input.country, createHmac("sha256", secret).update(`nearby-google|${id}`).digest("base64url").slice(0, 16), asked, { daily: s.googleDailyCap, monthly: s.googleMonthlyCap }, now);
        else if (kept !== null) {
          via = "google";
          car = { lat: round5(kept.lat), lng: round5(kept.lng) };
        }
      }
      if (car === null) {
        // In an area with a road file (or a Google fallback) the owner's rule is "always on a road".
        if ((graph !== null || (google && standing)) && s.whenNoRoad === "hide") {
          this.note("hidden", at);
          continue;
        }
        via = "blur";
        car = { lat: round5(blurPoint.lat), lng: round5(blurPoint.lng) };
      }
      // The rule that must never break: the shown point is inside the band from the REAL position.
      const meters = haversineKm(real, car) * 1000;
      if (!(meters >= band.min && meters <= band.max)) {
        this.note("hidden", at);
        continue;
      }
      this.note(via, at);
      const item: ShownCar = { key: input.keyOf(id), lat: car.lat, lng: car.lng, ...(car.heading !== undefined ? { heading: car.heading } : {}), ...(car.trail !== undefined ? { trail: car.trail } : {}) };
      out.push(item);
      shown.set(id, { car: item, seenAt: at });
    }
    // A car that is gone (offline, on a trip, stale) stays at its last shown point a seeded few seconds.
    if (before !== undefined) {
      for (const [id, last] of before.shown) {
        if (present.has(id)) continue;
        const linger = seeded(secret, `nearby-gone|${Math.floor(last.seenAt / 60_000)}|${id}`, s.delayMaxSeconds + 1) * 1000;
        if (at - last.seenAt < linger && last.car.key === input.keyOf(id)) {
          out.push(last.car);
          shown.set(id, last);
        }
      }
    }
    if (this.cells.size > 5_000) for (const [k, v] of this.cells) if (at - v.at > 120_000) this.cells.delete(k);
    this.cells.set(input.cell, { at, shown });
    return out;
  }
}
