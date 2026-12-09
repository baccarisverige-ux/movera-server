import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../admin/audit.js";
import { authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db, Executor } from "../db/db.js";
import { openFile, sealFile, type DocumentKey } from "../documents/files.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { cardPicture, IMAGE } from "./image.js";
import { adminCard, adminView, cardById, createCard, deleteCard, ensureCountry, parseCardInput, setOrder, setServe, updateCard } from "./service.js";

/**
 * v0.18.211 (contract.json#homeCards): Admin › Riders › Promotions › Home cards, per country (?country=, the admin's
 * top country selector), and the rider's picture route. Reads need settings.read, changes settings.publish; an admin
 * limited to some zones acts only in the countries of those zones (403 zone_out_of_scope). Each change is one audit row.
 */
export type HomeCardDeps = { db: Db; jwtSecret: string; documentKey: DocumentKey; clock?: () => Date };

const COUNTRY = z.object({ country: z.string().regex(/^[A-Z]{2}$/) });
const CARD_ID = z.object({ cardId: z.string().regex(/^hc_[0-9a-z]{8,32}$/) });
const ORDER = z.object({ cards: z.array(z.object({ id: z.string().min(1).max(64), on: z.boolean() }).strict()).min(1).max(200) }).strict();
const SETTINGS = z.object({ serve: z.boolean() }).strict();
const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

async function coversCountry(ex: Executor, who: Principal, country: string): Promise<void> {
  if (who.zones.includes("*")) return;
  const hit = who.zones.length === 0 ? undefined : await ex.selectFrom("zones").select("zone_id").where("country", "=", country).where("zone_id", "in", who.zones).executeTakeFirst();
  if (hit === undefined) throw new ApiError("forbidden", "This country is outside your scope.", { reason: "zone_out_of_scope" });
}

async function readPicture(request: FastifyRequest): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!request.isMultipart()) throw badRequest("Send multipart/form-data with a file.", "unsupported_media_type");
  let file: { bytes: Buffer; truncated: boolean } | undefined;
  // One byte over the limit is enough to know it is too big; the rest is cut, not read.
  for await (const part of request.parts({ limits: { fileSize: IMAGE.in.maxBytes + 1, files: 1, fields: 2 } })) {
    if (part.type === "file") {
      const bytes = await part.toBuffer();
      file = { bytes, truncated: part.file.truncated };
    }
  }
  if (!file) throw badRequest("file is required.", "image_missing");
  return file;
}

export async function homeCardRoutes(app: FastifyInstance, deps: HomeCardDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const scope = (request: FastifyRequest, subjectId: string, body: unknown = request.body ?? null) => ({ actor: "admin" as const, subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body });
  const base = `${API_PREFIX}/admin/home-cards`;

  app.get(base, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.read");
    const { country } = parseBody(COUNTRY, request.query);
    await coversCountry(deps.db, who, country);
    await ensureCountry(deps.db, country);
    return adminView(deps.db, country);
  });

  app.post(base, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const { country } = parseBody(COUNTRY, request.query);
    await coversCountry(deps.db, who, country);
    const input = parseCardInput(request.body, "default");
    const result = await runIdempotent(deps.db, scope(request, who.subjectId, { country, body: request.body ?? null }), async (trx) => {
      const at = now();
      await ensureCountry(trx, country);
      const row = await createCard(trx, country, input, who.subjectId, at);
      await audit(trx, { adminId: who.subjectId, action: "home_card.create", targetType: "home_card", targetId: row.card_id, detail: { country, on: row.is_on, action: row.action }, at });
      return { status: 201, body: adminCard(row) };
    });
    return reply.status(result.status).send(result.body);
  });

  app.put(`${base}/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const { country } = parseBody(COUNTRY, request.query);
    await coversCountry(deps.db, who, country);
    const { serve } = parseBody(SETTINGS, request.body);
    const result = await runIdempotent(deps.db, scope(request, who.subjectId, { country, serve }), async (trx) => {
      const at = now();
      await ensureCountry(trx, country);
      await setServe(trx, country, serve, who.subjectId, at);
      await audit(trx, { adminId: who.subjectId, action: "home_card.settings", targetType: "home_card_settings", targetId: country, detail: { country, serve }, at });
      return { status: 200, body: await adminView(trx, country) };
    });
    return result.body;
  });

  app.put(`${base}/order`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const { country } = parseBody(COUNTRY, request.query);
    await coversCountry(deps.db, who, country);
    const { cards } = parseBody(ORDER, request.body);
    const result = await runIdempotent(deps.db, scope(request, who.subjectId, { country, cards }), async (trx) => {
      const at = now();
      await ensureCountry(trx, country);
      await setOrder(trx, country, cards, who.subjectId, at);
      await audit(trx, { adminId: who.subjectId, action: "home_card.order", targetType: "home_card_settings", targetId: country, detail: { country, cards }, at });
      return { status: 200, body: await adminView(trx, country) };
    });
    return result.body;
  });

  app.put(`${base}/:cardId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const { cardId } = parseBody(CARD_ID, request.params);
    const found = await cardById(deps.db, cardId);
    await coversCountry(deps.db, who, found.country);
    const input = parseCardInput(request.body, found.kind);
    const result = await runIdempotent(deps.db, scope(request, who.subjectId), async (trx) => {
      const at = now();
      const card = await cardById(trx, cardId, true);
      const row = await updateCard(trx, card, input, who.subjectId, at);
      await audit(trx, { adminId: who.subjectId, action: "home_card.edit", targetType: "home_card", targetId: cardId, detail: { country: row.country, before: { on: card.is_on, action: card.action, colour: card.colour }, on: row.is_on, action: row.action, colour: row.colour }, at });
      return { status: 200, body: adminCard(row) };
    });
    return result.body;
  });

  app.delete(`${base}/:cardId`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const { cardId } = parseBody(CARD_ID, request.params);
    const found = await cardById(deps.db, cardId);
    await coversCountry(deps.db, who, found.country);
    const result = await runIdempotent(deps.db, scope(request, who.subjectId, { cardId }), async (trx) => {
      const at = now();
      const card = await cardById(trx, cardId, true);
      await deleteCard(trx, card, at, who.subjectId);
      await audit(trx, { adminId: who.subjectId, action: "home_card.delete", targetType: "home_card", targetId: cardId, detail: { country: card.country, kind: card.kind }, at });
      return { status: 204, body: null };
    });
    return reply.status(result.status).send();
  });

  app.post(`${base}/:cardId/image`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const { cardId } = parseBody(CARD_ID, request.params);
    const found = await cardById(deps.db, cardId);
    await coversCountry(deps.db, who, found.country);
    if (found.kind === "plan_ahead") throw badRequest("The Plan ahead card uses the app's own picture.", "invalid_body");
    if (!found.alt) throw badRequest("Add the picture's alt text in sv, en and fr first.", "alt_required");
    const upload = await readPicture(request);
    const picture = await cardPicture(upload.bytes, upload.truncated);
    const fileHash = createHash("sha256").update(upload.bytes).digest("hex");
    const result = await runIdempotent(deps.db, scope(request, who.subjectId, { cardId, file: fileHash }), async (trx) => {
      const at = now();
      const card = await cardById(trx, cardId, true);
      const version = card.image_version + 1;
      const sealed = sealFile(deps.documentKey, picture.bytes);
      await trx
        .insertInto("home_card_images")
        .values({ card_id: cardId, version, media_type: picture.mediaType, width: picture.width, height: picture.height, byte_size: picture.bytes.length, ...sealed, uploaded_at: at, uploaded_by: who.subjectId })
        .onConflict((oc) => oc.column("card_id").doUpdateSet({ version, media_type: picture.mediaType, width: picture.width, height: picture.height, byte_size: picture.bytes.length, ...sealed, uploaded_at: at, uploaded_by: who.subjectId }))
        .execute();
      const row = await trx.updateTable("home_cards").set({ image_version: version, updated_at: at, updated_by: who.subjectId }).where("card_id", "=", cardId).returningAll().executeTakeFirstOrThrow();
      await audit(trx, { adminId: who.subjectId, action: "home_card.image", targetType: "home_card", targetId: cardId, detail: { country: row.country, version, bytes: picture.bytes.length }, at });
      return { status: 200, body: adminCard(row, picture.bytes.length) };
    });
    return result.body;
  });

  const picture = async (cardId: string, version: number | null) => {
    const row = await deps.db.selectFrom("home_card_images").selectAll().where("card_id", "=", cardId).executeTakeFirst();
    if (row === undefined || (version !== null && row.version !== version)) throw notFound("No such Home card picture.", "home_card_not_found");
    return openFile(deps.documentKey, row);
  };

  app.get(`${base}/:cardId/image`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "settings.read");
    const { cardId } = parseBody(CARD_ID, request.params);
    const card = await cardById(deps.db, cardId);
    await coversCountry(deps.db, who, card.country);
    const bytes = await picture(cardId, null);
    return reply.header("Content-Type", IMAGE.out.mediaType).header("Cache-Control", "private, no-store").send(bytes);
  });

  // The rider's copy: the URL carries the version, so it is cached for a year and a new upload gets a new URL.
  app.get(`${API_PREFIX}/rider/home-cards/:cardId/image`, async (request, reply) => {
    await authenticate(request, guard, ["rider"]);
    const { cardId } = parseBody(CARD_ID, request.params);
    const { v } = parseBody(z.object({ v: z.coerce.number().int().min(1) }), request.query);
    const bytes = await picture(cardId, v);
    return reply.header("Content-Type", IMAGE.out.mediaType).header("Cache-Control", "private, max-age=31536000, immutable").send(bytes);
  });
}
