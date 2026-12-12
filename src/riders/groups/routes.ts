import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticateAdmin, type Principal } from "../../auth/guard.js";
import { parseQuery } from "../../admin/zoneFilter.js";
import type { Db } from "../../db/db.js";
import { API_PREFIX } from "../../http/prefix.js";
import { runIdempotent } from "../../http/idempotency.js";
import { parseBody } from "../../http/validate.js";
import { RIDER_GROUPS } from "./rules.js";
import {
  archiveGroup, createGroup, getGroup, getSettings, listGroups, listMembers, previewGroup, requestRecount, updateGroup, updateSettings,
  type CreateBody, type PreviewBody, type UpdateBody,
} from "./service.js";

/**
 * v0.18.210 (contract.json#riderGroups, openapi part 2240): Admin > Riders > Promotions > Groups. Reads riders.read,
 * writes riders.promotions. Admin only: no rider or driver route. Registered in src/app.ts with one line (after #374).
 */

export type RiderGroupDeps = { db: Db; jwtSecret: string; clock?: () => Date; previewTimeoutMs?: number };

const L = RIDER_GROUPS.limits;
const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const COUNTRY = z.string().regex(/^[A-Z]{2}$/);
const Name = z.string().trim().min(L.nameMin).max(L.nameMax);
const Max = z.number().int().min(L.maxRidersMin).max(L.maxRidersMax).nullable();
// The rules' shape is checked by rules.ts (filter_not_allowed / invalid_group_rule), not here.
const Rules = z.array(z.unknown()).max(L.rulesMax);
const CreateSchema = z.object({ name: Name, country: COUNTRY, rules: Rules, maxRiders: Max.optional() }).strict();
const UpdateSchema = z.object({ expectedVersion: z.number().int().min(1), name: Name.optional(), rules: Rules.optional(), maxRiders: Max.optional() }).strict();
const PreviewSchema = z.object({ country: COUNTRY, rules: Rules, maxRiders: Max.optional() }).strict();
const SettingsSchema = z.object({ expectedVersion: z.number().int().min(1), nightlyRecountOn: z.boolean().optional(), recountHourLocal: z.number().int().min(0).max(23).optional(), runSeconds: z.number().int().min(5).max(600).optional() }).strict();
const Params = z.object({ groupId: ID });
const ListQuery = { country: COUNTRY.optional(), includeArchived: z.enum(["true", "false"]).transform((v) => v === "true").optional() };
const ArchiveQuery = { expectedVersion: z.coerce.number().int().min(1) };
const MembersQuery = { state: z.enum(["member", "waiting"]).optional(), cursor: z.string().max(512).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) };

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

export async function riderGroupRoutes(app: FastifyInstance, deps: RiderGroupDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, who: Principal) => ({ actor: who.actor, subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });
  const base = `${API_PREFIX}/admin/rider-groups`;

  app.get(base, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    const q = parseQuery(ListQuery, request.query) as { country?: string; includeArchived?: boolean };
    return listGroups(deps.db, who, q);
  });

  app.post(base, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const body = parseBody(CreateSchema, request.body) as CreateBody;
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 201, body: await createGroup(trx, who, body, now()) }));
    return reply.status(result.status).send(result.body);
  });

  app.post(`${base}/preview`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const body = parseBody(PreviewSchema, request.body) as PreviewBody;
    return previewGroup(deps.db, who, body, now(), deps.previewTimeoutMs);
  });

  app.get(`${base}/settings`, async (request) => {
    await authenticateAdmin(request, guard, "riders.read");
    return getSettings(deps.db);
  });

  app.put(`${base}/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const body = parseBody(SettingsSchema, request.body);
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await updateSettings(trx, who, body, now()) }))).body;
  });

  app.get(`${base}/:groupId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    const { groupId } = parseBody(Params, request.params);
    return getGroup(deps.db, who, groupId);
  });

  app.put(`${base}/:groupId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const { groupId } = parseBody(Params, request.params);
    const body = parseBody(UpdateSchema, request.body) as UpdateBody;
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await updateGroup(trx, who, groupId, body, now()) }))).body;
  });

  app.delete(`${base}/:groupId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const { groupId } = parseBody(Params, request.params);
    const { expectedVersion } = parseQuery(ArchiveQuery, request.query) as { expectedVersion: number };
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await archiveGroup(trx, who, groupId, expectedVersion, now()) }))).body;
  });

  app.post(`${base}/:groupId/recount`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const { groupId } = parseBody(Params, request.params);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 202, body: await requestRecount(trx, who, groupId, now()) }));
    return reply.status(result.status).send(result.body);
  });

  app.get(`${base}/:groupId/riders`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    const { groupId } = parseBody(Params, request.params);
    const q = parseQuery(MembersQuery, request.query) as { state?: "member" | "waiting"; cursor?: string; limit: number };
    return listMembers(deps.db, who, groupId, q);
  });
}
