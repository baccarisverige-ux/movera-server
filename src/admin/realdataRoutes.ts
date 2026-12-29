import { giveUpStream, readRetry } from "../realtime/retry.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { adminGetAi, adminPutAi, adminTester } from "../support/ai/settings.js";
import { authenticate, authenticateAdmin, type Principal } from "../auth/guard.js";
import type { Db, Executor } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { askBeforePaidByHand } from "../payments/companyStop.js";
import { cardFlows } from "../payments/rideCard.js";
import { narrowToZones, parseQuery, withoutZoneFilter, ZoneFilterQuery } from "./zoneFilter.js";
import type { NotificationHub } from "../realtime/hub.js";
import { openEventStream, wantsEventStream } from "../realtime/sse.js";
import { SettledCursor } from "../realtime/settled.js";
import { DISPATCH_EVENTS_CHANNEL, dispatchEventOf, dispatchEventsAfter, mayHearDispatch } from "../dispatch/feed.js";
import { adminDeskCommand, closeMoveraTicket, adminReply, adminTicket, adminTickets, openTicket, ownTicket, ownTickets, writeOwnTicket, giveFeedback, answerSolved, type DeskCommand } from "../support/tickets.js";
import { reviewDone, reviewQueue, reviewRulesOf, saveReviewRules } from "./reviewRules.js";
import { incidentSettings, recordReport, saveIncidentSettings } from "../safety/incidentDesk.js";
import { alertBook, alertCommand, alertHistory, saveDoc, setMute, setQuiet, type AlertCommand } from "./alerts.js";
import { adminGetSettings, adminPutSettings, SUPPORT_COUNTRIES, topicsFor } from "../support/desk.js";
import { answersFirst } from "../support/ai/flow.js";
import { AI_NAME } from "../support/ai/words.js";
import { kpis } from "./kpis.js";
import { cursorOf, readCursor, zonesOf } from "./lists.js";
import { firstPageTotal, TotalQuery, totalAfterPage, withTotal } from "./listTotal.js";
import { driverPayouts, driverPayoutWeek, holdDriverPayouts, listPayouts, onePayout, markPayoutPaid } from "./payouts.js";
import { ADJUSTMENT_TYPES, pendingPayoutAdjustments, type AdjustmentType } from "./payoutDetails.js";
import { payoutAdjustmentGated, payoutCreateGated, payoutRunGated } from "./moneyApprovals.js";
import { SecondFactorBody } from "./secondApproval.js";
import { withSecondFactorFailures } from "./secondFactor.js";
import { driverView, loadDriver } from "../drivers/service.js";
import { listRatings, moderateRating } from "./ratings.js";
import { riskSignals } from "./risk.js";
import { maskDriverView } from "./masking.js";
import { driverInScope, driverPaidMovera, listOwingDrivers } from "./driversOwing.js";
import { deletionRequests } from "../accounts/deletion.js";
import { cardRefundStates } from "../payments/cardRefundOutcome.js";
import { registerDeletedAccounts } from "../accounts/deletedAccountsRoutes.js";
import { STAGES } from "../support/inbox.js";

/**
 * contract v0.9.0 §16 (owner real-data decisions, part 3): payouts with lines, refunds, support tickets, ratings and
 * their moderation, risk signals, KPIs and the admin dispatch feed, so the live admin never invents a value.
 */

export type RealDataDeps = { db: Db; jwtSecret: string; hub?: NotificationHub; clock?: () => Date };

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const many = <T extends z.ZodTypeAny>(item: T) => z.union([item, z.array(item)]).optional().transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]));
const Page = { cursor: z.string().max(512).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) };
const When = { from: z.string().datetime().optional(), to: z.string().datetime().optional() };
const Bool = z.enum(["true", "false"]).transform((v) => v === "true");

// BQ-V38 (v0.18.102 payoutMode.approveGuard): the run total the admin saw, one Money per currency.
const RunMoney = z.object({ amountMinor: z.number().int(), currency: z.string().regex(/^[A-Z]{3}$/) });
const PayoutsQuery = { ...Page, ...TotalQuery, ...When, status: many(z.enum(["pending", "pending_approval", "paid", "failed", "held"])), driverId: ID.optional(), ...ZoneFilterQuery };
const DriverPayoutsQuery = z.object({ ...Page, ...When });
// v0.18.225 (contract.json#driverPayoutDetails): the week read and the admin's payout adjustment (amount and reason
// are checked by createPayoutAdjustment, which names the contract's reasons).
const DriverPayoutWeekQuery = z.object({ periodStart: z.string().datetime({ offset: true }), currency: z.enum(["SEK", "EUR", "TND"]).optional() });
const PayoutAdjustmentBody = z.object({ type: z.enum(ADJUSTMENT_TYPES as [AdjustmentType, ...AdjustmentType[]]), amount: z.object({ amountMinor: z.number(), currency: z.string().max(8) }), reason: z.string().max(2000), tripId: ID.optional() });
const CreatePayoutBody = z.object({ driverId: ID, from: z.string().datetime(), to: z.string().datetime(), note: z.string().max(1000).optional() });
// v0.18.226 Part B (contract.json#adminApproval.partB): the new panel says it shows a held request (202) as waiting.
const GATE = { approvalAware: z.boolean().optional(), secondFactor: SecondFactorBody };
// Fable security H1: reason closes a transfer Stripe refused (required then; contract.json#cardPayments.transferRefused).
const PaidBody = z.object({ note: z.string().max(1000).optional(), reason: z.string().trim().min(5).max(500).optional(), confirmBankHold: z.boolean().optional() }).default({});
const OwingQuery = { cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), ...ZoneFilterQuery };
const MoneyBody = z.object({ amountMinor: z.number().int(), currency: z.string().regex(/^[A-Z]{3}$/) });
const PaidMoveraBody = z.object({ expectedOwed: MoneyBody, amount: MoneyBody, reason: z.string().max(2000) });
const RefundsQuery = { ...Page, ...TotalQuery, ...When, status: many(z.enum(["pending_approval", "done", "rejected"])), paymentId: z.string().max(80).optional(), tripId: ID.optional(), ...ZoneFilterQuery };
const TicketStatus = z.enum(["open", "pending", "resolved", "closed"]);
const TicketsQuery = { ...Page, ...TotalQuery, status: many(TicketStatus), priority: z.enum(["low", "normal", "high", "urgent"]).optional(), tripId: ID.optional(), riderId: ID.optional(), driverId: ID.optional(), q: z.string().max(200).optional(), assignedTo: z.union([z.literal("me"), z.literal("none"), ID]).optional(), origin: z.enum(["person", "movera"]).optional(), order: z.enum(["waiting", "newest"]).optional(), personKind: z.enum(["rider", "driver"]).optional(), stage: many(z.enum(STAGES)), counts: z.enum(["true", "false"]).optional().transform((v) => v === "true"), ...ZoneFilterQuery };
const OwnTicketsQuery = z.object({ ...Page, status: TicketStatus.optional() });
const TicketBody = z.object({ tripId: ID.optional(), category: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), subject: z.string().trim().min(1).max(200), text: z.string().trim().min(1).max(5000) });
/** v0.18.30 (contract.json#smallFixes.ticketReasons): a bad category or subject / text gets its own reason. */
function ticketBody(raw: unknown): z.infer<typeof TicketBody> {
  const parsed = TicketBody.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const field = String(issue.path[0] ?? "body");
  const reason = field === "category" ? "invalid_ticket_category" : field === "subject" || field === "text" ? "invalid_ticket_body" : "invalid_body";
  throw badRequest(`${field}: ${issue.message}`, reason);
}
/* v0.18.15 support desk (contract.json#supportDesk) */
const PersonMessageBody = z.object({ text: z.string().trim().min(1).max(5000) });
/** v0.18.231 (contract.json#supportDesk.feedback): stars, a comment, or both. */
const FeedbackBody = z.object({ stars: z.number().int().min(1).max(5).optional(), text: z.string().trim().min(1).max(2000).optional() }).refine((b) => b.stars !== undefined || b.text !== undefined, "stars or text is needed");
const REASON = z.string().min(1).max(500);
/**
 * L-STAFF-EMPTY-ANSWER: a staff answer the person would see as empty is refused. trim() keeps the invisible
 * zero-width characters, so they are taken out before the "is there anything" check (the text is stored as written).
 */
const INVISIBLE = /[\s\u180E\u200B-\u200D\u2060\uFEFF]/gu;
const staffText = (max: number) => z.string().trim().min(1).max(max).refine((text) => text.replace(INVISIBLE, "").length > 0, "text is empty");
const DESK_BODIES = {
  claim: z.object({}).passthrough(),
  leave: z.object({}).passthrough(),
  assign: z.object({ adminId: ID.nullable(), reason: REASON }),
  topic: z.object({ category: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }),
  waiting: z.object({ waiting: z.boolean() }),
  solve: z.object({ note: z.string().max(2000).optional() }),
  // v0.18.317 (contract.json#supportDesk.note)
  note: z.object({ note: staffText(2000) }),
  // v0.18.231 (contract.json#supportDesk.finish)
  finish: z.object({ text: staffText(5000).optional() }).strict(),
  reopen: z.object({ reason: REASON }),
  case: z.object({ reason: REASON }),
} as const;
const SupportCountry = z.enum(SUPPORT_COUNTRIES as [string, ...string[]]);
const TopicSettingBody = z.object({ code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), on: z.boolean(), firstReplyMin: z.number().int().min(1).max(10080), solveHours: z.number().int().min(1).max(720), assignTo: ID.optional() });
const ReadyReplyBody = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), lang: z.enum(["sv", "fr", "en"]), title: z.string().trim().min(1).max(80), text: z.string().trim().min(1).max(2000) });
/** 0.18.323: the numbers themselves are judged in support/ai/settings.ts. */
const SupportAiLimitsBody = z.object({ answersPerTicket: z.number(), answersPerPersonDay: z.number(), usdPerDay: z.number(), usdPerMonth: z.number(), maxMessageChars: z.number(), answerSeconds: z.number(), pauseAfterErrors: z.number(), pauseMinutes: z.number() }).strict();
const SupportAiBody = z.object({ expectedRev: z.number().int().min(0), countries: z.record(z.string(), z.boolean()), model: z.string().max(80).nullable(), limits: SupportAiLimitsBody.nullable() }).strict();
const SupportAiTesterBody = z.object({ person: z.enum(["rider", "driver"]), personId: z.string().min(1).max(64) }).strict();
const SupportSettingsBody = z.object({ country: SupportCountry, expectedRev: z.number().int().min(1), topics: z.array(TopicSettingBody).min(1).max(20), replies: z.array(ReadyReplyBody).max(100).optional(), deletionFollowUpDays: z.number().optional(), autoFreeMinutes: z.number().optional(), autoMessages: z.unknown().optional() }).passthrough();
/* v0.18.15 alerts full flow (contract.json#alertDesk) */
const ALERT_ID = z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/);
const KIND = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const ISO = z.string().datetime({ offset: true });
const AlertBase = { kind: KIND, level: z.enum(["critical", "important", "info"]), title: z.string().min(1).max(300), zoneId: ID.optional(), since: ISO };
const ALERT_BODIES = {
  take: z.object(AlertBase),
  done: z.object({ ...AlertBase, note: z.string().max(500).optional() }),
  snooze: z.object({ ...AlertBase, minutes: z.number().int().min(1).max(1440) }),
  pass: z.object({ ...AlertBase, to: ID }),
} as const;
const HM = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
const ReplyBody = z.object({ text: staffText(5000), status: z.enum(["pending", "resolved", "closed"]).optional() });
const RatingsQuery = { ...Page, ...When, rater: z.enum(["rider", "driver"]).optional(), hidden: Bool.optional(), maxStars: z.coerce.number().int().min(1).max(5).optional(), driverId: ID.optional(), riderId: ID.optional(), ...ZoneFilterQuery };
const ModerationBody = z.object({ reason: z.string().min(1).max(500) });
const RiskQuery = { ...Page, who: z.enum(["driver", "rider"]).optional(), ...ZoneFilterQuery };
const KpiQuery = { fromDate: z.string().optional(), toDate: z.string().optional(), ...ZoneFilterQuery };
const StreamQuery = z.object({ after: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(200).default(100), zoneId: ID.optional() });

const keyOf = (request: FastifyRequest) => {
  const value = request.headers["idempotency-key"];
  return Array.isArray(value) ? value[0] : value;
};
const clean = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** GET /admin/refunds (RefundPage): the refunds of the admin's zones, newest first. */
export async function listRefunds(ex: Executor, who: Principal, input: { cursor?: string; limit: number; status?: string[]; paymentId?: string; tripId?: string; from?: string; to?: string; total?: boolean }) {
  let q = ex.selectFrom("refunds").innerJoin("trips", "trips.trip_id", "refunds.trip_id").selectAll("refunds");
  const zones = zonesOf(who);
  if (zones) q = q.where("trips.zone_id", "in", zones.length ? zones : ["-"]);
  if (input.status?.length) q = q.where("refunds.status", "in", input.status as ("pending_approval" | "done" | "rejected")[]);
  // A trip's one payment is pay_<tripId> (GET /admin/payments).
  const tripOfPayment = input.paymentId?.startsWith("pay_") ? input.paymentId.slice(4) : input.paymentId ? "-" : undefined;
  if (tripOfPayment) q = q.where("refunds.trip_id", "=", tripOfPayment);
  if (input.tripId) q = q.where("refunds.trip_id", "=", input.tripId);
  if (input.from) q = q.where("refunds.created_at", ">=", new Date(input.from));
  if (input.to) q = q.where("refunds.created_at", "<", new Date(input.to));
  // L78-S (v0.18.78 adminListFilters.total).
  const filtered = q;
  if (input.cursor) {
    const c = readCursor(input.cursor);
    q = q.where(sql<boolean>`(refunds.created_at, refunds.refund_id) < (${c.at}, ${c.id})`);
  }
  const reading = q.orderBy("refunds.created_at", "desc").orderBy("refunds.refund_id", "desc").limit(input.limit + 1).execute();
  // The page asked first; the count follows it (L78-S, listTotal.ts).
  const counting = firstPageTotal(ex, filtered, input);
  const rows = await reading;
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const card = await cardRefundStates(ex, page);
  return withTotal({
    items: page.map((r) => ({
      ...(card.has(r.refund_id) ? { cardRefund: card.get(r.refund_id)! } : {}),
      refundId: r.refund_id,
      paymentId: `pay_${r.trip_id}`,
      tripId: r.trip_id,
      amount: { amountMinor: Number(r.amount_minor), currency: r.currency },
      reason: r.reason,
      status: r.status,
      ...(r.approval_id ? { approvalId: r.approval_id } : {}),
      createdAt: r.created_at.toISOString(),
      // Fable security C1 (contract.json#cardPayments.refundDestinationCard): where the money goes (card = back to the
      // card; null = the rider has not chosen yet), so a refund split into a card row and a choosable rest reads clearly.
      destination: r.destination,
    })),
    nextCursor: rows.length > input.limit && last ? cursorOf(last.created_at, last.refund_id) : null,
  }, await totalAfterPage(counting));
}

export async function realDataRoutes(app: FastifyInstance, deps: RealDataDeps): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const idem = (request: FastifyRequest, who: Principal) => ({ actor: who.actor as "rider" | "driver" | "admin", subjectId: who.subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });
  const param = (request: FastifyRequest, name: string) => parseBody(z.object({ [name]: ID }), request.params)[name] as string;

  /* ---- payouts */
  app.get(`${API_PREFIX}/admin/payouts`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    const query = parseQuery(PayoutsQuery, request.query);
    return listPayouts(deps.db, await narrowToZones(deps.db, who, query), clean(withoutZoneFilter(query)));
  });
  app.get(`${API_PREFIX}/admin/payouts/:payoutId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    return onePayout(deps.db, who, param(request, "payoutId"));
  });
  app.post(`${API_PREFIX}/admin/payouts`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const { approvalAware, secondFactor, ...body } = parseBody(CreatePayoutBody.extend(GATE), request.body);
    const result = await withSecondFactorFailures(deps.db, who.subjectId, request.ip, now(), () => runIdempotent(deps.db, idem(request, who), async (trx) => payoutCreateGated(trx, who, { ...clean(body), aware: approvalAware, secondFactor }, now())));
    return reply.status(result.status).send(result.body);
  });
  // v0.18.39 A2 (owner Q4): approve a manual country's payout run.
  app.post(`${API_PREFIX}/admin/payouts/runs/approve`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const body = parseBody(z.object({ country: z.string().regex(/^[A-Z]{2}$/), periodEnd: z.string().datetime(), reason: z.string().max(300).optional().default(""), expectedCount: z.number().int().min(1).optional(), expectedTotal: z.array(RunMoney).min(1).max(10).optional(), ...GATE }), request.body);
    const { approvalAware, secondFactor, ...run } = body;
    const result = await withSecondFactorFailures(deps.db, who.subjectId, request.ip, now(), () => runIdempotent(deps.db, idem(request, who), async (trx) => payoutRunGated(trx, who, { ...run, aware: approvalAware, secondFactor }, now())));
    return reply.status(result.status).send(result.body);
  });
  app.post(`${API_PREFIX}/admin/payouts/:payoutId/paid`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const payoutId = param(request, "payoutId");
    const body = parseBody(PaidBody, request.body ?? {});
    await askBeforePaidByHand(deps.db, cardFlows(), payoutId, now());
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await markPayoutPaid(trx, who, payoutId, clean(body), now()) }));
    return result.body;
  });
  // S5 J8 (contract v0.18.84 debtModel.driverOwes.adminList, owner Q-S5-1a "Both"): drivers who owe Movera.
  app.get(`${API_PREFIX}/admin/drivers-owing`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    const query = parseQuery(OwingQuery, request.query);
    return listOwingDrivers(deps.db, await narrowToZones(deps.db, who, query), clean(withoutZoneFilter(query)));
  });
  // S5 J8 (debtModel.driverOwes.paidMovera): "Driver paid Movera" — a correction entry with a reason, audited.
  app.post(`${API_PREFIX}/admin/drivers/:driverId/paid-movera`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const driverId = param(request, "driverId");
    // Scope first (a driver outside the admin's zones is 403/404 before the body is read, like every admin route).
    await driverInScope(deps.db, who, driverId);
    const body = parseBody(PaidMoveraBody, request.body);
    return (await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await driverPaidMovera(trx, who, driverId, body, now()) }))).body;
  });
  // v0.18.39 A2 (owner Q4): pause / release one driver's payouts from his profile.
  app.post(`${API_PREFIX}/admin/drivers/:driverId/payout-hold`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const driverId = param(request, "driverId");
    const body = parseBody(z.object({ held: z.boolean(), reason: z.string().trim().min(1).max(300) }), request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => {
      await holdDriverPayouts(trx, who, driverId, body, now());
      return { status: 200, body: maskDriverView(await driverView(trx, await loadDriver(trx, driverId), "admin", now()), who) };
    });
    return result.body;
  });
  // v0.18.225 (driverPayoutDetails.adminAdjust): "Add or take money" on the driver's next payout, audited, idempotent.
  app.post(`${API_PREFIX}/admin/drivers/:driverId/payout-adjustments`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const driverId = param(request, "driverId");
    await driverInScope(deps.db, who, driverId);
    const { approvalAware, secondFactor, ...body } = parseBody(PayoutAdjustmentBody.extend(GATE), request.body);
    const result = await withSecondFactorFailures(deps.db, who.subjectId, request.ip, now(), () => runIdempotent(deps.db, idem(request, who), async (trx) => payoutAdjustmentGated(trx, who, driverId, { ...clean(body), aware: approvalAware, secondFactor } as never, now())));
    return reply.status(result.status).send(result.body);
  });
  // Fable re-review (driverPayoutDetails.adminAdjustPending): the adjustments not yet in a payout.
  app.get(`${API_PREFIX}/admin/drivers/:driverId/payout-adjustments`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    return pendingPayoutAdjustments(deps.db, who, param(request, "driverId"));
  });
  // v0.18.225 (driverPayoutDetails.weekRead): one week of his payouts with its lines.
  app.get(`${API_PREFIX}/driver/payouts/week`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    return driverPayoutWeek(deps.db, who.subjectId, clean(parseBody(DriverPayoutWeekQuery, request.query)), now());
  });
  app.get(`${API_PREFIX}/driver/payouts`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    return driverPayouts(deps.db, who.subjectId, clean(parseBody(DriverPayoutsQuery, request.query)), now());
  });

  /* ---- refunds */
  app.get(`${API_PREFIX}/admin/refunds`, async (request) => {
    const who = await authenticateAdmin(request, guard, "finance.read");
    const query = parseQuery(RefundsQuery, request.query);
    return listRefunds(deps.db, await narrowToZones(deps.db, who, query), clean(withoutZoneFilter(query)));
  });

  /* ---- support tickets */
  app.post(`${API_PREFIX}/support/tickets`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const body = ticketBody(request.body);
    const actor = who.actor as "rider" | "driver";
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 201, body: await openTicket(trx, { actor, subjectId: who.subjectId }, clean(body), now()) }));
    return reply.status(result.status).send(result.body);
  });
  app.get(`${API_PREFIX}/support/tickets`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    return ownTickets(deps.db, { actor: who.actor as "rider" | "driver", subjectId: who.subjectId }, clean(parseBody(OwnTicketsQuery, request.query)));
  });
  app.get(`${API_PREFIX}/support/tickets/:ticketId`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    return ownTicket(deps.db, { actor: who.actor as "rider" | "driver", subjectId: who.subjectId }, param(request, "ticketId"), now(), who.preview === true);
  });
  app.get(`${API_PREFIX}/admin/tickets`, async (request) => {
    const who = await authenticateAdmin(request, guard, "support.reply");
    const query = parseQuery(TicketsQuery, request.query);
    return adminTickets(deps.db, await narrowToZones(deps.db, who, query), clean(withoutZoneFilter(query)), now());
  });
  app.get(`${API_PREFIX}/admin/tickets/:ticketId`, async (request) => {
    const who = await authenticateAdmin(request, guard, "support.reply");
    return adminTicket(deps.db, who, param(request, "ticketId"), now());
  });
  app.post(`${API_PREFIX}/admin/tickets/:ticketId/reply`, async (request) => {
    const who = await authenticateAdmin(request, guard, "support.reply");
    const ticketId = param(request, "ticketId");
    const body = parseBody(ReplyBody, request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await adminReply(trx, who, ticketId, clean(body), now()) }));
    return result.body;
  });

  // v0.18.202 (moveraSend.close): a Movera ticket closes without a message.
  app.post(`${API_PREFIX}/admin/tickets/:ticketId/close`, async (request) => {
    const who = await authenticateAdmin(request, guard, "support.reply");
    const ticketId = param(request, "ticketId");
    parseBody(z.object({}).strict(), request.body ?? {});
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await closeMoveraTicket(trx, who, ticketId, now()) }));
    return result.body;
  });
  /* ---- support desk (v0.18.15, contract.json#supportDesk) */
  app.post(`${API_PREFIX}/support/tickets/:ticketId/messages`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const ticketId = param(request, "ticketId");
    const body = parseBody(PersonMessageBody, request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 201, body: await writeOwnTicket(trx, { actor: who.actor as "rider" | "driver", subjectId: who.subjectId }, ticketId, body.text, now()) }));
    return reply.status(result.status).send(result.body);
  });
  app.post(`${API_PREFIX}/support/tickets/:ticketId/feedback`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const ticketId = param(request, "ticketId");
    const body = parseBody(FeedbackBody, request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 201, body: await giveFeedback(trx, { actor: who.actor as "rider" | "driver", subjectId: who.subjectId }, ticketId, body, now()) }));
    return reply.status(result.status).send(result.body);
  });
  // 0.18.323 (contract.json#supportDesk.aiFirst): Yes or No to the server's open question under the AI's answer.
  app.post(`${API_PREFIX}/support/tickets/:ticketId/solved`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const ticketId = param(request, "ticketId");
    const body = parseBody(z.union([z.object({ solved: z.boolean() }).strict(), z.object({ person: z.boolean() }).strict()]), request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await answerSolved(trx, { actor: who.actor as "rider" | "driver", subjectId: who.subjectId }, ticketId, body, now()) }));
    return result.body;
  });
  app.get(`${API_PREFIX}/support/topics`, async (request) => {
    const who = await authenticate(request, guard, ["rider", "driver"]);
    const person = { actor: who.actor as "rider" | "driver", subjectId: who.subjectId };
    const topics = await topicsFor(deps.db, person);
    // 0.18.323: absent for no, so without the AI the answer is as before.
    return (await answersFirst(deps.db, person, topics.country, now())) ? { ...topics, supportAi: { answersFirst: true, name: AI_NAME } } : topics;
  });
  for (const verb of Object.keys(DESK_BODIES) as (keyof typeof DESK_BODIES)[]) {
    app.post(`${API_PREFIX}/admin/tickets/:ticketId/${verb}`, async (request) => {
      const who = await authenticateAdmin(request, guard, "support.reply");
      const ticketId = param(request, "ticketId");
      const body = parseBody(DESK_BODIES[verb], request.body ?? {}) as Record<string, unknown>;
      const command = { ...clean(body), verb } as DeskCommand;
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await adminDeskCommand(trx, who, ticketId, command, now()) }));
      return result.body;
    });
  }
  app.get(`${API_PREFIX}/admin/support/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "support.reply");
    const { country } = parseBody(z.object({ country: SupportCountry }), request.query);
    return adminGetSettings(deps.db, who, country);
  });
  app.put(`${API_PREFIX}/admin/support/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.edit");
    const body = parseBody(SupportSettingsBody, request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await adminPutSettings(trx, who, body, now()) }));
    return result.body;
  });

  // 0.18.323 (contract.json#supportDesk.aiFirst.settings): the AI's switch, limits and test list, a Super admin's only.
  app.get(`${API_PREFIX}/admin/support/ai`, async (request) => adminGetAi(deps.db, await authenticateAdmin(request, guard, "settings.edit")));
  app.put(`${API_PREFIX}/admin/support/ai`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.edit");
    const body = parseBody(SupportAiBody, request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await adminPutAi(trx, who, body, now()) }));
    return result.body;
  });
  for (const [path, on] of [["", true], ["/remove", false]] as const) {
    app.post(`${API_PREFIX}/admin/support/ai/testers${path}`, async (request) => {
      const who = await authenticateAdmin(request, guard, "settings.edit");
      const body = parseBody(SupportAiTesterBody, request.body);
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await adminTester(trx, who, body, on, now()) }));
      return result.body;
    });
  }

  /* ---- alerts full flow (v0.18.15, contract.json#alertDesk) */
  const CountryQuery = z.object({ country: SupportCountry });
  app.get(`${API_PREFIX}/admin/alerts/book`, async (request) => {
    const who = await authenticateAdmin(request, guard, "overview.read");
    const { country } = parseBody(CountryQuery, request.query);
    return alertBook(deps.db, who, country, now());
  });
  app.get(`${API_PREFIX}/admin/alerts/history`, async (request) => {
    const who = await authenticateAdmin(request, guard, "overview.read");
    const q = parseBody(z.object({ country: SupportCountry, from: ISO.optional(), to: ISO.optional() }), request.query);
    return alertHistory(deps.db, who, q);
  });
  for (const verb of Object.keys(ALERT_BODIES) as (keyof typeof ALERT_BODIES)[]) {
    app.post(`${API_PREFIX}/admin/alerts/:alertId/${verb}`, async (request) => {
      // The act permission depends on the alert's kind (contract.json#alertDesk.permissions), checked in alertCommand.
      const who = await authenticateAdmin(request, guard, "overview.read");
      const alertId = parseBody(z.object({ alertId: ALERT_ID }), request.params).alertId;
      const body = parseBody(ALERT_BODIES[verb], request.body) as Record<string, unknown> & { kind: string; level: "critical" | "important" | "info"; title: string; since: string; zoneId?: string };
      const command = { verb, ...(verb === "done" ? { note: body["note"] } : {}), ...(verb === "snooze" ? { minutes: body["minutes"] } : {}), ...(verb === "pass" ? { to: body["to"] } : {}) } as AlertCommand;
      const input = { kind: body.kind, level: body.level, title: body.title, since: body.since, ...(body.zoneId ? { zoneId: body.zoneId } : {}) };
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await alertCommand(trx, who, alertId, input, command, now()) }));
      return result.body;
    });
  }
  app.put(`${API_PREFIX}/admin/alerts/mutes/:kind`, async (request) => {
    const who = await authenticateAdmin(request, guard, "alerts.manage");
    const { kind } = parseBody(z.object({ kind: KIND }), request.params);
    const { country } = parseBody(CountryQuery, request.query);
    const { minutes } = parseBody(z.object({ minutes: z.number().int().min(1).max(1440) }), request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await setMute(trx, who, country, kind, minutes, now()) }));
    return result.body;
  });
  app.delete(`${API_PREFIX}/admin/alerts/mutes/:kind`, async (request) => {
    const who = await authenticateAdmin(request, guard, "alerts.manage");
    const { kind } = parseBody(z.object({ kind: KIND }), request.params);
    const { country } = parseBody(CountryQuery, request.query);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await setMute(trx, who, country, kind, null, now()) }));
    return result.body;
  });
  app.put(`${API_PREFIX}/admin/alerts/quiet`, async (request) => {
    const who = await authenticateAdmin(request, guard, "overview.read");
    const { country } = parseBody(CountryQuery, request.query);
    const body = parseBody(z.object({ on: z.boolean(), from: HM, to: HM }), request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await setQuiet(trx, who, country, body, now()) }));
    return result.body;
  });
  for (const which of ["settings", "rules"] as const) {
    app.put(`${API_PREFIX}/admin/alerts/${which}`, async (request) => {
      const who = await authenticateAdmin(request, guard, "alerts.manage");
      const body = parseBody(which === "settings" ? z.object({ country: SupportCountry, expectedRev: z.number().int().min(1), settings: z.record(z.string(), z.unknown()) }) : z.object({ country: SupportCountry, expectedRev: z.number().int().min(1), rules: z.array(z.record(z.string(), z.unknown())).max(200) }), request.body) as { country: string; expectedRev: number; settings?: unknown; rules?: unknown };
      const doc = which === "settings" ? body.settings : body.rules;
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await saveDoc(trx, who, body.country, which, body.expectedRev, doc, now()) }));
      return result.body;
    });
  }

  /* ---- incidents settings and report (v0.18.15, contract.json#incidentDesk) */
  app.get(`${API_PREFIX}/admin/incidents/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "incidents.read");
    const { country } = parseBody(z.object({ country: SupportCountry }), request.query);
    return incidentSettings(deps.db, who, country);
  });
  app.put(`${API_PREFIX}/admin/incidents/settings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "safety.edit");
    const body = parseBody(z.object({ country: SupportCountry, expectedRev: z.number().int().min(1), settings: z.record(z.string(), z.unknown()) }), request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await saveIncidentSettings(trx, who, body, now()) }));
    return result.body;
  });
  app.post(`${API_PREFIX}/admin/incidents/:incidentId/report`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "incidents.read");
    const incidentId = param(request, "incidentId");
    await runIdempotent(deps.db, idem(request, who), async (trx) => { await recordReport(trx, who, incidentId, now()); return { status: 204, body: null }; });
    return reply.status(204).send();
  });

  /* ---- review rules (v0.18.15, contract.json#reviewRules) */
  const LineBody = z.object({ on: z.boolean(), below: z.number().min(1).max(5) });
  const ReviewRulesBody = z.object({ country: SupportCountry, warn: LineBody, review: LineBody, minReviews: z.number().int().min(1).max(1000), badWords: z.object({ on: z.boolean(), words: z.array(z.string().trim().min(1).max(40)).max(200) }), warningText: z.object({ sv: z.string().trim().min(1).max(500), fr: z.string().trim().min(1).max(500), en: z.string().trim().min(1).max(500) }).optional() }).passthrough();
  app.get(`${API_PREFIX}/admin/reviews/rules`, async (request) => {
    await authenticateAdmin(request, guard, "settings.read");
    const { country } = parseBody(z.object({ country: SupportCountry }), request.query);
    return reviewRulesOf(deps.db, country);
  });
  app.put(`${API_PREFIX}/admin/reviews/rules`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.edit");
    const body = parseBody(ReviewRulesBody, request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await saveReviewRules(trx, who, { country: body.country, warn: body.warn, review: body.review, minReviews: body.minReviews, badWords: body.badWords, ...(body.warningText ? { warningText: body.warningText } : {}) }, now()) }));
    return result.body;
  });
  // v0.18.134 (contract.json#accountDeletion.admin): the deletion requests and their status (read only, no phone).
  app.get(`${API_PREFIX}/admin/deletion-requests`, async (request) => {
    await authenticateAdmin(request, guard, "riders.read");
    return deletionRequests(deps.db, now());
  });
  registerDeletedAccounts(app, deps.db, guard, now);
  app.get(`${API_PREFIX}/admin/reviews/queue`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.read");
    return reviewQueue(deps.db, who);
  });
  app.post(`${API_PREFIX}/admin/reviews/queue/:who/:personId/done`, async (request) => {
    const who = await authenticateAdmin(request, guard, "riders.block");
    const person = parseBody(z.object({ who: z.enum(["driver", "rider"]), personId: ID }), request.params);
    const { note } = parseBody(z.object({ note: z.string().min(1).max(500) }), request.body);
    const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await reviewDone(trx, who, person, note, now()) }));
    return result.body;
  });

  /* ---- ratings */
  app.get(`${API_PREFIX}/admin/ratings`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.read");
    const query = parseQuery(RatingsQuery, request.query);
    return listRatings(deps.db, await narrowToZones(deps.db, who, query), clean({ cursor: query.cursor, limit: query.limit, from: query.rater, hidden: query.hidden, maxStars: query.maxStars, driverId: query.driverId, riderId: query.riderId, since: query.from, until: query.to }));
  });
  for (const verb of ["hide", "restore"] as const) {
    app.post(`${API_PREFIX}/admin/ratings/:tripId/:from/${verb}`, async (request) => {
      const who = await authenticateAdmin(request, guard, "settings.publish");
      const { tripId, from } = parseBody(z.object({ tripId: ID, from: z.enum(["rider", "driver"]) }), request.params);
      const body = parseBody(ModerationBody, request.body);
      const result = await runIdempotent(deps.db, idem(request, who), async (trx) => ({ status: 200, body: await moderateRating(trx, who, tripId, from, verb === "hide", body.reason, now()) }));
      return result.body;
    });
  }

  /* ---- risk and KPIs */
  app.get(`${API_PREFIX}/admin/risk/signals`, async (request) => {
    const who = await authenticateAdmin(request, guard, "safety.edit");
    const query = parseQuery(RiskQuery, request.query);
    return riskSignals(deps.db, await narrowToZones(deps.db, who, query), clean(withoutZoneFilter(query)), now());
  });
  app.get(`${API_PREFIX}/admin/kpis`, async (request) => {
    const who = await authenticateAdmin(request, guard, "overview.read");
    const query = parseQuery(KpiQuery, request.query);
    return kpis(deps.db, await narrowToZones(deps.db, who, query), clean(withoutZoneFilter(query)), now());
  });

  /* ---- the admin dispatch feed */
  app.get(`${API_PREFIX}/admin/dispatch/stream`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "trips.read");
    const query = parseBody(StreamQuery, request.query);
    const lastEventId = request.headers["last-event-id"];
    const after = query.after ?? (typeof lastEventId === "string" && /^\d+$/.test(lastEventId) ? Number(lastEventId) : 0);
    if (!wantsEventStream(request)) {
      const rows = await dispatchEventsAfter(deps.db, after, query.limit + 1, query.zoneId);
      const page = rows.slice(0, query.limit);
      const serverTime = now();
      const items = [];
      for (const row of page) if (mayHearDispatch(who, row)) items.push(await dispatchEventOf(deps.db, row, serverTime));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.length > query.limit && last ? String(last.sequence) : null };
    }
    if (deps.hub === undefined) throw new ApiError("unavailable", "Live updates are not available; poll the dispatch feed instead.", { reason: "realtime_unavailable", retryAfterSeconds: 10 });
    const stream = openEventStream(request, reply);
    // S04 A1: a settled cursor, so an event committed after a higher one is still sent (once).
    const cursor = new SettledCursor(after, "dispatch_events_sequence_seq");
    let running = false;
    let again = false;
    const retry = readRetry(() => void pump(), () => stream.closed(), () => giveUpStream(stream));
    stream.onClose(retry.stop);
    const pump = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          const { rows, full } = await cursor.next(deps.db, 200, (from, limit) => dispatchEventsAfter(deps.db, from, limit, query.zoneId));
          const serverTime = now();
          for (const row of rows) {
            if (stream.closed()) return;
            if (mayHearDispatch(who, row)) stream.send(Number(row.sequence), await dispatchEventOf(deps.db, row, serverTime));
          }
          if (full) again = true;
        } while (again && !stream.closed());
        retry.ok();
      } catch (error) {
        request.log.warn({ err: error }, "dispatch stream read failed");
        retry.failed();
      } finally {
        running = false;
      }
    };
    stream.onClose(deps.hub.subscribe(DISPATCH_EVENTS_CHANNEL, () => void pump()));
    await pump();
    return reply;
  });
}
