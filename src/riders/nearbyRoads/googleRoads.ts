import { googleDay } from "../../maps/googleBudget.js";
import { flatMeters, type LatLng } from "../../maps/roads/graph.js";

/**
 * Map cars on roads: the Google Roads `nearestRoads` FALLBACK (docs/contract-notes/map-cars-roads.md §7). Built but
 * OFF: a country calls Google only when its admin setting lists the engine and both caps are above 0 (defaults 0).
 * Owner rules ("even Google must be built very cheap", "make sure it cost nothing"):
 *  - asked only for a standing car that OpenStreetMap cannot put on a road, and only with the already-blurred point
 *    (never a real position); a moving car is never asked for (its point changes on every read);
 *  - never awaited by a request: the answer serves the next read;
 *  - up to 100 points per request; one answer (also "no road") is kept in memory for 10 minutes and never paid twice;
 *  - one ask per driver per 10 minutes; a hard cap per country per day and per month, in memory per server copy (each
 *    copy gets its share). At a cap nothing is sent;
 *  - the answer is checked before it is kept (finite, near the asked point, inside the zone);
 *  - the key goes in a header, never in the URL, and neither is logged. Nothing is written to the database.
 */
export const GOOGLE_ROADS_URL = "https://roads.googleapis.com/v1/nearestRoads";
export const GOOGLE_ROADS_KEEP_MS = 600_000;
export const GOOGLE_ROADS_BATCH = 100;
export const GOOGLE_ROADS_NEAR_METERS = 150;
/** For the admin's estimate only (list price per request, to be checked against Google's current sheet). */
export const GOOGLE_ROADS_USD_PER_REQUEST = 0.01;

export type GoogleCaps = { daily: number; monthly: number };
export type GoogleUsage = { day: string; requestsToday: number; requestsThisMonth: number; errorsToday: number; estimatedUsdThisMonth: number };
type Ask = { key: string; point: LatLng; country: string };
type Options = { apiKey?: string | undefined; fetcher?: typeof fetch; timeoutMs?: number; copies?: number; inZone?: (asked: LatLng, snapped: LatLng) => Promise<boolean>; now?: () => Date };

const keyOf = (p: LatLng): string => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;

export class GoogleRoadsFallback {
  private readonly kept = new Map<string, { until: number; point: LatLng | null }>();
  private readonly waiting = new Map<string, Ask>();
  private readonly lastAskOf = new Map<string, number>();
  private readonly counts = new Map<string, { day: string; today: number; month: string; thisMonth: number; errors: number }>();
  private capsOf = new Map<string, GoogleCaps>();
  private running: Promise<void> = Promise.resolve();
  private scheduled = false;
  constructor(private readonly options: Options = {}) {}

  get keySet(): boolean {
    return this.options.apiKey !== undefined && this.options.apiKey !== "";
  }

  private share(cap: number): number {
    const copies = this.options.copies ?? 1;
    return cap <= 0 ? 0 : copies <= 1 ? cap : Math.max(1, Math.floor(cap / copies));
  }

  private count(country: string, at: Date) {
    const day = googleDay(at);
    let c = this.counts.get(country);
    if (c === undefined) this.counts.set(country, (c = { day, today: 0, month: day.slice(0, 7), thisMonth: 0, errors: 0 }));
    if (c.day !== day) {
      c.day = day;
      c.today = 0;
      c.errors = 0;
    }
    if (c.month !== day.slice(0, 7)) {
      c.month = day.slice(0, 7);
      c.thisMonth = 0;
    }
    return c;
  }

  usage(country: string, now: Date): GoogleUsage {
    const c = this.count(country, now);
    return { day: c.day, requestsToday: c.today, requestsThisMonth: c.thisMonth, errorsToday: c.errors, estimatedUsdThisMonth: Math.round(c.thisMonth * GOOGLE_ROADS_USD_PER_REQUEST * 100) / 100 };
  }

  /** A kept answer for this blurred point: the road point, null = Google had none (also kept), undefined = not known. */
  kept5(point: LatLng, now: Date): LatLng | null | undefined {
    const hit = this.kept.get(keyOf(point));
    return hit !== undefined && hit.until > now.getTime() ? hit.point : undefined;
  }

  /**
   * Queues one blurred point of one driver for the next batch. Returns at once; nothing is sent when the engine is
   * off for the country (caps 0), the key is missing, the driver asked in the last 10 minutes or the point is known.
   */
  ask(country: string, driverRef: string, point: LatLng, caps: GoogleCaps, now: Date): void {
    if (!this.keySet || caps.daily <= 0 || caps.monthly <= 0) return;
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return;
    const at = now.getTime();
    const key = keyOf(point);
    if (this.kept5(point, now) !== undefined || this.waiting.has(key)) return;
    const last = this.lastAskOf.get(driverRef);
    if (last !== undefined && at - last < GOOGLE_ROADS_KEEP_MS) return;
    if (this.lastAskOf.size > 20_000) for (const [k, t] of this.lastAskOf) if (at - t >= GOOGLE_ROADS_KEEP_MS) this.lastAskOf.delete(k);
    this.lastAskOf.set(driverRef, at);
    this.waiting.set(key, { key, point, country });
    this.capsOf.set(country, caps);
    if (!this.scheduled) {
      this.scheduled = true;
      // After the current read finishes: every point queued by it goes out in one request.
      this.running = this.running.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(() => this.flush()).catch(() => undefined);
    }
  }

  /** For tests: resolves when nothing is queued or on its way. */
  async idle(): Promise<void> {
    await this.running;
  }

  private async flush(): Promise<void> {
    this.scheduled = false;
    const asks = [...this.waiting.values()];
    this.waiting.clear();
    const capsOf = this.capsOf;
    this.capsOf = new Map();
    const now = this.options.now?.() ?? new Date();
    for (const country of new Set(asks.map((a) => a.country))) {
      const mine = asks.filter((a) => a.country === country);
      const caps = capsOf.get(country) ?? { daily: 0, monthly: 0 };
      for (let i = 0; i < mine.length; i += GOOGLE_ROADS_BATCH) {
        const c = this.count(country, now);
        // The hard caps: at a cap nothing is sent and nothing is paid.
        if (c.today >= this.share(caps.daily) || c.thisMonth >= this.share(caps.monthly)) break;
        c.today += 1;
        c.thisMonth += 1;
        const batch = mine.slice(i, i + GOOGLE_ROADS_BATCH);
        const answers = await this.call(batch.map((a) => a.point)).catch(() => null);
        if (answers === null) {
          c.errors += 1;
          continue;
        }
        const until = now.getTime() + GOOGLE_ROADS_KEEP_MS;
        for (let j = 0; j < batch.length; j++) {
          const asked = batch[j]!;
          const snapped = answers[j] ?? null;
          const ok = snapped !== null && Number.isFinite(snapped.lat) && Number.isFinite(snapped.lng) && Math.abs(snapped.lat) <= 90 && Math.abs(snapped.lng) <= 180 && flatMeters(asked.point, snapped) <= GOOGLE_ROADS_NEAR_METERS && (this.options.inZone === undefined || (await this.options.inZone(asked.point, snapped).catch(() => false)));
          this.kept.set(asked.key, { until, point: ok ? snapped : null });
        }
      }
    }
    if (this.kept.size > 20_000) for (const [k, v] of this.kept) if (v.until <= now.getTime()) this.kept.delete(k);
  }

  /** One request; the answers in the order asked (null = no road). Throws on any failure; the caller only counts it. */
  private async call(points: LatLng[]): Promise<(LatLng | null)[]> {
    const fetcher = this.options.fetcher ?? fetch;
    const url = `${GOOGLE_ROADS_URL}?points=${points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join("%7C")}`;
    const response = await fetcher(url, { method: "GET", headers: { "x-goog-api-key": this.options.apiKey ?? "" }, signal: AbortSignal.timeout(this.options.timeoutMs ?? 2000) });
    // The failure text never carries the address, the key or Google's body.
    if (!response.ok) throw new Error("google roads refused");
    const body = (await response.json()) as { snappedPoints?: { location?: { latitude?: unknown; longitude?: unknown }; originalIndex?: unknown }[] };
    const out: (LatLng | null)[] = points.map(() => null);
    for (const s of Array.isArray(body?.snappedPoints) ? body.snappedPoints : []) {
      const i = s?.originalIndex;
      const lat = s?.location?.latitude;
      const lng = s?.location?.longitude;
      // The first answer per asked point (a two-way road gives two).
      if (typeof i === "number" && Number.isInteger(i) && i >= 0 && i < out.length && out[i] === null && typeof lat === "number" && typeof lng === "number") out[i] = { lat, lng };
    }
    return out;
  }
}
