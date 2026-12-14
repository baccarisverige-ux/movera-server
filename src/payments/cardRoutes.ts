import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { driverPayoutAccount, onboardingLink } from "./connect.js";
import { cardFlows, cardServer, customerOf, riderCardDebts } from "./rideCard.js";
import "./cardSchema.js";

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
export const OFF_SESSION_CONSENT = "By saving this card you allow Movera to charge it for the final price of your rides and for any amount you still owe after a ride, also when you are not in the app.";

export async function cardRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }) {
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
  const cardView = (r: { payment_method_id: string; brand: string; last4: string; created_at: Date }) => ({ paymentMethodId: r.payment_method_id, brand: r.brand, last4: r.last4, createdAt: r.created_at.toISOString() });

  // Start adding a card: the customer (made once), a SetupIntent for off-session use and the PaymentSheet keys.
  app.post(`${API_PREFIX}/rider/cards/setup-intent`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { card, server } = needCard();
    await guardCardWrite(who.subjectId, request.ip);
    return deps.db.transaction().execute(async (trx) => {
      const customerId = await customerOf(trx, card, who.subjectId, now());
      const count = await trx.selectFrom("rider_cards").select((eb) => eb.fn.countAll<string>().as("n")).where("rider_id", "=", who.subjectId).executeTakeFirstOrThrow();
      // Radar signals on the setup (Fable security 4): who and from which address.
      const si = await card.createSetupIntent({ customerId, idempotencyKey: `setup:${who.subjectId}:${count.n}:${now().getTime()}`, metadata: { riderId: who.subjectId, ip: request.ip } });
      // Fable security 7: PaymentSheet reads the customer through a CustomerSession (not a legacy ephemeral key).
      const session = await card.createCustomerSession({ customerId });
      return { setupIntentId: si.id, clientSecret: si.clientSecret, customerId, customerSessionClientSecret: session.clientSecret, publishableKey: server.publishableKey, consentText: OFF_SESSION_CONSENT };
    });
  });
  // The card the PaymentSheet saved: read from Stripe (it must be on this rider's customer); only id, brand, last 4 kept.
  app.post(`${API_PREFIX}/rider/cards`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    // consent: the rider accepted OFF_SESSION_CONSENT (Fable security 9); stored with the card.
    const { paymentMethodId } = parseBody(z.object({ paymentMethodId: z.string().regex(/^pm_[A-Za-z0-9_]{1,120}$/), consent: z.literal(true) }), request.body);
    const { card } = needCard();
    await guardCardWrite(who.subjectId, request.ip);
    return deps.db.transaction().execute(async (trx) => {
      const customerId = await customerOf(trx, card, who.subjectId, now());
      const pm = await card.paymentMethod(paymentMethodId);
      if (pm.customerId !== customerId) throw badRequest("This card was not added from this account.", "card_not_found");
      const last4 = /^[0-9]{4}$/.test(pm.last4) ? pm.last4 : "0000";
      await trx
        .insertInto("rider_cards")
        .values({ payment_method_id: pm.id, rider_id: who.subjectId, brand: pm.brand.slice(0, 40), last4, created_at: now(), removed_at: null, consent_text: OFF_SESSION_CONSENT, consent_at: now() })
        .onConflict((oc) => oc.column("payment_method_id").doUpdateSet({ removed_at: null, consent_text: OFF_SESSION_CONSENT, consent_at: now() }).where("rider_cards.rider_id", "=", who.subjectId))
        .execute();
      const row = await trx.selectFrom("rider_cards").selectAll().where("payment_method_id", "=", pm.id).where("rider_id", "=", who.subjectId).executeTakeFirst();
      if (!row) throw badRequest("This card was not added from this account.", "card_not_found");
      return cardView(row);
    });
  });
  app.get(`${API_PREFIX}/rider/cards`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const rows = await deps.db.selectFrom("rider_cards").selectAll().where("rider_id", "=", who.subjectId).where("removed_at", "is", null).orderBy("created_at").execute();
    return { cards: rows.map(cardView) };
  });
  // Remove a saved card (Rule 21: the row is kept with removed_at; the card is detached at Stripe).
  app.delete(`${API_PREFIX}/rider/cards/:paymentMethodId`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { paymentMethodId } = request.params as { paymentMethodId: string };
    const { card } = needCard();
    const row = await deps.db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", paymentMethodId).where("rider_id", "=", who.subjectId).where("removed_at", "is", null).executeTakeFirst();
    if (!row) throw new ApiError("not_found", "No such card.", { reason: "card_not_found" });
    // Fable security 8: a card that still holds a ride or owes a card debt stays until that is settled.
    const held = await deps.db.selectFrom("trips").select("trip_id").where("payment_method_id", "=", paymentMethodId).where("card_state", "=", "held").executeTakeFirst();
    const owed = await deps.db.selectFrom("rider_card_debts").select("debt_id").where("payment_method_id", "=", paymentMethodId).where("status", "<>", "paid").executeTakeFirst();
    if (held || owed) throw new ApiError("conflict", "This card is used by a ride or an amount you owe. Remove it after that is paid.", { reason: "card_in_use" });
    await card.detachPaymentMethod(paymentMethodId);
    await deps.db.updateTable("rider_cards").set({ removed_at: now() }).where("payment_method_id", "=", paymentMethodId).execute();
    return { removed: true };
  });
  // Fable security 6: the 3-D Secure client secret of the rider's OWN hold (402 payment_action_required names only the
  // id, so the secret is never in an error, a log or Sentry).
  app.get(`${API_PREFIX}/rider/cards/intents/:paymentIntentId`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { paymentIntentId } = request.params as { paymentIntentId: string };
    if (!/^pi_[A-Za-z0-9_]{1,120}$/.test(paymentIntentId)) throw new ApiError("not_found", "No such payment.", { reason: "payment_not_found" });
    const { card } = needCard();
    const pi = await card.retrieveIntent(paymentIntentId);
    if (pi.metadata["riderId"] !== who.subjectId || pi.metadata["purpose"] !== "ride_fare" || pi.status !== "requires_action" || !pi.clientSecret) throw new ApiError("not_found", "No such payment.", { reason: "payment_not_found" });
    return { paymentIntentId: pi.id, clientSecret: pi.clientSecret };
  });
  app.get(`${API_PREFIX}/rider/card-debts`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    return { debts: await riderCardDebts(deps.db, who.subjectId) };
  });

  app.get(`${API_PREFIX}/driver/payout-account`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    return deps.db.transaction().execute((trx) => driverPayoutAccount(trx, who.subjectId, now()));
  });
  app.post(`${API_PREFIX}/driver/payout-account/onboarding-link`, async (request) => {
    const who = await authenticate(request, guard, ["driver"]);
    // Stripe sends the driver back here after its pages (an https page of this server's host unless set in the env).
    const back = process.env["STRIPE_CONNECT_RETURN_URL"] ?? `https://${request.hostname}/driver/payout-account/done`;
    return deps.db.transaction().execute((trx) => onboardingLink(trx, who.subjectId, { refreshUrl: back, returnUrl: back }, now()));
  });
}
