import type { LatLng } from "../routing.js";
import { TURN_AREA_RINGS, type TurnArea } from "./rings.js";

/** contract.json#ownTurns.areas: Île-de-France, Stockholms län, and Tunis with Ariana and Ben Arous (each + 5 km). */
export const TURN_AREAS: readonly TurnArea[] = TURN_AREA_RINGS;

/** Even-odd ray test on one closed [lng, lat] line. */
function insideRing(point: LatLng, ring: TurnArea["ring"]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > point.lat !== yj > point.lat && point.lng < ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The one area that holds EVERY point, or null (no point, a point outside, or points in two areas). */
export function turnAreaOf(points: readonly LatLng[]): TurnArea | null {
  if (points.length === 0) return null;
  return TURN_AREAS.find((area) => points.every((p) => insideRing(p, area.ring))) ?? null;
}

export const insideTurnArea = (points: readonly LatLng[]): boolean => turnAreaOf(points) !== null;
