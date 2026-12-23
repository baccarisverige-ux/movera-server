import { readFileSync } from "node:fs";
import { CONTRACTS_DIR } from "../contract/contract.js";
import type { Executor } from "../db/db.js";
import { badRequest } from "../http/errors.js";
import { haversineKm } from "../maps/routing.js";

/**
 * v0.18.224 (contract.json#airportPickup, AIRPORT-TERMINAL, owner 2026-12-14): an airport's terminal pickup points and
 * airlines. A never-saved airport reads as its seed (fixtures/airport_pickup.json, UNCONFIRMED, disabled, version 0).
 */

export type AirportPoint = { pointId: string; label: string; lat: number; lng: number; walkNote?: string; sortOrder: number; confirmed: boolean };
export type AirportAirline = { airlineId: string; name: string; initials: string; tone: string; pointIds: string[]; popular: boolean; confirmed: boolean };
export type AirportPickup = {
  airportId: string; code: string; name: string; city?: string; center: { lat: number; lng: number }; radiusMeters: number;
  enabled: boolean; points: AirportPoint[]; airlines: AirportAirline[]; version: number; updatedAt?: string;
};
export type AirportPlace = { lat: number; lng: number; address?: string; airportPointId?: string; airportLabel?: string };

/** The point rule: within this many metres of the named point (contract.json#airportPickup.validation). */
export const AIRPORT_POINT_METERS = 30;

type Seed = { airports: Array<Omit<AirportPickup, "version" | "updatedAt">> };
let seedCache: Seed | null = null;
export function airportSeed(): Seed {
  seedCache ??= JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/airport_pickup.json`, "utf8")) as Seed;
  return seedCache;
}
const seedOf = (airportId: string): AirportPickup | null => {
  const s = airportSeed().airports.find((a) => a.airportId === airportId);
  return s ? { ...structuredClone(s), enabled: false, version: 0 } : null;
};

type Row = { airport_id: string; document: unknown; enabled: boolean; version: number; updated_at: Date };
const fromRow = (row: Row): AirportPickup => {
  const doc = (typeof row.document === "string" ? JSON.parse(row.document) : row.document) as AirportPickup;
  return { ...doc, airportId: row.airport_id, enabled: row.enabled, version: row.version, updatedAt: row.updated_at.toISOString() };
};

/** Every airport: the saved ones and the seeds never saved (admin list). */
export async function allAirports(db: Executor): Promise<AirportPickup[]> {
  const rows = (await db.selectFrom("airport_pickups").selectAll().execute()) as Row[];
  const saved = rows.map(fromRow);
  const ids = new Set(saved.map((a) => a.airportId));
  const seeds = airportSeed().airports.filter((a) => !ids.has(a.airportId)).map((a) => seedOf(a.airportId)!);
  return [...saved, ...seeds].sort((a, b) => a.airportId.localeCompare(b.airportId));
}

export async function airportById(db: Executor, airportId: string): Promise<AirportPickup | null> {
  const row = (await db.selectFrom("airport_pickups").selectAll().where("airport_id", "=", airportId).executeTakeFirst()) as Row | undefined;
  return row ? fromRow(row) : seedOf(airportId);
}

export const summaryOf = (a: AirportPickup, admin: boolean) => ({
  airportId: a.airportId, code: a.code, name: a.name, ...(a.city ? { city: a.city } : {}), center: a.center, radiusMeters: a.radiusMeters,
  ...(admin ? { enabled: a.enabled } : {}),
});

/** A whole document's own rules beyond the schema: unique ids, airlines only on existing points. Null = fine. */
export function documentProblem(doc: { points: AirportPoint[]; airlines: AirportAirline[] }): string | null {
  const ids = new Set<string>();
  for (const p of doc.points) {
    if (ids.has(p.pointId)) return `duplicate point ${p.pointId}`;
    ids.add(p.pointId);
  }
  const lines = new Set<string>();
  for (const l of doc.airlines) {
    if (lines.has(l.airlineId)) return `duplicate airline ${l.airlineId}`;
    lines.add(l.airlineId);
    const missing = l.pointIds.find((x) => !ids.has(x));
    if (missing) return `airline ${l.airlineId} names missing point ${missing}`;
    if (new Set(l.pointIds).size !== l.pointIds.length) return `airline ${l.airlineId} names a point twice`;
  }
  return null;
}

/** The airport point decision for one place (contract.json#airportPickup.validation); the label it gets, or why not. */
export function pointDecision(airports: AirportPickup[], place: AirportPlace): { ok: true; label: string } | { ok: false } {
  for (const a of airports) {
    if (!a.enabled) continue;
    const point = a.points.find((p) => p.pointId === place.airportPointId);
    if (!point) continue;
    if (haversineKm(point, place) * 1000 > AIRPORT_POINT_METERS) return { ok: false };
    return { ok: true, label: `${a.code} · ${point.label}` };
  }
  return { ok: false };
}

/**
 * POST /quotes and POST /trips: every place with airportPointId must be a point of an enabled airport within 30 m; the
 * server writes its airportLabel (a sent label is replaced). A place without one is untouched; a label without a point is
 * dropped (only the server names a terminal).
 */
export async function resolveAirportPlaces<T extends AirportPlace>(db: Executor, places: T[]): Promise<T[]> {
  if (!places.some((p) => p.airportPointId !== undefined || p.airportLabel !== undefined)) return places;
  const enabled = ((await db.selectFrom("airport_pickups").selectAll().where("enabled", "=", true).execute()) as Row[]).map(fromRow);
  return places.map((p) => {
    if (p.airportPointId === undefined) {
      if (p.airportLabel === undefined) return p;
      const { airportLabel: _drop, ...rest } = p;
      return rest as T;
    }
    const got = pointDecision(enabled, p);
    if (!got.ok) throw badRequest("This airport pickup point is not available. Choose a terminal again.", "airport_point_invalid");
    return { ...p, airportLabel: got.label };
  });
}

/**
 * A pickup or drop-off of a booked trip that is sent again (a route change, a moved pickup). Exactly where the trip has it:
 * it keeps the trip's terminal (the rider app sends no airportPointId then), also when that airport was changed since the
 * booking. Any other place with airportPointId must be a real point (400 airport_point_invalid) and gets the server's
 * label; a sent label alone is dropped.
 */
export async function namedOnTrip<T extends AirportPlace>(db: Executor, place: T, was: AirportPlace): Promise<T> {
  const same = place.lat === was.lat && place.lng === was.lng && (place.airportPointId ?? was.airportPointId) === was.airportPointId;
  if (!same || was.airportPointId === undefined || was.airportLabel === undefined) return (await resolveAirportPlaces(db, [place]))[0]!;
  return { ...place, airportPointId: was.airportPointId, airportLabel: was.airportLabel };
}

/** Only a pickup or a drop-off can be a terminal (contract.json#airportPickup.trip): a stop keeps no label and no terminal id. */
export function plainStops<T extends AirportPlace>(stops: T[]): T[] {
  return stops.map(({ airportLabel: _label, airportPointId: _point, ...stop }) => stop as T);
}
