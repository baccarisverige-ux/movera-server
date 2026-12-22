import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { badRequest } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import type { AppProof } from "./appProof.js";
import type { Frame, IdentityProvider } from "./provider.js";
import { ATTESTATION_MAX_BYTES, FRAME_LABELS, FRAMES, REASON, type FrameLabel } from "./words.js";
import { assertCheckOn, assertCountry, finishSession, listReviews, listSettings, saveSetting, startSession, type IdentityContext } from "./service.js";

/** "Verify your identity" (job 33 package 2). Not in the contract yet: docs/contract-notes/identity-check.md. */
export type IdentityDeps = { db: Db; jwtSecret: string; provider: IdentityProvider | null; proof: AppProof; clock?: () => Date };

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ListQuery = z.object({ cursor: ID.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

/**
 * The frames (one file part each, named after what it shows: front, right, left, up or down, in the order taken) and the
 * field `attestation`, read into memory only. A missing or empty token is null: that is for the rules to answer.
 */
async function readSubmission(request: FastifyRequest): Promise<{ frames: Frame[]; attestation: string | null }> {
  const invalid = () => badRequest("Send multipart/form-data with 4 to 6 JPEG frames of at most 200 KB.", REASON.frames);
  if (!request.isMultipart()) throw invalid();
  const frames: Frame[] = [];
  let attestation: string | null = null;
  try {
    for await (const part of request.parts({ limits: { fileSize: FRAMES.maxBytes + 1, files: FRAMES.max, fields: 1, parts: FRAMES.max + 1, fieldSize: ATTESTATION_MAX_BYTES } })) {
      if (part.type === "file") {
        if (!FRAME_LABELS.includes(part.fieldname)) throw invalid();
        frames.push({ step: part.fieldname as FrameLabel, bytes: await part.toBuffer() });
      } else if (part.fieldname === "attestation" && typeof part.value === "string" && part.value !== "") attestation = part.value;
    }
  } catch {
    // Too many parts, a cut body, an unknown name: all the same mistake for the app.
    throw invalid();
  }
  return { frames, attestation };
}

export async function identityRoutes(app: FastifyInstance, deps: IdentityDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const ctx: IdentityContext = { db: deps.db, provider: deps.provider, proof: deps.proof, now: () => deps.clock?.() ?? new Date(), warn: (message) => app.log.warn(message) };
  const idem = (request: FastifyRequest, who: Principal) => ({ actor: who.actor, subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });

  app.post(`${API_PREFIX}/driver/identity/sessions`, async (request, reply) => {
    const who = await authenticate(request, guard, ["driver"]);
    return reply.status(201).send(await startSession(ctx, idem(request, who)));
  });
  app.post(`${API_PREFIX}/driver/identity/sessions/:sessionId/finish`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    const { sessionId } = parseBody(z.object({ sessionId: ID }), request.params);
    await assertCheckOn(ctx, who.subjectId);
    return finishSession(ctx, idem(request, who), sessionId, await readSubmission(request));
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
