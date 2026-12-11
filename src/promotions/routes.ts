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
import { updatePromotion } from "./edit.js";
import { sqlGroups } from "./groupsAdapter.js";
import { promotionsEnabled } from "./switch.js";
import { listPromotions, promotionView, readPromotion } from "./view.js";
import type { GroupMembership } from "./ports.js";
import { costReport, mine, results } from "./report.js";
import { createVoucher, redeemVoucher, type VoucherInput } from "./vouchers.js";
import { listVouchers } from "./voucherList.js";

/**
 * v0.18.213 draft (contract.json#promotions.endpoints, openapi part 2270). Mounted in app.ts (b2, the wiring); every
 * route is harmless while CountryRules.promotions.enabled is off (default): a promotion can be prepared, never started,
 * and no rider gets anything. Admin: riders.read to list / read / see results; riders.promotions for drafts and vouchers;
 * the senior and look permissions are checked per action (roles.ts). Answers are the Promotion view (view.ts).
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
const Version = z.object({ expectedVersion: z.number().int().min(1) }).strict();
const Budget = z.object({ expectedVersion: z.number().int().min(1), budgetMinor: Minor }).strict();
const CostQuery = z.object({ from: z.string().datetime(), to: z.string().datetime() }).strict();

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
    const result = await write(request, who, 201, async (trx) => promotionView(trx, await createPromotion(trx, who, body, now())));
    return reply.status(result.status).send(result.body);
  });

  app.get(`${API_PREFIX}/admin/promotions`, async (request) => {
    await authenticateAdmin(request, guard, "riders.read");
    return listPromotions(deps.db, parseBody(ListQuery, request.query));
  });

  app.get(`${API_PREFIX}/admin/promotions/:promotionId`, async (request) => {
    await authenticateAdmin(request, guard, "riders.read");
    const { promotionId } = parseBody(Params, request.params);
    return readPromotion(deps.db, promotionId);
  });

  app.put(`${API_PREFIX}/admin/promotions/:promotionId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const { promotionId } = parseBody(Params, request.params);
    const body = parseBody(Edit, request.body);
    return (await write(request, who, 200, async (trx) => promotionView(trx, await updatePromotion(trx, who, promotionId, body.promotion as PromotionInput, body.expectedVersion, now())))).body;
  });

  for (const command of ["start", "pause", "end"] as const) {
    app.post(`${API_PREFIX}/admin/promotions/:promotionId/${command}`, async (request) => {
      const who = await authenticateAdmin(request, guard);
      const { promotionId } = parseBody(Params, request.params);
      const { expectedVersion } = parseBody(Version, request.body);
      return (await write(request, who, 200, async (trx) => {
        // Owner D1: a promotion starts only where the country's switch is on (pause and end always work).
        if (command === "start") {
          const country = (await readPromotion(trx, promotionId)).country;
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
    return (await write(request, who, 200, async (trx) => promotionView(trx, await setBudget(trx, who, promotionId, budgetMinor, expectedVersion, now())))).body;
  });

  app.get(`${API_PREFIX}/admin/promotions/:promotionId/results`, async (request) => {
    await authenticateAdmin(request, guard, "riders.read");
    const { promotionId } = parseBody(Params, request.params);
    return results(deps.db, promotionId);
  });

  app.get(`${API_PREFIX}/admin/promotions/cost`, async (request) => {
    await authenticateAdmin(request, guard, "finance.read");
    const q = parseBody(CostQuery, request.query);
    return { rows: await costReport(deps.db, new Date(q.from), new Date(q.to)) };
  });

  app.get(`${API_PREFIX}/admin/vouchers`, async (request) => {
    await authenticateAdmin(request, guard, "riders.read");
    return listVouchers(deps.db, parseBody(VoucherListQuery, request.query), now());
  });

  app.post(`${API_PREFIX}/admin/vouchers`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "riders.promotions");
    const body = parseBody(VoucherSchema, request.body) as VoucherInput;
    // Owner D3 (vouchers come after launch): no voucher where the country's promotions switch is off.
    const result = await write(request, who, 201, async (trx) => {
      if (!(await promotionsEnabled(trx, body.country))) throw off();
      return createVoucher(trx, who, body, now());
    });
    return reply.status(result.status).send(result.body);
  });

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
    return (await write(request, who, 200, async (trx) => {
      // Switch off in the voucher's country = no voucher check at all (switch.ts): the code reads as not valid.
      const found = await sql<{ country: string }>`SELECT country FROM vouchers WHERE code = ${code.trim().toUpperCase()}`.execute(trx);
      if (found.rows[0] !== undefined && !(await promotionsEnabled(trx, found.rows[0].country))) throw badRequest("This code is not valid.", "voucher_invalid");
      return redeemVoucher(trx, who.subjectId, code, now());
    })).body;
  });
}
