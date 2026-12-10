import type { LatLng } from "./routing.js";

/**
 * map-cars-snap (docs/contract-notes/map-cars-snap.md): Google Roads API nearestRoads, used to put the rider map's free
 * cars on a real road. Same key handling as Google Routes (maps/googleRoutes.ts): the GOOGLE_MAPS_API_KEY goes only in
 * the X-Goog-Api-Key header, never in the URL, and is never logged (errors carry the status only, never the request).
 *
 * Only already blurred points are ever sent here (riders/roadSnap.ts snaps the centre of the 25 m cell of the blurred
 * position), never a driver's real position.
 */
export const GOOGLE_ROADS_URL = "https://roads.googleapis.com/v1/nearestRoads";
/** Google's limit: at most 100 points in one nearestRoads request. */
export const ROADS_MAX_POINTS = 100;
export const ROADS_TIMEOUT_MS_DEFAULT = 2000;

/** nearestRoads for up to ROADS_MAX_POINTS points; the answer is index-aligned, null = no road near that point. */
export interface RoadsClient {
  nearestRoads(points: LatLng[]): Promise<Array<LatLng | null>>;
}

/** Google answered with an error, or did not answer. Carries only a reason word (never the URL, header or key). */
export class GoogleRoadsError extends Error {
  constructor(readonly reason: string) {
    super(`Google Roads: ${reason}`);
    this.name = "GoogleRoadsError";
  }
}

type SnappedPoint = { location?: { latitude?: unknown; longitude?: unknown }; originalIndex?: unknown };

const squared = (a: LatLng, b: LatLng) => {
  const dLat = a.lat - b.lat;
  const dLng = (a.lng - b.lng) * Math.cos((a.lat * Math.PI) / 180);
  return dLat * dLat + dLng * dLng;
};

/**
 * Google's answer → one point per asked point. nearestRoads may give two points for one asked point (a two-way road:
 * one per direction); the nearer one is kept. A point Google leaves out has no road near it (null).
 */
export function parseNearestRoads(points: LatLng[], json: unknown): Array<LatLng | null> {
  const out: Array<LatLng | null> = points.map(() => null);
  const list = (json as { snappedPoints?: SnappedPoint[] } | null)?.snappedPoints;
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const index = item?.originalIndex;
    const lat = item?.location?.latitude;
    const lng = item?.location?.longitude;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= points.length) continue;
    if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const candidate = { lat, lng };
    const kept = out[index];
    if (kept === null || kept === undefined || squared(points[index]!, candidate) < squared(points[index]!, kept)) out[index] = candidate;
  }
  return out;
}

export class GoogleRoadsClient implements RoadsClient {
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly apiKey: string,
    options: { fetch?: typeof fetch; timeoutMs?: number } = {},
  ) {
    this.doFetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? ROADS_TIMEOUT_MS_DEFAULT;
  }

  async nearestRoads(points: LatLng[]): Promise<Array<LatLng | null>> {
    if (points.length === 0) return [];
    if (points.length > ROADS_MAX_POINTS) throw new GoogleRoadsError("too_many_points");
    const query = points.map((p) => `${Number(p.lat).toFixed(6)},${Number(p.lng).toFixed(6)}`).join("|");
    let response: Response;
    try {
      response = await this.doFetch(`${GOOGLE_ROADS_URL}?points=${encodeURIComponent(query)}`, {
        method: "GET",
        headers: { "x-goog-api-key": this.apiKey },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      throw new GoogleRoadsError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new GoogleRoadsError(response.status === 429 || text.includes("RESOURCE_EXHAUSTED") ? "quota_exceeded" : `status_${response.status}`);
    }
    const json = await response.json().catch(() => null);
    if (json === null) throw new GoogleRoadsError("bad_body");
    return parseNearestRoads(points, json);
  }
}
