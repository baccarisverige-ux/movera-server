import type { LatLng } from "../routing.js";

/**
 * contract.json#ownTurns.connection (design points 2, 10): the connection to OUR route server, used by GET
 * /routes/driving only; never the server's common router (prices, paid km, Ride Check keep theirs).
 *  - one ask: car, stops, target, each with a radius of 500 m (a point farther from a road is refused: point 4), the
 *    steps and the whole line;
 *  - at most 500 ms, then no answer (the caller answers as before);
 *  - breaker: 5 failures in a row = not asked for 60 s, then one ask tries again;
 *  - "no road near this point" (a 4xx answer with a code) is an answer, not a failure;
 *  - a failure is logged without a place, a person, a name or the address.
 */
export const OWN_ROUTES_TIMEOUT_MS = 500;
export const OWN_ROUTES_RADIUS_METERS = 500;
export const OWN_ROUTES_FAILURES_TO_OPEN = 5;
export const OWN_ROUTES_COOL_DOWN_MS = 60_000;

type Json = Record<string, unknown>;
type Log = { warn(data: Record<string, unknown>, message: string): void; info(data: Record<string, unknown>, message: string): void };

/** One answer: the whole line and the raw steps of each leg (between two asked points). */
export type OwnRoute = { points: LatLng[]; legs: Json[][] };

export class OwnRouteServer {
  private failuresInRow = 0;
  private openedAt: number | null = null;
  private probing = false;
  private readonly log: Partial<Log> | undefined;
  private readonly now: () => number;

  constructor(private readonly baseUrl: string, options: { log?: Partial<Log>; now?: () => number } = {}) {
    this.log = options.log;
    this.now = options.now ?? Date.now;
  }

  async route(points: LatLng[]): Promise<OwnRoute | null> {
    let probe = false;
    if (this.openedAt !== null) {
      if (this.now() - this.openedAt < OWN_ROUTES_COOL_DOWN_MS || this.probing) return null;
      probe = true;
      this.probing = true;
    }
    try {
      const answer = await this.ask(points);
      this.succeeded();
      return answer;
    } catch (error) {
      if (error instanceof Unroutable) {
        this.succeeded();
        return null;
      }
      this.failed(error instanceof Failure ? error.kind : "unreachable", probe);
      return null;
    } finally {
      if (probe) this.probing = false;
    }
  }

  private async ask(points: LatLng[]): Promise<OwnRoute> {
    const coordinates = points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
    const radiuses = points.map(() => String(OWN_ROUTES_RADIUS_METERS)).join(";");
    const url = `${this.baseUrl.replace(/\/$/, "")}/route/v1/driving/${coordinates}?overview=full&geometries=geojson&steps=true&alternatives=false&radiuses=${radiuses}`;
    let response: Response;
    let body: Json | null;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(OWN_ROUTES_TIMEOUT_MS) });
      body = (await response.json().catch(() => null)) as Json | null;
    } catch (error) {
      throw new Failure((error as { name?: string })?.name === "TimeoutError" ? "timeout" : "unreachable");
    }
    if (body === null || typeof body !== "object") throw new Failure("not_json");
    if (response.status >= 400 && response.status < 500 && typeof body["code"] === "string") throw new Unroutable();
    if (!response.ok) throw new Failure("status");
    if (body["code"] !== "Ok") throw new Unroutable();
    const best = (Array.isArray(body["routes"]) ? body["routes"][0] : undefined) as Json | undefined;
    if (best === undefined) throw new Unroutable();
    const coords = ((best["geometry"] as Json | undefined)?.["coordinates"] ?? []) as unknown[];
    const line = coords.filter((c): c is [number, number] => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1])).map(([lng, lat]) => ({ lat, lng }));
    const legs = (Array.isArray(best["legs"]) ? (best["legs"] as Json[]) : []).map((leg) => (Array.isArray(leg["steps"]) ? (leg["steps"] as Json[]) : []));
    if (line.length < 2 || legs.length !== points.length - 1) throw new Failure("shape");
    return { points: line, legs };
  }

  private succeeded(): void {
    this.failuresInRow = 0;
    if (this.openedAt === null) return;
    this.openedAt = null;
    this.log?.info?.({ ownRoutes: "closed" }, "Own route server answers again");
  }

  private failed(kind: string, probe: boolean): void {
    if (probe) {
      this.openedAt = this.now();
      return;
    }
    this.failuresInRow += 1;
    this.log?.warn?.({ ownRoutes: "failed", kind, failuresInRow: this.failuresInRow }, "Own route server did not answer; the driver gets the line of before");
    if (this.openedAt === null && this.failuresInRow >= OWN_ROUTES_FAILURES_TO_OPEN) {
      this.openedAt = this.now();
      this.log?.warn?.({ ownRoutes: "open", coolDownMs: OWN_ROUTES_COOL_DOWN_MS }, "Own route server not asked for a while");
    }
  }
}

class Unroutable extends Error {}
class Failure extends Error {
  constructor(readonly kind: string) {
    super(kind);
  }
}
