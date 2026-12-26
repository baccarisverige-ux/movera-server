import { WriteLimiter } from "../http/rateLimit.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { driverPayoutAccount, onboardingLink } from "./connect.js";
import { cardFlows, cardServer, customerOf, riderCardDebts } from "./rideCard.js";
import { contract } from "../contract/contract.js";
import { noticeLanguage, type Lang } from "../notifications/noticeLanguage.js";
import "./cardSchema.js";
import { consentShown, keepConsentShown } from "./consentShown.js";
import { StripeRefused } from "./stripe.js";
import { cardAttempt, cardLimitRoutes, knownPaymentMethod, markRefusal } from "./cardLimits.js";
import { bankChangeRoutes } from "./bankChange.js";
import { ownCardDebt, payCardDebtNow, riderCardDebtsFor } from "./cardDebtPay.js";
import { readIdempotencyKey } from "../http/idempotency.js";

/** Fable security M13: reads of the rider cards / intents (each may call Stripe) per rider per minute. */
export const CARD_READS_PER_MINUTE = 30;

/**
 * v0.18.223 (contract.json#cardPayments.riderApp / driverApp). Rider: saved cards through a Stripe customer and a
 * SetupIntent (the app opens Stripe's own PaymentSheet; the server stores only the PaymentMethod id, brand and last 4),
 * and the open card debts for the notice. Driver: GET /driver/payout-account and POST /driver/payout-account/onboarding-link
 * (contract). Without Stripe card flows: 503 payments_unavailable (driver onboarding: payout_onboarding_unavailable).
 */
/** Fable security 4: card setups and saves per rider and per address per hour, and saved cards per rider. */
export const CARD_LIMITS = { perRiderHour: 5, perAddressHour: 20, savedCards: 10 } as const;
/**
 * Fable security 9: the standing agreement the rider accepts when saving a card (sent to the app with the setup, stored
 * with the card): Movera may charge this card later without her in the app, for the final price and any amount owed.
 */
const CP = (contract as unknown as { cardPayments: { consentText: string; consentTexts: Record<Lang, string> } }).cardPayments;
export const OFF_SESSION_CONSENT = CP.consentText;
/** Fable 2 M7 (contract.json#cardPayments.consentTexts): the agreement in the rider's language (sv / fr / en). */
export const consentTextOf = (lang: Lang): string => CP.consentTexts[lang] ?? CP.consentText;

export async function cardRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }) {
  // v0.18.226: the admin's card attempt limits and the rider's card block (contract cardTestingLimits).
  await cardLimitRoutes(app, deps);
  // v0.18.226: the bank change pause setting and Release early (contract payoutHold.bankChange).
  await bankChangeRoutes(app, deps);
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const needCard = () => {
    const card = cardFlows();
    const server = cardServer();
    if (!card || !server) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
    return { card, server };
  };
  // Per server copy, in memory (the write limit of http/rateLimit.ts stands on top of it).
  const tries = new Map<string, number[]>();
  const limit = (key: string, max: number) => {
    const at = now().getTime();
    const recent = (tries.get(key) ?? []).filter((t) => at - t < 3_600_000);
    if (recent.length >= max) throw new ApiError("rate_limited", "Too many card attempts. Try again later.", { reason: "card_setup_rate_limited", retryAfterSeconds: 3600 });
    recent.push(at);
    tries.set(key, recent);
    if (tries.size > 50_000) tries.clear();
  };
  const guardCardWrite = async (riderId: string, ip: string) => {
    limit(`rider:${riderId}`, CARD_LIMITS.perRiderHour);
    limit(`ip:${ip}`, CARD_LIMITS.perAddressHour);
    const saved = await deps.db.selectFrom("rider_cards").select((eb) => eb.fn.countAll<string>().as("n")).where("rider_id", "=", riderId).where("removed_at", "is", null).executeTakeFirstOrThrow();
    if (Number(saved.n) >= CARD_LIMITS.savedCards) throw new ApiError("conflict", `At most ${CARD_LIMITS.savedCards} saved cards.`, { reason: "card_limit_reached" });
  };
  // Fable 2 M5: SavedCard as the contract has it (expMonth / expYear included; a row saved before 0175 is filled from
  // Stripe the first time it is listed).
  type CardRow = { payment_method_id: string; brand: string; last4: string; created_at: Date; exp_month: number | null; exp_year: number | null };
  const cardView = (r: CardRow) => ({ paymentMethodId: r.payment_method_id, brand: r.brand, last4: r.last4, expMonth: r.exp_month ?? 12, expYear: r.exp_year ?? 2099, createdAt: r.created_at.toISOString() });
  const withExpiry = async (r: CardRow): Promise<CardRow> => {
    const card = cardFlows();
    if ((r.exp_month !== null && r.exp_year !== null) || !card) return r;
    const pm = await card.paymentMethod(r.payment_method_id).catch(() => null);
    if (!pm?.expMonth || !pm.expYear) return r;
    await deps.db.updateTable("rider_cards").set({ exp_month: pm.expMonth, exp_year: pm.expYear }).where("payment_method_id", "=", r.payment_method_id).execute();
    return { ...r, exp_month: pm.expMonth, exp_year: pm.expYear };
  };

  // Start adding a card: the customer (made once), a SetupIntent for off-session use and the PaymentSheet keys.
  app.post(`${API_PREFIX}/rider/cards/setup-intent`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { card, server } = needCard();
    // v0.18.226 (contract.json#cardPayments.cardTestingLimits; Fable step 1 M1): the database block and the in-flight
    // reservation first (429 card_attempts_blocked, nothing reaches Stripe), then the older per-copy limit. A setup's
    // refusal reaches the server later (setup_intent.setup_failed webhook), so the reservation is released at once.
    const { customerId, si, session } = await cardAttempt(deps.db, who.subjectId, "setup_failed", now(), true, async () => {
      await guardCardWrite(who.subjectId, request.ip);
      // Fable 2 M10: no transaction open while Stripe answers.
      const customerId = await customerOf(deps.db, card, who.subjectId, now());
      const count = await deps.db.selectFrom("rider_cards").select((eb) => eb.fn.countAll<string>().as("n")).where("rider_id", "=", who.subjectId).executeTakeFirstOrThrow();
      // Radar signals on the setup (Fable security 4): who and from which address.
      const si = await card.createSetupIntent({ customerId, idempotencyKey: `setup:${who.subjectId}:${count.n}:${now().getTime()}`, metadata: { riderId: who.subjectId, ip: request.ip } });
      // Fable security 7: PaymentSheet reads the customer through a CustomerSession (not a legacy ephemeral key).
      const session = await card.createCustomerSession({ customerId });
      return { customerId, si, session };
    });
    const consentText = consentTextOf(await noticeLanguage(deps.db, { actor: "rider", id: who.subjectId }));
    await keepConsentShown(deps.db, who.subjectId, si.id, consentText);
    return { setupIntentId: si.id, clientSecret: si.clientSecret, customerId, customerSessionClientSecret: session.clientSecret, publishableKey: server.publishableKey, consentText };
  });
  // The card the PaymentSheet saved: read from Stripe (it must be on this rider's customer); only id, brand, last 4 kept.
  app.post(`${API_PREFIX}/rider/cards`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    // consent: the rider accepted the consent text (Fable security 9); stored with the card as she was shown it (M7,
    // contract.json#cardPayments.consentStored).
    const { paymentMethodId, setupIntentId } = parseBody(z.object({ paymentMethodId: z.string().regex(/^pm_[A-Za-z0-9_]{1,120}$/), consent: z.literal(true), setupIntentId: z.string().max(200).optional() }), request.body);
    const { card } = needCard();
    // v0.18.226 (cardTestingLimits; Fable step 1 M1): reserved before the Stripe read; another customer's pm counts (card_save).
    const pm = await cardAttempt(deps.db, who.subjectId, "card_save", now(), true, async () => {
      await guardCardWrite(who.subjectId, request.ip);
      // Fable 2 M10: Stripe is asked first, with no transaction open; then one short write.
      const customerId = await customerOf(deps.db, card, who.subjectId, now());
      const pm = await knownPaymentMethod(card, paymentMethodId);
      if (pm?.customerId !== customerId) throw markRefusal(badRequest("This card was not added from this account.", "card_not_found"));
      return pm;
    });
    const last4 = /^[0-9]{4}$/.test(pm.last4) ? pm.last4 : "0000";
    const consent = (await consentShown(deps.db, who.subjectId, setupIntentId)) ?? consentTextOf(await noticeLanguage(deps.db, { actor: "rider", id: who.subjectId }));
    const exp = { exp_month: pm.expMonth ?? null, exp_year: pm.expYear ?? null };
    await deps.db
      .insertInto("rider_cards")
      .values({ payment_method_id: pm.id, rider_id: who.subjectId, brand: pm.brand.slice(0, 40), last4, created_at: now(), removed_at: null, consent_text: consent, consent_at: now(), ...exp })
      .onConflict((oc) => oc.column("payment_method_id").doUpdateSet({ removed_at: null, consent_text: consent, consent_at: now(), ...exp }).where("rider_cards.rider_id", "=", who.subjectId))
      .execute();
    const row = await deps.db.selectFrom("rider_cards").selectAll().where("payment_method_id", "=", pm.id).where("rider_id", "=", who.subjectId).executeTakeFirst();
    if (!row) throw badRequest("This card was not added from this account.", "card_not_found");
    // Fable 2 M5: 201 with SavedCard (contract).
    reply.code(201);
    return cardView(row);
  });
  // Fable security M13: the two rider reads that call Stripe have a read limit per rider (in this server copy).
  const reads = new WriteLimiter(60_000);
  const readLimit = (riderId: string) => {
    const wait = reads.take(`card_read:${riderId}`, CARD_READS_PER_MINUTE, now().getTime());
    if (wait > 0) throw new ApiError("rate_limited", "Too many requests. Wait a moment and try again.", { reason: "card_read_rate_limited", retryAfterSeconds: wait });
  };
  app.get(`${API_PREFIX}/rider/cards`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    readLimit(who.subjectId);
    const rows = await deps.db.selectFrom("rider_cards").selectAll().where("rider_id", "=", who.subjectId).where("removed_at", "is", null).orderBy("created_at").execute();
    return { cards: (await Promise.all(rows.map(withExpiry))).map(cardView) };
  });
  // Remove a saved card (Rule 21: the row is kept with removed_at; the card is detached at Stripe).
  app.delete(`${API_PREFIX}/rider/cards/:paymentMethodId`, async (request, reply) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { paymentMethodId } = request.params as { paymentMethodId: string };
    const { card } = needCard();
    const row = await deps.db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", paymentMethodId).where("rider_id", "=", who.subjectId).where("removed_at", "is", null).executeTakeFirst();
    if (!row) throw new ApiError("not_found", "No such card.", { reason: "card_not_found" });
    // Fable security 8: a card that still holds a ride or owes a card debt stays until that is settled.
    const held = await deps.db.selectFrom("trips").select("trip_id").where("payment_method_id", "=", paymentMethodId).where("card_state", "=", "held").executeTakeFirst();
    // Fable final review (SHOULD): only a debt still to be charged (open / next_payment) keeps the card; a waived one does not.
    const owed = await deps.db.selectFrom("rider_card_debts").select("debt_id").where("payment_method_id", "=", paymentMethodId).where("status", "in", ["open", "next_payment"]).executeTakeFirst();
    if (held || owed) throw new ApiError("conflict", "This card is used by a ride or an amount you owe. Remove it after that is paid.", { reason: "card_in_use" });
    await card.detachPaymentMethod(paymentMethodId);
    await deps.db.updateTable("rider_cards").set({ removed_at: now() }).where("payment_method_id", "=", paymentMethodId).execute();
    // Fable 2 M5: 204, no body (contract).
    return reply.code(204).send();
  });
  // Fable security 6: the 3-D Secure client secret of the rider's OWN hold (402 payment_action_required names only the
  // id, so the secret is never in an error, a log or Sentry).
  app.get(`${API_PREFIX}/rider/cards/intents/:paymentIntentId`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    readLimit(who.subjectId);
    const { paymentIntentId } = request.params as { paymentIntentId: string };
    if (!/^pi_[A-Za-z0-9_]{1,120}$/.test(paymentIntentId)) throw new ApiError("not_found", "No such payment.", { reason: "payment_not_found" });
    const { card, server } = needCard();
    const pi = await card.retrieveIntent(paymentIntentId).catch((e: unknown) => {
      throw e instanceof StripeRefused ? new ApiError("not_found", "No such payment.", { reason: "payment_not_found" }) : e;
    });
    // Fable security M3: also her own route-change hold (ride_fare_extra), whose check the app finishes the same way.
    // v0.18.228 (debtWallet.payNow): also her own Pay now charge (ride_debt) waiting for the bank check.
    // v0.18.259 (cleaningClaims.rider): also her own cleaning fee payment (cleaning_fee) waiting for the bank check.
    if (pi.metadata["riderId"] !== who.subjectId || !["ride_fare", "ride_fare_extra", "ride_debt", "cleaning_fee"].includes(pi.metadata["purpose"] ?? "") || pi.status !== "requires_action" || !pi.clientSecret) throw new ApiError("not_found", "No such payment.", { reason: "payment_not_found" });
    // v0.18.228 (Fable step-8 G1): the PUBLIC key for the app's bank check; a key that is not pk_test_ / pk_live_ is never sent.
    return { paymentIntentId: pi.id, clientSecret: pi.clientSecret, status: pi.status, ...(/^pk_(test|live)_/.test(server.publishableKey) ? { publishableKey: server.publishableKey } : {}) };
  });
  app.get(`${API_PREFIX}/rider/card-debts`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    return riderCardDebtsFor(deps.db, who.subjectId, request.headers["x-contract-version"], now(), () => riderCardDebts(deps.db, who.subjectId)); // v0.18.228 debtWallet.cardDebts
  });
  // v0.18.228 (contract.json#debtWallet.payNow): Pay now, the full amount, on-session (3-D Secure as a hold).
  app.post(`${API_PREFIX}/rider/card-debts/:tripId/pay`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const requestKey = readIdempotencyKey(request.headers["idempotency-key"] as string | undefined);
    const { tripId } = request.params as { tripId: string };
    // Another rider's trip (or one without a debt) is 404 before anything else is checked: nothing leaks.
    await ownCardDebt(deps.db, who.subjectId, tripId);
    const body = parseBody(z.object({ paymentMethodId: z.string().regex(/^pm_[A-Za-z0-9_]{1,250}$/), paymentIntentId: z.string().regex(/^pi_[A-Za-z0-9_]{1,250}$/).optional() }), request.body);
    const { card } = needCard();
    return payCardDebtNow(deps.db, card, who.subjectId, tripId, body, requestKey, (riderId) => customerOf(deps.db, card, riderId, now()), now());
  });

  app.get(`${API_PREFIX}/driver/payout-account`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    // Fable follow-up (M13): this read may call Stripe (the account), so it has the read limit too.
    readLimit(who.subjectId);
    return driverPayoutAccount(deps.db, who.subjectId, now());
  });
  app.post(`${API_PREFIX}/driver/payout-account/onboarding-link`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    // Stripe sends the driver back here after its pages (an https page of this server's host unless set in the env).
    const back = process.env["STRIPE_CONNECT_RETURN_URL"] ?? `https://${request.hostname}/driver/payout-account/done`;
    return onboardingLink(deps.db, who.subjectId, { refreshUrl: back, returnUrl: back }, now());
  });
}
