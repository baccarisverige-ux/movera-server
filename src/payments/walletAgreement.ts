import { createHash } from "node:crypto";
import type { ColumnType } from "kysely";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { isLang, noticeLanguage, type Lang } from "../notifications/noticeLanguage.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth/guard.js";
import type { Db } from "../db/db.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { checkPaymentMethod } from "../trips/finish.js";
import { cardServer } from "./rideCard.js";

/**
 * v0.18.226 P1 step 6 (contract.json#cardPayments.walletAgreement; Fable fix plan 6, owner Q2 2026-12-16): a ride paid
 * by Apple Pay / Google Pay needs the rider's agreement to later charges (a new hold for a booked ride, the extra hold of
 * a route change, debt retry, extras). The booking (or the switch TO a wallet) carries walletAgreement { version,
 * accepted: true }; one row per rider + wallet type + text version (first accepted_at kept, last_accepted_at moved).
 * Off-session wallet charges need a row of ANY version (walletOffSessionAllowed). Rows are kept on erase, without the
 * language (cardErase.ts).
 */
type At = ColumnType<Date, Date, Date>;
export interface WalletAgreementsTable {
  rider_id: string;
  wallet_type: "apple_pay" | "google_pay";
  text_version: number;
  text_hash: string;
  language: string | null;
  accepted_at: At;
  last_accepted_at: At;
  first_trip_id: string | null;
}
declare module "../db/schema.js" {
  interface Database {
    wallet_agreements: WalletAgreementsTable;
  }
}

type WalletContract = { required?: boolean; version: number; texts: Record<Lang, string>; walletNames: Record<string, string>; errorTexts: Record<string, Record<Lang, string>> };
export const WALLET_AGREEMENT = (contract as unknown as { cardPayments: { walletAgreement: WalletContract } }).cardPayments.walletAgreement;
export const WALLET_TYPES = ["apple_pay", "google_pay"] as const;
export type WalletType = (typeof WALLET_TYPES)[number];
/**
 * v0.18.229 (contract.json#cardPayments.walletAgreement.required / requiredNote; owner 2026-12-18 "No need for this
 * agreement." + "just TURN IT OFF"): the agreement is checked only when the contract says required true. Not true = no
 * refusal (wallet_agreement_required / _outdated never sent) and off-session wallet charges do not wait for a row.
 * Nothing is removed: the table, the route, the texts and the rows stay; a later required true brings the rule back.
 * setWalletAgreementRequired is for tests only (null = back to the contract's value).
 */
let requiredOverride: boolean | null = null;
export const walletAgreementRequired = (): boolean => requiredOverride ?? WALLET_AGREEMENT.required === true;
export function setWalletAgreementRequired(value: boolean | null): void {
  requiredOverride = value;
}
export const isWalletMethod = (method: string | null | undefined): method is WalletType => (WALLET_TYPES as readonly string[]).includes(method ?? "");

/** The text the rider saw ({wallet} filled in) and its sha256 (proof of the exact words, no personal data). */
export function walletAgreementText(lang: Lang, wallet: WalletType): string {
  return (WALLET_AGREEMENT.texts[lang] ?? WALLET_AGREEMENT.texts.en).replace("{wallet}", WALLET_AGREEMENT.walletNames[wallet] ?? wallet);
}
export const walletTextHash = (lang: Lang, wallet: WalletType): string => createHash("sha256").update(walletAgreementText(lang, wallet)).digest("hex");


/** The language the rider last read the agreement in; never read: the language of now. */
export async function walletAgreementLanguage(ex: Executor, riderId: string, zoneId: string): Promise<Lang> {
  const row = await ex.selectFrom("riders").select("wallet_agreement_shown").where("rider_id", "=", riderId).executeTakeFirst();
  return isLang(row?.wallet_agreement_shown) ? row.wallet_agreement_shown : noticeLanguage(ex, { actor: "rider", id: riderId }, zoneId);
}

export type WalletAgreementInput = { version?: unknown; accepted?: unknown } | undefined;

/** A wallet hold from the app: refused (nothing held) without the current agreement. Card and cash: no rule. */
export function checkWalletAgreement(method: string, given: WalletAgreementInput): void {
  if (!isWalletMethod(method) || !walletAgreementRequired()) return;
  if (!given || given.accepted !== true || typeof given.version !== "number") throw badRequest(WALLET_AGREEMENT.errorTexts["wallet_agreement_required"]!.en, "wallet_agreement_required");
  if (given.version !== WALLET_AGREEMENT.version) throw new ApiError("conflict", WALLET_AGREEMENT.errorTexts["wallet_agreement_outdated"]!.en, { reason: "wallet_agreement_outdated" });
}

/** Stores the acceptance in the booking's / switch's transaction: first time inserted, later wallet rides move last_accepted_at. */
export async function recordWalletAgreement(trx: Trx, input: { riderId: string; wallet: WalletType; lang: Lang; tripId: string | null }, now: Date): Promise<void> {
  await trx
    .insertInto("wallet_agreements")
    .values({ rider_id: input.riderId, wallet_type: input.wallet, text_version: WALLET_AGREEMENT.version, text_hash: walletTextHash(input.lang, input.wallet), language: input.lang, accepted_at: now, last_accepted_at: now, first_trip_id: input.tripId })
    .onConflict((oc) => oc.columns(["rider_id", "wallet_type", "text_version"]).doUpdateSet((eb) => ({ last_accepted_at: eb.ref("excluded.accepted_at") })))
    .execute();
}

/**
 * Charges without a new wallet sheet (hold renewal, a route change's extra hold, extras, debt retry): allowed for a
 * wallet only with an accepted agreement of ANY version for that rider + wallet type. A card is always allowed here.
 * P3's debt retry calls this before an off-session wallet charge (one line, at integration).
 */
export async function walletOffSessionAllowed(ex: Executor, riderId: string, method: string | null | undefined): Promise<boolean> {
  if (!isWalletMethod(method) || !walletAgreementRequired()) return true;
  const row = await ex.selectFrom("wallet_agreements").select("text_version").where("rider_id", "=", riderId).where("wallet_type", "=", method).limit(1).executeTakeFirst();
  return row !== undefined;
}

/** The same rule for a trip (its rider and method read here). */
export async function tripWalletOffSessionAllowed(ex: Executor, tripId: string): Promise<boolean> {
  const trip = await ex.selectFrom("trips").select(["rider_id", "payment_method"]).where("trip_id", "=", tripId).executeTakeFirst();
  return !trip || (await walletOffSessionAllowed(ex, trip.rider_id, trip.payment_method));
}

/**
 * Erase (cardErase.ts, in the same transaction as the rider_cards wipe, so with the same timing: after the Stripe
 * customer is deleted, never while a card debt or a held ride remains): the rows stay as proof, without the language.
 */
export async function eraseWalletAgreements(trx: Trx, riderId: string): Promise<void> {
  await trx.updateTable("wallet_agreements").set({ language: null }).where("rider_id", "=", riderId).execute();
}

/**
 * GET /rider/wallet-agreement?method=apple_pay|google_pay&zoneId= (rider): { version, text, accepted } in the rider's language
 * (noticeLanguage: hers, else the zone country's, else en), the same pattern as the card consentText. Only when that
 * wallet can be used in the zone now (checkPaymentMethod: card switch on, method on), else its usual 400.
 */
export async function walletAgreementRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; paymentMethods: readonly string[]; clock?: () => Date }): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  app.get(`${API_PREFIX}/rider/wallet-agreement`, async (request) => {
    const who = await authenticate(request, guard, ["rider"]);
    const q = parseBody(z.object({ method: z.enum(WALLET_TYPES), zoneId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }), request.query);
    await checkPaymentMethod(deps.db, q.zoneId, q.method, deps.paymentMethods);
    const lang = await noticeLanguage(deps.db, { actor: "rider", id: who.subjectId }, q.zoneId);
    // contract.json#cardPayments.walletAgreement.storedLanguage: the booking stores the language the text was read in.
    await deps.db.updateTable("riders").set({ wallet_agreement_shown: lang }).where("rider_id", "=", who.subjectId).where("wallet_agreement_shown", "is distinct from", lang).execute();
    // Owner 2026-12-17: the app shows the sheet only when accepted is false (first wallet ride, or a new version); the
    // server remembers it per rider + wallet type + CURRENT version, so a new phone does not ask again.
    const row = await deps.db.selectFrom("wallet_agreements").select("rider_id").where("rider_id", "=", who.subjectId).where("wallet_type", "=", q.method).where("text_version", "=", WALLET_AGREEMENT.version).executeTakeFirst();
    // v0.18.229 (contract.json#cardPayments.walletAgreement.publishableKey, Fable P2 B2): the PUBLIC key only, and only
    // when Stripe is on (this copy's card client, set by buildApp); never a secret or restricted key. Absent = the app
    // keeps today's path.
    const publishableKey = cardServer()?.publishableKey;
    return { version: WALLET_AGREEMENT.version, text: walletAgreementText(lang, q.method), accepted: row !== undefined, ...(publishableKey && publishableKey.startsWith("pk_") ? { publishableKey } : {}) };
  });
}
