import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { adminCoversZone, authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { runIdempotent } from "../http/idempotency.js";
import { parseBody } from "../http/validate.js";
import { schemaProblem } from "../contract/schemas.js";
import { audit } from "../admin/audit.js";
import { airportById, allAirports, documentProblem, summaryOf, type AirportPickup } from "./service.js";

/** v0.18.224 (contract.json#airportPickup): rider reads (enabled only) and the admin Airports page (read, save). */

const Param = z.object({ airportId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
export type AirportDeps = { db: Db; jwtSecret: string; clock?: () => Date };

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

export async function airportRoutes(app: FastifyInstance, deps: AirportDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, who: Principal, body: unknown) => ({ actor: who.actor, subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body });
  const notFound = () => new ApiError("not_found", "No such airport.", { reason: "airport_not_found" });

  app.get(`${API_PREFIX}/rider/airports`, async (request, reply) => {
    await authenticate(request, guard, ["rider"]);
    void reply.header("cache-control", "private, max-age=300");
    return { items: (await allAirports(deps.db)).filter((a) => a.enabled).map((a) => summaryOf(a, false)) };
  });

  app.get(`${API_PREFIX}/rider/airports/:airportId`, async (request, reply) => {
    await authenticate(request, guard, ["rider"]);
    const { airportId } = parseBody(Param, request.params);
    const airport = await airportById(deps.db, airportId);
    if (!airport || !airport.enabled) throw notFound();
    void reply.header("cache-control", "private, max-age=300");
    return airport;
  });

  app.get(`${API_PREFIX}/admin/airports`, async (request) => {
    await authenticateAdmin(request, guard, "zones.read");
    return { items: (await allAirports(deps.db)).map((a) => summaryOf(a, true)) };
  });

  app.get(`${API_PREFIX}/admin/airports/:airportId`, async (request) => {
    await authenticateAdmin(request, guard, "zones.read");
    const { airportId } = parseBody(Param, request.params);
    const airport = await airportById(deps.db, airportId);
    if (!airport) throw notFound();
    return airport;
  });

  app.put(`${API_PREFIX}/admin/airports/:airportId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "zones.edit");
    const { airportId } = parseBody(Param, request.params);
    // An airport's id is its zone's id (contract.json#airportPickup.airport). Scope first, then the body.
    if (!adminCoversZone(who, airportId)) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
    const problem = schemaProblem("AirportPickupUpdate", request.body);
    if (problem !== null) throw badRequest(`The airport is not valid: ${problem}.`, "airport_document_invalid");
    const body = request.body as Omit<AirportPickup, "airportId" | "code" | "version" | "updatedAt"> & { expectedVersion: number };
    const own = documentProblem(body);
    if (own !== null) throw badRequest(`The airport is not valid: ${own}.`, "airport_document_invalid");
    const outcome = await runIdempotent(deps.db, idem(request, who, body), async (trx) => {
      const current = await trx.selectFrom("airport_pickups").select(["version"]).where("airport_id", "=", airportId).forUpdate().executeTakeFirst();
      const base = await airportById(trx, airportId);
      if (!base) throw notFound();
      const version = current?.version ?? 0;
      if (body.expectedVersion !== version) throw new ApiError("version_mismatch", "This airport was changed by someone else. Reload it.", { reason: "version_mismatch" });
      const at = now();
      const { expectedVersion: _v, ...rest } = body;
      const doc: AirportPickup = { ...rest, airportId, code: base.code, version: version + 1 };
      const values = { document: JSON.stringify(doc), enabled: body.enabled, version: version + 1, updated_at: at, updated_by: who.subjectId };
      await trx.insertInto("airport_pickups").values({ airport_id: airportId, ...values })
        .onConflict((c) => c.column("airport_id").doUpdateSet(values)).execute();
      await audit(trx, { adminId: who.subjectId, action: "airport.save", targetType: "airport", targetId: airportId, detail: { enabled: body.enabled, points: body.points.length, airlines: body.airlines.length, version: version + 1 }, at });
      return { status: 200, body: { ...doc, updatedAt: at.toISOString() } };
    });
    return outcome.body;
  });
}
