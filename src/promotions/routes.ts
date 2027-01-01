import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db, Trx } from "../db/db.js";
import { API_PREFIX } from "../http/prefix.js";
import { runIdempotent } from "../http/idempotency.js";
import { parseBody } from "../http/validate.js";
import { sql } from "kysely";
import { ApiError, badRequest } from "../http/errors.js";
import { activePromotion } from "./active.js";
import { commandPromotion, createPromotion, setBudget, type PromotionInput } from "./admin.js";
import { CARD, cardFile, listCards, updateCard, uploadCard, type CardUpload } from "./cards.js";
import { updatePromotion } from "./edit.js";
import { sqlGroups } from "./groupsAdapter.js";
import { overlapsOf } from "./overlap.js";
import { requireMay } from "./roles.js";
import { requireCountry, requirePromotionCountry } from "./scope.js";
import { promotionById } from "./store.js";
import { promotionsEnabled } from "./switch.js";
import { listPromotions, promotionView, readPromotion } from "./view.js";
import type { GroupMembership } from "./ports.js";
import { costReport, mine, results } from "./report.js";
import { createOrFileVoucher, redeemVoucher, voucherStep, type VoucherInput } from "./vouchers.js";
import { listVouchers, voucherView, type VoucherView } from "./voucherList.js";
import type { PendingApproval } from "../admin/approvals.js";
import { reserveVoucherTry, settleVoucherTry } from "./voucherTries.js";

/**
 * v0.18.213 draft (contract.json#promotions.endpoints, openapi part 2270). Mounted in app.ts (b2, the wiring); every
 * route is harmless while CountryRules.promotions.enabled is off (default): a promotion can be prepared, never started,
 * and no rider gets anything. Admin: riders.read to list / read / see results; riders.promotions for drafts and vouchers;
 * the senior and look permissions are checked per action (roles.ts). Every admin road of a promotion asks for its country
 * too (scope.ts), right after the role and before anything about the promotion is told. Answers are the Promotion view (view.ts).
 * Rider: GET /promotions/mine (enrolled only), POST /rider/vouchers/redeem { code } (wallet credit, idempotent per
 * rider + code; also replayed by the Idempotency-Key like every write).
 */

/** `groups`: a test's fixture; left out, Lane C's tables are read in the caller's transaction (groupsAdapter.ts). */
export type PromotionDeps = { db: Db; jwtSecret: string; groups?: GroupMembership; clock?: () => Date };

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const Lang = z.string().trim().max(200);
const Names = z.object({ sv: Lang.optional(), en: Lang.optional(), fr: Lang.optional() }).strict();
const Minor = z.number().int();
const PromotionSchema = z.object({
  country: z.string().regex(/^[A-Z]{2}$/),
  zoneIds: z.array(ID).max(200).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  timeZone: z.string().min(1).max(64),
  names: Names,
  texts: Names.optional(),
  audience: z.enum(["everyone", "group", "picked"]),
  groupId: ID.nullable().optional(),
  pickedRiderIds: z.array(ID).max(10000).optional(),
  percentOff: z.number().int(),
  capMinor: Minor.nullable().optional(),
  minFareMinor: Minor.optional(),
  categoryIds: z.array(ID).max(50).optional(),
  ridesPerRider: z.number().int().nullable().optional(),
  budgetMinor: Minor.nullable().optional(),
  maxRiders: z.number().int().nullable().optional(),
  minDistanceMeters: z.number().int().optional(),
  startsLocal: z.string(),
  endsLocal: z.string(),
  bandColour: z.string().optional(),
  tagColour: z.string().optional(),
  showOnHome: z.boolean().optional(),
  cardId: ID.nullable().optional(),
  designs: z.array(z.object({ mediaId: z.string(), enabled: z.boolean().optional(), descriptions: Names.optional() }).passthrough()).max(10).optional(),
}).strict();
const VoucherSchema = z.object({
  code: z.string().max(40),
  country: z.string().regex(/^[A-Z]{2}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  timeZone: z.string().min(1).max(64),
  amountMinor: Minor.nullable().optional(),
  maxUsesTotal: z.number().int().nullable().optional(),
  budgetMinor: Minor.nullable().optional(),
  startsLocal: z.string(),
  endsLocal: z.string(),
}).strict();
const VoucherListQuery = z.object({
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
  status: z.enum(["running", "paused", "ended"]).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
const RedeemSchema = z.object({ code: z.string().max(40) }).strict();
const Params = z.object({ promotionId: ID });
const ListQuery = z.object({
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
  status: z.enum(["draft", "running", "paused", "ended"]).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
const Edit = z.object({ expectedVersion: z.number().int().min(1), promotion: PromotionSchema }).strict();
const CardParams = z.object({ cardId: ID });
const CardFile = z.object({ cardId: ID, file: z.string().regex(/^[0-9a-f]{16}\.(png|webp)$/) });
const CardList = z.object({ includeArchived: z.enum(["true", "false"]).default("false") }).strict();
const CardEdit = z.object({ name: z.string().max(200).optional(), alt: Names.optional(), archived: z.boolean().optional() }).strict();
const Version = z.object({ expectedVersion: z.number().int().min(1) }).strict();
const Budget = z.object({ expectedVersion: z.number().int().min(1), budgetMinor: Minor }).strict();
const CostQuery = z.object({ from: z.string().datetime(), to: z.string().datetime() }).strict();

const VoucherStepBody = z.object({ expectedVersion: z.number().int().min(1) }).strict();
const VoucherEndBody = z.object({ expectedVersion: z.number().int().min(1), reason: z.string().trim().min(3).max(300) }).strict();
const VoucherParams = z.object({ voucherId: ID });
const off = () => new ApiError("conflict", "Promotions are switched off in this country.", { reason: "promotions_off" });

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};

export async function promotionRoutes(app: FastifyInstance, deps: PromotionDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, who: Principal) => ({ actor: who.actor, subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });
  const write = async <T>(request: FastifyRequest, who: Principal, status: number, run: (trx: Trx) => Promise<T>) =>
    runIdempotent(deps.db, idem(request, who), async (trx) => ({ status, body: await run(trx) }));

  app.post(`${API_PREFIX}/admin/promotions`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const body = parseBody(PromotionSchema, request.body) as PromotionInput;
    const result = await write(request, who, 201, async (trx) => {
      await requireCountry(trx, who, body.country);
      return promotionView(trx, await createPromotion(trx, who, body, now()));
    });
    return reply.status(result.status).send(result.body);
  });

  app.get(`${API_PREFIX}/admin/promotions`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    return listPromotions(deps.db, who, parseBody(ListQuery, request.query));
  });

  app.get(`${API_PREFIX}/admin/promotions/:promotionId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    const { promotionId } = parseBody(Params, request.params);
    await requirePromotionCountry(deps.db, who, promotionId);
    return readPromotion(deps.db, promotionId);
  });

  app.put(`${API_PREFIX}/admin/promotions/:promotionId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const { promotionId } = parseBody(Params, request.params);
    const body = parseBody(Edit, request.body);
    return (await write(request, who, 200, async (trx) => {
      await requirePromotionCountry(trx, who, promotionId, true);
      await requireCountry(trx, who, body.promotion.country); // never moved to a country that is not his
      return promotionView(trx, await updatePromotion(trx, who, promotionId, body.promotion as PromotionInput, body.expectedVersion, now()));
    })).body;
  });

  for (const command of ["start", "pause", "end"] as const) {
    app.post(`${API_PREFIX}/admin/promotions/:promotionId/${command}`, async (request) => {
      const who = await authenticateAdmin(request, guard);
      const { promotionId } = parseBody(Params, request.params);
      const { expectedVersion } = parseBody(Version, request.body);
      return (await write(request, who, 200, async (trx) => {
        requireMay(who, command);
        await requirePromotionCountry(trx, who, promotionId, true);
        // Owner D1: a promotion starts only where the country's switch is on (pause and end always work).
        if (command === "start") {
          const { country, cardId } = await readPromotion(trx, promotionId);
          // Owner 2026-12-11: every promotion shows a Home card; none, no start.
          if (cardId === null) throw badRequest("Pick a Home card before the start.", "card_required");
          if (!(await promotionsEnabled(trx, country))) throw off();
        }
        return promotionView(trx, await commandPromotion(trx, who, deps.groups ?? sqlGroups(trx), promotionId, command, expectedVersion, now()));
      })).body;
    });
  }

  app.put(`${API_PREFIX}/admin/promotions/:promotionId/budget`, async (request) => {
    const who = await authenticateAdmin(request, guard);
    const { promotionId } = parseBody(Params, request.params);
    const { expectedVersion, budgetMinor } = parseBody(Budget, request.body);
    return (await write(request, who, 200, async (trx) => {
      requireMay(who, "budget");
      await requirePromotionCountry(trx, who, promotionId, true);
      return promotionView(trx, await setBudget(trx, who, promotionId, budgetMinor, expectedVersion, now()));
    })).body;
  });

  // Owner 2026-12-11 (final form): nothing is refused for shared riders; the admin is WARNED. The other promotions that
  // hold riders of this one now ("X riders are already in promotion A. They'll join this one when A ends.").
  app.get(`${API_PREFIX}/admin/promotions/:promotionId/held-riders`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    const { promotionId } = parseBody(Params, request.params);
    await requirePromotionCountry(deps.db, who, promotionId);
    const row = await promotionById(deps.db, promotionId);
    if (row === null) throw new ApiError("not_found", "No such promotion.", { reason: "promotion_not_found" });
    return { promotionId, heldBy: row.status === "ended" ? [] : await overlapsOf(deps.db, row, promotionId) };
  });

  app.get(`${API_PREFIX}/admin/promotions/:promotionId/results`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    const { promotionId } = parseBody(Params, request.params);
    await requirePromotionCountry(deps.db, who, promotionId);
    return results(deps.db, promotionId);
  });

  app.get(`${API_PREFIX}/admin/promotions/cost`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    const q = parseBody(CostQuery, request.query);
    return { rows: await costReport(deps.db, new Date(q.from), new Date(q.to), who) };
  });

  /* The Home card library (cards.ts). */
  app.get(`${API_PREFIX}/admin/promotions/cards`, async (request) => {
    await authenticateAdmin(request, guard, "riders.read");
    const { includeArchived } = parseBody(CardList, request.query);
    return listCards(deps.db, includeArchived === "true", now());
  });

  app.post(`${API_PREFIX}/admin/promotions/cards`, { bodyLimit: CARD.maxBytes + 64 * 1024 }, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    if (!request.isMultipart()) throw new ApiError("invalid_request", "Send multipart/form-data with a file.", { reason: "unsupported_media_type" });
    const fields: Record<string, string> = {};
    let file: { bytes: Buffer; truncated: boolean } | undefined;
    for await (const part of request.parts({ limits: { fileSize: CARD.maxBytes + 1, files: 1, fields: 8 } })) {
      if (part.type === "file") file = { bytes: await part.toBuffer(), truncated: part.file.truncated };
      else if (typeof part.value === "string") fields[part.fieldname] = part.value;
    }
    if (!file) throw new ApiError("invalid_request", "file is required.", { reason: "invalid_body" });
    const upload = { ...file, name: fields["name"], alt: { sv: fields["altSv"], en: fields["altEn"], fr: fields["altFr"] } } as CardUpload;
    const summary = { name: upload.name ?? null, size: file.bytes.length };
    const result = await runIdempotent(deps.db, { ...idem(request, who), body: summary }, async (trx) => ({ status: 201, body: await uploadCard(trx, who, upload, now()) }));
    return reply.status(result.status).send(result.body);
  });

  app.put(`${API_PREFIX}/admin/promotions/cards/:cardId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const { cardId } = parseBody(CardParams, request.params);
    const body = parseBody(CardEdit, request.body) as { name?: string; alt?: Partial<Record<"sv" | "en" | "fr", string>>; archived?: boolean };
    return (await write(request, who, 200, (trx) => updateCard(trx, who, cardId, body, now()))).body;
  });

  // Public on purpose (marketing pictures; the apps' image widgets send no token): an unguessable id + the content hash.
  app.get(`${API_PREFIX}/promotions/cards/:cardId/:file`, async (request, reply) => {
    const { cardId, file } = parseBody(CardFile, request.params);
    const found = await cardFile(deps.db, cardId, file);
    return reply.header("Content-Type", found.mediaType).header("X-Content-Type-Options", "nosniff").header("Cache-Control", "public, max-age=31536000, immutable").send(found.bytes);
  });

  app.get(`${API_PREFIX}/admin/vouchers`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    return listVouchers(deps.db, parseBody(VoucherListQuery, request.query), now(), who);
  });

  app.post(`${API_PREFIX}/admin/vouchers`, async (request, reply) => {
    // Owner 2026-12-29 (fault 3 "Finance admin, max 500 kr"; contract.json#promotions.vouchers.moneyRules): a voucher is
    // wallet money: only a finance admin of that country makes one, at most maxPerRider per rider; a budget above
    // secondAdminAbove waits for a second finance admin (202 PendingApproval). Replaces the 0.18.343 stop.
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const { approvalAware, ...body } = parseBody(VoucherSchema.extend({ approvalAware: z.boolean().optional() }), request.body) as VoucherInput & { approvalAware?: boolean };
    // Owner D3 (vouchers come after launch): no voucher where the country's promotions switch is off.
    const outcome = await runIdempotent<VoucherView | PendingApproval>(deps.db, idem(request, who), async (trx) => {
      if (!(await promotionsEnabled(trx, body.country))) throw off();
      const done = await createOrFileVoucher(trx, who, body, approvalAware === true, now());
      return "made" in done ? { status: 201, body: voucherView(done.made, now()) } : { status: 202, body: done.filed };
    });
    return reply.status(outcome.status).send(outcome.body);
  });

  // contract.json#promotions.vouchers.stop: pause, resume, end (also while promotions are off in the country).
  for (const step of ["pause", "resume", "end"] as const) {
    app.post(`${API_PREFIX}/admin/vouchers/:voucherId/${step}`, async (request) => {
      const who = await authenticateAdmin(request, guard, "finance.edit");
      const { voucherId } = parseBody(VoucherParams, request.params);
      const body = step === "end" ? parseBody(VoucherEndBody, request.body) : parseBody(VoucherStepBody, request.body);
      return (await write(request, who, 200, async (trx) => voucherView(await voucherStep(trx, who, voucherId, step, body, now()), now()))).body;
    });
  }

  app.get(`${API_PREFIX}/rider/promotions/active`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    // The first qualifying look enrols the rider (one small write), so this read runs in a transaction.
    return deps.db.transaction().execute((trx) => activePromotion(trx, who.subjectId, now()));
  });

  app.get(`${API_PREFIX}/promotions/mine`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    return mine(deps.db, who.subjectId, now());
  });

  app.post(`${API_PREFIX}/rider/vouchers/redeem`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { code } = parseBody(RedeemSchema, request.body);
    // L-VOUCHER-WRONG-CODES: a rider who sent too many wrong codes waits; every redeem first reserves a try under a
    // per-rider lock (L-VOUCHER-TRIES-RACE), settled after its transaction (a wrong code rolls that back) (voucherTries.ts).
    const tryId = await reserveVoucherTry(deps.db, who.subjectId, now());
    return (await write(request, who, 200, async (trx) => {
      // Switch off in the voucher's country = no voucher check at all (switch.ts): the code reads as not valid.
      const found = await sql<{ country: string }>`SELECT country FROM vouchers WHERE code = ${code.trim().toUpperCase()}`.execute(trx);
      if (found.rows[0] !== undefined && !(await promotionsEnabled(trx, found.rows[0].country))) throw badRequest("This code is not valid.", "voucher_invalid");
      return redeemVoucher(trx, who.subjectId, code, now());
    }).then(
      async (done) => {
        await settleVoucherTry(deps.db, tryId, null);
        return done;
      },
      async (error: unknown) => {
        await settleVoucherTry(deps.db, tryId, error);
        throw error;
      },
    )).body;
  });
}
