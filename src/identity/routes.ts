import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import type { IdentityProvider } from "./provider.js";
import { assertCountry, finishSession, listReviews, listSettings, saveSetting, startSession, type IdentityContext } from "./service.js";

/** "Verify your identity" (job 33 package 2). Not in the contract yet: docs/contract-notes/identity-check.md. */
export type IdentityDeps = { db: Db; jwtSecret: string; provider: IdentityProvider | null; clock?: () => Date };

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ListQuery = z.object({ cursor: ID.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

export async function identityRoutes(app: FastifyInstance, deps: IdentityDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const ctx: IdentityContext = { db: deps.db, provider: deps.provider, now: () => deps.clock?.() ?? new Date(), warn: (message) => app.log.warn(message) };
  const idem = (request: FastifyRequest, who: Principal) => ({ actor: who.actor, subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });

  app.post(`${API_PREFIX}/driver/identity/sessions`, async (request, reply) => {
    const who = await authenticate(request, guard, ["driver"]);
    return reply.status(201).send(await startSession(ctx, idem(request, who)));
  });
  app.post(`${API_PREFIX}/driver/identity/sessions/:sessionId/finish`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    return finishSession(ctx, idem(request, who), parseBody(z.object({ sessionId: ID }), request.params).sessionId);
  });

  app.get(`${API_PREFIX}/admin/identity/settings`, async (request) => listSettings(ctx, await authenticateAdmin(request, guard, "settings.read")));
  app.put(`${API_PREFIX}/admin/identity/settings/:country`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const { country } = parseBody(z.object({ country: ID }), request.params);
    await assertCountry(deps.db, who, country);
    const { enabled } = parseBody(z.strictObject({ enabled: z.boolean() }), request.body);
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await saveSetting(trx, ctx, who, country, enabled) }))).body;
  });
  app.get(`${API_PREFIX}/admin/identity/reviews`, async (request) => {
    const who = await authenticateAdmin(request, guard, "documents.approve");
    return listReviews(ctx, who, parseBody(ListQuery, request.query));
  });
}
