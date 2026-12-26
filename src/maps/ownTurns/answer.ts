import { sql } from "kysely";
import type { Db } from "../../db/db.js";
import type { TripRow } from "../../db/tripLog.js";
import { alongRoute, encodePolyline } from "../polyline.js";
import type { LegInfo, RoadLine } from "../roadLines.js";
import { untilStop } from "../roadLines.js";
import type { LatLng } from "../routing.js";
import { insideTurnArea } from "./areas.js";
import { legKey, turnLineOf, type TurnLine, type TurnMaker } from "./leg.js";
import type { OwnRouteServer } from "./server.js";
import { ownTurnsOn } from "./settings.js";
import { stepForDriver } from "./steps.js";

/**
 * contract.json#ownTurns (the turns, shape A): GET /routes/driving's answer is made first as before; then, only when
 * every condition holds, its line and steps are replaced by those of our own route server. The distance and duration
 * stay those of the answer before (the kept Google numbers of the leg, design point 5).
 *  - routedBy in EVERY answer (point 7): "google" (the line of before, every fall back), "own", "none" (no line);
 *  - one leg, one maker (point 8), kept in trips.turn_line once the address is set, also with the switch off;
 *  - the guard (point 9; the owner 2026-12-26 "Use our line only if close"): our line farther than
 *    OWN_LINE_GUARD_METERS from Google's kept line of the leg = the answer of before, for good;
 *  - never a line of exactly two points with steps.
 */
export type RoutedBy = "google" | "own" | "none";

/**
 * The guard distance: the rider map's own 200 m (contract.json#googleRoadLines.rider: a car more than 200 m from the
 * kept Google line is not joined to it), so the rider never sees the car off his line because of our line. No new
 * number; the ONE place of it on the server.
 */
export const OWN_LINE_GUARD_METERS = 200;
type Json = Record<string, unknown>;
export type OwnTurnsAnswer = { line: RoadLine; routedBy: RoutedBy; legs: Array<{ steps: Json[] }> };

/** No line = "none"; a line of before = "google". */
export const routedByOf = (line: RoadLine): RoutedBy => (line.points.length === 0 ? "none" : "google");

/** The largest distance in metres from a point of `ours` to `google`. */
export function farthestFrom(ours: LatLng[], google: LatLng[]): number {
  let far = 0;
  for (const p of ours) far = Math.max(far, alongRoute(google, p).offMeters);
  return far;
}

/** Never exactly two points with steps: a point in the middle (the same straight line). */
const notTwo = (points: LatLng[]): LatLng[] => (points.length === 2 ? [points[0]!, { lat: (points[0]!.lat + points[1]!.lat) / 2, lng: (points[0]!.lng + points[1]!.lng) / 2 }, points[1]!] : points);

async function keep(db: Db, trip: TripRow, before: TurnLine | null, next: TurnLine): Promise<void> {
  // Only over what was read (or another leg's record): a parallel answer never turns a fall back into "own" again.
  await db
    .updateTable("trips")
    .set({ turn_line: JSON.stringify(next) })
    .where("trip_id", "=", trip.trip_id)
    .where(before === null ? sql<boolean>`(turn_line IS NULL OR turn_line->>'leg' IS DISTINCT FROM ${next.leg})` : sql<boolean>`turn_line = ${JSON.stringify(before)}::jsonb`)
    .execute();
}

export async function withOwnTurns(db: Db, server: OwnRouteServer, leg: LegInfo | null, line: RoadLine): Promise<OwnTurnsAnswer> {
  const today = (): OwnTurnsAnswer => ({ line, routedBy: routedByOf(line), legs: [] });
  // A leg is decided at its first answer that HAS a line; another asked place, or no line, decides nothing.
  if (leg === null || line.points.length === 0) return today();
  const trip = await db.selectFrom("trips").selectAll().where("trip_id", "=", leg.tripId).executeTakeFirst();
  if (trip === undefined) return today();
  const key = legKey(trip, leg.target);
  const kept = turnLineOf(trip, leg.target);
  const fallBack = async (): Promise<OwnTurnsAnswer> => {
    if (kept === null || kept.maker === "own") await keep(db, trip, kept === null ? null : kept, { leg: key, maker: "google" as TurnMaker, line: null });
    return today();
  };
  if (kept !== null && kept.maker === "google") return today();
  if (!(await ownTurnsOn(db, trip.zone_id))) return fallBack();
  const asked = [leg.origin, ...leg.via, leg.to];
  if (!insideTurnArea(asked)) return fallBack();
  const google = leg.googleLine(trip);
  if (google === null) return fallBack();
  const route = await server.route(asked);
  if (route === null) return fallBack();
  if (farthestFrom(route.points, google) > OWN_LINE_GUARD_METERS) return fallBack();
  // Up to the asked stop: the legs before it and the line cut there; the whole leg is what is kept.
  const upTo = leg.askedStop === null ? route.legs.length : leg.askedStop + 1;
  const points = leg.askedStop === null ? route.points : untilStop({ ...line, points: route.points }, leg.via[leg.askedStop]!).points;
  if (points.length < 2) return fallBack();
  await keep(db, trip, kept, { leg: key, maker: "own", line: encodePolyline(route.points) });
  return {
    line: { ...line, points: notTwo(points) },
    routedBy: "own",
    legs: route.legs.slice(0, upTo).map((steps) => ({ steps: steps.map(stepForDriver) })),
  };
}
