import { giveUpStream, readRetry, spreadClose } from "./retry.js";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { authenticateAdmin, type GuardDeps, type Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Executor } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { narrowToZones, parseQuery, ZoneFilterQuery } from "../admin/zoneFilter.js";
import { SUPPORT_FALLBACK_COUNTRY } from "../support/claims.js";
import type { NotificationHub } from "./hub.js";
import { SettledCursor } from "./settled.js";
import { openEventStream, wantsEventStream } from "./sse.js";

/**
 * contract v0.18.22 (CONTRACT.md §46, contract.json#adminLiveEvents): the admin live updates stream. Rows are written by
 * database triggers (migrations/0067_admin_live_events.sql), so every service that changes a trip, driver, alert,
 * ticket, incident or approval publishes. An event says only what changed; the panel reads it again with its routes.
 */

export const ADMIN_EVENTS_CHANNEL = "movera_admin_events";

type LiveSpec = { path: string; permission: string; retentionHours: number; replayMax: number; types: Record<string, { permission: string }>; limits: { maxStreamsPerAdmin: number; maxStreamsTotal: number } };
export const LIVE = (contract as unknown as { adminLiveEvents: LiveSpec }).adminLiveEvents;

export type AdminLiveRow = { sequence: string; type: string; entity_id: string; zone_id: string | null; country?: string | null; occurred_at: Date };
/** `countries`: where the admin has a zone (v0.18.231, for the events of a ticket without a zone). */
export type LiveListener = Principal & { countries?: readonly string[] };

/** v0.18.231 (adminLiveEvents.noZoneTickets): the country whose team an event without a zone also reaches. */
const teamCountry = (row: Pick<AdminLiveRow, "type" | "zone_id" | "country">): string | null =>
  row.zone_id !== null ? null : (row.country ?? (row.type === "ticket.changed" ? SUPPORT_FALLBACK_COUNTRY : null));

/** Zone scope (zone null: all-zone admins, and the country team of a ticket) and the type's own permission. */
export function mayHearLive(who: LiveListener, row: Pick<AdminLiveRow, "type" | "zone_id" | "country">): boolean {
  const spec = LIVE.types[row.type];
  if (!spec || !(who.perms ?? []).includes(spec.permission)) return false;
  if (who.zones.includes("*")) return true;
  if (row.zone_id !== null) return who.zones.includes(row.zone_id);
  // v0.18.231: a Super admin hears a ticket of no country under every country filter, as their list shows it.
  if (who.role === "super" && row.type === "ticket.changed" && !row.country) return true;
  const country = teamCountry(row);
  return country !== null && (who.countries ?? []).includes(country);
}

export function liveEventOf(row: AdminLiveRow, serverTime: Date) {
  const country = teamCountry(row);
  return { sequence: Number(row.sequence), type: row.type, entityId: row.entity_id, zoneId: row.zone_id, ...(country ? { country } : {}), occurredAt: row.occurred_at.toISOString(), serverTime: serverTime.toISOString() };
}

async function rowsAfter(ex: Executor, after: number, limit: number): Promise<AdminLiveRow[]> {
  return (await ex.selectFrom("admin_live_events").selectAll().where("sequence", ">", String(after)).orderBy("sequence").limit(limit).execute()) as AdminLiveRow[];
}

/** The newest event sequence (0 when none): where a stream without a usable cursor starts (contract v0.18.47 §69). */
async function newestSequence(ex: Executor): Promise<number> {
  const top = await ex.selectFrom("admin_live_events").select((eb) => eb.fn.max("sequence").as("top")).executeTakeFirst();
  return Number(top?.top ?? 0);
}

/** More than `max` events after the cursor? Reads at most max + 1 sequences (primary key order). */
async function moreThanAfter(ex: Executor, after: number, max: number): Promise<boolean> {
  const rows = await ex.selectFrom("admin_live_events").select("sequence").where("sequence", ">", String(after)).orderBy("sequence").limit(max + 1).execute();
  return rows.length > max;
}

/** Were events after the cursor pruned (contract: an older cursor gets one resync)? */
async function cursorTooOld(ex: Executor, after: number): Promise<boolean> {
  const row = await ex.selectFrom("admin_live_pruned").select("up_to").where("id", "=", 1).executeTakeFirst();
  return row !== undefined && after < Number(row.up_to);
}

/** Drops events older than retentionHours (hourly sweep; safe to run any time) and remembers how far it went. */
// S05 A2: deleted in batches with the highest sequence taken in SQL (no rows come back to JavaScript, so no
// Math.max(...huge array) RangeError that rolled back the whole hourly sweep).
export const PRUNE_BATCH = 10_000;
// S4 0.14b: `maxBatches` = stop after that many statements (the housekeeping timer comes back soon while more are
// left). Returns how many events were dropped.
export async function pruneAdminLiveEvents(ex: Executor, now: Date, batch: number = PRUNE_BATCH, maxBatches: number = Infinity): Promise<number> {
  const cut = new Date(now.getTime() - LIVE.retentionHours * 3_600_000);
  let dropped = 0;
  for (let round = 0; round < maxBatches; round++) {
    const { rows } = await sql<{ top: string | null; n: string }>`
      WITH gone AS (
        DELETE FROM admin_live_events WHERE sequence IN (
          SELECT sequence FROM admin_live_events WHERE occurred_at < ${cut} ORDER BY sequence LIMIT ${batch}
        ) RETURNING sequence
      )
      SELECT max(sequence)::text AS top, count(*)::text AS n FROM gone`.execute(ex);
    const row = rows[0];
    if (row === undefined || row.top === null) return dropped;
    await ex.updateTable("admin_live_pruned").set({ up_to: sql<string>`greatest(up_to, ${row.top}::bigint)` }).where("id", "=", 1).execute();
    dropped += Number(row.n);
    if (Number(row.n) < batch) return dropped;
  }
  return dropped;
}

type Subscriber = { who: LiveListener; last: number; own?: SettledCursor; catchingUp: boolean; send: (row: AdminLiveRow) => void; cursor: (sequence: number) => void; close: () => void; closing?: true };
const LIVE_SEQUENCE = "admin_live_events_sequence_seq";

/**
 * One reader per server for every open admin stream: a notify makes ONE read of the new rows, fanned out to each
 * stream with its own scope (mayHearLive). A new stream first catches up from its cursor on its own, then joins.
 */
export class AdminLiveFeed {
  private readonly subs = new Set<Subscriber>();
  private readonly perAdmin = new Map<string, number>();
  /** The shared read position (S04 A1: settled floor + sequences already fanned out above it). */
  private shared: SettledCursor | undefined;
  /** Bumped by every fan-out: a catch-up that overlapped one reads again before it joins. */
  private fanouts = 0;
  private running = false;
  private again = false;
  private unsubscribe: (() => void) | undefined;
  /** How many shared reads ran (tests: one per change, whatever the number of streams). */
  reads = 0;
  /**
   * S04 A2: a failed shared read is tried again (backoff) while any stream is open. B1.9: after the last retry every
   * stream of this copy is closed, each after its own random delay (spreadClose), and the panel reconnects with its cursor.
   */
  private readonly retry = readRetry(() => void this.pump(), () => this.subs.size === 0, () => this.giveUp(), { spread: false });

  constructor(
    private readonly db: Executor,
    private readonly hub: NotificationHub,
    private readonly log: { warn: (data: object, message: string) => void },
    private readonly limits = LIVE.limits,
  ) {}

  /** 429 too_many_streams over the per-admin or total cap. */
  admit(who: Principal): void {
    if (this.subs.size >= this.limits.maxStreamsTotal || (this.perAdmin.get(who.subjectId) ?? 0) >= this.limits.maxStreamsPerAdmin) {
      throw new ApiError("rate_limited", "Too many live update streams are open. The panel keeps refreshing every minute.", { reason: "too_many_streams", retryAfterSeconds: 30 });
    }
  }

  async join(sub: Subscriber): Promise<() => void> {
    this.subs.add(sub);
    this.perAdmin.set(sub.who.subjectId, (this.perAdmin.get(sub.who.subjectId) ?? 0) + 1);
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      this.subs.delete(sub);
      const n = (this.perAdmin.get(sub.who.subjectId) ?? 1) - 1;
      if (n > 0) this.perAdmin.set(sub.who.subjectId, n);
      else this.perAdmin.delete(sub.who.subjectId);
      if (!this.subs.size) this.stop();
    };
    try {
      if (!this.unsubscribe) this.unsubscribe = this.hub.subscribe(ADMIN_EVENTS_CHANNEL, () => void this.pump());
      if (this.shared === undefined) {
        const top = await this.db.selectFrom("admin_live_events").select((eb) => eb.fn.max("sequence").as("top")).executeTakeFirst();
        this.shared ??= new SettledCursor(Number(top?.top ?? 0), LIVE_SEQUENCE);
      }
      // Catch up alone (its own settled cursor, so a late commit is not skipped); the shared reader skips this stream
      // until it is done. Rows the shared reader fans out later are deduped by the stream's own cursor.
      const own = new SettledCursor(sub.last, LIVE_SEQUENCE);
      sub.own = own;
      for (;;) {
        if (left) break;
        const before = this.fanouts;
        const { rows, full } = await own.next(this.db, 200, (after, limit) => rowsAfter(this.db, after, limit));
        for (const row of rows) {
          if (left) break;
          if (mayHearLive(sub.who, row)) sub.send(row);
        }
        if (rows.length) sub.cursor(own.high);
        // Synchronous check: no fan-out can run between it and the switch.
        if (!full && before === this.fanouts && own.high >= (this.shared?.high ?? 0)) {
          sub.catchingUp = false;
          break;
        }
      }
    } catch (error) {
      leave();
      throw error;
    }
    return leave;
  }

  get open(): number {
    return this.subs.size;
  }

  private async pump(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        const shared = this.shared;
        if (shared === undefined) return;
        this.reads += 1;
        const { rows, full } = await shared.next(this.db, 500, (after, limit) => rowsAfter(this.db, after, limit));
        if (!rows.length) break;
        this.fanouts += 1;
        for (const sub of this.subs) {
          if (sub.catchingUp) continue;
          // The stream's own cursor drops what its catch-up already sent (no duplicates).
          const fresh = sub.own ? sub.own.take(rows) : rows;
          for (const row of fresh) if (mayHearLive(sub.who, row)) sub.send(row);
          sub.own?.settleTo(shared.floor);
          if (fresh.length) sub.cursor(sub.own?.high ?? Number(fresh[fresh.length - 1]!.sequence));
        }
        if (full) this.again = true;
      } while (this.again && this.subs.size);
      this.retry.ok();
    } catch (error) {
      this.log.warn({ err: error }, "admin events read failed");
      this.retry.failed();
    } finally {
      this.running = false;
    }
  }

  private giveUp(): void {
    for (const sub of this.subs) {
      if (sub.closing) continue;
      sub.closing = true;
      spreadClose(sub.close, () => !this.subs.has(sub));
    }
  }

  private stop(): void {
    this.retry.stop();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    // Re-read the start on the next join (events may be written while nobody listens).
    this.shared = undefined;
  }
}

const feeds = new WeakMap<NotificationHub, AdminLiveFeed>();
export function adminLiveFeed(db: Executor, hub: NotificationHub, log: { warn: (data: object, message: string) => void }): AdminLiveFeed {
  let feed = feeds.get(hub);
  if (!feed) feeds.set(hub, (feed = new AdminLiveFeed(db, hub, log)));
  return feed;
}

const Query = {
  ...ZoneFilterQuery,
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
};

export async function adminEventRoutes(app: FastifyInstance, deps: GuardDeps & { hub?: NotificationHub }): Promise<void> {
  const now = deps.clock ?? (() => new Date());
  app.get(`${API_PREFIX}${LIVE.path}`, async (request, reply) => {
    const signedIn = await authenticateAdmin(request, deps, LIVE.permission);
    const query = parseQuery(Query, request.query);
    const narrowed = await narrowToZones(deps.db, signedIn, query);
    const countries = narrowed.zones.includes("*") || narrowed.zones.length === 0 ? [] : (await deps.db.selectFrom("zones").select("country").distinct().where("zone_id", "in", narrowed.zones).execute()).map((z) => z.country);
    const who: LiveListener = { ...narrowed, countries };
    const lastEventId = request.headers["last-event-id"];
    const headerCursor = typeof lastEventId === "string" && /^\d+$/.test(lastEventId) ? Number(lastEventId) : undefined;
    const hasCursor = query.after !== undefined || headerCursor !== undefined;
    const after = query.after ?? headerCursor ?? 0;
    const resync = async () => ((await cursorTooOld(deps.db, after)) ? { sequence: after, type: "resync", entityId: who.subjectId, zoneId: null, occurredAt: now().toISOString(), serverTime: now().toISOString() } : undefined);

    if (!wantsEventStream(request)) {
      const rows = await rowsAfter(deps.db, after, query.limit + 1);
      const page = rows.slice(0, query.limit);
      const serverTime = now();
      const first = await resync();
      const items = [...(first ? [first] : []), ...page.filter((row) => mayHearLive(who, row)).map((row) => liveEventOf(row, serverTime))];
      const last = page[page.length - 1];
      return { items, nextCursor: rows.length > query.limit && last ? String(last.sequence) : null };
    }
    if (deps.hub === undefined) throw new ApiError("unavailable", "Live updates are not available; poll the admin lists instead.", { reason: "realtime_unavailable", retryAfterSeconds: 10 });
    const feed = adminLiveFeed(deps.db, deps.hub, { warn: (data, message) => request.log.warn(data, message) });
    // v0.18.47 §69 (503 proof, Rules plan/FIX-503-ADMIN-BURST-2026-11-06.md: 5571 old events per new stream filled the DB pool):
    // no cursor = from now (no old events, no resync); a cursor too old or with more than replayMax unseen events = ONE resync,
    // then live from the newest event. The start is a DB sequence, so it is the same on every server copy (rule 33).
    let first: ReturnType<typeof liveEventOf> | undefined;
    let start = after;
    if (!hasCursor) start = await newestSequence(deps.db);
    else if ((first = await resync()) || (await moreThanAfter(deps.db, after, LIVE.replayMax))) {
      first ??= { sequence: after, type: "resync", entityId: who.subjectId, zoneId: null, occurredAt: now().toISOString(), serverTime: now().toISOString() };
      start = await newestSequence(deps.db);
    }
    // No await between the cap check and join (which counts the stream at once): two requests cannot both pass.
    feed.admit(who);
    const stream = openEventStream(request, reply);
    // resync keeps the client's cursor: its id is the cursor it came with.
    if (first) stream.send(after, first);
    const leave = await feed.join({
      who,
      last: start,
      catchingUp: true,
      send: (row) => void stream.send(Number(row.sequence), liveEventOf(row, now())),
      cursor: (sequence) => stream.cursor(sequence),
      close: () => giveUpStream(stream),
    });
    if (stream.closed()) leave();
    else stream.onClose(leave);
    return reply;
  });
}
