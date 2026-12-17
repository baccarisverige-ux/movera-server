import { contract } from "../contract/contract.js";
import { badRequest } from "../http/errors.js";
import { isCardMethod } from "./cardZone.js";

/**
 * v0.18.229 P2 step K (contract.json#appPaymentMethods; owner order 2026-12-16, Fable K0 ruling): Klarna, Revolut Pay and
 * Link as payment methods. Each has its own country switch (CountryRules.appPaymentMethods on the country standard,
 * default OFF) AND a server readiness value (all false in this version), so nothing a rider can reach changes until a
 * later server release marks a method ready after a recorded Stripe test-mode run. The hold flow (redirect, capture,
 * renewal) is a later step (K2b). A leaf module: finish.ts, config, the projection, the streams and offers read it.
 */
type Countries = Record<string, string[]>;
const A = (contract as unknown as {
  appPaymentMethods: {
    since: string;
    methods: string[];
    support: Record<string, Countries>;
    ready: Record<string, Record<string, boolean>>;
    approveWait: { default: number; min: number; max: number };
  };
}).appPaymentMethods;

/** The X-Contract-Version a rider app needs to be offered the methods (missing or older: left out). */
export const APP_METHODS_SINCE: string = A.since;
export const APP_METHODS: readonly string[] = A.methods;
/** Where Stripe offers each method on paper (country of the platform account → currencies). A server constant. */
export const APP_SUPPORT: Readonly<Record<string, Countries>> = A.support;
export const APPROVE_WAIT = A.approveWait;

export const isAppMethod = (method: string | null | undefined): boolean => APP_METHODS.includes(method ?? "");
/** Paid in the app: a card method (card, Apple Pay, Google Pay) or an app method. Never pay in car. */
export const isPaidInApp = (method: string | null | undefined): boolean => isCardMethod(method) || isAppMethod(method);

/** Offered by the payment company in this country (and, when given, in this currency). */
export function appMethodSupported(method: string, country: string | null | undefined, currency?: string | null): boolean {
  const currencies = APP_SUPPORT[method]?.[country ?? ""];
  if (!currencies) return false;
  return currency === undefined || currencies.includes(currency ?? "");
}

/**
 * Tests only (like setCardStripe): a readiness table in place of the released one, null = the released one. No file in
 * src calls it (test/payments/app_methods_229.test.ts proves it); a server release changes readiness, never an admin.
 */
let readyForTests: Record<string, Record<string, boolean>> | null = null;
export function setAppMethodReadyForTests(ready: Record<string, Record<string, boolean>> | null): void {
  readyForTests = ready;
}

/** The payment test of the method was done in this country (contract.json#appPaymentMethods.readiness). */
export function appMethodReady(method: string, country: string | null | undefined): boolean {
  return (readyForTests ?? A.ready)[method]?.[country ?? ""] === true;
}

/** The country switches of a country_rules document (country standard): missing or anything but true = off. */
export function appSwitchesOf(countryRules: unknown): Record<string, boolean> {
  const raw = (countryRules as { appPaymentMethods?: Record<string, { enabled?: unknown } | undefined> } | null | undefined)?.appPaymentMethods;
  return Object.fromEntries(APP_METHODS.map((m) => [m, raw?.[m]?.enabled === true]));
}

const wholeInRange = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= APPROVE_WAIT.min && value <= APPROVE_WAIT.max;

/** CountryRules.appPaymentMethods.approveWaitSeconds (country standard): whole seconds 30-600, else the default 120. */
export function approveWaitSecondsOf(countryRules: unknown): number {
  const raw = (countryRules as { appPaymentMethods?: { approveWaitSeconds?: unknown } } | null | undefined)?.appPaymentMethods?.approveWaitSeconds;
  return wholeInRange(raw) ? raw : APPROVE_WAIT.default;
}

/** GET /admin/config/country_rules: { klarna|revolut_pay|link: { supported, ready } } for the admin's lock reason. */
export function appPaymentMethodsStatus(country: string | null | undefined): Record<string, { supported: boolean; ready: boolean }> {
  return Object.fromEntries(APP_METHODS.map((m) => [m, { supported: appMethodSupported(m, country), ready: appMethodSupported(m, country) && appMethodReady(m, country) }]));
}

/**
 * Save / publish check of CountryRules.appPaymentMethods (config/service.ts checkDocument), before the schema (which
 * answers any other shape with invalid_document): the wait out of range, then a switch turned on where the method is not
 * offered, then where its payment test is not done. enabled false is always accepted.
 */
export function checkAppPaymentMethods(country: string | null | undefined, document: unknown): void {
  const set = (document as { appPaymentMethods?: unknown } | null | undefined)?.appPaymentMethods;
  if (set === undefined || set === null || typeof set !== "object" || Array.isArray(set)) return;
  const raw = set as Record<string, unknown>;
  if ("approveWaitSeconds" in raw && !wholeInRange(raw["approveWaitSeconds"])) {
    throw badRequest(`The approval wait must be a whole number of seconds from ${APPROVE_WAIT.min} to ${APPROVE_WAIT.max}.`, "approve_wait_out_of_range");
  }
  for (const m of APP_METHODS) {
    if ((raw[m] as { enabled?: unknown } | undefined)?.enabled !== true) continue;
    if (!appMethodSupported(m, country)) throw badRequest("The payment company does not offer this method in this country.", "payment_method_not_supported_here");
    if (!appMethodReady(m, country)) throw badRequest("Not ready: the payment test for this method has not been done.", "payment_method_not_ready");
  }
}

/**
 * What decides if an app method is served in a zone (contract.json#appPaymentMethods.served). K2c (Fable ruling): the
 * zone's own paymentMethods list is NOT a condition; the country switch is the one switch per method and the zone's card
 * switch is the per-zone off.
 */
export type AppServeInput = { switches: Record<string, boolean>; country: string | null | undefined; currency: string | null | undefined; cardOn: boolean; stripe: boolean };

/** True when ALL hold: switch on, supported for the zone's currency, ready, zone card switch on (never cash-only), Stripe. */
export function appMethodServed(method: string, input: AppServeInput): boolean {
  return isAppMethod(method) && input.switches[method] === true && appMethodSupported(method, input.country, input.currency ?? null) && appMethodReady(method, input.country) && input.cardOn && input.stripe;
}

/**
 * contract.json#appPaymentMethods.viewers: the driver and the rider read paymentMethod "card" for an app method (so an
 * older app shows "Paid by card – collect nothing", never a cash screen) plus appPaymentMethod with the real id; the
 * admin always reads the real id.
 */
export function viewerPaymentMethod(method: string, viewer: "rider" | "driver" | "admin"): string {
  return viewer !== "admin" && isAppMethod(method) ? "card" : method;
}

/** The optional appPaymentMethod field of a driver / rider view ({} for the admin and for every other method). */
export function appPaymentMethodField(method: string, viewer: "rider" | "driver" | "admin"): { appPaymentMethod?: string } {
  return viewer !== "admin" && isAppMethod(method) ? { appPaymentMethod: method } : {};
}

/** A stored (admin) projection or an offer, as the driver / rider sees it: "card" + appPaymentMethod for an app method. */
export function aliasAppMethod(view: Record<string, unknown>, viewer: "rider" | "driver"): Record<string, unknown> {
  const method = view["paymentMethod"];
  if (typeof method !== "string" || !isAppMethod(method)) return view;
  return { ...view, paymentMethod: viewerPaymentMethod(method, viewer), ...appPaymentMethodField(method, viewer) };
}
