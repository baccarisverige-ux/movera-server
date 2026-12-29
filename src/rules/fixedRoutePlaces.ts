import { haversineKm, type LatLng } from "../maps/routing.js";
import type { PriceExtras } from "./priceExtras.js";

/**
 * Fable money check 2026-12-29 fault 12 (contract.json#pricing.fixedRoutePlaces, v0.18.343): a fixed route has two
 * places on the map (fromPlace, toPlace: a point and a radius in metres). The server decides which ride gets a fixed
 * price: only one whose pickup lies inside fromPlace and whose drop-off lies inside toPlace, for the route's category.
 * The rider's fixedRouteId is never trusted; a route without both places is never used.
 */
export type RoutePlace = { lat: number; lng: number; radiusMeters: number };
type Route = { id: string; categoryId: string; fromPlace?: RoutePlace | null; toPlace?: RoutePlace | null };

const place = (p: unknown): RoutePlace | null => {
  const v = p as RoutePlace | null | undefined;
  return v && Number.isFinite(v.lat) && Number.isFinite(v.lng) && Number.isFinite(v.radiusMeters) && v.radiusMeters > 0 ? v : null;
};
const inside = (at: LatLng, p: RoutePlace) => haversineKm(at, p) * 1000 <= p.radiusMeters;

/** The fixed route of this category the ride's two places fall in (the first one in the document), else none. */
export function fixedRouteExtras(doc: { fixedRoutes?: unknown }, categoryId: string, pickup: LatLng, dropoff: LatLng): Pick<PriceExtras, "fixedRouteId"> {
  const routes = (Array.isArray(doc.fixedRoutes) ? doc.fixedRoutes : []) as Route[];
  for (const r of routes) {
    if (r.categoryId !== categoryId) continue;
    const from = place(r.fromPlace);
    const to = place(r.toPlace);
    if (from && to && inside(pickup, from) && inside(dropoff, to)) return { fixedRouteId: r.id };
  }
  return {};
}
