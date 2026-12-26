import { moneyText } from "../rules/money.js";
import { z } from "zod";
import type { Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { notify } from "../notifications/service.js";
import { liveDocument, standardKey } from "../config/service.js";
import { creditWallet } from "./wallet.js";
import { audit } from "../admin/audit.js";
import { adminRiderView, riderInZones, riderWallets, zonesOf } from "../admin/lists.js";
import { pickNoticeLanguage, textLanguage } from "../notifications/noticeLanguage.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { COUNTRY_WALLET_CURRENCY, riderPlace } from "./place.js";

/**
 * v0.18.39 A2 (owner G12 Q5 "Real credit + limit", Q-D "Max 250 euro and equivalent", build-spec Q1 "One admin
 * always", Q2 "One button on rider page"; contract.json#walletCredit): POST /admin/riders/{riderId}/wallet-credit.
 */
type Money = { amountMinor: number; currency: string };
const WC = (contract as unknown as {
  walletCredit: { defaultMax: Record<string, Money>; reasonMax: number; riderText: Record<string, Record<string, string>> };
}).walletCredit;
const CURRENCY = COUNTRY_WALLET_CURRENCY;
// BQ-A30c: riderPlace moved to ./place.ts (shared with the admin rider view); re-exported for existing callers.
export { riderPlace };

/** v0.18.82 S5 J4 (contract.json#moneyBase.versionGuard, owner 106): the Rider.version the admin last saw; required. */
export const WalletCreditBody = z.object({
  expectedVersion: z.number().int().min(1),
  amount: z.object({ amountMinor: z.number().int().positive(), currency: z.string().regex(/^[A-Z]{3}$/) }),
  reason: z.string().trim().min(1).max(WC.reasonMax),
});

/**
 * CountryRules.walletCreditMax of the COUNTRY (fix job 0, owner A2-1 "Per country, in Pricing"): the country Standard's
 * value (Pricing › Tips & limits), in the country's currency; a zone's own value is ignored; else the contract default.
 */
export async function walletCreditMax(ex: Executor, country: string): Promise<Money | null> {
  const rules = await liveDocument<{ walletCreditMax?: Money }>(ex, "country_rules", standardKey(country));
  const own = rules?.document.walletCreditMax;
  if (own && own.currency === CURRENCY[country] && Number.isInteger(own.amountMinor) && own.amountMinor > 0) return own;
  return WC.defaultMax[country] ?? null;
}

// contract.json#moneyDisplay (owner 2026-11-14): the currency's own format in every language, whole amounts with decimals.
export const amountText = (m: Money, _lang: string) => moneyText(m);

export async function creditRiderWallet(trx: Trx, who: Principal, riderId: string, body: z.infer<typeof WalletCreditBody>, now: Date) {
  const row = await trx.selectFrom("riders").selectAll().where("rider_id", "=", riderId).forUpdate().executeTakeFirst();
  if (!row) throw new ApiError("not_found", "No such rider.", { reason: "rider_not_found" });
  const zones = zonesOf(who);
  if (zones) {
    const seen = await trx.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId).where(riderInZones(zones)).executeTakeFirst();
    if (!seen) throw new ApiError("forbidden", "This rider has not ridden in your zones.", { reason: "zone_out_of_scope" });
  }
  // v0.18.82 S5 J4 (moneyBase.versionGuard, owner 106 "refuse a second click"): checked on the locked rider row, so a
  // second click (another Idempotency-Key, the same version) gets 409 with the fresh rider and writes nothing.
  const place = await riderPlace(trx, riderId);
  const country = place?.country;
  const currency = country ? CURRENCY[country] : undefined;
  if (row.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The rider changed since you last saw them.", { projection: adminRiderView(row, currency ?? body.amount.currency, undefined, (await riderWallets(trx, [riderId])).get(riderId), who) });
  if (!place || !country || !currency) throw new ApiError("conflict", "The rider's country is not known yet (no trip and no zone).", { reason: "rider_country_unknown" });
  if (body.amount.currency !== currency) throw badRequest(`This rider pays in ${currency}.`, "wallet_currency_mismatch");
  const max = await walletCreditMax(trx, country);
  if (max && body.amount.amountMinor > max.amountMinor) {
    throw new ApiError("invalid_request", "That is more than one credit may be in this country.", { reason: "wallet_credit_too_large", details: [`max ${max.amountMinor} ${max.currency}`] });
  }
  // Into the balance of the credit's own currency (wallet per currency, fix job 6), through the one wallet path.
  const entryId = await creditWallet(trx, riderId, { amountMinor: body.amount.amountMinor, currency }, null, now, "adjustment");
  await trx.updateTable("riders").set({ version: row.version + 1, updated_at: now }).where("rider_id", "=", riderId).execute();
  // v0.18.66 §87: the one notice-language rule: his language, else his place's country (TN fr; was Swedish), else en.
  const lang = pickNoticeLanguage(textLanguage(row), country);
  const { texts, ...text } = noticeTexts(lang, (l) => ({ title: WC.riderText["pushTitle"]![l]!, body: WC.riderText["pushBody"]![l]!.replace("{amount}", amountText(body.amount, l)) }));
  const notificationId = await notify(trx, {
    audience: "rider",
    subjectId: riderId,
    kind: "wallet_credit",
    ...text,
    deepLink: "movera-rider://wallet",
    data: { entryId, texts },
  }, now);
  await audit(trx, { adminId: who.subjectId, action: "rider.wallet_credit", targetType: "rider", targetId: riderId, zoneId: place.zoneId, detail: { amountMinor: body.amount.amountMinor, currency, reason: body.reason, entryId, notificationId }, at: now });
  return adminRiderView(await trx.selectFrom("riders").selectAll().where("rider_id", "=", riderId).executeTakeFirstOrThrow(), currency, undefined, (await riderWallets(trx, [riderId])).get(riderId), who);
}
