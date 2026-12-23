import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { GOOGLE_ROUTES_URL, GOOGLE_TIMEOUT_MS_DEFAULT, parseGoogleDuration } from "./googleRoutes.js";
import { googleDay } from "./googleBudget.js";
import type { LatLng } from "./routing.js";

/**
 * v0.18.257 (contract.json#walkToPickup; owner decision 180): the rider's walk to the pickup, from Google Routes
 * computeRoutes with travelMode WALK. No routing preference (Google takes one only for DRIVE and TWO_WHEELER). The key
 * goes only in the X-Goog-Api-Key header and is never logged (only our own reason words are).
 *
 * No fallback: any failure (timeout, network, an error status, a bad body, no polyline), the daily budget used up or no
 * key gives null, and GET /trips/{tripId}/pickup-walk answers 503 walk_route_unavailable. A straight line drawn as a
 * walking route would be false information.
 *
 * L condition (leading session 2026-12-23 13:44): the walk has its OWN daily count (google_walk_calls_daily, migration
 * 0228; at most GOOGLE_WALKS_PER_DAY a day, default WALKS_PER_DAY_DEFAULT), never the road-line share of
 * maps/googleBudget.ts. Up to 20 asks per waiting ride on the shared share could empty it, and drivers would get no road
 * line to the pickup that day. A full walk count only stops walks.
 */
export const GOOGLE_WALK_FIELD_MASK = "routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline";
/** The walk's own Google calls a day (GOOGLE_WALKS_PER_DAY overrides it). Small: road lines have 1,000 by default. */
export const WALKS_PER_DAY_DEFAULT = 300;

type Log = { warn(data: Record<string, unknown>, message: string): void };

export type PickupWalk = { polyline: string; distanceMeters: number; durationSeconds: number };

/** The walking route between two points, or null when there is none to show. */
export type WalkRouter = { walk(from: LatLng, to: LatLng): Promise<PickupWalk | null> };

/** May one more walk go to Google today? Counts it when it may (one database row per Google day). */
export type WalkDailyGuard = { take(): Promise<boolean> };

export type GoogleWalkOptions = { timeoutMs?: number; daily?: WalkDailyGuard; log?: Log; fetch?: typeof fetch };

const waypoint = (p: LatLng) => ({ location: { latLng: { latitude: Number(p.lat), longitude: Number(p.lng) } } });

export class GoogleWalkRouter implements WalkRouter {
  private readonly doFetch: typeof fetch;

  constructor(
    private readonly apiKey: string,
    private readonly options: GoogleWalkOptions = {},
  ) {
    this.doFetch = options.fetch ?? fetch;
  }

  async walk(from: LatLng, to: LatLng): Promise<PickupWalk | null> {
    if (this.options.daily !== undefined) {
      let allowed = false;
      try {
        allowed = await this.options.daily.take();
      } catch {
        this.note("daily_budget_error");
        return null;
      }
      if (!allowed) {
        this.note("daily_budget");
        return null;
      }
    }
    let response: Response;
    try {
      response = await this.doFetch(GOOGLE_ROUTES_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey, "x-goog-fieldmask": GOOGLE_WALK_FIELD_MASK },
        body: JSON.stringify({ origin: waypoint(from), destination: waypoint(to), travelMode: "WALK" }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? GOOGLE_TIMEOUT_MS_DEFAULT),
      });
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      this.note(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
      return null;
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      this.note(response.status === 429 || text.includes("RESOURCE_EXHAUSTED") ? "quota_exceeded" : `status_${response.status}`);
      return null;
    }
    const json = (await response.json().catch(() => null)) as { routes?: Array<{ duration?: unknown; distanceMeters?: unknown; polyline?: { encodedPolyline?: unknown } }> } | null;
    const best = json?.routes?.[0];
    const seconds = parseGoogleDuration(best?.duration);
    // proto3 JSON leaves out a 0: a route with a duration and no distanceMeters is 0 m.
    const meters = best?.distanceMeters === undefined ? 0 : typeof best.distanceMeters === "number" && Number.isFinite(best.distanceMeters) ? Math.round(best.distanceMeters) : null;
    const polyline = best?.polyline?.encodedPolyline;
    if (best === undefined || seconds === null || meters === null || typeof polyline !== "string" || polyline.length === 0) {
      this.note("no_route");
      return null;
    }
    return { polyline, distanceMeters: meters, durationSeconds: seconds };
  }

  private note(reason: string): void {
    this.options.log?.warn({ googleWalk: "unavailable", reason }, "Google walking route unavailable");
  }
}

/** The server's walk router: Google when the server has its key, else none (the route answers 503). */
export function makeWalkRouter(apiKey: string | undefined, options: GoogleWalkOptions = {}): WalkRouter | null {
  return apiKey ? new GoogleWalkRouter(apiKey, options) : null;
}

/**
 * The walk's daily guard: one statement takes a place on today's row only while it is under `perDay`, so copies of the
 * server racing on the last place never go over (the row lock of the upsert orders them). 0 = no walks at all.
 */
export function walkDailyGuard(ex: Executor, perDay: number, now: () => Date = () => new Date()): WalkDailyGuard {
  return {
    async take() {
      if (perDay <= 0) return false;
      const day = googleDay(now());
      const taken = await sql<{ calls: number }>`
        INSERT INTO google_walk_calls_daily (day, calls) VALUES (${day}, 1)
        ON CONFLICT (day) DO UPDATE SET calls = google_walk_calls_daily.calls + 1 WHERE google_walk_calls_daily.calls < ${perDay}
        RETURNING calls`.execute(ex);
      return taken.rows.length === 1;
    },
  };
}
