import { contract } from "../contract/contract.js";
import type { Executor } from "../db/db.js";

/**
 * v0.18.223 (contract.json#cardPayments.zoneSwitch / served; RULED-HIDE-PAYMENTS): card and Apple Pay are taken in a
 * zone only when its own document says cardPayments.on true (missing = OFF), the country is not cash only (TN) and the
 * server has Stripe. A leaf module: finish.ts, config and the card flows read the same rule.
 */
const CP = (contract as unknown as { cardPayments: { cashOnlyCountries: string[]; defaults: { on: boolean; holdPercent: number; holdPercentMin: number; holdPercentMax: number } } }).cardPayments;

/** Owner 2026-12-14: Google Pay is back for the launch; it is taken exactly like Apple Pay (a one-time pm_ from the wallet sheet). */
export const CARD_METHODS: readonly string[] = ["card", "apple_pay", "google_pay"];
export const CASH_ONLY_COUNTRIES: readonly string[] = CP.cashOnlyCountries;
export const CARD_DEFAULTS = CP.defaults;
export const isCardMethod = (method: string | null | undefined): boolean => CARD_METHODS.includes(method ?? "");

/**
 * contract.json#cardPayments.laterRides. RULE MONEY (contract 0.18.279): CLOSED as the server starts, in every zone, also
 * one that takes cards for rides now; a deploy opens nothing. A ride booked for later is then only paid in the car. The
 * code for card, Apple Pay and Google Pay is ready (0.18.277, 0.18.278); only the owner opens it. A ride that already
 * has one of them (`has`) keeps its rules: the same card again, or a change to another one.
 */
let laterRideCards = false;
/** Tests only: the opened rule is tested too. */
export const setLaterRideCards = (open: boolean): void => void (laterRideCards = open);
export type RideAsk = { kind: string; has?: string | null };
export const laterRideRefuses = (ride: RideAsk | undefined, method: string): boolean => !laterRideCards && ride?.kind === "scheduled" && isCardMethod(method) && !isCardMethod(ride.has);

export type CardSettings = { on: boolean; holdPercent: number };

/** RiderAppConfig / DriverAppConfig.cardPayments of a zone document, with the defaults; always off in a cash-only country. */
export function cardSettingsOf(doc: unknown, country: string | null | undefined): CardSettings {
  const raw = (doc as { cardPayments?: { on?: unknown; holdPercent?: unknown } } | null | undefined)?.cardPayments ?? {};
  const pct = raw.holdPercent;
  const holdPercent = typeof pct === "number" && Number.isInteger(pct) && pct >= CP.defaults.holdPercentMin && pct <= CP.defaults.holdPercentMax ? pct : CP.defaults.holdPercent;
  const on = raw.on === true && !CASH_ONLY_COUNTRIES.includes(country ?? "");
  return { on, holdPercent };
}

/** contract.json#cardPayments.hold: ceil(price × (100 + holdPercent) / 100), in minor units. */
export const holdAmountOf = (priceMinor: number, holdPercent: number): number => Math.ceil((priceMinor * (100 + holdPercent)) / 100);

/** The admin's publish: 400 card_payments_cash_only when cardPayments.on is true in a cash-only country. */
export function cardPublishProblem(doc: unknown, country: string | null | undefined): string | null {
  return cardOnIn(doc) && CASH_ONLY_COUNTRIES.includes(country ?? "") ? "card_payments_cash_only" : null;
}

/** The raw switch of a rider / driver app document: cardPayments.on === true (missing = OFF). The ONE read of it. */
export const cardOnIn = (doc: unknown): boolean => (doc as { cardPayments?: { on?: unknown } } | null | undefined)?.cardPayments?.on === true;

/** v0.18.226 P1 step 8 (Fable A6, contract.json#cardPayments.cardNeedsTwoFactor): any live rider / driver app document (zones and standards) with card ON. */
export async function anyCardOnLive(ex: Executor): Promise<boolean> {
  const rows = await ex.selectFrom("config_live").select("document").where("doc", "in", ["rider_app_config", "driver_app_config"]).execute();
  return rows.some((r) => cardOnIn(r.document));
}
