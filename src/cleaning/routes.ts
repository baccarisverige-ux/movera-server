import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import type { DocumentKey } from "../documents/files.js";
import { sendFile } from "../drivers/routes.js";
import { ApiError, badRequest } from "../http/errors.js";
import type { Actor } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { cardFlows, customerOf } from "../payments/rideCard.js";
import {
  adminClaim,
  adminClaimDetail,
  adminClaimList,
  approveClaim,
  askClaim,
  claimPhoto,
  disagreeClaim,
  driverClaimView,
  driverTrip,
  ownRiderClaim,
  payClaim,
  PHOTO_MAX_BYTES,
  PHOTOS_MAX,
  refuseClaim,
  riderClaimList,
  WORDS_MAX,
  type ClaimUpload,
} from "./service.js";

/** v0.18.259 (contract.json#cleaningClaims): the driver's, support's and the customer's routes of a cleaning fee claim. */
export async function cleaningClaimRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; documentKey: DocumentKey; clock?: () => Date }) {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, actor: Actor, subjectId: string) => {
    const value = request.headers["idempotency-key"];
    return { actor, subjectId, key: Array.isArray(value) ? value[0] : value, method: request.method, route: request.url.split("?")[0]! };
  };
  const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
  const params = <T extends Record<string, z.ZodTypeAny>>(request: FastifyRequest, shape: T) => {
    const parsed = z.object(shape).safeParse(request.params);
    if (!parsed.success) throw new ApiError("not_found", "No such cleaning fee claim.", { reason: "cleaning_claim_not_found" });
    return parsed.data as { [K in keyof T]: z.infer<T[K]> };
  };

  // ------------------------------------------------------------------------------------------------------------ driver
  app.get(`${API_PREFIX}/driver/trips/:tripId/cleaning-claim`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    const { tripId } = request.params as { tripId: string };
    return driverClaimView(deps.db, who.subjectId, tripId, now());
  });
  app.post(`${API_PREFIX}/driver/trips/:tripId/cleaning-claim`, async (request, reply) => {
    const who = await authenticate(request, guard, ["driver"]);
    const { tripId } = request.params as { tripId: string };
    // Another driver's trip is 404 before the body is read: nothing leaks.
    await driverTrip(deps.db, who.subjectId, tripId);
    const upload = await readClaimUpload(request);
    const result = await askClaim(deps.db, deps.documentKey, who.subjectId, tripId, upload, idem(request, "driver", who.subjectId), now());
    return reply.code(result.status).send(result.body);
  });
  app.get(`${API_PREFIX}/driver/cleaning-claims/:claimId/photos/:photoId`, async (request, reply) => {
    const who = await authenticate(request, guard, ["driver"]);
    const { claimId, photoId } = params(request, { claimId: id, photoId: id });
    return sendFile(reply, await claimPhoto(deps.db, deps.documentKey, { audience: "driver", subjectId: who.subjectId }, claimId, photoId));
  });

  // ------------------------------------------------------------------------------------------------------------- admin
  app.get(`${API_PREFIX}/admin/cleaning-claims`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    const query = parseBody(z.object({ state: z.string().max(20).optional(), zoneId: z.string().max(64).optional(), cursor: z.string().max(400).optional(), limit: z.string().max(4).optional() }), request.query ?? {});
    return adminClaimList(deps.db, who, query, now());
  });
  app.get(`${API_PREFIX}/admin/cleaning-claims/:claimId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    const { claimId } = params(request, { claimId: id });
    return adminClaimDetail(deps.db, who, claimId, now());
  });
  app.post(`${API_PREFIX}/admin/cleaning-claims/:claimId/approve`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const { claimId } = params(request, { claimId: id });
    // Another zone's claim is 404 before the body is read: nothing leaks.
    await adminClaim(deps.db, who, claimId);
    const body = parseBody(z.object({ amountMinor: z.number().int().min(1), note: z.string().max(WORDS_MAX).optional() }).strict(), request.body);
    return (await approveClaim(deps.db, cardFlows(), who, claimId, body, idem(request, "admin", who.subjectId), now())).body;
  });
  app.post(`${API_PREFIX}/admin/cleaning-claims/:claimId/refuse`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const { claimId } = params(request, { claimId: id });
    await adminClaim(deps.db, who, claimId);
    const body = parseBody(z.object({ note: z.string().trim().min(1).max(WORDS_MAX) }).strict(), request.body);
    return (await refuseClaim(deps.db, cardFlows(), who, claimId, body, idem(request, "admin", who.subjectId), now())).body;
  });
  app.get(`${API_PREFIX}/admin/cleaning-claims/:claimId/photos/:photoId`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    const { claimId, photoId } = params(request, { claimId: id, photoId: id });
    return sendFile(reply, await claimPhoto(deps.db, deps.documentKey, { audience: "admin", who }, claimId, photoId));
  });

  // ------------------------------------------------------------------------------------------------------------- rider
  app.get(`${API_PREFIX}/rider/cleaning-claims`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const query = parseBody(z.object({ cursor: z.string().max(400).optional(), limit: z.string().max(4).optional() }), request.query ?? {});
    return riderClaimList(deps.db, who.subjectId, query, now());
  });
  app.post(`${API_PREFIX}/rider/cleaning-claims/:claimId/pay`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { claimId } = params(request, { claimId: id });
    await ownRiderClaim(deps.db, who.subjectId, claimId);
    const card = cardFlows();
    return (await payClaim(deps.db, card, who.subjectId, claimId, idem(request, "rider", who.subjectId), (riderId) => customerOf(deps.db, card!, riderId, now()), now())).body;
  });
  app.post(`${API_PREFIX}/rider/cleaning-claims/:claimId/disagree`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { claimId } = params(request, { claimId: id });
    await ownRiderClaim(deps.db, who.subjectId, claimId);
    const body = parseBody(z.object({ words: z.string().max(WORDS_MAX).optional() }).strict(), request.body ?? {});
    return (await disagreeClaim(deps.db, cardFlows(), who.subjectId, claimId, body, idem(request, "rider", who.subjectId), now())).body;
  });
  app.get(`${API_PREFIX}/rider/cleaning-claims/:claimId/photos/:photoId`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { claimId, photoId } = params(request, { claimId: id, photoId: id });
    return sendFile(reply, await claimPhoto(deps.db, deps.documentKey, { audience: "rider", subjectId: who.subjectId }, claimId, photoId));
  });
}

/**
 * The claim's multipart body: amountMinor, words and 1-4 photos. The app-wide upload limit is one file (app.ts); this
 * route alone reads up to PHOTOS_MAX (one more is read only to refuse it). A file over 10 MB is cut, then refused.
 */
async function readClaimUpload(request: FastifyRequest): Promise<ClaimUpload> {
  if (!request.isMultipart()) throw badRequest("Send multipart/form-data with amountMinor, words and photos.", "unsupported_media_type");
  const out: ClaimUpload = { fields: {}, files: [], tooMany: false };
  try {
    for await (const part of request.parts({ limits: { fileSize: PHOTO_MAX_BYTES, files: PHOTOS_MAX + 1, fields: 8, parts: PHOTOS_MAX + 10 } })) {
      if (part.type === "file") {
        const bytes = await part.toBuffer();
        if (part.fieldname === "photos") out.files.push({ bytes, truncated: part.file.truncated });
      } else if (typeof part.value === "string") out.fields[part.fieldname] = part.value;
    }
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (code === "FST_FILES_LIMIT" || code === "FST_PARTS_LIMIT" || code === "FST_FIELDS_LIMIT") out.tooMany = true;
    else throw badRequest("The upload could not be read.", "invalid_body");
  }
  return out;
}
