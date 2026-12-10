import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { liveDocument } from "../config/service.js";
import { zoneAt } from "../config/zoneLookup.js";
import { snapToRoadsOf, type SnapToRoadsSetting } from "../config/roadSnapSetting.js";
import { googleDay } from "../maps/googleBudget.js";
import { ROADS_MAX_POINTS, type RoadsClient } from "../maps/googleRoads.js";
import { haversineKm, type LatLng } from "../maps/routing.js";

/**
 * map-cars-snap (docs/contract-notes/map-cars-snap.md): the rider map's free cars are drawn on a real road.
 *
 * Privacy (contract.json#driverHome.nearbyBlur holds): only the BLURRED position is snapped, never the real one, and
 * what goes to Google is not even the blurred point but the centre of its SNAP_CELL_METERS cell. The real position is
 * used for one thing only: a snapped point closer than the blur's minMeters to it is not used (the blurred point is
 * shown instead), so the shown car is never nearer to the real car than the blur allows. A snapped point farther than
 * SNAP_MAX_METERS from its cell centre is not used either. So the shown point is always within
 * maxMeters + half the cell's diagonal + SNAP_MAX_METERS of the real one, and never within minMeters.
 *
 * Cost: the nearest road of a cell is geography, so it is cached by cell and a long time slot (SNAP_SLOT_DAYS), in
 * memory on each copy and in road_snap_cells (shared by every copy, kept through restarts). The misses of one map read
 * go in one nearestRoads call (at most ROADS_MAX_POINTS points). Every call is counted per country and Google day and
 * stops at CountryRules.riderNearby.snapToRoads.dailyCallCap. Off, over the cap, no key, or any failure: the blurred
 * point unchanged, as before.
 *
 * Heading: from the last two snapped positions of the same day key (the opaque key the answer already carries) inside
 * one blur slot (across slots the blur offset changes, so the step would be noise). Kept per copy in memory, by day
 * key only (no driver id).
 */
export const SNAP_CELL_METERS = 25;
/** Roads hardly move: a cell is asked again only once per this many days (the cost driver, docs/contract-notes/map-cars-snap.md). */
export const SNAP_SLOT_DAYS = 90;
/** A road farther than this from the cell centre is not used (a car in a lake is not dragged to the far shore). */
export const SNAP_MAX_METERS = 60;
/** A snapped step shorter than this gives no new heading (the last one is kept). */
export const HEADING_MIN_STEP_METERS = 5;
/** After a failed Google call this copy asks again only after this long (the map shows the blurred cars meanwhile). */
export const SNAP_BACKOFF_MS = 30_000;
const MEMORY_CELLS_MAX = 200_000;
const HEADINGS_MAX = 20_000;
const METERS_PER_DEGREE = 111_320;
const DAY_MS = 86_400_000;

export type SnapCell = { key: string; slot: number; centre: LatLng };

/** The SNAP_CELL_METERS cell of a point ("row:col") and the time slot of `now`: rows of equal height, columns as wide in metres. */
export function snapCell(p: LatLng, now: Date): SnapCell {
  const dLat = SNAP_CELL_METERS / METERS_PER_DEGREE;
  const row = Math.floor(p.lat / dLat);
  const rowLat = (row + 0.5) * dLat;
  const dLng = SNAP_CELL_METERS / (METERS_PER_DEGREE * Math.max(0.01, Math.cos((rowLat * Math.PI) / 180)));
  const col = Math.floor(p.lng / dLng);
  const slot = Math.floor(now.getTime() / (SNAP_SLOT_DAYS * DAY_MS));
  return { key: `${row}:${col}`, slot, centre: { lat: rowLat, lng: (col + 0.5) * dLng } };
}

/** Compass bearing from a to b, whole degrees 0..359. */
export function bearing(a: LatLng, b: LatLng): number {
  const φ1 = (a.lat * Math.PI) / 180;
  const φ2 = (b.lat * Math.PI) / 180;
  const Δλ = ((b.lng - a.lng) * Math.PI) / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360) % 360;
}

const meters = (a: LatLng, b: LatLng) => haversineKm(a, b) * 1000;

/** What the snapper needs around it: the setting, the daily count, the shared cell store. DB-backed in production. */
export type SnapDeps = {
  setting(country: string): Promise<SnapToRoadsSetting>;
  /** Count one Google call of the country today, only when it stays within `cap`; false = the cap is reached. */
  takeCall(country: string, cap: number, now: Date): Promise<boolean>;
  /** The stored road points of these cells for `slot` (an older slot counts as not stored). */
  readCells(keys: string[], slot: number): Promise<Map<string, LatLng | null>>;
  writeCells(cells: Array<{ key: string; at: LatLng | null }>, slot: number, now: Date): Promise<void>;
  countryAt(point: LatLng): Promise<string | null>;
};

/** One car to show: its day key, its blurred position, its real position (only for the minimum distance check), its blur slot. */
export type SnapInput = { key: string; blurred: LatLng; real: LatLng; blurSlot: number };
export type SnapOutput = { lat: number; lng: number; snapped: boolean; heading?: number };

type Log = { warn(data: Record<string, unknown>, message: string): void };

export class RoadSnapper {
  private readonly cells = new Map<string, { at: LatLng | null; slot: number }>();
  private readonly headings = new Map<string, { at: LatLng; blurSlot: number; heading?: number }>();
  private failedAt = -Infinity;

  constructor(
    private readonly roads: RoadsClient,
    private readonly deps: SnapDeps,
    private readonly options: { minMeters: number; log?: Log } = { minMeters: 100 },
  ) {}

  /** The country of a map point (its zone's), or null outside every zone (no snapping there). */
  countryAt(point: LatLng): Promise<string | null> {
    return this.deps.countryAt(point).catch(() => null);
  }

  /** The shown positions of `cars` (same order). Never throws: any problem gives the blurred points. */
  async snap(country: string | null, cars: SnapInput[], now: Date): Promise<SnapOutput[]> {
    const plain = (): SnapOutput[] => cars.map((c) => ({ lat: c.blurred.lat, lng: c.blurred.lng, snapped: false }));
    if (country === null || cars.length === 0) return plain();
    let setting: SnapToRoadsSetting;
    try {
      setting = await this.deps.setting(country);
    } catch {
      return plain();
    }
    if (!setting.enabled) return plain();
    const cellOf = cars.map((c) => snapCell(c.blurred, now));
    await this.fill(country, setting.dailyCallCap, cellOf, now);
    return cars.map((car, i) => {
      const cell = cellOf[i]!;
      const kept = this.cells.get(cell.key);
      const road = kept !== undefined && kept.slot === cell.slot ? kept.at : undefined;
      const usable = road !== undefined && road !== null && meters(cell.centre, road) <= SNAP_MAX_METERS && meters(car.real, road) >= this.options.minMeters;
      if (!usable) return { lat: car.blurred.lat, lng: car.blurred.lng, snapped: false };
      const heading = this.headingOf(car, road);
      return { lat: road.lat, lng: road.lng, snapped: true, ...(heading !== undefined ? { heading } : {}) };
    });
  }

  /** For tests: how many cells this copy keeps. */
  get keptCells(): number {
    return this.cells.size;
  }

  private async fill(country: string, cap: number, cellOf: SnapCell[], now: Date): Promise<void> {
    const slot = cellOf[0]!.slot;
    const missing = new Map<string, LatLng>();
    for (const cell of cellOf) if (this.cells.get(cell.key)?.slot !== slot) missing.set(cell.key, cell.centre);
    if (missing.size === 0) return;
    try {
      const stored = await this.deps.readCells([...missing.keys()], slot);
      for (const [key, at] of stored) {
        this.keep(key, at, slot);
        missing.delete(key);
      }
    } catch {
      // The shared store is a cache: when it cannot be read, Google is asked (within the cap).
    }
    if (missing.size === 0 || cap <= 0 || now.getTime() - this.failedAt < SNAP_BACKOFF_MS) return;
    const keys = [...missing.keys()];
    for (let start = 0; start < keys.length; start += ROADS_MAX_POINTS) {
      const chunk = keys.slice(start, start + ROADS_MAX_POINTS);
      let allowed: boolean;
      try {
        allowed = await this.deps.takeCall(country, cap, now);
      } catch {
        allowed = false;
      }
      if (!allowed) return;
      let answer: Array<LatLng | null>;
      try {
        answer = await this.roads.nearestRoads(chunk.map((k) => missing.get(k)!));
      } catch (error) {
        this.failedAt = now.getTime();
        // Only our own reason word: never the request, its URL or the key.
        this.options.log?.warn({ roadSnap: "fallback", reason: (error as { reason?: string } | null)?.reason ?? "error" }, "Google Roads unavailable; nearby cars shown blurred only");
        return;
      }
      const found = chunk.map((key, i) => ({ key, at: answer[i] ?? null }));
      for (const f of found) this.keep(f.key, f.at, slot);
      await this.deps.writeCells(found, slot, now).catch(() => undefined);
    }
  }

  private keep(key: string, at: LatLng | null, slot: number): void {
    if (this.cells.size >= MEMORY_CELLS_MAX && !this.cells.has(key)) {
      // The oldest tenth goes (Map keeps insertion order).
      let drop = Math.ceil(MEMORY_CELLS_MAX / 10);
      for (const k of this.cells.keys()) {
        this.cells.delete(k);
        if (--drop <= 0) break;
      }
    }
    this.cells.delete(key);
    this.cells.set(key, { at, slot });
  }

  private headingOf(car: SnapInput, at: LatLng): number | undefined {
    const last = this.headings.get(car.key);
    let heading: number | undefined;
    if (last !== undefined && last.blurSlot === car.blurSlot) {
      heading = meters(last.at, at) >= HEADING_MIN_STEP_METERS ? bearing(last.at, at) : last.heading;
    }
    if (this.headings.size >= HEADINGS_MAX && !this.headings.has(car.key)) this.headings.delete(this.headings.keys().next().value as string);
    this.headings.delete(car.key);
    this.headings.set(car.key, { at, blurSlot: car.blurSlot, ...(heading !== undefined ? { heading } : {}) });
    return heading;
  }
}

/* ------------------------------------------------------------------ the database side */

/** The country's live setting (its standard country_rules, through the live-document cache). */
export async function snapSettingFor(ex: Executor, country: string): Promise<SnapToRoadsSetting> {
  const live = await liveDocument(ex, "country_rules", `standard-${country}`);
  return snapToRoadsOf(live?.document);
}

/** One more call of the country today, in one statement: counted only while under `cap` (no race between copies). */
export async function takeSnapCall(ex: Executor, country: string, cap: number, now: Date): Promise<boolean> {
  if (cap <= 0) return false;
  const day = googleDay(now);
  const row = await sql<{ calls: number }>`
    INSERT INTO google_road_snap_calls_daily (day, country, calls) VALUES (${day}, ${country}, 1)
    ON CONFLICT (day, country) DO UPDATE SET calls = google_road_snap_calls_daily.calls + 1
    WHERE google_road_snap_calls_daily.calls < ${cap}
    RETURNING calls`.execute(ex);
  return row.rows.length > 0;
}

/** The snap calls of a country on the Google day of `now` (for admin reporting and tests). */
export async function snapCallsToday(ex: Executor, country: string, now: Date): Promise<number> {
  const row = await ex.selectFrom("google_road_snap_calls_daily").select("calls").where("day", "=", googleDay(now)).where("country", "=", country).executeTakeFirst();
  return row?.calls ?? 0;
}

export function dbSnapDeps(ex: Executor): SnapDeps {
  const countryOfZone = new Map<string, string>();
  return {
    setting: (country) => snapSettingFor(ex, country),
    takeCall: (country, cap, now) => takeSnapCall(ex, country, cap, now),
    async readCells(keys, slot) {
      const out = new Map<string, LatLng | null>();
      if (keys.length === 0) return out;
      const rows = await ex.selectFrom("road_snap_cells").select(["cell", "lat", "lng"]).where("cell", "in", keys).where("slot", "=", slot).execute();
      for (const r of rows) out.set(r.cell, r.lat !== null && r.lng !== null ? { lat: r.lat, lng: r.lng } : null);
      return out;
    },
    async writeCells(cells, slot, now) {
      if (cells.length === 0) return;
      const values = cells.map((c) => ({ cell: c.key, slot, lat: c.at?.lat ?? null, lng: c.at?.lng ?? null, updated_at: now }));
      await ex
        .insertInto("road_snap_cells")
        .values(values)
        .onConflict((oc) => oc.column("cell").doUpdateSet((eb) => ({ slot: eb.ref("excluded.slot"), lat: eb.ref("excluded.lat"), lng: eb.ref("excluded.lng"), updated_at: eb.ref("excluded.updated_at") })))
        .execute();
    },
    async countryAt(point) {
      const zone = await zoneAt(ex, point);
      if (zone === null) return null;
      const known = countryOfZone.get(zone.zoneId);
      if (known !== undefined) return known;
      const row = await ex.selectFrom("zones").select("country").where("zone_id", "=", zone.zoneId).executeTakeFirst();
      if (row === undefined) return null;
      countryOfZone.set(zone.zoneId, row.country);
      return row.country;
    },
  };
}
