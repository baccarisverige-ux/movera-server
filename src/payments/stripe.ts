import { createHmac, timingSafeEqual } from "node:crypto";
import type { ColumnType } from "kysely";
import type { Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";
import { stripeKeyStatus, type StripeEnv, type StripeMode } from "./stripeKeys.js";

export { serverStripeStatus, setServerStripeStatus, stripeKeyStatus, type StripeKeyStatus, type StripeMode, type StripeOffReason } from "./stripeKeys.js";

class AlreadyRefunded extends Error {}
/**
 * Fable 2 (SHOULD): Stripe refused the REQUEST itself (HTTP 400 invalid_request_error, e.g. a capture of a hold that is
 * gone or above what it holds). Not an outage: the outbox records it as refused (never retried with the same key).
 * An idempotency-key conflict (idempotency_error) is not this: it stays an error for the operator.
 */
export class StripeRefused extends Error {
  constructor(readonly code: string) {
    super(`stripe refused the request: ${code}`);
    this.name = "StripeRefused";
  }
}
/** v0.18.223 (contract.json#cardPayments): Stripe refused the card (HTTP 402 card_error). Never an outage. */
export class CardDeclined extends Error {
  // v0.18.228 (contract.json#debtWallet.hardStop): + Stripe's advice_code of the decline (do_not_try_again, confirm_card_data, try_again_later).
  constructor(readonly declineCode: string, readonly adviceCode?: string) {
    super(`card declined: ${declineCode}`);
    this.name = "CardDeclined";
  }
}

/**
 * Contract v0.18.136 `stripeFees` (DRAFT, Stripe test or live keys; owner 2026-11-20 "So we use stripe" + "Stripe is used
 * for exactly TWO things: the rider cancellation fee; the DRIVER paying his monthly invoice to Movera"). The ONE server
 * Stripe module for both uses: the keys (env names only), the small Stripe HTTP client, the webhook signature check and
 * the stripe_payments / stripe_events tables (migration 0124). Each use (riders/feeStripe.ts, later the driver's
 * monthly payment) owns its own money effect; this module never moves money in Movera's books.
 *
 * Keys: STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET (server env only). Live mode (owner 2026-11-21
 * "Yes, build live mode now (Recommended)", contract.json#stripeFees.keys): one mode at a time from the key prefixes,
 * sk_test_ + pk_test_ or sk_live_ + pk_live_ (+ the whsec_ of that mode's webhook endpoint); production takes live keys
 * only, staging and development test keys only. Anything else (none, a mix, a wrong mode for this server) = Stripe off
 * (503 payments_unavailable), nothing is charged, and every reason except no_keys is a system_health alert.
 */

export type StripePurpose = "rider_fee" | "driver_invoice";
export type StripeStatus = "requires_payment" | "processing" | "succeeded" | "failed" | "canceled" | "refund_pending" | "refunded";
export const OPEN_STATUSES: readonly StripeStatus[] = ["requires_payment", "processing"];
/** Stripe is used here for these currencies only (minor units 2, as Movera's); TND (3 decimals) is not. */
export const STRIPE_CURRENCIES = new Set(["SEK", "EUR"]);
/**
 * Stripe's smallest charge per currency, minor units (docs.stripe.com/currencies#minimum-and-maximum-charge-amounts, read
 * 2026-12-22). A smaller amount can never be charged on its own: it is not tried and nobody is told that it failed.
 */
export const STRIPE_MINIMUM_MINOR: Readonly<Record<string, number>> = { SEK: 300, EUR: 50 };
export const chargeable = (amountMinor: number | string, currency: string): boolean => Number(amountMinor) >= (STRIPE_MINIMUM_MINOR[currency] ?? 1);

export interface StripePaymentsTable {
  payment_intent_id: string;
  purpose: StripePurpose;
  subject_id: string;
  ref_id: string;
  currency: string;
  amount_minor: ColumnType<string, number, number>;
  status: StripeStatus;
  client_secret: string | null;
  paid_twice: ColumnType<boolean, boolean | undefined, boolean>;
  overpaid_minor: ColumnType<string, number | undefined, number>;
  amount_mismatch: ColumnType<boolean, boolean | undefined, boolean>;
  refund_id: string | null;
  /** 0225: when the card job last read it again at Stripe; read_final = Stripe's last word (stripePaymentReread.ts). */
  last_read_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  read_final: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: Date;
  paid_at: Date | null;
  refunded_at: Date | null;
}
export interface StripeEventsTable {
  event_id: string;
  type: string;
  received_at: Date;
}
declare module "../db/schema.js" {
  interface Database {
    stripe_payments: StripePaymentsTable;
    stripe_events: StripeEventsTable;
  }
}

export type PaymentIntent = { id: string; clientSecret: string; amountMinor: number; currency: string; status: string };

/** What the server asks of Stripe (tests use a fake; real calls go through stripeHttp). */
export interface StripeApi {
  /** The keys' mode (missing = test: the tests' fakes). A webhook event of the other mode is refused (wrong_mode). */
  readonly mode?: StripeMode;
  readonly publishableKey: string;
  readonly webhookSecret: string;
  /** Fable security M11: this server's environment, put on every hold (metadata env); the orphan sweep keeps to it. */
  readonly envTag?: string;
  createPaymentIntent(input: { amountMinor: number; currency: string; metadata: Record<string, string>; idempotencyKey: string }): Promise<PaymentIntent>;
  cancelPaymentIntent(id: string): Promise<void>;
  /** amountMinor: a part refund (the overpaid part); missing = the whole payment. */
  refund(input: { paymentIntentId: string; idempotencyKey: string; amountMinor?: number; metadata?: Record<string, string> }): Promise<{ id: string; status?: string }>;
  /**
   * Fable security M2: the refund of this PaymentIntent that carries metadata op = opKey, or null. The card outbox asks
   * it before re-sending a refund older than Stripe's idempotency memory (cardOps.RECHECK_AFTER_MS).
   */
  findRefundByOp?(paymentIntentId: string, opKey: string): Promise<{ id: string; status?: string } | null>;
  /** Plan job 13: one refund as Stripe has it now; StripeRefused = Stripe does not know it. */
  refundStatus?(refundId: string): Promise<{ id: string; status: string }>;
  /**
   * Small find 21:08: the refunds Stripe lists for this PaymentIntent (id, status, amount), the first 100 only. A second
   * page is not read on purpose: a fee or invoice payment with more than 100 refunds does not happen, and a refund missed
   * there can only leave the payment as it is (paid), never mark money given back that was not.
   */
  refundsOf?(paymentIntentId: string): Promise<Array<{ id: string; status: string; amountMinor: number }>>;
  /** v0.18.223 (contract.json#cardPayments): ride fares by card / Apple Pay. Optional: the fee-only fakes leave them out (card off). */
  readonly card?: StripeCardApi;
}

/** One Stripe API version for every call (Fable security 7). */
export const STRIPE_API_VERSION = "2024-06-20";
/** Fable security 9: the card statement reads "MOVERA RIDE" (the account's descriptor MOVERA + this suffix). */
export const STATEMENT_SUFFIX = "RIDE";

/** A PaymentIntent's state as the card flows read it (requires_capture = held; succeeded = charged). */
export type CardIntent = { id: string; status: string; amountMinor: number; clientSecret?: string; /** The card network's last moment to capture (Charge.payment_method_details.card.capture_before). */ captureBefore?: Date; /** Deep audit H2 (settled funds): when the charge's money is available in Movera's Stripe balance (balance_transaction.available_on). */ availableOn?: Date };
/** A Connect account's payout schedule (Stripe settings.payouts.schedule). */
export type PayoutSchedule = { interval: string; delayDays?: number | "minimum"; weeklyAnchor?: string; monthlyAnchor?: number };
/**
 * Fable 2b fix F2: Stripe's settings.payouts.schedule (API 2024-06-20: interval, delay_days, weekly_anchor,
 * monthly_anchor) as a schedule we can set back exactly, or null = unknown. Nothing is defaulted: a missing or other
 * interval, a missing delay_days, a weekly without its weekday or a monthly without its day is unknown.
 */
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
export function parsePayoutSchedule(raw: unknown): PayoutSchedule | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const interval = r["interval"];
  if (interval === "manual") return { interval: "manual" };
  if (interval !== "daily" && interval !== "weekly" && interval !== "monthly") return null;
  const delay = r["delay_days"];
  if (typeof delay !== "number" || !Number.isInteger(delay) || delay < 0) return null;
  if (interval === "weekly") return typeof r["weekly_anchor"] === "string" && WEEKDAYS.includes(r["weekly_anchor"]) ? { interval, delayDays: delay, weeklyAnchor: r["weekly_anchor"] } : null;
  if (interval === "monthly") return typeof r["monthly_anchor"] === "number" && Number.isInteger(r["monthly_anchor"]) && r["monthly_anchor"] >= 1 && r["monthly_anchor"] <= 31 ? { interval, delayDays: delay, monthlyAnchor: r["monthly_anchor"] } : null;
  return { interval, delayDays: delay };
}
/** amountReceivedMinor: what Stripe really took on it (amount_received); absent when Stripe did not say. */
export type StoredIntent = CardIntent & { currency: string; paymentMethodId: string | null; metadata: Record<string, string>; amountReceivedMinor?: number };
/**
 * contract.json#cardPayments (Stripe TEST mode until the owner connects the real account). Holds are manual-capture
 * PaymentIntents; Connect Express with separate charges and transfers. A refused card throws CardDeclined.
 */
export interface StripeCardApi {
  createCustomer(input: { riderId: string; idempotencyKey: string }): Promise<{ id: string }>;
  /** metadata: Radar signals (riderId, the caller's IP) on the setup. */
  createSetupIntent(input: { customerId: string; idempotencyKey: string; metadata?: Record<string, string> }): Promise<{ id: string; clientSecret: string }>;
  createEphemeralKey(input: { customerId: string }): Promise<{ secret: string }>;
  /** Fable security 7: the PaymentSheet's customer access (CustomerSession, mobile payment element, save / remove). */
  createCustomerSession(input: { customerId: string }): Promise<{ clientSecret: string }>;
  /** The platform's available balance in a currency (minor units), for the check before the weekly transfers. */
  availableBalance(currency: string): Promise<number>;
  paymentMethod(id: string): Promise<{ id: string; customerId: string | null; brand: string; last4: string; expMonth?: number; expYear?: number; /** v0.18.226 walletBinding: card.wallet.type (apple_pay / google_pay); absent for a plain card. */ walletType?: string; /** v0.18.226 savedCardBrandLink: the payment method type (card, link, ...). */ type?: string }>;
  detachPaymentMethod(id: string): Promise<void>;
  /** Fable research M6 (GDPR erase): deletes the rider's Stripe customer (and her saved cards at Stripe). Gone = done. */
  deleteCustomer?(customerId: string): Promise<void>;
  /**
   * A manual-capture hold, confirmed now. Without offSession the rider is in the app (booking, route change, switch) and
   * the card is saved for later off-session use (setup_future_usage). Fable security H3 / M2: offSession = the rider is
   * NOT in the app (the hold renewal): off_session=true and no setup_future_usage.
   */
  hold(input: { amountMinor: number; currency: string; customerId: string; paymentMethodId: string; metadata: Record<string, string>; idempotencyKey: string; offSession?: boolean }): Promise<CardIntent>;
  capture(input: { paymentIntentId: string; amountMinor: number; idempotencyKey: string }): Promise<CardIntent>;
  /** An off-session charge on a saved card (the difference above the hold, a debt retry). */
  /** v0.18.228 (contract.json#debtWallet.payNow): offSession false = the rider is in the app (Pay now): no off_session, 3-D Secure may answer requires_action. Default off-session. */
  charge(input: { amountMinor: number; currency: string; customerId: string; paymentMethodId: string; metadata: Record<string, string>; idempotencyKey: string; offSession?: boolean }): Promise<CardIntent>;
  cancel(paymentIntentId: string): Promise<void>;
  retrieveIntent(id: string): Promise<StoredIntent>;
  /** How much of a payment's charge has been given back so far: the number Stripe's message charge.refunded carries. */
  refundedOf(paymentIntentId: string): Promise<{ amountRefundedMinor: number; currency: string }>;
  /** Held (requires_capture / requires_action) PaymentIntents made in the window, for the orphan sweep. */
  openHolds(window: { createdAfter: Date; createdBefore: Date }): Promise<StoredIntent[]>;
  createAccount(input: { driverId: string; country: string; idempotencyKey: string }): Promise<{ id: string }>;
  accountLink(input: { accountId: string; refreshUrl: string; returnUrl: string }): Promise<{ url: string; expiresAt: Date }>;
  /** payoutSchedule (v0.18.226 stripePayouts): the account's settings.payouts.schedule, or null when it is not one we can set back (parsePayoutSchedule). */
  /** raw: Stripe's account object as read (its external_accounts are the bank baseline, bankChange.ts baselineFromAccount). */
  account(id: string): Promise<{ payoutsEnabled: boolean; payoutSchedule: PayoutSchedule | null; raw?: Record<string, unknown> }>;
  /**
   * v0.18.226 (contract.json#payoutHold.bankChange.stripePayouts): sets a Connect account's payout schedule (one POST).
   * Used to hold Stripe's own payouts during a bank change pause and to set the stored original back.
   */
  setPayoutSchedule(input: { accountId: string; schedule: PayoutSchedule; idempotencyKey: string }): Promise<void>;
  transfer(input: { amountMinor: number; currency: string; destination: string; metadata: Record<string, string>; idempotencyKey: string; transferGroup?: string }): Promise<{ id: string }>;
  /**
   * Fable deep audit C1: a PaymentIntent made with metadata op = this card_ops key (search), or null. Stripe's search
   * index can lag about 1 minute behind a new PaymentIntent; the outbox only searches for rows older than 20 h
   * (cardOps.RECHECK_AFTER_MS), so that lag never hides a charge it made.
   */
  findIntentByOp(opKey: string): Promise<StoredIntent | null>;
  /** Fable deep audit C1: the transfer made with transfer_group = this card_ops key, or null. */
  findTransferByGroup(group: string): Promise<{ id: string } | null>;
  reverseTransfer(input: { transferId: string; amountMinor: number; idempotencyKey: string }): Promise<{ id: string }>;
}

/** The Stripe client from the server env, or null (off) unless stripeKeyStatus gives test or live. */
export function stripeFromEnv(env: StripeEnv, fetcher: typeof fetch = fetch): StripeApi | null {
  const status = stripeKeyStatus(env);
  if (status.mode === "off") return null;
  return stripeHttp(status.mode, env.STRIPE_SECRET_KEY!, env.STRIPE_PUBLISHABLE_KEY!, env.STRIPE_WEBHOOK_SECRET!, fetcher, env.MOVERA_ENV ?? "production");
}

/**
 * Fable security M8: Stripe's 401 / 403 (the key was refused or lacks a right) is remembered here; the card job's health
 * check (cardHealth.ts) turns it into one admin alert.
 */
let authRefusedAt: Date | null = null;
/** The longest Retry-After waited before the one retry of a Stripe call. */
export const RETRY_WAIT_MAX_MS = 5_000;
export const stripeAuthRefusedAt = (): Date | null => authRefusedAt;
export const clearStripeAuthRefused = (): void => {
  authRefusedAt = null;
};

/**
 * Fable security M8: one Stripe HTTP call. A failure is logged with the status, Stripe's error type and code and its
 * request id (never the body: it can hold card or person data). 429 and 5xx are tried ONCE more with the same
 * idempotency key (Stripe answers a repeated key the same, so nothing is done twice).
 */
async function stripeCall(fetcher: typeof fetch, path: string, init: RequestInit): Promise<{ res: Response; body: Record<string, unknown> }> {
  // Fable follow-up: only a call that cannot do a thing twice is tried again: a read, a delete, or a write with an
  // idempotency key (Stripe answers the repeated key the same).
  const method = init.method ?? "GET";
  const headers = (init.headers ?? {}) as Record<string, string>;
  const repeatable = method === "GET" || method === "DELETE" || Boolean(headers["idempotency-key"]);
  for (let attempt = 1; ; attempt++) {
    const res = await fetcher(`https://api.stripe.com/v1/${path}`, { ...init, signal: AbortSignal.timeout(15_000) });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) return { res, body };
    const error = (body["error"] ?? {}) as Record<string, unknown>;
    console.warn(JSON.stringify({ msg: "stripe: request failed", method: init.method ?? "GET", path: path.split("?")[0]!.split("/")[0], status: res.status, type: error["type"] ?? null, code: error["code"] ?? null, declineCode: error["decline_code"] ?? null, requestId: res.headers.get("request-id"), attempt }));
    if (res.status === 401 || res.status === 403) authRefusedAt = new Date();
    if (repeatable && attempt < 2 && (res.status === 429 || res.status >= 500)) {
      // Fable follow-up: Stripe's Retry-After (seconds) is waited, at most RETRY_WAIT_MAX_MS.
      const after = Number(res.headers.get("retry-after"));
      if (Number.isFinite(after) && after > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(after * 1000, RETRY_WAIT_MAX_MS)));
      continue;
    }
    return { res, body };
  }
}

function stripeHttp(mode: StripeMode, secret: string, publishableKey: string, webhookSecret: string, fetcher: typeof fetch, envTag?: string): StripeApi {
  const post = async (path: string, form: Record<string, string>, idempotencyKey?: string) => {
    const { res, body } = await stripeCall(fetcher, path, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/x-www-form-urlencoded", "stripe-version": STRIPE_API_VERSION, ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      body: new URLSearchParams(form).toString(),
    });
    if (!res.ok) {
      const error = (body["error"] ?? {}) as Record<string, unknown>;
      const code = String(error["code"] ?? "");
      if (code === "charge_already_refunded") throw new AlreadyRefunded();
      if (res.status === 402 || error["type"] === "card_error") throw new CardDeclined(String(error["decline_code"] ?? code ?? "card_declined"), typeof error["advice_code"] === "string" ? error["advice_code"] : undefined);
      if (res.status === 400 && error["type"] === "invalid_request_error") throw new StripeRefused(code || "invalid_request");
      throw new ApiError("unavailable", "The card payment service did not answer.", { reason: "payments_unavailable" });
    }
    return body;
  };
  // known404: a read of ONE payment object. Stripe's 404 there is an answer (it does not exist), never an outage to retry.
  const get = async (path: string, known404 = false) => {
    const { res, body } = await stripeCall(fetcher, path, { headers: { authorization: `Bearer ${secret}`, "stripe-version": STRIPE_API_VERSION } });
    if (known404 && res.status === 404) throw new StripeRefused("resource_missing");
    if (!res.ok) throw new ApiError("unavailable", "The card payment service did not answer.", { reason: "payments_unavailable" });
    return body;
  };
  const del = async (path: string) => {
    const { res } = await stripeCall(fetcher, path, { method: "DELETE", headers: { authorization: `Bearer ${secret}`, "stripe-version": STRIPE_API_VERSION } });
    // Already deleted (404 resource_missing) is the same result: the customer is gone.
    if (!res.ok && res.status !== 404) throw new ApiError("unavailable", "The card payment service did not answer.", { reason: "payments_unavailable" });
  };
  const captureBeforeOf = (pi: Record<string, unknown>): Date | null => {
    const charge = pi["latest_charge"];
    const card = charge && typeof charge === "object" ? (((charge as Record<string, unknown>)["payment_method_details"] as Record<string, unknown> | undefined)?.["card"] as Record<string, unknown> | undefined) : undefined;
    const at = Number(card?.["capture_before"]);
    return Number.isFinite(at) && at > 0 ? new Date(at * 1000) : null;
  };
  const availableOnOf = (pi: Record<string, unknown>): Date | null => {
    const charge = pi["latest_charge"];
    const bt = charge && typeof charge === "object" ? (charge as Record<string, unknown>)["balance_transaction"] : undefined;
    const at = bt && typeof bt === "object" ? Number((bt as Record<string, unknown>)["available_on"]) : NaN;
    return Number.isFinite(at) && at > 0 ? new Date(at * 1000) : null;
  };
  const intent = (pi: Record<string, unknown>): CardIntent => {
    const before = captureBeforeOf(pi);
    const availableOn = availableOnOf(pi);
    return { id: String(pi["id"]), status: String(pi["status"]), amountMinor: Number(pi["amount"]), ...(pi["client_secret"] ? { clientSecret: String(pi["client_secret"]) } : {}), ...(before ? { captureBefore: before } : {}), ...(availableOn ? { availableOn } : {}) };
  };
  const stored = (pi: Record<string, unknown>): StoredIntent => ({ ...intent(pi), ...(typeof pi["amount_received"] === "number" ? { amountReceivedMinor: pi["amount_received"] } : {}), currency: String(pi["currency"] ?? "").toUpperCase(), paymentMethodId: pi["payment_method"] ? String(pi["payment_method"]) : null, metadata: (pi["metadata"] ?? {}) as Record<string, string> });
  const meta = (form: Record<string, string>, metadata: Record<string, string>) => {
    for (const [k, v] of Object.entries(metadata)) form[`metadata[${k}]`] = v;
    return form;
  };
  const card: StripeCardApi = {
    async createCustomer({ riderId, idempotencyKey }) {
      return { id: String((await post("customers", { "metadata[riderId]": riderId }, idempotencyKey))["id"]) };
    },
    async createSetupIntent({ customerId, idempotencyKey, metadata }) {
      const si = await post("setup_intents", { customer: customerId, usage: "off_session", "payment_method_types[0]": "card", ...(metadata ? Object.fromEntries(Object.entries(metadata).map(([k, v]) => [`metadata[${k}]`, v])) : {}) }, idempotencyKey);
      return { id: String(si["id"]), clientSecret: String(si["client_secret"]) };
    },
    async createEphemeralKey({ customerId }) {
      const res = await fetcher("https://api.stripe.com/v1/ephemeral_keys", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/x-www-form-urlencoded", "stripe-version": STRIPE_API_VERSION },
        body: new URLSearchParams({ customer: customerId }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw new ApiError("unavailable", "The card payment service did not answer.", { reason: "payments_unavailable" });
      return { secret: String(body["secret"]) };
    },
    async paymentMethod(id) {
      const pm = await get(`payment_methods/${encodeURIComponent(id)}`, true);
      const c = (pm["card"] ?? {}) as Record<string, unknown>;
      const type = typeof pm["type"] === "string" ? pm["type"] : undefined;
      const wallet = (c["wallet"] as Record<string, unknown> | null | undefined)?.["type"];
      // v0.18.226 savedCardBrandLink: a Link payment method has no card object; its brand is "link" (was "card").
      const brand = typeof c["brand"] === "string" ? c["brand"] : type === "link" ? "link" : "card";
      return { id: String(pm["id"]), customerId: pm["customer"] ? String(pm["customer"]) : null, brand, last4: String(c["last4"] ?? "0000"), ...(typeof c["exp_month"] === "number" ? { expMonth: c["exp_month"] } : {}), ...(typeof c["exp_year"] === "number" ? { expYear: c["exp_year"] } : {}), ...(type ? { type } : {}), ...(typeof wallet === "string" ? { walletType: wallet } : {}) };
    },
    async detachPaymentMethod(id) {
      await post(`payment_methods/${encodeURIComponent(id)}/detach`, {});
    },
    async deleteCustomer(customerId) {
      await del(`customers/${encodeURIComponent(customerId)}`);
    },
    async hold({ amountMinor, currency, customerId, paymentMethodId, metadata, idempotencyKey, offSession }) {
      // Fable security 1, 2, 9: saved for later off-session charges (extra above the hold, debt retries, re-hold), the
      // network's capture deadline read back (capture_before), and "RIDE" after the account's descriptor (MOVERA RIDE).
      // Fable security H3 / M2: a hold made while the rider is not in the app (renewal) is off_session, never a setup.
      const usage: Record<string, string> = offSession ? { off_session: "true" } : { setup_future_usage: "off_session" };
      // Fable security M11: every hold names this server's environment (the orphan sweep cancels only its own).
      const form = meta({ amount: String(amountMinor), currency: currency.toLowerCase(), customer: customerId, payment_method: paymentMethodId, capture_method: "manual", confirm: "true", ...usage, statement_descriptor_suffix: STATEMENT_SUFFIX, "expand[]": "latest_charge", "automatic_payment_methods[enabled]": "true", "automatic_payment_methods[allow_redirects]": "never" }, { ...(envTag ? { env: envTag } : {}), ...metadata });
      return intent(await post("payment_intents", form, idempotencyKey));
    },
    async capture({ paymentIntentId, amountMinor, idempotencyKey }) {
      return intent(await post(`payment_intents/${encodeURIComponent(paymentIntentId)}/capture`, { amount_to_capture: String(amountMinor), "expand[]": "latest_charge.balance_transaction" }, idempotencyKey));
    },
    async charge({ amountMinor, currency, customerId, paymentMethodId, metadata, idempotencyKey, offSession }) {
      // v0.18.228 (debtWallet.payNow): an on-session charge (the rider is in the app) may ask for 3-D Secure (requires_action).
      const session: Record<string, string> = offSession === false ? { "automatic_payment_methods[enabled]": "true", "automatic_payment_methods[allow_redirects]": "never" } : { off_session: "true" };
      const form = meta({ amount: String(amountMinor), currency: currency.toLowerCase(), customer: customerId, payment_method: paymentMethodId, ...session, confirm: "true", statement_descriptor_suffix: STATEMENT_SUFFIX, "expand[]": "latest_charge.balance_transaction" }, metadata);
      return intent(await post("payment_intents", form, idempotencyKey));
    },
    async cancel(paymentIntentId) {
      // Fable security 12: one key per intent, so a repeated cancel is the same request.
      await post(`payment_intents/${encodeURIComponent(paymentIntentId)}/cancel`, {}, `cancel:${paymentIntentId}`);
    },
    async createCustomerSession({ customerId }) {
      const form = {
        customer: customerId,
        "components[mobile_payment_element][enabled]": "true",
        "components[mobile_payment_element][features][payment_method_save]": "enabled",
        "components[mobile_payment_element][features][payment_method_remove]": "enabled",
        "components[mobile_payment_element][features][payment_method_redisplay]": "enabled",
      };
      return { clientSecret: String((await post("customer_sessions", form))["client_secret"]) };
    },
    async availableBalance(currency) {
      const list = (await get("balance"))["available"];
      const row = (Array.isArray(list) ? (list as Array<Record<string, unknown>>) : []).find((b) => String(b["currency"]).toUpperCase() === currency.toUpperCase());
      return Number(row?.["amount"] ?? 0);
    },
    async retrieveIntent(id) {
      return stored(await get(`payment_intents/${encodeURIComponent(id)}`, true));
    },
    async refundedOf(id) {
      const pi = await get(`payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge`, true);
      const charge = (pi["latest_charge"] ?? {}) as Record<string, unknown>;
      return { amountRefundedMinor: Number(charge["amount_refunded"] ?? 0), currency: String(charge["currency"] ?? "").toUpperCase() };
    },
    async openHolds({ createdAfter, createdBefore }) {
      // Fable money fix 2: every page (starting_after), not only the first 100.
      const out: StoredIntent[] = [];
      let after: string | null = null;
      for (let page = 0; page < 1000; page++) {
        const q = new URLSearchParams({ limit: "100", "created[gte]": String(Math.floor(createdAfter.getTime() / 1000)), "created[lte]": String(Math.floor(createdBefore.getTime() / 1000)), ...(after ? { starting_after: after } : {}) });
        const body = await get(`payment_intents?${q.toString()}`);
        const list = Array.isArray(body["data"]) ? (body["data"] as Array<Record<string, unknown>>) : [];
        for (const p of list.map(stored)) if (p.status === "requires_capture" || p.status === "requires_action") out.push(p);
        if (body["has_more"] !== true || list.length === 0) break;
        after = String(list[list.length - 1]!["id"]);
      }
      return out;
    },
    async createAccount({ driverId, country, idempotencyKey }) {
      const form = { type: "express", country, "capabilities[transfers][requested]": "true", "metadata[driverId]": driverId };
      return { id: String((await post("accounts", form, idempotencyKey))["id"]) };
    },
    async accountLink({ accountId, refreshUrl, returnUrl }) {
      const link = await post("account_links", { account: accountId, refresh_url: refreshUrl, return_url: returnUrl, type: "account_onboarding" });
      return { url: String(link["url"]), expiresAt: new Date(Number(link["expires_at"]) * 1000) };
    },
    async account(id) {
      const body = await get(`accounts/${encodeURIComponent(id)}`);
      const schedule = (((body["settings"] ?? {}) as Record<string, Record<string, unknown>>)["payouts"] ?? {})["schedule"];
      return { payoutsEnabled: body["payouts_enabled"] === true, payoutSchedule: parsePayoutSchedule(schedule), raw: body };
    },
    async setPayoutSchedule({ accountId, schedule, idempotencyKey }) {
      const path = `accounts/${encodeURIComponent(accountId)}`;
      const form: Record<string, string> = { "settings[payouts][schedule][interval]": schedule.interval };
      if (schedule.interval !== "manual") form["settings[payouts][schedule][delay_days]"] = schedule.delayDays === undefined ? "minimum" : String(schedule.delayDays);
      if (schedule.interval === "weekly" && schedule.weeklyAnchor) form["settings[payouts][schedule][weekly_anchor]"] = schedule.weeklyAnchor;
      if (schedule.interval === "monthly" && schedule.monthlyAnchor !== undefined) form["settings[payouts][schedule][monthly_anchor]"] = String(schedule.monthlyAnchor);
      await post(path, form, idempotencyKey);
    },
    async transfer({ amountMinor, currency, destination, metadata, idempotencyKey, transferGroup }) {
      return { id: String((await post("transfers", meta({ amount: String(amountMinor), currency: currency.toLowerCase(), destination, ...(transferGroup ? { transfer_group: transferGroup } : {}) }, metadata), idempotencyKey))["id"]) };
    },
    async findIntentByOp(opKey) {
      const q = new URLSearchParams({ query: `metadata['op']:'${opKey.replace(/'/g, "")}'`, limit: "1" });
      const list = (await get(`payment_intents/search?${q.toString()}`))["data"];
      const first = Array.isArray(list) ? (list as Array<Record<string, unknown>>)[0] : undefined;
      return first ? stored(first) : null;
    },
    async findTransferByGroup(group) {
      const q = new URLSearchParams({ transfer_group: group, limit: "1" });
      const list = (await get(`transfers?${q.toString()}`))["data"];
      const first = Array.isArray(list) ? (list as Array<Record<string, unknown>>)[0] : undefined;
      return first ? { id: String(first["id"]) } : null;
    },
    async reverseTransfer({ transferId, amountMinor, idempotencyKey }) {
      return { id: String((await post(`transfers/${encodeURIComponent(transferId)}/reversals`, { amount: String(amountMinor) }, idempotencyKey))["id"]) };
    },
  };
  return {
    mode,
    ...(envTag ? { envTag } : {}),
    publishableKey,
    webhookSecret,
    card,
    async createPaymentIntent({ amountMinor, currency, metadata, idempotencyKey }) {
      const form: Record<string, string> = { amount: String(amountMinor), currency: currency.toLowerCase(), "automatic_payment_methods[enabled]": "true" };
      for (const [k, v] of Object.entries(metadata)) form[`metadata[${k}]`] = v;
      const pi = await post("payment_intents", form, idempotencyKey);
      return { id: String(pi["id"]), clientSecret: String(pi["client_secret"]), amountMinor: Number(pi["amount"]), currency: String(pi["currency"]).toUpperCase(), status: String(pi["status"]) };
    },
    async cancelPaymentIntent(id) {
      await post(`payment_intents/${encodeURIComponent(id)}/cancel`, {});
    },
    async refund({ paymentIntentId, idempotencyKey, amountMinor, metadata }) {
      try {
        const r = await post("refunds", meta({ payment_intent: paymentIntentId, ...(amountMinor !== undefined ? { amount: String(amountMinor) } : {}) }, metadata ?? {}), idempotencyKey);
        return { id: String(r["id"]), ...(r["status"] ? { status: String(r["status"]) } : {}) };
      } catch (e) {
        // Money review (5): a refund already done (e.g. a first try whose database step rolled back) counts as done.
        if (e instanceof AlreadyRefunded) return { id: "already_refunded" };
        throw e;
      }
    },
    async findRefundByOp(paymentIntentId, opKey) {
      const list = await get(`refunds?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`);
      const found = ((list["data"] ?? []) as Array<Record<string, unknown>>).find((r) => ((r["metadata"] ?? {}) as Record<string, unknown>)["op"] === opKey);
      return found ? { id: String(found["id"]), ...(found["status"] ? { status: String(found["status"]) } : {}) } : null;
    },
    async refundStatus(refundId) {
      const r = await get(`refunds/${encodeURIComponent(refundId)}`, true);
      return { id: String(r["id"]), status: String(r["status"]) };
    },
    async refundsOf(paymentIntentId) {
      const list = await get(`refunds?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`);
      return ((list["data"] ?? []) as Array<Record<string, unknown>>).map((r) => ({ id: String(r["id"]), status: String(r["status"]), amountMinor: Number(r["amount"] ?? 0) }));
    },
  };
}

/**
 * v0.18.223 (cardPayments.testMode; Fable 2026-12-14 item 8): a server copy outside production never starts with a live
 * secret key. main.ts calls this before anything else (buildApp itself only turns Stripe off, as stripeFees.status says).
 */
export function refuseLiveKeysOutsideProduction(env: StripeEnv): void {
  // Fable 2 M9: only an EXPLICIT MOVERA_ENV=production may hold a live key (secret sk_live_ or restricted rk_live_); an
  // unset MOVERA_ENV is not production here (main.ts passes the raw variable, before the env default is applied).
  const production = env.MOVERA_ENV === "production";
  const key = env.STRIPE_SECRET_KEY ?? "";
  if (!production && (key.startsWith("sk_live_") || key.startsWith("rk_live_"))) throw new Error("A live Stripe secret key (sk_live_ / rk_live_) is set outside production: refused to start.");
}

/** Off (stripeKeyStatus not test or live): the Stripe routes answer 503 payments_unavailable. */
export function needStripe(stripe: StripeApi | null | undefined): StripeApi {
  if (!stripe) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  return stripe;
}

export const SIGNATURE_TOLERANCE_S = 300;
/**
 * Stripe's webhook signature: header "t=<unix>,v1=<hex>[,v1=…]", v1 = HMAC-SHA256(secret, "<t>.<raw body>"). True only
 * for a matching v1 and t at most SIGNATURE_TOLERANCE_S from now.
 */
export function verifyStripeSignature(rawBody: string, header: string | undefined, secret: string, now: Date): boolean {
  // Fable security M9 (rotation): the secret setting may hold a comma-separated list (new first, the old one kept until
  // Stripe no longer signs with it); any one of them verifies.
  const secrets = secret.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (secrets.length > 1) return secrets.some((one) => verifyStripeSignature(rawBody, header, one, now));
  secret = secrets[0] ?? "";
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("=", 2) as [string, string | undefined]);
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  if (!Number.isInteger(t) || Math.abs(now.getTime() / 1000 - t) > SIGNATURE_TOLERANCE_S) return false;
  const want = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  return parts.some(([k, v]) => {
    if (k !== "v1" || !v || !/^[0-9a-f]{64}$/.test(v)) return false;
    return timingSafeEqual(Buffer.from(v, "hex"), want);
  });
}

/** For tests and tools: the header Stripe would send for this body. */
export function stripeSignatureHeader(rawBody: string, secret: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex")}`;
}

export type StripeEvent = { id: string; type: string; livemode?: unknown; account?: string; data: { object: Record<string, unknown> } };

/**
 * Money review (4): when what a payment pays for stops being owed another way (Mark as paid, waive, paid with a ride),
 * its open PaymentIntents become canceled here and lose their client secret. The webhook still takes money that
 * arrives for one, flagged paidTwice for the admin to refund.
 */
export async function closeOpenIntents(trx: Trx, purpose: StripePurpose, refIds: readonly string[]): Promise<void> {
  if (refIds.length === 0) return;
  await trx.updateTable("stripe_payments").set({ status: "canceled", client_secret: null }).where("purpose", "=", purpose).where("ref_id", "in", [...refIds]).where("status", "in", [...OPEN_STATUSES]).execute();
}
