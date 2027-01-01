import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { API_PREFIX } from "../http/prefix.js";
import type { Db, Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { accountUpdated } from "./connect.js";
import { alertOnce, connectPayoutFailed, handleCardEvent } from "./cardEvents.js";
import { askAboutRefund, refundsToAsk } from "./cardRefundOutcome.js";
import { setupFailedEvent } from "./cardLimits.js";
import { externalAccountEvent, sendBankNotices } from "./bankChange.js";
import { runPayoutSchedules } from "./bankPayoutSchedule.js";
import { webhookSecretsOk } from "./stripeKeys.js";
import { cardFlows, cardServer, cardStripeApi } from "./rideCard.js";
import { verifyStripeSignature, type StripeApi, type StripeEvent, type StripePaymentsTable, type StripePurpose } from "./stripe.js";

/**
 * Contract v0.18.136 stripeFees.webhook: POST /webhooks/stripe (no sign-in). The raw body is checked against the
 * Stripe-Signature header; each event id is handled once (stripe_events); the payment row is locked; each use (purpose)
 * owns its money effect (riders/feeStripe.ts riderFeeUse; later the driver's monthly payment).
 */

type Payment = { [K in keyof StripePaymentsTable]: StripePaymentsTable[K] extends { __select__: infer S } ? S : StripePaymentsTable[K] };
export interface StripeUse {
  /** Lock order (money review 3): the use locks its subject (the rider) before the payment row is locked. */
  lockSubject(trx: Trx, subjectId: string): Promise<void>;
  /**
   * The PaymentIntent succeeded with the stored amount and currency. overpaidMinor: the part that took nothing off a
   * debt (all of it when it was already settled another way); > 0 flags the payment paidTwice for the admin to refund.
   */
  succeeded(trx: Trx, payment: Payment, now: Date): Promise<{ overpaidMinor: number }>;
  /** The payment was refunded in full. */
  refunded(trx: Trx, payment: Payment, now: Date): Promise<void>;
  /** A refund Stripe had confirmed failed later: the money is back at Movera; undo what refunded() did. */
  refundFailedLate?(trx: Trx, payment: Payment, now: Date): Promise<void>;
}

export async function handleStripeEvent(trx: Trx, uses: Partial<Record<StripePurpose, StripeUse>>, event: StripeEvent, now: Date, log: (msg: string, data: Record<string, unknown>) => void = () => undefined): Promise<void> {
  const first = await trx.insertInto("stripe_events").values({ event_id: event.id, type: event.type, received_at: now }).onConflict((oc) => oc.column("event_id").doNothing()).returning("event_id").executeTakeFirst();
  if (!first) return; // a repeat: changes nothing
  const object = event.data?.object ?? {};
  // v0.18.223 (contract.json#cardPayments.payout): a driver's Stripe Connect account was updated (payouts on = active).
  // Ride holds and captures are not stripe_payments rows, so their events end below without touching fee or invoice.
  if (event.type === "account.updated") return accountUpdated(trx, object, now);
  // v0.18.226 (contract.json#cardPayments.cardTestingLimits): a card the rider tried to add was refused.
  if (event.type === "setup_intent.setup_failed") return setupFailedEvent(trx, object, event.id, now);
  // Fable security 3: ride fares and driver transfers (disputes, expired holds, failed refunds, transfer problems).
  // A refund's failure of a fee payment is both: the alert (cardEvents) and the payment paid again (Q78, applyIntentEvent).
  // applyIntentEvent does nothing for a ride's own refund (no stripe_payments row).
  const refundEvent = event.type.startsWith("refund.") || event.type === "charge.refund.updated";
  if ((await handleCardEvent(trx, event, now)) && !refundEvent) return;
  await applyIntentEvent(trx, uses, event.type, object, now, log, true);
}

/*
 * v0.18.356: Stripe's messages can come late and in the wrong order. A word that would undo a newer state of a payment is
 * never believed by itself: it waits (stripe_events ask_payment:<payment>, its type is new for every word) until Stripe is
 * asked how the payment stands now, and only that answer is written. Which words: "refunded" for a payment of which a
 * refund failed before, and "failed" for a payment that is being processed.
 */
const askId = (intentId: string) => `ask_payment:${intentId}`;
const askWord = () => `ask.payment:${randomUUID()}`;
const failedOf = (intentId: string) => `refund_failed_of:${intentId}`;
async function mustAsk(trx: Trx, type: string, payment: Payment): Promise<boolean> {
  if (type === "payment_intent.payment_failed") return payment.status === "processing";
  if (type !== "charge.refunded" || (payment.status !== "succeeded" && payment.status !== "refund_pending")) return false;
  return (await trx.selectFrom("stripe_events").select("event_id").where("event_id", "in", [failedOf(payment.payment_intent_id), `refund_spent:${payment.refund_id ?? ""}`]).executeTakeFirst()) !== undefined;
}

/**
 * Asks Stripe about a payment that carries a late word, with no transaction open, and writes the answer once: only while
 * no newer word about it came. Called after the message is stored, and by the card job (Stripe may not have answered
 * then). Throws when Stripe does not answer: the word stays and is asked again.
 */
export async function askAboutPayment(db: Db, uses: Partial<Record<StripePurpose, StripeUse>>, intentId: string, now: Date): Promise<boolean> {
  const word = await db.selectFrom("stripe_events").select("type").where("event_id", "=", askId(intentId)).executeTakeFirst();
  if (!word) return false;
  const payment = await db.selectFrom("stripe_payments").select(["status", "currency"]).where("payment_intent_id", "=", intentId).executeTakeFirst();
  const answers: Array<{ type: string; object: Record<string, unknown> }> = [];
  if (payment?.status === "processing") {
    const card = cardFlows();
    if (!card) return false;
    const seen = await card.retrieveIntent(intentId);
    if (seen.status === "succeeded" || seen.status === "canceled") answers.push({ type: `payment_intent.${seen.status}`, object: { id: intentId, amount: seen.amountMinor, amount_received: seen.amountReceivedMinor, currency: seen.currency } });
    else if (seen.status !== "processing") answers.push({ type: "payment_intent.payment_failed", object: { id: intentId } });
  } else if (payment?.status === "succeeded" || payment?.status === "refund_pending") {
    const api = cardStripeApi();
    if (!api?.refundsOf) return false;
    const back = (await api.refundsOf(intentId)).filter((r) => r.status === "succeeded").reduce((sum, r) => sum + r.amountMinor, 0);
    if (back > 0) answers.push({ type: "charge.refunded", object: { payment_intent: intentId, amount_refunded: back, currency: payment.currency } });
  }
  return db.transaction().execute(async (trx) => {
    if (!(await lockPayment(trx, uses, intentId))) return false;
    const mine = await trx.deleteFrom("stripe_events").where("event_id", "=", askId(intentId)).where("type", "=", word.type).returning("event_id").executeTakeFirst();
    if (!mine) return false; // another copy wrote it, or a newer word came
    for (const a of answers) await applyIntentEvent(trx, uses, a.type, a.object, now);
    return true;
  });
}

/** After a message is stored: what it left to ask about. Stripe not answering fails nothing; the card job asks again. */
async function askNow(db: Db, uses: Partial<Record<StripePurpose, StripeUse>>, event: StripeEvent, now: Date, log: (msg: string, data: Record<string, unknown>) => void): Promise<void> {
  const object = event.data?.object ?? {};
  const ofCharge = event.type.startsWith("charge.") || event.type.startsWith("refund.");
  if (!ofCharge && !event.type.startsWith("payment_intent.")) return;
  const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  const intentId = text(ofCharge ? object["payment_intent"] : object["id"]);
  try {
    if (ofCharge) for (const key of await refundsToAsk(db, { intentId, refundId: text(object["id"]) })) await askAboutRefund(db, cardServer(), key, now);
    if (intentId) await askAboutPayment(db, uses, intentId, now);
  } catch (error) {
    log("stripe: a late word could not be asked about now; the card job asks again", { type: event.type, error: (error as Error).message.slice(0, 200) });
  }
}

/** Lock order (money review 3): the payment's subject first, then the payment row. */
async function lockPayment(trx: Trx, uses: Partial<Record<StripePurpose, StripeUse>>, intentId: string): Promise<Payment | undefined> {
  const seen = await trx.selectFrom("stripe_payments").select(["purpose", "subject_id"]).where("payment_intent_id", "=", intentId).executeTakeFirst();
  if (!seen) return undefined;
  await uses[seen.purpose]?.lockSubject(trx, seen.subject_id);
  return (await trx.selectFrom("stripe_payments").selectAll().where("payment_intent_id", "=", intentId).forUpdate().executeTakeFirst()) as Payment | undefined;
}

/**
 * What Stripe says about a stripe_payments payment, recorded once: from its message, or read again by the card job
 * (stripePaymentReread.ts). `message`: it is a message, which can be old; else it was read at Stripe just now.
 */
export async function applyIntentEvent(trx: Trx, uses: Partial<Record<StripePurpose, StripeUse>>, type: string, object: Record<string, unknown>, now: Date, log: (msg: string, data: Record<string, unknown>) => void = (msg, data) => console.warn(JSON.stringify({ msg, ...data })), message = false): Promise<void> {
  const intentId = String(type.startsWith("charge.") || type.startsWith("refund.") ? object["payment_intent"] ?? "" : object["id"] ?? "");
  if (!intentId) return;
  const payment = await lockPayment(trx, uses, intentId);
  if (!payment) return;
  const use = uses[payment.purpose];
  if (message) {
    if (await mustAsk(trx, type, payment)) {
      const word = askWord();
      await trx.insertInto("stripe_events").values({ event_id: askId(intentId), type: word, received_at: now }).onConflict((oc) => oc.column("event_id").doUpdateSet({ type: word, received_at: now })).execute();
      return;
    }
    // A newer word while an older one waits: an answer Stripe gave before this word does not count any more.
    await trx.updateTable("stripe_events").set({ type: askWord() }).where("event_id", "=", askId(intentId)).execute();
  }
  const sameMoney = (amount: unknown) => Number(amount) === Number(payment.amount_minor) && String(object["currency"] ?? "").toUpperCase() === payment.currency;
  switch (type) {
    case "payment_intent.succeeded": {
      if (payment.status === "succeeded" || payment.status === "refund_pending" || payment.status === "refunded") return;
      if (!sameMoney(object["amount_received"] ?? object["amount"])) {
        // Money review (7): visible to the admin (amountMismatch); no fee changes.
        log("stripe: succeeded amount or currency differs; fee unchanged, flagged", { paymentIntentId: intentId });
        await trx.updateTable("stripe_payments").set({ amount_mismatch: true }).where("payment_intent_id", "=", intentId).execute();
        return;
      }
      const amount = Number(payment.amount_minor);
      const over = use ? Math.min(amount, Math.max(0, (await use.succeeded(trx, payment, now)).overpaidMinor)) : amount;
      await trx.updateTable("stripe_payments").set({ status: "succeeded", paid_at: now, client_secret: null, paid_twice: over > 0, overpaid_minor: over }).where("payment_intent_id", "=", intentId).execute();
      return;
    }
    case "payment_intent.payment_failed":
      if (payment.status === "requires_payment" || payment.status === "processing") await trx.updateTable("stripe_payments").set({ status: "failed", client_secret: null }).where("payment_intent_id", "=", intentId).execute();
      return;
    case "payment_intent.processing":
      if (payment.status === "requires_payment") await trx.updateTable("stripe_payments").set({ status: "processing" }).where("payment_intent_id", "=", intentId).execute();
      return;
    case "payment_intent.canceled":
      if (payment.status === "requires_payment" || payment.status === "processing") await trx.updateTable("stripe_payments").set({ status: "canceled", client_secret: null }).where("payment_intent_id", "=", intentId).execute();
      return;
    case "charge.refunded": {
      if (payment.status !== "succeeded" && payment.status !== "refund_pending") return;
      // Only the refund the admin asked counts: the whole payment, or the overpaid part of a paid-twice one.
      const asked = payment.paid_twice && Number(payment.overpaid_minor) > 0 ? Number(payment.overpaid_minor) : Number(payment.amount_minor);
      if (!(Number(object["amount_refunded"]) === asked && String(object["currency"] ?? "").toUpperCase() === payment.currency)) {
        // Leading 2026-12-23 (L, L-REFUND-BY-HAND-STRIPE b): another amount given back at Stripe, never asked here (e.g. a
        // part by hand in Stripe's dashboard) changes no fee, but the staff is told once per amount.
        const back = Number(object["amount_refunded"] ?? 0);
        if (payment.status === "succeeded" && back > 0) {
          const trip = payment.purpose === "rider_fee" ? await trx.selectFrom("trips").select("zone_id").where("trip_id", "=", payment.ref_id).executeTakeFirst() : undefined;
          await alertOnce(trx, `refund_part:${intentId}:${back}`, { zoneId: trip?.zone_id ?? null, tripId: trip ? payment.ref_id : null, driverId: payment.purpose === "driver_invoice" ? payment.subject_id : null, title: "A part of a payment was given back outside Movera", detail: `${intentId} · ${back} of ${Number(payment.amount_minor)} ${payment.currency} given back at Stripe; nothing changed here` }, now);
        }
        return;
      }
      await trx.updateTable("stripe_payments").set({ status: "refunded", refunded_at: now }).where("payment_intent_id", "=", intentId).execute();
      if (use) await use.refunded(trx, payment, now);
      return;
    }
    case "refund.failed":
    case "refund.updated":
    case "charge.refund.updated": {
      // Q78 (leading session 2026-12-23): the admin's refund failed at Stripe: the money is back at Movera, so the payment is
      // paid again and Refund can be pressed again (refundFeePayment asks a NEW refund, keyed after this one). Only the
      // refund now on its way counts: an older refund's failure changes nothing.
      const status = type === "refund.failed" ? "failed" : String(object["status"] ?? "");
      if (status !== "failed" && status !== "canceled") return;
      // Remembered also when nothing changes now: this refund's "charge.refunded" can still come after it (mustAsk).
      await trx.insertInto("stripe_events").values({ event_id: failedOf(intentId), type: "refund.failed_of", received_at: now }).onConflict((oc) => oc.column("event_id").doNothing()).execute();
      // Leading 2026-12-23 (stripeWebhook.ts:97): also a refund Stripe first confirmed (refunded) that fails days later.
      const failedId = String(object["id"] ?? "");
      const ours = payment.refund_id !== null && payment.refund_id === failedId;
      // Small find 00:28 (L): a refund made by hand in Stripe (never asked here) that made the payment refunded and then
      // FAILS is the same money coming back: recorded as a late failure, once. Only a whole refund of what charge.refunded
      // counted (the same amount and currency); a part, or any refund already marked spent, changes nothing.
      const asked = payment.paid_twice && Number(payment.overpaid_minor) > 0 ? Number(payment.overpaid_minor) : Number(payment.amount_minor);
      const byHand = !ours && failedId !== "" && payment.status === "refunded" && Number(object["amount"]) === asked && String(object["currency"] ?? "").toUpperCase() === payment.currency;
      if ((payment.status !== "refund_pending" && payment.status !== "refunded") || (!ours && !byHand)) return;
      // L-REFUND-SPENT-ID (release session + boss 2026-12-23): the first time a refund's failure is recorded, that refund is
      // SPENT; every later word about it (Stripe's other two messages, a late one, or the card job's read) changes nothing,
      // so a refund made by hand after it is never undone. The mark is a row in stripe_events (refund_spent:<id>), the
      // table of Stripe words already handled: no new column, no database step. refund_id stays readable (Refund again
      // keys after it, ":after:<old refund>").
      // Way (b) (L's NO on 71ffb98b, release session 11:32): before undoing, the payment's refunds are read at Stripe; when
      // the OTHER refunds of it that succeeded reach the amount together (e.g. hand refund B after this failed A), the money really went back: nothing is
      // undone, and this refund is not marked spent. A read that fails throws: nothing changes, Stripe sends its word again
      // (the card job tries again next round). Only a read; nothing is sent to Stripe.
      const marked = await trx.selectFrom("stripe_events").select("event_id").where("event_id", "=", `refund_spent:${failedId}`).executeTakeFirst();
      if (marked) return;
      const lister = cardStripeApi()?.refundsOf;
      if (lister) {
        // The sum (boss 2026-12-24 13:55): the others TOGETHER must reach the amount that was given back; a smaller part
        // given back by hand leaves the rest owed to her, so the failure is recorded and Refund can be asked again.
        const listed = await lister.call(cardStripeApi(), intentId);
        // v0.18.356: this "failed" is an old word; Stripe now lists the same refund as succeeded.
        if (listed.some((r) => r.id === failedId && r.status === "succeeded")) return;
        const others = listed.filter((r) => r.id !== failedId && r.status === "succeeded").reduce((sum, r) => sum + r.amountMinor, 0);
        if (others >= asked) {
          log("stripe: a refund failed, but another refund of the payment succeeded; nothing undone", { paymentIntentId: intentId, refundId: failedId });
          return;
        }
      }
      const spent = await trx.insertInto("stripe_events").values({ event_id: `refund_spent:${failedId}`, type: "refund.spent", received_at: now }).onConflict((oc) => oc.column("event_id").doNothing()).returning("event_id").executeTakeFirst();
      if (!spent) return;
      log("stripe: a refund failed; the payment is paid again, Refund can be asked again", { paymentIntentId: intentId, refundId: failedId, late: payment.status === "refunded", byHand });
      await trx.updateTable("stripe_payments").set({ status: "succeeded", refunded_at: null }).where("payment_intent_id", "=", intentId).execute();
      if (payment.status === "refunded" && use?.refundFailedLate) await use.refundFailedLate(trx, payment, now);
      return;
    }
    default:
      return;
  }
}

export async function stripeWebhookRoutes(app: FastifyInstance, deps: { db: Db; stripe: StripeApi | null; uses: Partial<Record<StripePurpose, StripeUse>>; clock?: () => Date; connectSecret?: string | undefined }) {
  const now = deps.clock ?? (() => new Date());
  await app.register(async (scope) => {
    // The signature is over the exact bytes Stripe sent: this scope keeps the body as text.
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 512 * 1024 }, (_req, body, done) => done(null, body));
    scope.post(`${API_PREFIX}/webhooks/stripe`, async (request) => {
      const raw = typeof request.body === "string" ? request.body : "";
      const secret = deps.stripe?.webhookSecret ?? "";
      if (!deps.stripe) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
      const header = request.headers["stripe-signature"];
      if (!verifyStripeSignature(raw, typeof header === "string" ? header : undefined, secret, now())) throw new ApiError("invalid_request", "The Stripe signature is not valid.", { reason: "bad_signature" });
      let event: StripeEvent;
      try {
        event = JSON.parse(raw) as StripeEvent;
      } catch {
        throw new ApiError("invalid_request", "The Stripe event is not valid.", { reason: "bad_signature" });
      }
      if (typeof event?.id !== "string" || typeof event.type !== "string") throw new ApiError("invalid_request", "The Stripe event is not valid.", { reason: "bad_signature" });
      // Live mode (contract.json#stripeFees.webhook): an event of the other mode than the keys' is refused (wrong_mode).
      if (event.livemode !== ((deps.stripe.mode ?? "test") === "live")) throw new ApiError("invalid_request", "The Stripe event is of the other mode (test or live) than this server.", { reason: "wrong_mode" });
      // Fable security M9: a connected account's event (it carries account) belongs to the Connect endpoint and its own
      // secret; here it is answered and ignored (never acted on, never stored as seen).
      if (typeof event.account === "string" && event.account !== "") {
        request.log.warn({ type: event.type }, "a Connect event reached the platform webhook; ignored");
        return { received: true };
      }
      const log = (msg: string, data: Record<string, unknown>) => request.log.warn(data, msg);
      await deps.db.transaction().execute((trx) => handleStripeEvent(trx, deps.uses, event, now(), log));
      await askNow(deps.db, deps.uses, event, now(), log);
      return { received: true };
    });
    // v0.18.223 (Fable security 5): Stripe Connect events (from the drivers' connected accounts) come to their own
    // endpoint, signed with its own secret (STRIPE_CONNECT_WEBHOOK_SECRET). Only account.updated is acted on; each event
    // id once (stripe_events). Without that secret the endpoint answers 503 (the app asks Stripe again on GET).
    scope.post(`${API_PREFIX}/webhooks/stripe-connect`, async (request) => {
      const raw = typeof request.body === "string" ? request.body : "";
      const secret = deps.connectSecret ?? "";
      if (!deps.stripe || !webhookSecretsOk(secret)) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" }); // Fable step 7 G1
      const header = request.headers["stripe-signature"];
      if (!verifyStripeSignature(raw, typeof header === "string" ? header : undefined, secret, now())) throw new ApiError("invalid_request", "The Stripe signature is not valid.", { reason: "bad_signature" });
      let event: StripeEvent;
      try {
        event = JSON.parse(raw) as StripeEvent;
      } catch {
        throw new ApiError("invalid_request", "The Stripe event is not valid.", { reason: "bad_signature" });
      }
      if (typeof event?.id !== "string" || typeof event.type !== "string") throw new ApiError("invalid_request", "The Stripe event is not valid.", { reason: "bad_signature" });
      if (event.livemode !== ((deps.stripe.mode ?? "test") === "live")) throw new ApiError("invalid_request", "The Stripe event is of the other mode (test or live) than this server.", { reason: "wrong_mode" });
      const hold = await deps.db.transaction().execute(async (trx) => {
        const first = await trx.insertInto("stripe_events").values({ event_id: event.id, type: event.type, received_at: now() }).onConflict((oc) => oc.column("event_id").doNothing()).returning("event_id").executeTakeFirst();
        if (first && event.type === "account.updated") await accountUpdated(trx, event.data?.object ?? {}, now());
        // Fable 2 (SHOULD): a payout from a driver's Connect account to his bank failed: an alert for the admin.
        if (first && event.type === "payout.failed") await connectPayoutFailed(trx, event, now());
        // v0.18.226 (contract.json#payoutHold.bankChange): a bank account of the driver's Connect account changed. In the
        // event's transaction, no catch: an error fails the event (not marked seen) and Stripe sends it again.
        if (first && event.type.startsWith("account.external_account.")) return externalAccountEvent(trx, event as Parameters<typeof externalAccountEvent>[1], now());
        return null;
      });
      // After commit: the driver's SMS / e-mail (a failed send stays for the card job; never fails the event).
      if (hold) await sendBankNotices(deps.db, now()).catch(() => 0);
      // Fable step 2b: the account's payout schedule goes to manual right away (a failure stays for the card job).
      if (hold) await runPayoutSchedules(deps.db, now()).catch(() => 0);
      return { received: true };
    });
  });
}
