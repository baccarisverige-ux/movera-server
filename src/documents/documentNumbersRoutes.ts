import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { API_PREFIX } from "../http/prefix.js";
import { runIdempotent } from "../http/idempotency.js";
import { parseBody } from "../http/validate.js";
import { parseQuery } from "../admin/zoneFilter.js";
import { adminSetLicenceNumber, documentNumberChecks, documentNumberTodo } from "./documentNumbers.js";

/** Contract v0.18.226 (contract.json#documentNumbers): the admin's number checks, to-do list and licence number edit. */
const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ChecksQuery = { driverId: ID.optional(), vehicleId: ID.optional() };
const TodoQuery = { kind: z.string().max(40).optional(), country: z.string().regex(/^[A-Z]{2}$/).optional() };
const LicenceBody = z.object({ expectedVersion: z.number().int().min(1), licenceNumber: z.string().max(100), reason: z.string().trim().min(3).max(300) });

export async function documentNumbersRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, who: Principal) => {
    const value = request.headers["idempotency-key"];
    return { actor: "admin" as const, subjectId: who.subjectId, key: Array.isArray(value) ? value[0] : value, method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null };
  };

  app.get(`${API_PREFIX}/admin/document-numbers`, async (request) => {
    const who = await authenticateAdmin(request, guard, "drivers.read");
    return documentNumberChecks(deps.db, who, parseQuery(ChecksQuery, request.query));
  });
  app.get(`${API_PREFIX}/admin/document-numbers/todo`, async (request) => {
    const who = await authenticateAdmin(request, guard, "drivers.read");
    return documentNumberTodo(deps.db, who, parseQuery(TodoQuery, request.query));
  });
  app.patch(`${API_PREFIX}/admin/fleets/:fleetId/licence-number`, async (request) => {
    const who = await authenticateAdmin(request, guard, "drivers.activate");
    const { fleetId } = parseBody(z.object({ fleetId: ID }), request.params);
    const body = parseBody(LicenceBody, request.body);
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await adminSetLicenceNumber(trx, who, fleetId, body, now()) }))).body;
  });
}
