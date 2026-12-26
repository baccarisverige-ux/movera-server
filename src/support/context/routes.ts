import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../../admin/audit.js";
import { authenticateAdmin, type Principal } from "../../auth/guard.js";
import type { Db } from "../../db/db.js";
import { API_PREFIX } from "../../http/prefix.js";
import { parseBody } from "../../http/validate.js";
import type { TripRow } from "../../db/tripLog.js";
import { ticketToOpen } from "../tickets.js";
import { part, type ReadContext } from "./parts.js";
import { driverContext, riderContext, type TicketPersons } from "./persons.js";
import { personReports } from "./reports.js";
import { rideContext } from "./ride.js";

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
type Opened = TicketPersons & { zoneId: string | null; trip: TripRow | undefined; seesSafety: boolean };

/**
 * contract.json#ticketContext.safety (owner 2026-12-25): SOS and Ride Check of the ride, and the safety kinds in the reports, are for the admin who holds this
 * conversation now, and a Super admin; a role with incidents.read reads the same cases on the safety page. A free or
 * ended conversation has no holder.
 */
const seesSafety = (who: Principal, holder: string | null | undefined): boolean =>
  who.role === "super" || holder === who.subjectId || (who.perms ?? []).includes("incidents.read");

/** The log names the safety parts of the ride that were shown; the reports read names reports.safety. */
const safetyShown = (ride: unknown): string[] =>
  ["safetyCases", "rideChecks"].filter((name) => { const p = (ride as Record<string, { state?: string }> | undefined)?.[name]; return p !== undefined && p.state !== "not_readable"; }).map((name) => `ride.${name}`);

/** The ticket's own ride and persons: the person of the ticket, and the other one of its ride. Nothing else can be asked for. */
async function openTicket(db: Db, who: Principal, ticketId: string): Promise<Opened> {
  // THE ONE PLACE that decides who may open these reads (contract.json#ticketContext.who): the rule that opens the ticket itself.
  const t = await ticketToOpen(db, who, ticketId);
  const trip = t.trip_id ? ((await db.selectFrom("trips").selectAll().where("trip_id", "=", t.trip_id).executeTakeFirst()) as TripRow | undefined) : undefined;
  return { ticketId: t.ticket_id, zoneId: t.zone_id, trip, seesSafety: seesSafety(who, t.assigned_admin_id), riderId: t.rider_id ?? trip?.rider_id ?? null, driverId: t.driver_id ?? trip?.driver_id ?? null };
}

export async function ticketContextRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };

  const read = async (request: FastifyRequest, action: string, shown: (c: ReadContext, body: Record<string, unknown>) => string[], facts: (c: ReadContext, t: Opened) => Promise<Record<string, unknown>>) => {
    const who = await authenticateAdmin(request, guard, "support.reply");
    const { ticketId } = parseBody(z.object({ ticketId: ID }), request.params);
    const now = deps.clock?.() ?? new Date();
    const t = await openTicket(deps.db, who, ticketId);
    const c: ReadContext = { db: deps.db, who, seesSafety: t.seesSafety, now, failed: (name, error) => request.log.error({ err: error, part: name }, "a part of the ticket's facts could not be read") };
    const body = await facts(c, t);
    // contract.json#ticketContext.log: who read, which ticket, ride and persons; never what was read. No row, no answer.
    await audit(deps.db, { adminId: who.subjectId, action, targetType: "ticket", targetId: ticketId, zoneId: t.zoneId, detail: { tripId: t.trip?.trip_id ?? null, riderId: t.riderId, driverId: t.driverId, parts: [...Object.keys(body), ...shown(c, body)] }, at: now });
    return { ticketId, at: now.toISOString(), ...body };
  };

  app.get(`${API_PREFIX}/admin/tickets/:ticketId/context`, (request) => read(request, "support.ticket_context_viewed", (_c, body) => safetyShown(body["ride"]), async (c, t) => {
    const [ride, rider, driver] = await Promise.all([part(c, "ride", () => rideContext(c, t.trip)), part(c, "rider", () => riderContext(c, t)), part(c, "driver", () => driverContext(c, t))]);
    return { ride, rider, driver };
  }));

  app.get(`${API_PREFIX}/admin/tickets/:ticketId/context/reports`, (request) => read(request, "support.ticket_reports_viewed", (c) => (c.seesSafety ? ["reports.safety"] : []), async (c, t) => {
    const [rider, driver] = await Promise.all([part(c, "rider.reports", () => personReports(c, t, "rider")), part(c, "driver.reports", () => personReports(c, t, "driver"))]);
    return { rider, driver };
  }));
}
