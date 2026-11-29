import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { audit } from "../admin/audit.js";
import { API_PREFIX } from "../http/prefix.js";
import { runIdempotent } from "../http/idempotency.js";
import { parseBody } from "../http/validate.js";
import { addMake, addModel, adminCatalogue, driverCatalogue, updateMake, updateModel } from "./service.js";

/** v0.18.178 (contract.json#carCatalogue): the driver's catalogue read; the admin's list, add, rename, hide/show. No DELETE (Rule 21). */

export type CarCatalogueDeps = { db: Db; jwtSecret: string; clock?: () => Date };
export const CAR_ID = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,79}$/);
const NAME = z.string().trim().min(1).max(80);
const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

export async function carCatalogueRoutes(app: FastifyInstance, deps: CarCatalogueDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const scope = (request: FastifyRequest, subjectId: string) => ({ actor: "admin" as const, subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });

  // ETag = the version: the app keeps its copy and asks with If-None-Match (304, a few bytes).
  app.get(`${API_PREFIX}/driver/car-catalogue`, async (request, reply) => {
    await authenticate(request, guard, ["driver"]);
    const body = await driverCatalogue(deps.db);
    const etag = `"${body.version}"`;
    reply.header("cache-control", "private, max-age=3600").header("etag", etag);
    if (request.headers["if-none-match"] === etag) return reply.status(304).send();
    return body;
  });

  app.get(`${API_PREFIX}/admin/car-catalogue`, async (request) => {
    await authenticateAdmin(request, guard, "drivers.read");
    return adminCatalogue(deps.db);
  });

  app.post(`${API_PREFIX}/admin/car-catalogue/makes`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "vehicles.edit");
    const body = parseBody(z.object({ name: NAME }).strict(), request.body);
    const result = await runIdempotent(deps.db, scope(request, who.subjectId), async (trx) => {
      const at = now();
      const view = await addMake(trx, body.name, at);
      await audit(trx, { adminId: who.subjectId, action: "car_catalogue.add_make", targetType: "car_make", targetId: view.makeId, detail: { name: view.name }, at });
      return { status: 201, body: view };
    });
    return reply.status(result.status).send(result.body);
  });

  app.post(`${API_PREFIX}/admin/car-catalogue/makes/:makeId/models`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "vehicles.edit");
    const { makeId } = parseBody(z.object({ makeId: CAR_ID }), request.params);
    const body = parseBody(z.object({ name: NAME }).strict(), request.body);
    const result = await runIdempotent(deps.db, scope(request, who.subjectId), async (trx) => {
      const at = now();
      const view = await addModel(trx, makeId, body.name, at);
      await audit(trx, { adminId: who.subjectId, action: "car_catalogue.add_model", targetType: "car_model", targetId: view.modelId, detail: { makeId, name: view.name }, at });
      return { status: 201, body: view };
    });
    return reply.status(result.status).send(result.body);
  });

  const Update = z.object({ name: NAME.optional(), hidden: z.boolean().optional() }).strict();
  app.patch(`${API_PREFIX}/admin/car-catalogue/makes/:makeId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "vehicles.edit");
    const { makeId } = parseBody(z.object({ makeId: CAR_ID }), request.params);
    const body = parseBody(Update, request.body);
    const result = await runIdempotent(deps.db, scope(request, who.subjectId), async (trx) => {
      const at = now();
      const { before, view } = await updateMake(trx, makeId, body, at);
      await audit(trx, { adminId: who.subjectId, action: "car_catalogue.update_make", targetType: "car_make", targetId: makeId, detail: { before: { name: before.name, hidden: before.hidden }, ...body }, at });
      return { status: 200, body: view };
    });
    return result.body;
  });

  app.patch(`${API_PREFIX}/admin/car-catalogue/models/:modelId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "vehicles.edit");
    const { modelId } = parseBody(z.object({ modelId: CAR_ID }), request.params);
    const body = parseBody(Update, request.body);
    const result = await runIdempotent(deps.db, scope(request, who.subjectId), async (trx) => {
      const at = now();
      const { before, view } = await updateModel(trx, modelId, body, at);
      await audit(trx, { adminId: who.subjectId, action: "car_catalogue.update_model", targetType: "car_model", targetId: modelId, detail: { before: { name: before.name, hidden: before.hidden }, ...body }, at });
      return { status: 200, body: view };
    });
    return result.body;
  });
}
