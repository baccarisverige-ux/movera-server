import { ApiError } from "../../src/http/errors.js";
import * as stripeModule from "../../src/payments/stripe.js";
import { CardDeclined, stripeSignatureHeader, type CardIntent, type StripeApi, type StripeCardApi } from "../../src/payments/stripe.js";

/** Stripe's HTTP 400 refusal (also usable on an older server copy without it, so the proof tests can run there). */
const StripeRefused: new (code: string) => Error = (stripeModule as unknown as { StripeRefused?: new (code: string) => Error }).StripeRefused ?? class extends Error {};

/** What the real client throws when Stripe does not answer (HTTP 5xx, 429, 401 …). */
const noAnswer = () => new ApiError("unavailable", "The card payment service did not answer.", { reason: "payments_unavailable" });

/**
 * A Stripe TEST fake for the card flows (Fable 2 payment review tests). It records every call and keeps what "Stripe"
 * holds and charged, so a test can sum what the rider really paid.
 */
export const HOOK = "whsec_test_card_fake2";
export type Call = { op: string; [k: string]: unknown };

export function cardFake() {
  const calls: Call[] = [];
  const holds: Array<{ id: string; status: string; amountMinor: number; currency: string; paymentMethodId: string | null; metadata: Record<string, string>; clientSecret: string; amountReceivedMinor?: number }> = [];
  const made: Array<{ key: string; id: string; status: string }> = [];
  /** The first answer per idempotency key (Stripe keeps it about 24 h and replays it). */
  const answers = new Map<string, CardIntent>();
  /** Transfers by idempotency key (made / refused), replayed like Stripe. */
  const transfersMade = new Map<string, string>();
  const refusedTransferKeys = new Set<string>();
  const refunds: Array<{ paymentIntentId: string; amountMinor?: number | undefined; idempotencyKey: string; metadata?: Record<string, string> }> = [];
  /** What Stripe says of a refund now (plan job 13); not set = succeeded. */
  const refundStatuses = new Map<string, string>();
  /** What Stripe has given back of a payment, by its id; not set = nothing yet. */
  const givenBack = new Map<string, number>();
  /** Small find 21:08: the refunds Stripe lists for a payment, by its id (id, status, amount); not set = none. */
  const refundList = new Map<string, Array<{ id: string; status: string; amountMinor: number }>>();
  /** Like Stripe, a refund id is never used twice: it names the reset it was made after. */
  let resets = 0;
  /** Money that really left the rider's card: captures and charges that went through (by Stripe key, once). */
  const paid = new Map<string, number>();
  const state = {
    n: 0,
    declineHold: false,
    /** The decline code of a declined hold (Fable security H3: authentication_required on an off-session renewal). */
    holdDeclineCode: "insufficient_funds",
    holdStatus: "requires_capture",
    declineCharge: false,
    /** v0.18.228 (debtWallet.payNow): an on-session charge needs the rider's 3-D Secure check. */
    chargeRequiresAction: false,
    /** v0.18.228: the next N cancels fail with an outage. */
    cancelOutages: 0,
    /** Like Stripe: a cancel of a hold already taken (succeeded) or cancelled is refused (400 payment_intent_unexpected_state). Opt-in. */
    refuseCancelWhenDone: false,
    /** The next N reads of a PaymentIntent fail with an outage. */
    retrieveOutages: 0,
    /** v0.18.228: the decline code / advice code of a declined charge. */
    chargeDeclineCode: "card_declined",
    chargeAdviceCode: null as string | null,
    /** The next N charges fail with an outage before Stripe makes them. */
    chargeOutages: 0,
    /** What Stripe says of a driver's Connect account. */
    payoutsEnabled: false,
    /** Stripe's account object: its bank accounts (external_accounts.data), as GET /v1/accounts/{id} gives them. */
    externalAccounts: [] as Record<string, unknown>[],
    /** The next N transfers fail with an outage before Stripe makes them. */
    transferOutages: 0,
    /** The next N transfers are refused with HTTP 400 (Fable security H1); like Stripe, that key keeps the refusal. */
    transferRefusals: 0,
    /** v0.18.226 payoutHold.bankChange.stripePayouts: the next N payout schedule calls fail with an outage / are refused (400). */
    scheduleOutages: 0,
    scheduleRefusals: 0,
    /** The next N payout schedule calls reach "Stripe" (applied) but their answer is lost. */
    scheduleLostAnswers: 0,
    /** The next N customer deletes fail with an outage (Fable step 11 follow-up). */
    deleteOutages: 0,
    /** Captures answer HTTP 400 (the hold is gone). */
    refuseCapture: false,
    /** Called inside every hold / capture / charge (to look at the database while Stripe answers). */
    probe: null as null | ((op: string) => Promise<void>),
  };
  /** Each Connect account's payout schedule as "Stripe" holds it (unknown = Stripe's default, daily). */
  const schedules = new Map<string, { interval: string; delayDays?: number | "minimum"; weeklyAnchor?: string; monthlyAnchor?: number } | null>();
  const card: StripeCardApi = {
    async createCustomer(i) { calls.push({ op: "customer", ...i }); return { id: `cus_${i.riderId}` }; },
    async createSetupIntent(i) { calls.push({ op: "setup", ...i }); return { id: `seti_${++state.n}`, clientSecret: `seti_${state.n}_secret` }; },
    async createEphemeralKey() { return { secret: "ek_test_fake" }; },
    async createCustomerSession() { return { clientSecret: "cuss_test_fake" }; },
    async availableBalance() { return 1_000_000_000; },
    // v0.18.226 walletBinding: "pm_card__<rider>" is a saved card of that rider; an id with "plain" is a plain card;
    // otherwise an id naming google ("gp" / "google") is a Google Pay pm, one naming apple ("ap" / "apple") an Apple Pay pm.
    // A wallet pm is on no customer unless it names one ("pm_apple__<rider>").
    // v0.18.228: pm_unattached… = a fresh Apple / Google Pay method from the pay sheet (no customer yet); pm_missing… does not exist.
    async paymentMethod(id) {
      if (id.startsWith("pm_missing")) throw new StripeRefused("resource_missing");
      const walletType = id.startsWith("pm_card") || id.includes("plain") ? undefined : /gp|google/.test(id) ? "google_pay" : /ap|apple/.test(id) ? "apple_pay" : undefined;
      const customerId = id.startsWith("pm_unattached") ? null : id.includes("__") ? `cus_${id.split("__")[1]}` : walletType ? null : `cus_${id.split("__")[1] ?? ""}`;
      // P1 step 8 (b): an id with "_mc_" is a Mastercard ending 4444 (wallet rides show a card other than the default).
      const mc = id.includes("_mc_");
      return { id, customerId, brand: mc ? "mastercard" : "visa", last4: mc ? "4444" : "4242", ...(walletType ? { walletType } : {}) };
    },
    async detachPaymentMethod(id) { calls.push({ op: "detach", id }); },
    async deleteCustomer(id) {
      calls.push({ op: "customer_delete", id });
      if (state.deleteOutages > 0) {
        state.deleteOutages--;
        throw noAnswer();
      }
    },
    async hold(i) {
      calls.push({ op: "hold", ...i });
      // Like Stripe: a key used before replays the FIRST answer, even if that hold was cancelled since.
      const replay = answers.get(i.idempotencyKey);
      if (replay) return { ...replay };
      if (state.probe) await state.probe("hold");
      if (state.declineHold) throw new CardDeclined(state.holdDeclineCode);
      const pi: CardIntent = { id: `pi_${++state.n}`, status: state.holdStatus, amountMinor: i.amountMinor, clientSecret: `pi_${state.n}_secret` } as CardIntent;
      holds.push({ id: pi.id, status: state.holdStatus, amountMinor: i.amountMinor, currency: i.currency, paymentMethodId: i.paymentMethodId, metadata: i.metadata, clientSecret: `${pi.id}_secret` });
      made.push({ key: i.idempotencyKey, id: pi.id, status: state.holdStatus });
      answers.set(i.idempotencyKey, { ...pi });
      return pi;
    },
    async capture(i) {
      calls.push({ op: "capture", ...i });
      if (state.probe) await state.probe("capture");
      if (state.refuseCapture) throw new StripeRefused("payment_intent_unexpected_state");
      if (!paid.has(i.idempotencyKey)) paid.set(i.idempotencyKey, i.amountMinor);
      return { id: i.paymentIntentId, status: "succeeded", amountMinor: i.amountMinor };
    },
    async charge(i) {
      calls.push({ op: "charge", ...i });
      if (state.chargeOutages > 0) {
        state.chargeOutages--;
        throw noAnswer();
      }
      // v0.18.228 (debtWallet.hardStop): the decline code and Stripe advice code of a declined charge.
      if (state.declineCharge) throw new (CardDeclined as unknown as new (code: string, advice?: string) => Error)(state.chargeDeclineCode, state.chargeAdviceCode ?? undefined);
      // v0.18.228 (debtWallet.payNow): an on-session charge the bank wants to confirm (3-D Secure); a key used before
      // replays its first answer, like Stripe.
      const replay = answers.get(i.idempotencyKey);
      if (replay) return { ...replay, status: holds.find((h) => h.id === replay.id)?.status ?? replay.status };
      if ((i as { offSession?: boolean }).offSession === false && state.chargeRequiresAction) {
        const pi = { id: `pi_${++state.n}`, status: "requires_action", amountMinor: i.amountMinor, clientSecret: `pi_${state.n}_secret` } as CardIntent;
        holds.push({ id: pi.id, status: "requires_action", amountMinor: i.amountMinor, currency: i.currency, paymentMethodId: i.paymentMethodId, metadata: i.metadata, clientSecret: `${pi.id}_secret` });
        answers.set(i.idempotencyKey, { ...pi });
        made.push({ key: i.idempotencyKey, id: pi.id, status: "requires_action" });
        return pi;
      }
      const id = `pi_${++state.n}`;
      if (!paid.has(i.idempotencyKey)) paid.set(i.idempotencyKey, i.amountMinor);
      made.push({ key: i.idempotencyKey, id, status: "succeeded" });
      return { id, status: "succeeded", amountMinor: i.amountMinor };
    },
    async cancel(id) {
      calls.push({ op: "cancel", id });
      // v0.18.228 (Fable step-5 FIX 2): the next N cancels fail with an outage (the intent stays as it is).
      if (state.cancelOutages > 0) {
        state.cancelOutages--;
        throw noAnswer();
      }
      const h = holds.find((x) => x.id === id);
      if (state.refuseCancelWhenDone && h && (h.status === "succeeded" || h.status === "canceled")) throw new StripeRefused("payment_intent_unexpected_state");
      if (h) h.status = "canceled";
    },
    async retrieveIntent(id) {
      calls.push({ op: "retrieve", id });
      if (state.retrieveOutages > 0) {
        state.retrieveOutages--;
        throw noAnswer();
      }
      const h = holds.find((x) => x.id === id);
      if (!h) throw new StripeRefused("resource_missing"); // like Stripe: 404
      return { ...h };
    },
    async refundedOf(id) {
      calls.push({ op: "refunded_of", id });
      const h = holds.find((x) => x.id === id);
      if (!h) throw new StripeRefused("resource_missing");
      return { amountRefundedMinor: givenBack.get(id) ?? 0, currency: h.currency };
    },
    // Like the server's openHolds: held AND waiting for the rider's bank check (Fable 3b: an unfinished check is an orphan too).
    async openHolds() { calls.push({ op: "open_holds" }); return holds.filter((h) => h.status === "requires_capture" || h.status === "requires_action").map((h) => ({ ...h })); },
    async createAccount(i) { calls.push({ op: "account", ...i }); return { id: `acct_${i.driverId}` }; },
    async accountLink(i) { calls.push({ op: "link", ...i }); return { url: "https://connect.stripe.test/setup/x", expiresAt: new Date("2026-12-14T12:05:00Z") }; },
    async setPayoutSchedule(i) {
      calls.push({ op: "payout_schedule", ...i });
      if (state.probe) await state.probe("payout_schedule");
      if (state.scheduleOutages > 0) {
        state.scheduleOutages--;
        throw noAnswer();
      }
      if (state.scheduleRefusals > 0) {
        state.scheduleRefusals--;
        throw new StripeRefused("account_invalid");
      }
      schedules.set(i.accountId, i.schedule);
      // Fable 2b fix F1: the POST reached Stripe but its answer is lost (time-out / crash after the call).
      if (state.scheduleLostAnswers > 0) {
        state.scheduleLostAnswers--;
        throw new Error("stripe answer lost");
      }
    },
    async account(id: string) {
      calls.push({ op: "account_read", id });
      if (state.probe) await state.probe("account");
      // Stripe's default for a new Express account in our tests: daily, 2 days (null = a schedule we cannot set back).
      const payoutSchedule = schedules.has(id) ? schedules.get(id)! : { interval: "daily", delayDays: 2 };
      const answer = { payoutsEnabled: state.payoutsEnabled, payoutSchedule, raw: { id, object: "account", payouts_enabled: state.payoutsEnabled, requirements: {}, external_accounts: { data: state.externalAccounts } } };
      return answer;
    },
    async transfer(i) {
      calls.push({ op: "transfer", ...i });
      if (state.transferOutages > 0) {
        state.transferOutages--;
        throw noAnswer();
      }
      // Like Stripe: a key keeps its first answer (a refusal too, about 24 h).
      if (refusedTransferKeys.has(i.idempotencyKey)) throw new StripeRefused("transfer_refused");
      const before = transfersMade.get(i.idempotencyKey);
      if (before) return { id: before };
      if (state.transferRefusals > 0) {
        state.transferRefusals--;
        refusedTransferKeys.add(i.idempotencyKey);
        throw new StripeRefused("transfer_refused");
      }
      const id = `tr_${++state.n}`;
      transfersMade.set(i.idempotencyKey, id);
      return { id };
    },
    async reverseTransfer(i) { calls.push({ op: "reverse", ...i }); return { id: `trr_${++state.n}` }; },
    async findIntentByOp(key) { const m = made.find((x) => x.key === key); return m ? { id: m.id, status: m.status, amountMinor: 0, currency: "SEK", paymentMethodId: null, metadata: { op: key } } : null; },
    async findTransferByGroup() { return null; },
  };
  const api: StripeApi = {
    publishableKey: "pk_test_fake",
    webhookSecret: HOOK,
    async createPaymentIntent() { throw new Error("not used by card flows"); },
    async cancelPaymentIntent() {},
    async refund(i) { calls.push({ op: "refund", ...i }); if (!refunds.some((x) => x.idempotencyKey === i.idempotencyKey)) refunds.push(i); return { id: `re_${resets}_${refunds.length}` }; },
    // Fable security M2 (step 8): the refunds of a PaymentIntent, found by the outbox key they carry (metadata op).
    async findRefundByOp(paymentIntentId: string, opKey: string) {
      calls.push({ op: "refund_search", paymentIntentId, opKey });
      const i = refunds.findIndex((r) => r.paymentIntentId === paymentIntentId && (r as { metadata?: Record<string, string> }).metadata?.["op"] === opKey);
      return i >= 0 ? { id: `re_${resets}_${i + 1}`, status: refundStatuses.get(`re_${resets}_${i + 1}`) ?? "succeeded" } : null;
    },
    async refundStatus(id: string) {
      calls.push({ op: "refund_status", id });
      if (state.retrieveOutages > 0) { state.retrieveOutages--; throw new ApiError("unavailable", "down", { reason: "payments_unavailable" }); }
      return { id, status: refundStatuses.get(id) ?? "succeeded" };
    },
    async refundsOf(paymentIntentId: string) {
      calls.push({ op: "refunds_of", id: paymentIntentId });
      return refundList.get(paymentIntentId) ?? [];
    },
    card,
  };
  const reset = () => {
    calls.length = 0;
    refunds.length = 0;
    refundStatuses.clear();
    givenBack.clear();
    refundList.clear();
    resets++;
    paid.clear();
    Object.assign(state, { scheduleOutages: 0, scheduleRefusals: 0, scheduleLostAnswers: 0, declineHold: false, holdDeclineCode: "insufficient_funds", holdStatus: "requires_capture", declineCharge: false, chargeRequiresAction: false, cancelOutages: 0, refuseCancelWhenDone: false, retrieveOutages: 0, chargeDeclineCode: "card_declined", chargeAdviceCode: null, chargeOutages: 0, transferOutages: 0, transferRefusals: 0, deleteOutages: 0, payoutsEnabled: false, externalAccounts: [], refuseCapture: false, probe: null });
    refusedTransferKeys.clear();
  };
  const totalPaid = () => [...paid.values()].reduce((a, b) => a + b, 0);
  const signed = (body: object, now: Date) => {
    const raw = JSON.stringify({ livemode: false, ...body });
    return { raw, header: stripeSignatureHeader(raw, HOOK, now) };
  };
  /** The rider finished the bank's check in Stripe's sheet: the hold is now held. */
  const confirm3ds = (id: string) => { const h = holds.find((x) => x.id === id); if (h) h.status = "requires_capture"; };
  /** v0.18.228: the rider finished the bank's check of an on-session charge (Pay now): it succeeded, the money is paid. */
  const finishCharge3ds = (id: string) => { const h = holds.find((x) => x.id === id); if (h) { h.status = "succeeded"; paid.set(`3ds:${id}`, h.amountMinor); } };
  return { api, card, refundStatuses, givenBack, refundList, schedules, calls, holds, refunds, confirm3ds, finishCharge3ds, paid, state, reset, totalPaid, signed, ops: (op: string) => calls.filter((c) => c.op === op) };
}
