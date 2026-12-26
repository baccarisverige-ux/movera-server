import { giveUpStream, readRetry } from "../realtime/retry.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { narrowToZones, parseQuery, withoutZoneFilter, ZoneFilterQuery } from "../admin/zoneFilter.js";
import type { NotificationHub } from "../realtime/hub.js";
import { openEventStream, wantsEventStream } from "../realtime/sse.js";
import { listRideChecks } from "../admin/tripTools.js";
import { appendIncidentEvent, adminIncident, adminIncidentCommand, adminIncidentLevel, eventOf, INCIDENT_EVENTS_CHANNEL, incidentEventsAfter, openIncidentStart, listIncidents, mayHear, raiseSos, SAFETY, type IncidentCommand } from "./incidents.js";
import { reportRideCheck } from "./rideCheck.js";
import { readDetails } from "./rideCheckDetails.js";
import { deliverSosSms, setSosSmsSender } from "./sosContactsSms.js";
import type { SmsProvider } from "../sms/sms.js";
import { TotalQuery } from "../admin/listTotal.js";

/** contract v0.7.0 §15: rider and driver SOS, admin incidents and the incident feed. */

/** v0.18.101 §92: `sms` = the SMS company (none = "SMS not connected": the driver's SOS keeps its SMS as skipped). */
export type SafetyDeps = { db: Db; jwtSecret: string; rideCheckAppMaxPerTrip: number; hub?: NotificationHub; clock?: () => Date; sms?: SmsProvider; warn?: (data: Record<string, unknown>, message: string) => void };

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const Position = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracyM: z.number().min(0).optional(), at: z.string().datetime() });
const SosBody = z.object({ at: z.string().datetime(), position: Position.optional() });
const RC = (SAFETY as unknown as { rideCheck: { triggers: [string, ...string[]]; answers: [string, ...string[]] } }).rideCheck;
// v0.18.285: details never refuse a report (I need help must arrive); readDetails keeps what is inside the limits.
const RideCheckBody = z.object({ checkId: ID, trigger: z.enum(RC.triggers), at: z.string().datetime(), answer: z.enum(["ok", "need_help"]).optional(), position: Position.optional(), details: z.unknown().transform(readDetails).optional() });
const CommandBody = z.object({ expectedVersion: z.number().int().min(1), note: z.string().max(1000).optional() });
const many = <T extends z.ZodTypeAny>(item: T) => z.union([item, z.array(item)]).optional().transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]));
const Status = z.enum(["open", "investigating", "resolved", "dismissed"]);
const ListQuery = {
  ...TotalQuery,
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: many(Status),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  kind: z.string().max(64).optional(),
  tripId: ID.optional(),
  // L78-S (v0.18.78 adminListFilters.incidentsByPerson).
  driverId: ID.optional(),
  riderId: ID.optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  ...ZoneFilterQuery,
};
const RideCheckQuery = {
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  tripId: ID.optional(),
  trigger: z.enum(RC.triggers).optional(),
  answer: z.enum(["ok", "need_help", "no_answer", "waiting"]).optional(),
  origin: z.enum(["server", "app"]).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  ...ZoneFilterQuery,
};
const LevelBody = z.object({ expectedVersion: z.number().int().min(1), severity: z.enum(["low", "medium", "high", "critical"]), note: z.string().max(1000).optional() });
const StreamQuery = z.object({ after: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) });

/** v0.18.101 §92: the SMS result changed on the case: one feed event so the admin's case shows it. */
const incidentUpdated = async (trx: Parameters<typeof appendIncidentEvent>[0], incidentId: string, at: Date) => {
  const row = await trx.selectFrom("incidents").selectAll().where("incident_id", "=", incidentId).executeTakeFirst();
  if (row) await appendIncidentEvent(trx, row, "incident_updated", at);
};

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};
const clean = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export async function safetyRoutes(app: FastifyInstance, deps: SafetyDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, who: Principal) => ({ actor: who.actor as "rider" | "driver" | "admin", subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });
  const tripParam = (request: FastifyRequest) => parseBody(z.object({ tripId: ID }), request.params).tripId;
  const incidentParam = (request: FastifyRequest) => parseBody(z.object({ incidentId: ID }), request.params).incidentId;
  // R1: the one-minute SOS SMS timer (sos_sms_left) hands rows left by a stopped server to this same sender.
  setSosSmsSender(deps.sms ? { sms: deps.sms, ...(deps.warn ? { warn: deps.warn } : {}), onUpdated: incidentUpdated } : undefined);

  for (const actor of ["rider", "driver"] as const) {
    app.post(`${API_PREFIX}/${actor}/trips/:tripId/sos`, async (request) => {
      const who = await authenticate(request, guard, [actor]);
      const tripId = tripParam(request);
      const body = parseBody(SosBody, request.body);
      // v0.18.101 §92: the SMS rows written by this command are handed to the SMS company only after it is saved.
      const sms = { connected: deps.sms !== undefined, queued: [] as string[], ...(deps.warn ? { warn: deps.warn } : {}) };
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await raiseSos(trx, { actor, subjectId: who.subjectId }, tripId, clean(body), now(), sms) }));
      const incidentId = (result.body as { incidentId?: string }).incidentId;
      if (deps.sms && sms.queued.length > 0 && incidentId) {
        void deliverSosSms(deps.db, deps.sms, incidentId, sms.queued, { now, ...(deps.warn ? { warn: deps.warn } : {}), onUpdated: incidentUpdated }).catch((error: unknown) => deps.warn?.({ incidentId, err: String(error).slice(0, 200) }, "SOS SMS delivery stopped"));
      }
      return result.body;
    });
    // contract v0.12.0 §22: the card showed (no answer) or was answered (ok | need_help).
    app.post(`${API_PREFIX}/${actor}/trips/:tripId/ride-check`, async (request) => {
      const who = await authenticate(request, guard, [actor]);
      const tripId = tripParam(request);
      const body = parseBody(RideCheckBody, request.body);
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await reportRideCheck(trx, { actor, subjectId: who.subjectId }, tripId, clean(body), now(), deps.rideCheckAppMaxPerTrip) }));
      return result.body;
    });
  }

  app.get(`${API_PREFIX}/admin/incidents`, async (request) => {
    const who = await authenticateAdmin(request, guard, "incidents.read");
    const query = parseQuery(ListQuery, request.query);
    return listIncidents(deps.db, await narrowToZones(deps.db, who, query), clean(withoutZoneFilter(query)) as never);
  });

  app.get(`${API_PREFIX}/admin/incidents/stream`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "overview.read");
    const query = parseBody(StreamQuery, request.query);
    const lastEventId = request.headers["last-event-id"];
    const after = query.after ?? (typeof lastEventId === "string" && /^\d+$/.test(lastEventId) ? Number(lastEventId) : 0);
    // S7 W2 Q126 (v0.18.126): no cursor (or after=0) starts from the open incidents, not the whole history.
    const fromOpen = after === 0;
    if (!wantsEventStream(request)) {
      if (fromOpen) {
        const start = await openIncidentStart(deps.db);
        const serverTime = now();
        const items = start.rows.filter((row) => mayHear(who, row.incident as Record<string, unknown>)).map((row) => eventOf(row, serverTime, who));
        const lastSent = start.rows[start.rows.length - 1];
        return { items, nextCursor: start.newest > Number(lastSent?.sequence ?? 0) ? String(start.newest) : null };
      }
      // The polling fallback: the same events as a JSON page.
      const rows = await incidentEventsAfter(deps.db, after, query.limit + 1);
      const page = rows.slice(0, query.limit);
      const serverTime = now();
      const items = page.filter((row) => mayHear(who, row.incident as Record<string, unknown>)).map((row) => eventOf(row, serverTime, who));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.length > query.limit && last ? String(last.sequence) : null };
    }
    if (deps.hub === undefined) throw new ApiError("unavailable", "Live updates are not available; poll the incidents instead.", { reason: "realtime_unavailable", retryAfterSeconds: 10 });
    const stream = openEventStream(request, reply);
    let last = after;
    let running = false;
    let again = false;
    const retry = readRetry(() => void pump(), () => stream.closed(), () => giveUpStream(stream));
    stream.onClose(retry.stop);
    const pump = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          const rows = await incidentEventsAfter(deps.db, last, 200);
          const serverTime = now();
          for (const row of rows) {
            if (stream.closed()) return;
            if (mayHear(who, row.incident as Record<string, unknown>)) stream.send(Number(row.sequence), eventOf(row, serverTime, who));
            last = Number(row.sequence);
          }
          if (rows.length === 200) again = true;
        } while (again && !stream.closed());
        retry.ok();
      } catch (error) {
        request.log.warn({ err: error }, "incident stream read failed");
        retry.failed();
      } finally {
        running = false;
      }
    };
    stream.onClose(deps.hub.subscribe(INCIDENT_EVENTS_CHANNEL, () => void pump()));
    if (fromOpen) {
      // A change that arrives while the start is read waits (pump sees `running`) and is read after it, from `newest`.
      running = true;
      try {
        const start = await openIncidentStart(deps.db);
        const serverTime = now();
        for (const row of start.rows) {
          if (stream.closed()) return reply;
          if (mayHear(who, row.incident as Record<string, unknown>)) stream.send(Number(row.sequence), eventOf(row, serverTime, who));
        }
        last = start.newest;
      } catch (error) {
        request.log.warn({ err: error }, "incident stream start failed");
        giveUpStream(stream);
        return reply;
      } finally {
        running = false;
      }
    }
    await pump();
    return reply;
  });

  app.get(`${API_PREFIX}/admin/incidents/:incidentId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "incidents.read");
    return adminIncident(deps.db, who, incidentParam(request));
  });

  // v0.18.9 (contract.json#onTrip.rideCheck.adminList): every ride check, server and app.
  app.get(`${API_PREFIX}/admin/ride-checks`, async (request) => {
    const who = await authenticateAdmin(request, guard, "incidents.read");
    const query = parseQuery(RideCheckQuery, request.query);
    return listRideChecks(deps.db, await narrowToZones(deps.db, who, query), clean(withoutZoneFilter(query)) as never);
  });

  // v0.18.9 (contract.json#onTrip.adminTrip.new.incidentLevel).
  app.post(`${API_PREFIX}/admin/incidents/:incidentId/level`, async (request) => {
    const who = await authenticateAdmin(request, guard, "safety.edit");
    const incidentId = incidentParam(request);
    const body = parseBody(LevelBody, request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await adminIncidentLevel(trx, who, incidentId, clean(body), now()) }));
    return result.body;
  });

  for (const command of ["take", "resolve", "dismiss"] as const satisfies readonly IncidentCommand[]) {
    app.post(`${API_PREFIX}/admin/incidents/:incidentId/${command}`, async (request) => {
      const who = await authenticateAdmin(request, guard, "safety.edit");
      const incidentId = incidentParam(request);
      const body = parseBody(CommandBody, request.body);
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await adminIncidentCommand(trx, who, incidentId, command, body, now()) }));
      return result.body;
    });
  }
}
