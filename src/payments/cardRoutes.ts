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
export async function cardRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }) {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const needCard = () => {
    const card = cardFlows();
    const server = cardServer();
    if (!card || !server) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
    return { card, server };
  };
  const cardView = (r: { payment_method_id: string; brand: string; last4: string; created_at: Date }) => ({ paymentMethodId: r.payment_method_id, brand: r.brand, last4: r.last4, createdAt: r.created_at.toISOString() });

  // Start adding a card: the customer (made once), a SetupIntent for off-session use and the PaymentSheet keys.
  app.post(`${API_PREFIX}/rider/cards/setup-intent`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { card, server } = needCard();
    return deps.db.transaction().execute(async (trx) => {
      const customerId = await customerOf(trx, card, who.subjectId, now());
      const count = await trx.selectFrom("rider_cards").select((eb) => eb.fn.countAll<string>().as("n")).where("rider_id", "=", who.subjectId).executeTakeFirstOrThrow();
      const si = await card.createSetupIntent({ customerId, idempotencyKey: `setup:${who.subjectId}:${count.n}:${now().getTime()}` });
      const key = await card.createEphemeralKey({ customerId });
      return { setupIntentId: si.id, clientSecret: si.clientSecret, customerId, ephemeralKey: key.secret, publishableKey: server.publishableKey };
    });
  });
  // The card the PaymentSheet saved: read from Stripe (it must be on this rider's customer); only id, brand, last 4 kept.
  app.post(`${API_PREFIX}/rider/cards`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const { paymentMethodId } = parseBody(z.object({ paymentMethodId: z.string().regex(/^pm_[A-Za-z0-9_]{1,120}$/) }), request.body);
    const { card } = needCard();
    return deps.db.transaction().execute(async (trx) => {
      const customerId = await customerOf(trx, card, who.subjectId, now());
      const pm = await card.paymentMethod(paymentMethodId);
      if (pm.customerId !== customerId) throw badRequest("This card was not added from this account.", "card_not_found");
      const last4 = /^[0-9]{4}$/.test(pm.last4) ? pm.last4 : "0000";
      await trx
        .insertInto("rider_cards")
        .values({ payment_method_id: pm.id, rider_id: who.subjectId, brand: pm.brand.slice(0, 40), last4, created_at: now(), removed_at: null })
        .onConflict((oc) => oc.column("payment_method_id").doUpdateSet({ removed_at: null }).where("rider_cards.rider_id", "=", who.subjectId))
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
    await card.detachPaymentMethod(paymentMethodId);
    await deps.db.updateTable("rider_cards").set({ removed_at: now() }).where("payment_method_id", "=", paymentMethodId).execute();
    return { removed: true };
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
