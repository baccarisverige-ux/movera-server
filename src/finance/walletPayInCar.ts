import { liveDocument, standardKey } from "../config/service.js";
import type { Executor } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { zoneCountry } from "../notifications/noticeLanguage.js";

/**
 * Rider wallet on pay-in-car trips (Rules plan/WALLET-STEPS-S2.md b1, owner 2026-12-09; stacked on Lane B's Movera
 * credit ledger, v0.18.209). The rider's Movera balance pays first (per ride: CreateTripRequest.useWalletBalance, alias of
 * walletFirst, default ON; a negative balance forces it ON); the rider pays fare − Movera discount − wallet part in the
 * car (min 0). The setting money.wallet.enabled = CountryRules.wallet.enabled of the country standard (default OFF
 * everywhere) turns on only the driver's credit: the wallet part is written as a movera_credit entry with source wallet in
 * the paid end's transaction. OFF = today's behaviour exactly (the wallet still lowers the cash, no credit entry).
 */

/** CountryRules.wallet.enabled of the zone's country standard (a zone's own value is ignored); false when unset. */
export async function walletCreditOn(ex: Executor, zoneId: string | null): Promise<boolean> {
  const country = await zoneCountry(ex, zoneId);
  if (!country) return false;
  const doc = (await liveDocument<{ wallet?: { enabled?: unknown } }>(ex, "country_rules", standardKey(country)))?.document;
  return doc?.wallet?.enabled === true;
}

/**
 * The wallet part Movera credits the driver at a paid end: the wallet part of a pay-in-car trip whose booking kept the
 * setting ON (BookingRules.walletCredit, fixed at booking like every booking rule); 0 otherwise.
 */
export function walletCreditOf(trip: Pick<TripRow, "payment_method" | "booking_rules" | "wallet_applied_minor">): number {
  if (trip.payment_method !== "cash") return 0;
  if ((trip.booking_rules as { walletCredit?: boolean } | null)?.walletCredit !== true) return 0;
  return Math.max(0, Number(trip.wallet_applied_minor ?? 0));
}
