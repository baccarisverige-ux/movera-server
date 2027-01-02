import { checkPromotionsNeedCredit } from "../promotions/switch.js";
import { followFloor } from "../riders/debtFloor.js";
import { checkCountryCashOffers } from "../drivers/owes.js";
import { pickupSpotsProblem } from "./pickupSpots.js";
import { crashReportsProblem } from "./crashReports.js";
import { oneStreamProblem } from "./oneStream.js";
import { liveLocationProblem } from "../trips/liveLocation.js";
import { searchingSheetProblem } from "./searchingSheet.js";
import { busyLabelProblem } from "./busyLabel.js";
import { livePickupEtaProblem } from "./livePickupEta.js";
import { ownTurnsProblem } from "../maps/ownTurns/settings.js";
import { mapCarsProblem } from "../riders/nearbyRoads/settings.js";
import { staleFixProblem } from "../drivers/fixAge.js";
import { driverSoundOrderProblem, driverSoundProblem } from "./driverSound.js";
import { searchStopProblem } from "../dispatch/searchStop.js";
import { reofferProblem } from "../dispatch/reoffer.js";
import { oldPositionSecondsProblem } from "../dispatch/oldPosition.js";
import { silentSettingsProblem } from "../drivers/silent.js";
import { capProblem } from "../finance/moveraCreditCap.js";
import { taximeterLineProblem } from "../finance/taximeterSetting.js";
import { appUpdateProblem } from "./appUpdate.js";
import { reservationSettings } from "../reservations/plan.js";
import { rideCheckProblem, rideCheckSettingsOf } from "../trips/onTripSettings.js";
import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import type { ConfigDoc } from "../db/schema.js";
import { schemaProblem } from "../contract/schemas.js";
import { ApiError, badRequest } from "../http/errors.js";
import { arrivedDistanceProblem } from "../trips/ride/settings.js";
import { geofenceProblem } from "../trips/ride/geofence.js";
import { checkEmergencyNumbers } from "./emergencyNumbers.js";
import { checkSosContactsSms } from "../safety/sosContactsSms.js";
import { checkSmsSignIn, checkSmsSignInOther, otherSettingIn } from "../auth/smsSignIn.js";
import { biometricSettingOf, checkBiometricSignIn, revokeKeptBiometricOfCountry } from "../auth/biometric.js";
import { registerApprovalHandler } from "../admin/approvals.js";
import { audit } from "../admin/audit.js";
import { contract } from "../contract/contract.js";
import { cleaningFeeProblem, highPriceProblems, otherCurrencyProblems, pricingProblems, sameCleaningFee } from "./pricingRules.js";
import { amountListProblems, foreignAmountProblems, waitingRuleProblems } from "./amountRules.js";
import { cleaningClaimsProblem } from "../cleaning/settings.js";
import { KEPT_KEYS, checkRemoveKeys, withKeptKeys } from "./keptKeys.js";
import { refuseLongRide, refusePercentWithoutMax } from "./longRideNotBuilt.js";
import { checkSuperSwitchesDraft, publishSuperSwitches, refuseSuperSwitchChange, SUPER_SWITCH_KEYS, superSwitchesRemoved, withLiveSuperSwitches, withoutSuperSwitches } from "./superSwitches.js";
import type { SecondFactorProof } from "../admin/secondFactor.js";
import { refuseAwayPush } from "./awayPushNotBuilt.js";
import { refuseCleaningCharge } from "../cleaning/chargeNotReleased.js";
import { checkPayRequestSetting } from "../drivers/payRequestSetting.js";
import { checkRiderFeeStripeSetting } from "./riderFeeStripeSetting.js";
import { checkAppPaymentMethods } from "../payments/appMethods.js";
import { perMinWithAppFee } from "../rules/fare.js";
import { pricingStepsProblem } from "../rules/commissionSteps.js";
import { randomBytes } from "node:crypto";
import { cardOnIn, cardPublishProblem } from "../payments/cardZone.js";
import { cardDebtRetryProblem } from "../admin/cardDebtAdmin.js";
import { totpRequiredLocked } from "../admin/totp.js"; // v0.18.226 P1 step 8
const CARD_NEEDS_TWO_FACTOR = (contract as unknown as { cardPayments: { cardNeedsTwoFactor: { errorTexts: Record<string, { en: string }> } } }).cardPayments.cardNeedsTwoFactor.errorTexts["card_needs_two_factor"]!.en;
import { defaultSettings, prepareSettings, settingsProblems, type OnboardingSettings } from "../drivers/onboardingSettings.js";
import { DEFAULT_RAISE_MAX_FACTOR, raiseMaxFactor, validFactor, withRaiseLimit } from "./raiseLimit.js";

/**
 * Config documents (contract v0.5.1 §6, contract.json#configDocs and #configVersion). The admin panel builds each
 * document; the server keeps one draft and one live version per document and zone, checks every document against
 * the contract's schema, and on publish stamps the next live version and the publish time. The rider and driver
 * documents are served to the apps unchanged; pricing and dispatch are read by the server only.
 */

export const CONFIG_DOCS: readonly ConfigDoc[] = ["rider_app_config", "driver_app_config", "pricing", "dispatch", "country_rules", "onboarding"];
export const APP_DOCS: readonly ConfigDoc[] = ["rider_app_config", "driver_app_config"];
/**
 * v0.8.1 (contract.json#configDocs.rules, owner 2026-10-28): tips and limits. Published per zone or as the country's
 * standard like the others (no longer per country only); the document names its country, not a zone.
 */
export const RULES_DOCS: readonly ConfigDoc[] = ["country_rules"];
/**
 * v0.18.0 (contract.json#configDocs.countryOnly, §27): the onboarding settings are published per country only; the
 * document names its country, not a zone.
 */
export const COUNTRY_ONLY_DOCS: readonly ConfigDoc[] = ["onboarding"];

const SCHEMA: Record<ConfigDoc, string> = {
  rider_app_config: "RiderAppConfig",
  driver_app_config: "DriverAppConfig",
  pricing: "PricingDocument",
  dispatch: "DispatchDocument",
  country_rules: "CountryRules",
  onboarding: "OnboardingSettings",
};

/**
 * x-permission-by-doc in openapi.yaml. v0.8.0 (contract.json#configDocs.publishApproval, owner 2026-10-27): config
 * publishes never wait for a second admin; whoever holds the publish permission publishes at once.
 */
export const EDIT_PERMISSION: Record<ConfigDoc, string> = { rider_app_config: "settings.edit", driver_app_config: "settings.edit", pricing: "settings.edit", dispatch: "dispatch.edit", country_rules: "settings.edit", onboarding: "settings.edit" };
export const PUBLISH_PERMISSION: Record<ConfigDoc, string> = { rider_app_config: "settings.publish", driver_app_config: "settings.publish", pricing: "settings.publish", dispatch: "dispatch.edit", country_rules: "settings.publish", onboarding: "settings.publish" };

/** The channel apps' config streams LISTEN on (config_published). */
export const CONFIG_CHANNEL = "movera_config_published";

export type Zone = { zoneId: string; name: string; country: string; currency: string; timeZone: string; kind: string; open: boolean; center: { lat: number; lng: number } };

/** v0.8.0 §6.4: the scope key of a country's documents (standard and country_rules). */
export const standardKey = (country: string) => `standard-${country}`;
const STANDARD_KEY = /^standard-([A-Z]{2})$/;
export const countryOfKey = (key: string): string | null => STANDARD_KEY.exec(key)?.[1] ?? null;

export async function getZone(ex: Executor, zoneId: string): Promise<Zone> {
  if (countryOfKey(zoneId) !== null) throw new ApiError("not_found", "No such zone.", { reason: "zone_not_found" });
  const row = await ex.selectFrom("zones").selectAll().where("zone_id", "=", zoneId).executeTakeFirst();
  if (row === undefined) throw new ApiError("not_found", "No such zone.", { reason: "zone_not_found" });
  return { zoneId: row.zone_id, name: row.name, country: row.country, currency: row.currency, timeZone: row.time_zone, kind: row.kind, open: row.open, center: { lat: row.center_lat, lng: row.center_lng } };
}

/**
 * A config scope: a zone, or (v0.8.0) a country's standard-<CC> key, which takes the currency and time zone of the
 * country's zones (the first by id). A country with no zone is 404 country_not_found.
 */
export async function getScope(ex: Executor, key: string): Promise<Zone> {
  const country = countryOfKey(key);
  if (country === null) return getZone(ex, key);
  const row = await ex.selectFrom("zones").selectAll().where("country", "=", country).orderBy("zone_id").executeTakeFirst();
  if (row === undefined) throw new ApiError("not_found", "No zone in this country.", { reason: "country_not_found" });
  return { zoneId: key, name: `Standard ${country}`, country, currency: row.currency, timeZone: row.time_zone, kind: "standard", open: true, center: { lat: row.center_lat, lng: row.center_lng } };
}

export type ConfigDraftView = { doc: ConfigDoc; zoneId?: string; country?: string; usesStandard?: boolean; version: number; liveVersion: number; document: unknown; updatedAt: string; updatedBy?: string; keptKeys?: string[]; liveDocument?: unknown };

/** A document must pass the contract schema and belong to the scope it is saved for. */
export function checkDocument(doc: ConfigDoc, zone: Zone, document: unknown): void {
  // v0.18.58 §80: the arrived distances have their own reason (before the schema, which also has the ranges).
  if (doc === "driver_app_config") {
    const arrived = arrivedDistanceProblem(document);
    if (arrived !== null) throw badRequest(`The arrived distance is not valid: ${arrived}.`, "invalid_arrived_distance");
    // v0.18.93 (contract.json#autoArrive.settings.validation): the auto-arrive and leave distances.
    const fence = geofenceProblem(document);
    if (fence !== null) throw badRequest(`The auto arrive distance is not valid: ${fence}.`, "invalid_auto_arrive_distance");
  }
  // v0.18.57 §79: CountryRules.emergencyNumbers (country standard only; 1-6 valid rows).
  if (doc === "country_rules") checkEmergencyNumbers(zone.kind, document);
  // v0.18.101 §92: CountryRules.sosContactsSms (country standard only; true / false).
  if (doc === "country_rules") checkSosContactsSms(zone.kind, document);
  // v0.18.133 (contract.json#smsSignIn.setting): CountryRules.smsSignIn (country standard only; enabled, dailyCap).
  if (doc === "country_rules") checkSmsSignIn(zone.kind, document);
  // v0.18.157 (contract.json#smsSignIn.otherCountries.setting): CountryRules.smsSignInOtherCountries (home standard only).
  if (doc === "country_rules") checkSmsSignInOther(zone.kind, zone.country, document);
  // v0.18.213 (contract.json#promotions.setting): CountryRules.promotions { enabled }; ON needs moveraCredit ON.
  if (doc === "country_rules") checkPromotionsNeedCredit(document);
  // v0.18.189 (contract.json#biometricSignIn.setting): CountryRules.biometricSignIn (country standard only; enabled, maxAgeDays).
  if (doc === "country_rules") checkBiometricSignIn(zone.kind, document);
  // v0.18.229 (contract.json#appPaymentMethods.publish / approveWait): the wait range, then supported, then ready.
  if (doc === "country_rules") checkAppPaymentMethods(zone.country, document);
  // v0.18.86 J5b (contract.json#commissionSteps.validation): the steps have their own reason and details, so they are
  // checked before the schema (which would answer invalid_document); the warn rule is advisory and never refused here.
  if (doc === "pricing") {
    const steps = pricingStepsProblem(document);
    if (steps !== null) {
      const details = [...(steps.step === null ? [] : [`step:${steps.step}`]), `problem:${steps.problem}`];
      throw new ApiError("invalid_request", `The commission steps of ${steps.categoryId} are not valid: ${steps.step === null ? "" : `step ${steps.step}: `}${steps.problem}.`, { reason: "commission_steps_invalid", details });
    }
  }
  // S5 J8 (contract v0.18.84 debtModel.driverOwes.limit): the owes-limit switched on needs an amount above 0 in the
  // country's currency (400 owes_limit_needs_amount); off may keep or clear the amount (TN 150 DT stored, OFF).
  if (doc === "country_rules") {
    const owes = (document as { driverOwesLimit?: { enabled?: unknown; max?: { amountMinor?: unknown; currency?: unknown } | null } } | null)?.driverOwesLimit;
    if (owes?.enabled === true && !(owes.max && typeof owes.max.amountMinor === "number" && owes.max.amountMinor > 0 && owes.max.currency === zone.currency)) {
      throw badRequest(`Set an amount above 0 in ${zone.currency} to switch the owes-limit on.`, "owes_limit_needs_amount");
    }
  }
  // v0.18.209 owner D6 (contract.json#moveraCredit.weeklyCap.error): the weekly Movera-credit cap per driver is an amount
  // in the country's currency inside the country's range, or null (400 invalid_request reason invalid_credit_cap).
  if (doc === "country_rules") {
    const cap = capProblem(zone.country, zone.currency, (document as { moveraCredit?: { weeklyCapPerDriver?: unknown } } | null)?.moveraCredit?.weeklyCapPerDriver);
    if (cap !== null) throw badRequest(`The Movera credit cap is not valid: ${cap}.`, "invalid_credit_cap");
  }
  // v0.18.209 (contract.json#moveraCredit.taximeter.setting): taximeterLine is { enabled: boolean }, on only with the credit
  // switch on (400 invalid_request reason taximeter_needs_credit); country standard only (a zone's value is never read).
  if (doc === "country_rules") {
    const line = taximeterLineProblem(document);
    if (line !== null) throw badRequest(line.message, line.reason);
  }
  // v0.18.139 (contract.json#driverPayRequest.setting): the monthly pay request — a valid day and https link; switched
  // on it needs the link and a minimum amount in the country's currency.
  if (doc === "country_rules") checkPayRequestSetting(zone.currency, document);
  // v0.18.136 (contract.json#stripeFees.setting): the Stripe rider fee switch is a boolean.
  if (doc === "country_rules") checkRiderFeeStripeSetting(document);
  // v0.18.115 BQ-V21 (contract.json#pickupSpots.server): booking.pickupSpots.on is true or false (checked here, so the
  // rule holds whatever contract copy the schema check reads).
  if (doc === "rider_app_config") {
    const spots = pickupSpotsProblem(document);
    if (spots !== null) throw badRequest(`The rider_app_config document is not valid: ${spots}.`, "invalid_document");
  }
  // v0.18.144 (contract.json#liveLocation.setting): liveLocation is checked here (the contract copy may be older).
  if (doc === "rider_app_config") {
    const live = liveLocationProblem(document);
    if (live !== null) throw badRequest(`The rider_app_config document is not valid: ${live}.`, "invalid_document");
  }
  // v0.18.192 (contract.json#searchingSheet.server): searchingSheet is checked here (the contract copy may be older).
  if (doc === "rider_app_config") {
    const sheet = searchingSheetProblem(document);
    if (sheet !== null) throw badRequest(`The rider_app_config document is not valid: ${sheet}.`, "invalid_document");
  }
  // v0.18.200 (contract.json#busyCategory.server): busyLabel is checked here (the contract copy may be older).
  if (doc === "rider_app_config") {
    const busy = busyLabelProblem(document);
    if (busy !== null) throw badRequest(`The rider_app_config document is not valid: ${busy}.`, "invalid_document");
  }
  // v0.18.122 L20 stream (contract.json#driverOneStream.server): realtime.oneStream is true or false. v0.18.150
  // (driverOneStreamFallback.server): realtime.oneStreamFallback is an object of whole numbers in range (1-10 / 1-60).
  if (doc === "driver_app_config") {
    const realtime = oneStreamProblem(document);
    if (realtime !== null) throw badRequest(`The driver_app_config document is not valid: ${realtime}.`, "invalid_document");
  }
  // v0.18.154 P16c (contract.json#appUpdate.validation): appUpdate.minVersion / storeUrls per platform (checked here,
  // so the rule holds whatever contract copy the schema check reads).
  if (doc === "rider_app_config" || doc === "driver_app_config") {
    const update = appUpdateProblem(document);
    if (update !== null) throw badRequest(`The ${doc} document is not valid: ${update}.`, "invalid_document");
  }
  // v0.18.158 (contract.json#crashCatcher.setting): crashReports.on is true or false in both app documents.
  if (doc === "rider_app_config" || doc === "driver_app_config") {
    const crashes = crashReportsProblem(document);
    if (crashes !== null) throw badRequest(`The ${doc} document is not valid: ${crashes}.`, "invalid_document");
  }
  // v0.18.204 (contract.json#livePickupEta.setting): the live pickup ETA setting, ranges and stale > poll.
  if (doc === "dispatch") {
    const eta = livePickupEtaProblem(document);
    if (eta !== null) throw badRequest(`The dispatch document is not valid: ${eta}.`, "invalid_document");
  }
  // v0.18.220 (contract.json#silentWhileOnline.settings): offers.autoOffline.silentExcludeSeconds / silentPushSeconds.
  if (doc === "driver_app_config") {
    const silent = silentSettingsProblem(document);
    if (silent !== null) throw badRequest(`The driver_app_config document is not valid: ${silent}.`, "invalid_document");
    // contract.json#onTrip.rideCheck.settings.ranges: a number outside its range is refused, never read as the default.
    const check = rideCheckProblem(document);
    if (check !== null) throw badRequest(`The driver_app_config document is not valid: ${check}.`, "invalid_document");
  }
  // v0.18.219 (contract.json#oldPositionOffers.setting): exclusive.oldPositionSeconds is a whole number from 5 to 30.
  if (doc === "dispatch") {
    const old = oldPositionSecondsProblem(document);
    if (old !== null) throw badRequest(`The dispatch document is not valid: ${old}.`, "invalid_document");
    // Search limit (owner 2026-12-22): searchStopAfterMin is a whole number from 5 to 120.
    const stop = searchStopProblem(document);
    if (stop !== null) throw badRequest(`The dispatch document is not valid: ${stop}.`, "invalid_document");
    // Job 34 A1 "the offer comes back": reoffer (checked here, so the rule holds whatever contract copy the schema check reads).
    const comeback = reofferProblem(document);
    if (comeback !== null) throw badRequest(`The dispatch document is not valid: ${comeback}.`, "invalid_document");
    // contract.json#ownTurns.setting: the turns' zone switch, missing or { on } (checked here, whatever contract copy the schema check reads).
    const turns = ownTurnsProblem(document);
    if (turns !== null) throw badRequest(`The dispatch document is not valid: ${turns}.`, "invalid_document");
  }
  // Map cars on roads (docs/contract-notes/map-cars-roads.md §4): CountryRules.mapCars is checked here (the contract copy does not carry it yet).
  if (doc === "country_rules") {
    const cars = mapCarsProblem(document);
    if (cars !== null) throw badRequest(`The country_rules document is not valid: ${cars}.`, "invalid_document");
  }
  // v0.18.218 (contract.json#staleFix.setting): CountryRules.staleFixMaxMinutes is a whole number from 5 to 60 (checked
  // here, so the rule holds whatever contract copy the schema check reads).
  if (doc === "country_rules") {
    const stale = staleFixProblem(document);
    if (stale !== null) throw badRequest(`The country_rules document is not valid: ${stale}.`, "invalid_document");
  }
  // v0.18.346 (contract.json#driverSound.settings.check): CountryRules.driverSound, every key optional, no other key, a
  // switches true / false (tripVoice included), volume 0 to 1 (checked here, so the rule holds whatever contract copy the schema check reads).
  if (doc === "country_rules") {
    const sound = driverSoundProblem(document);
    if (sound !== null) throw badRequest(`The country_rules document is not valid: ${sound}.`, "invalid_document");
    // Battery levels out of order have their own reason (contract.json#driverSound.settings.order).
    const order = driverSoundOrderProblem(document);
    if (order !== null) throw new ApiError("invalid_request", `The country_rules document is not valid: ${order.message}.`, { reason: "battery_warn_order", details: order.details });
  }
  // v0.18.228 (contract.json#debtWallet.settings): RiderAppConfig.cardDebtRetry, checked before the schema so the reason is its own.
  const debtRetry = cardDebtRetryProblem(doc, document);
  if (debtRetry !== null) throw badRequest(`The ${doc} document is not valid: ${debtRetry}.`, "invalid_card_debt_retry");
  const problem = schemaProblem(SCHEMA[doc], document);
  if (problem !== null) throw badRequest(`The ${doc} document is not valid: ${problem}.`, "invalid_document");
  const own = document as { zoneId?: string; currency?: string; country?: string; timeZone?: string };
  if (!RULES_DOCS.includes(doc) && !COUNTRY_ONLY_DOCS.includes(doc) && own.zoneId !== zone.zoneId) throw badRequest(`The document is for zone ${own.zoneId}, not ${zone.zoneId}.`, "zone_mismatch");
  if (own.currency !== undefined && own.currency !== zone.currency) throw badRequest(`Zone ${zone.zoneId} uses ${zone.currency}.`, "currency_mismatch");
  if (own.country !== undefined && own.country !== zone.country) throw badRequest(`Zone ${zone.zoneId} is in ${zone.country}.`, "country_mismatch");
  // v0.18.223 (contract.json#cardPayments.zoneSwitch): card + Apple Pay never turn on in a cash-only country (TN).
  if ((doc === "rider_app_config" || doc === "driver_app_config") && cardPublishProblem(document, zone.country) !== null) throw badRequest("Card and Apple Pay cannot be turned on in this country (cash only).", "card_payments_cash_only");
  if (doc === "onboarding") {
    const problems = settingsProblems(document);
    if (problems.length > 0) throw badRequest(`The onboarding settings are not valid: ${problems.join("; ")}.`, "invalid_document");
  }
  if (doc === "pricing") {
    // v0.18.259 (contract.json#cleaningClaims.setting): fees.cleaningClaims, its ranges, and never on without a maximum.
    const cleaning = cleaningClaimsProblem(document);
    if (cleaning !== null) throw badRequest(`The pricing document is not valid: ${cleaning}.`, "invalid_document");
    const problems = pricingProblems(document);
    if (problems.length > 0) throw badRequest(`The pricing document is not valid: ${problems.join("; ")}.`, "invalid_document");
  }
}

/**
 * An admin's save, publish or restore never sets a cleaning fee (job 23) or another price (TEN OF TEN, point 5) above its
 * highest value. A higher one the zone already has live (its own, else its country standard's) may stay as it is, so its
 * other prices and surges can still be changed; only a new or changed one is refused. Every price is in the document's
 * currency (J-2b), also one that is already live: no fare can be counted with two currencies.
 */
async function checkAdminPrices(ex: Executor, doc: ConfigDoc, zoneId: string, document: unknown): Promise<void> {
  if (doc !== "pricing") return;
  const currency = otherCurrencyProblems(document);
  const cleaning = cleaningFeeProblem(document);
  if (currency.length === 0 && cleaning === null && highPriceProblems(document).length === 0) return;
  // Read past the live cache: a price lowered on another instance must count at once.
  const live = (await readLiveDocument(ex, doc, zoneId))?.document ?? null;
  const problems = [...currency, ...(cleaning !== null && !(live !== null && sameCleaningFee(live, document)) ? [cleaning] : []), ...highPriceProblems(document, live)];
  if (problems.length > 0) throw badRequest(`The pricing document is not valid: ${problems.join("; ")}.`, "invalid_document");
}

/**
 * TEN OF TEN, point 5: the same rule for the tip buttons and raise steps (country rules, and the rider document the tip
 * is charged from) and for the extra waiting rules (driver document). Every amount of the three documents is in the
 * document's currency (J-2c); one that is already live may stay only where a ride ignores it (amountRules.ts). The
 * server's own rewrites never pass here.
 */
async function checkAppSettings(ex: Executor, doc: ConfigDoc, zoneId: string, document: unknown): Promise<void> {
  const check = (live: readonly unknown[]): string[] => [
    ...foreignAmountProblems(document, live),
    ...(doc === "driver_app_config" ? waitingRuleProblems(document, live[0] ?? null) : amountListProblems(document, live)),
  ];
  if (!["country_rules", "rider_app_config", "driver_app_config"].includes(doc) || check([]).length === 0) return;
  // The rider document takes its amounts from the country rules, so what is live in either is live.
  const docs: ConfigDoc[] = doc === "driver_app_config" ? [doc] : ["country_rules", "rider_app_config"];
  const live: unknown[] = [];
  for (const name of docs) live.push((await readLiveDocument(ex, name, zoneId))?.document ?? null);
  const problems = check(live);
  if (problems.length > 0) throw badRequest(`The ${doc} document is not valid: ${problems.join("; ")}.`, "invalid_document");
}

async function liveVersion(ex: Executor, doc: ConfigDoc, zoneId: string): Promise<number> {
  const row = await ex.selectFrom("config_live").select("version").where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  return row?.version ?? 0;
}

/** The scope's own live document (never its standard's), read inside the caller's lock; null = none. */
async function ownLive(ex: Executor, doc: ConfigDoc, zoneId: string): Promise<unknown> {
  return (await ex.selectFrom("config_live").select("document").where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst())?.document ?? null;
}

const scopeFields = (zoneId: string): { zoneId: string } | { country: string } => {
  const country = countryOfKey(zoneId);
  return country === null ? { zoneId } : { country };
};

/**
 * GET /admin/config/{doc}. A scope with no draft yet starts from its live document (draft version 1). v0.8.0: a
 * zone with neither starts from its country's standard (usesStandard: true, zoneId set to the zone); with nothing,
 * 404 config_not_found, and the first PUT is made with expectedVersion 1.
 * v0.18.348 (contract.json#configDocs.liveDocument): `withLive` adds the scope's own published document (absent when
 * nothing is live for it, also for a zone on its country's standard); only the admin read asks for it.
 */
export async function getDraft(db: Executor, doc: ConfigDoc, zoneId: string, withLive = false): Promise<ConfigDraftView> {
  const zone = await getScope(db, zoneId);
  const draft = await db.selectFrom("config_drafts").selectAll().where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  const live = await db.selectFrom("config_live").selectAll().where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  const standard = live === undefined && zone.kind !== "standard" ? await db.selectFrom("config_live").selectAll().where("doc", "=", doc).where("zone_id", "=", standardKey(zone.country)).executeTakeFirst() : undefined;
  const usesStandard = standard !== undefined ? { usesStandard: true } : zone.kind === "standard" ? {} : { usesStandard: false };
  const liveDocument = withLive && live !== undefined ? { liveDocument: live.document } : {};
  if (draft !== undefined) {
    return { doc, ...scopeFields(zoneId), ...usesStandard, version: draft.version, liveVersion: live?.version ?? 0, document: draft.document, updatedAt: draft.updated_at.toISOString(), ...(draft.updated_by ? { updatedBy: draft.updated_by } : {}), ...liveDocument };
  }
  if (live !== undefined) {
    return { doc, ...scopeFields(zoneId), ...usesStandard, version: 1, liveVersion: live.version, document: live.document, updatedAt: live.published_at.toISOString(), ...(live.published_by ? { updatedBy: live.published_by } : {}), ...liveDocument };
  }
  if (standard !== undefined) {
    // v0.18.300 (contract.json#bankPayouts.copiedDocuments): the zone's first own document never starts with its switches.
    const document: Doc = withoutSuperSwitches(doc, RULES_DOCS.includes(doc) ? { ...(standard.document as Doc) } : { ...(standard.document as Doc), zoneId });
    delete document["usesStandard"];
    return { doc, zoneId, usesStandard: true, version: 1, liveVersion: 0, document, updatedAt: standard.published_at.toISOString(), ...(standard.published_by ? { updatedBy: standard.published_by } : {}) };
  }
  // v0.18.0 (§27): a country with no onboarding settings yet starts from the contract defaults (the admin's own).
  if (COUNTRY_ONLY_DOCS.includes(doc) && zone.kind === "standard") {
    return { doc, country: zone.country, version: 1, liveVersion: 0, document: defaultSettings(zone.country), updatedAt: new Date(0).toISOString() };
  }
  throw new ApiError("not_found", "This zone has no such document yet.", { reason: "config_not_found" });
}

async function lockDraftVersion(trx: Trx, doc: ConfigDoc, zoneId: string): Promise<{ version: number; document: unknown | null }> {
  // Serialises every change to one document of one zone, also the very first one (no row to lock yet).
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`config:${doc}:${zoneId}`}))`.execute(trx);
  const draft = await trx.selectFrom("config_drafts").select(["version", "document"]).where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  if (draft !== undefined) return { version: draft.version, document: draft.document };
  const live = await trx.selectFrom("config_live").select("document").where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  return { version: 1, document: live?.document ?? null };
}

/** PUT /admin/config/{doc}: replace the draft, inside the caller's transaction. */
export async function putDraft(trx: Trx, input: { doc: ConfigDoc; zoneId: string; expectedVersion: number; document: unknown; adminId: string; removeKeys?: readonly string[]; role?: string; restore?: boolean }, now: Date): Promise<ConfigDraftView> {
  checkRemoveKeys(input.doc, input.removeKeys ?? []);
  // v0.18.222 (contract.json#pickupLock.adminRead): pickupLock.source is served only; a save that carries it has it
  // dropped before anything is checked or stored (never refused for it, never stored). Only meters is stored.
  if (input.doc === "pricing") input = { ...input, document: withoutPickupLockSource(input.document) };
  const zone = await getScope(trx, input.zoneId);
  if (input.doc === "onboarding" && schemaProblem(SCHEMA.onboarding, input.document) === null) {
    // v0.18.0 (owner item 14): new document types get their server id; draft:<key> in the lists becomes it.
    const before = await lockDraftVersion(trx, input.doc, input.zoneId);
    const live = await trx.selectFrom("config_live").select("document").where("doc", "=", "onboarding").where("zone_id", "=", input.zoneId).executeTakeFirst();
    const known = new Set([before.document, live?.document].flatMap((d) => ((d as OnboardingSettings | null)?.customTypes ?? []).map((c) => c.id!)));
    try {
      input = { ...input, document: prepareSettings(input.document as OnboardingSettings, known, () => randomBytes(5).toString("hex")) };
    } catch (error) {
      throw badRequest(`The onboarding settings are not valid: ${(error as Error).message}.`, "invalid_document");
    }
  }
  checkDocument(input.doc, zone, input.document);
  await checkAdminPrices(trx, input.doc, input.zoneId, input.document);
  const current = await lockDraftVersion(trx, input.doc, input.zoneId);
  if (current.version !== input.expectedVersion) {
    const projection = await getDraft(trx, input.doc, input.zoneId).catch(() => undefined);
    throw new ApiError("version_mismatch", "The settings changed since you last saw them.", projection === undefined ? {} : { projection });
  }
  // v0.18.300 (contract.json#bankPayouts.kept): a switch named in removeKeys is off, or gone when nothing is live.
  if (input.removeKeys?.some((key) => SUPER_SWITCH_KEYS.includes(key))) input = { ...input, document: superSwitchesRemoved(input.doc, input.document, input.removeKeys, await ownLive(trx, input.doc, input.zoneId)) };
  // v0.18.123 SF-F1-3 (owner Q-SCS-1 "Keep values, save rest (Rec.)", contract.json#configDocs.keptKeys): a kept key the
  // stored document has and the sent one leaves out is put back (unless removeKeys names it); the rest is saved as sent.
  const { document: whole, kept } = withKeptKeys(input.doc, current.document, input.document, input.removeKeys ?? []);
  if (kept.length > 0) {
    input = { ...input, document: whole };
    checkDocument(input.doc, zone, input.document);
  }
  refuseLongRide(input.doc, input.document); // Job 21 takes this out.
  refusePercentWithoutMax(input.doc, input.document);
  refuseAwayPush(input.doc, input.document); // The build of chat.awayPush takes this out.
  refuseCleaningCharge(input.doc, input.document); // The release of the cleaning fee's payout part takes this out.
  // v0.18.300 (contract.json#bankPayouts.draftSave): only a Super admin saves another value of the switch. A restore is
  // checked against the live value (restoreVersion) and puts that one in the draft.
  if (input.restore !== true) checkSuperSwitchesDraft(input.doc, current.document, input.document, input.role, zone.kind === "standard");
  // v0.18.157 (contract.json#smsSignIn.otherCountries.setting): only a super admin changes the other-countries switch
  // or limit (a save that leaves it as stored, or out, is fine for every admin with settings.edit).
  // Fails closed: a save without a role (Restore, the seed) may not change it either; Restore keeps it (KEPT_ON_RESTORE).
  if (input.doc === "country_rules" && input.role !== "super") {
    const stored = otherSettingIn(current.document);
    if (otherSettingIn(input.document) !== stored) {
      throw new ApiError("forbidden", "Only a super admin can change SMS sign-in for numbers from other countries.", { reason: "super_admin_only" });
    }
  }
  // v0.8.1 §6.5: tips, raise steps and driver bonus limits come from the scope's rules (its own, else the standard).
  const rules = await liveRules(trx, input.zoneId);
  let document = rules === null ? input.document : withCountryRules(input.doc, input.document as Doc, rules);
  // v0.18.6 (G4-E4, configDocs.mustMatch): a rider document carries its zone's raise limit from the dispatch document.
  if (input.doc === "rider_app_config" && isObject(document)) document = withRaiseLimit(document, await raiseMaxFactor(trx, input.zoneId));
  await checkAppSettings(trx, input.doc, input.zoneId, document); // as stored: with the country rules' own amounts
  const version = current.version + 1;
  const values = { doc: input.doc, zone_id: input.zoneId, version, document: JSON.stringify(document), updated_at: now, updated_by: input.adminId };
  await trx.insertInto("config_drafts").values(values).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet(values)).execute();
  await audit(trx, { adminId: input.adminId, action: "config.draft", targetType: "config", targetId: input.doc, zoneId: input.zoneId, detail: { version, ...(kept.length > 0 ? { kept } : {}) }, at: now });
  const view = await getDraft(trx, input.doc, input.zoneId);
  return kept.length > 0 ? { ...view, keptKeys: kept } : view;
}

export type Publication = {
  doc: ConfigDoc;
  zoneId?: string;
  country?: string;
  version: number;
  publishedAt: string;
  /** v0.7.1: the app documents a pricing publish rewrote (for the one audit line, contract.json#pricingHistory). */
  appDocuments?: Array<{ doc: ConfigDoc; version: number }>;
  restoredFrom?: number;
};

/** Zones of a country that have no own live document of this kind (they use the country standard). */
async function zonesUsingStandard(ex: Executor, doc: ConfigDoc, country: string): Promise<string[]> {
  const zones = await ex.selectFrom("zones").select("zone_id").where("country", "=", country).orderBy("zone_id").execute();
  const own = new Set((await ex.selectFrom("config_live").select("zone_id").where("doc", "=", doc).where("zone_id", "in", zones.length ? zones.map((z) => z.zone_id) : ["-"]).execute()).map((r) => r.zone_id));
  return zones.map((z) => z.zone_id).filter((id) => !own.has(id));
}

/** config_published for a scope: a standard's goes to every zone of its country that uses it (§6.4). */
async function notifyPublished(trx: Trx, doc: ConfigDoc, key: string, version: number, publishedAt: string): Promise<void> {
  forgetLiveDocuments();
  const country = countryOfKey(key);
  const zones = country === null ? [key] : APP_DOCS.includes(doc) ? await zonesUsingStandard(trx, doc, country) : [];
  for (const zoneId of zones) await sql`SELECT pg_notify(${CONFIG_CHANNEL}, ${JSON.stringify({ doc, zoneId, version, publishedAt })})`.execute(trx);
}

/**
 * Makes the draft live: the server stamps the next version and publishedAt (v0.8.0, contract.json#configVersion;
 * a zone's first own document continues above its country standard's version), history row, and a
 * config_published notification sent on commit. v0.8.0: never waits for a second admin.
 */
export async function publishDraft(trx: Trx, input: { doc: ConfigDoc; zoneId: string; expectedVersion: number; note?: string | undefined; publishedBy: string; approvedBy: string | null; restoredFrom?: number; role?: string; proof?: SecondFactorProof }, now: Date): Promise<Publication> {
  const zone = await getScope(trx, input.zoneId);
  const current = await lockDraftVersion(trx, input.doc, input.zoneId);
  if (current.version !== input.expectedVersion) {
    throw new ApiError("version_mismatch", "The settings changed since this publish was asked for.", { reason: "draft_changed" });
  }
  if (current.document === null) throw new ApiError("not_found", "There is no draft to publish.", { reason: "config_not_found" });
  const standardVersion = zone.kind === "standard" ? 0 : await liveVersion(trx, input.doc, standardKey(zone.country));
  const version = Math.max(await liveVersion(trx, input.doc, input.zoneId), standardVersion) + 1;
  const publishedAt = now.toISOString();
  // v0.18.300 (contract.json#bankPayouts): a draft without the switch keeps the live value; another value goes live only
  // from a Super admin with a reason and a fresh code. Checked first: a refusal publishes nothing.
  const liveBefore = await ownLive(trx, input.doc, input.zoneId);
  const document: Doc = { ...withLiveSuperSwitches(input.doc, current.document as Doc, liveBefore), version, publishedAt };
  await publishSuperSwitches(trx, input.doc, liveBefore, document, { zoneId: input.zoneId, standard: zone.kind === "standard", adminId: input.publishedBy, role: input.role, note: input.note, proof: input.proof }, now);
  delete document["usesStandard"];
  checkDocument(input.doc, zone, document);
  refuseLongRide(input.doc, document); // Job 21 takes this out.
  refusePercentWithoutMax(input.doc, document);
  refuseAwayPush(input.doc, document); // The build of chat.awayPush takes this out.
  refuseCleaningCharge(input.doc, document); // The release of the cleaning fee's payout part takes this out.
  await checkAdminPrices(trx, input.doc, input.zoneId, document);
  await checkAppSettings(trx, input.doc, input.zoneId, document);
  // v0.18.226 P1 step 8 (contract.json#cardPayments.cardNeedsTwoFactor, Fable A1-A4): card ON publishes (and restores) only while two-step sign-in is required for every admin.
  if ((input.doc === "rider_app_config" || input.doc === "driver_app_config") && cardOnIn(document) && !(await totpRequiredLocked(trx))) throw badRequest(CARD_NEEDS_TWO_FACTOR, "card_needs_two_factor");
  const json = JSON.stringify(document);
  // Fable round 1 (v0.18.199, P1): the Face ID keepAfterSignOut switch as it was live before this publish.
  const keptBefore = input.doc === "country_rules" && zone.kind === "standard" ? biometricSettingOf((await trx.selectFrom("config_live").select("document").where("doc", "=", "country_rules").where("zone_id", "=", input.zoneId).executeTakeFirst())?.document).keepAfterSignOut : false;
  const live = { doc: input.doc, zone_id: input.zoneId, version, document: json, published_at: now, published_by: input.publishedBy };
  await trx.insertInto("config_live").values(live).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet(live)).execute();
  await trx
    .insertInto("config_history")
    .values({ ...live, approved_by: input.approvedBy, note: input.note ?? null, ...(input.restoredFrom ? { action: "restore" as const, restored_from: input.restoredFrom } : {}) })
    .execute();
  // The published document becomes the draft too, so the panel continues from what is live.
  await trx.updateTable("config_drafts").set({ document: json, version: current.version + 1, updated_at: now, updated_by: input.publishedBy }).where("doc", "=", input.doc).where("zone_id", "=", input.zoneId).execute();
  await notifyPublished(trx, input.doc, input.zoneId, version, publishedAt);
  const by = { publishedBy: input.publishedBy, approvedBy: input.approvedBy };
  const appDocuments: Array<{ doc: ConfigDoc; version: number }> = [];
  if (input.doc === "pricing") {
    const pricing = document as unknown as PricingForApps;
    // A standard's pricing also keeps in step the own app documents of the zones that price with it.
    const keys = zone.kind === "standard" ? [input.zoneId, ...(await zonesUsingStandard(trx, "pricing", zone.country))] : [input.zoneId];
    appDocuments.push(...(await rewriteAppDocs(trx, keys, (doc, d) => appDocWithPricing(doc, d, pricing), { ...by, note: `pricing v${version}: waiting, no-show and pickup fee`, adoptStandard: zone.kind !== "standard" }, now)));
  }
  if (input.doc === "dispatch") {
    // v0.18.6 (owner G4-E4, configDocs.mustMatch): the rider documents that use this dispatch document get its raise
    // limit (RiderAppConfig.raisePrice.maxFactor), as their next version with config_published, so the rider app hides
    // the raise buttons over it.
    const factor = validFactor((document["raisePrice"] as { maxFactor?: unknown } | undefined)?.maxFactor) ?? DEFAULT_RAISE_MAX_FACTOR;
    const keys = zone.kind === "standard" ? [input.zoneId, ...(await zonesUsingStandard(trx, "dispatch", zone.country))] : [input.zoneId];
    await rewriteAppDocs(trx, keys, (doc, d) => (doc === "rider_app_config" ? withRaiseLimit(d, factor) : d), { ...by, note: `dispatch v${version}: rider raise limit ×${factor}` }, now);
  }
  if (input.doc === "country_rules") {
    // v0.8.1 (owner 2026-10-28): a zone's own rules reach only that zone (on the standard app documents it takes
    // them as its own); the standard's reach the standard and the zones with no own rules.
    const keys = zone.kind === "standard" ? [input.zoneId, ...(await zonesUsingStandard(trx, "country_rules", zone.country))] : [input.zoneId];
    await rewriteAppDocs(trx, keys, (doc, d) => withCountryRules(doc, d, document as unknown as CountryRules), { ...by, note: `tips and limits v${version}: tips, raise steps, driver bonus`, adoptStandard: zone.kind !== "standard" }, now);
  }
  // Fable round 1 (v0.18.199, P1): on -> off ends the Face ID of the country's phones kept after their own sign-out.
  if (keptBefore && !biometricSettingOf(document).keepAfterSignOut) await revokeKeptBiometricOfCountry(trx, zone.country, input.publishedBy, now);
  // S5 J8 (contract v0.18.84 debtModel.dbFloor, owner 2026-11-13 15:00 "Any amount"): saving Max rider debt or a cancel /
  // no-show fee moves the wallet floor of the country's currency down when it needs more room, in this same transaction.
  // Must-fix 4: the driver document's waiting rules carry no-show fees too (far pickup, airport / event / scheduled).
  if (input.doc === "country_rules" || input.doc === "pricing" || input.doc === "rider_app_config" || input.doc === "driver_app_config") await followFloor(trx, zone.country, now);
  // S5 J8 should-fix S2 (contract debtModel.driverOwes.cashOffers "a change applies at once … his open cash offers are
  // withdrawn"): a country owes-limit that is on after this save checks every driver of the country holding an open
  // pay-in-car offer (the withdraw job re-checks his owed; one query over open offers).
  if (input.doc === "country_rules" && zone.kind === "standard" && (document as { driverOwesLimit?: { enabled?: unknown } }).driverOwesLimit?.enabled === true) {
    await checkCountryCashOffers(trx, zone.country, now);
  }
  // One audit line per publish, with the app documents it rewrote (v0.7.1, contract.json#pricingHistory).
  await audit(trx, { adminId: input.publishedBy, action: "config.publish", targetType: "config", targetId: input.doc, zoneId: input.zoneId, detail: { version, ...(input.note ? { note: input.note } : {}), ...(input.doc === "pricing" ? { appDocuments } : {}), ...(input.restoredFrom ? { restoredFrom: input.restoredFrom } : {}) }, at: now });
  return { doc: input.doc, ...scopeFields(input.zoneId), version, publishedAt, ...(input.doc === "pricing" ? { appDocuments } : {}), ...(input.restoredFrom ? { restoredFrom: input.restoredFrom } : {}) };
}

type Waiting = { freeWaitMin: unknown; perMin: unknown; noShowAfterMin: unknown; noShowFee: unknown };
type PricingForApps = { categories?: Record<string, { waiting?: Waiting; riderPickupFee?: unknown; appFeePct?: unknown }> };
type Doc = Record<string, unknown>;

const SEED_ORDER: readonly string[] = (contract as unknown as { categories: { seed: string[] } }).categories.seed;
const WAIT_KEYS = ["freeWaitMin", "perMin", "noShowAfterMin", "noShowFee"] as const;

/** The headline category (CONTRACT.md §6): economy, else the first in the contract's seed order, else by id. */
function headlineCategory(ids: string[]): string | undefined {
  const rank = (id: string) => (SEED_ORDER.indexOf(id) === -1 ? Infinity : SEED_ORDER.indexOf(id));
  return [...ids].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))[0];
}

const isObject = (value: unknown): value is Doc => value !== null && typeof value === "object" && !Array.isArray(value);
const waitingOf = (w: Waiting) => Object.fromEntries(WAIT_KEYS.map((k) => [k, w[k]]));

/**
 * contract.json#configDocs.mustMatch / publishPricing (v0.6.0): an app document with the waiting, no-show and rider
 * pickup fee of the pricing document; every other field as it was.
 */
export function appDocWithPricing(doc: ConfigDoc, appDocument: Doc, pricing: PricingForApps): Doc {
  const categories = pricing.categories ?? {};
  const next: Doc = structuredClone(appDocument);
  const waiting: Doc = isObject(next["waiting"]) ? next["waiting"] : {};
  const byCategory: Doc = isObject(waiting["byCategory"]) ? waiting["byCategory"] : {};
  for (const [id, category] of Object.entries(categories)) {
    if (category.waiting) byCategory[id] = { ...(isObject(byCategory[id]) ? byCategory[id] : {}), ...waitingOf(category.waiting) };
  }
  const head = headlineCategory(Object.keys(categories).filter((id) => categories[id]?.waiting !== undefined));
  next["waiting"] = { ...waiting, ...(head ? waitingOf(categories[head]!.waiting!) : {}), byCategory };
  if (doc === "rider_app_config") {
    const pickupFee: Doc = isObject(next["pickupFee"]) ? next["pickupFee"] : {};
    const fees: Doc = isObject(pickupFee["byCategory"]) ? pickupFee["byCategory"] : {};
    for (const [id, category] of Object.entries(categories)) if (category.riderPickupFee !== undefined) fees[id] = category.riderPickupFee;
    next["pickupFee"] = { ...pickupFee, byCategory: fees };
  } else if (isObject(next["pickupPay"]) && isObject(next["pickupPay"]["byCategory"])) {
    // A category the driver document has no pickup pay rate for keeps none.
    const rates = next["pickupPay"]["byCategory"];
    for (const [id, rate] of Object.entries(rates)) {
      const fee = categories[id]?.riderPickupFee;
      if (isObject(rate) && fee !== undefined) rates[id] = { ...rate, riderFee: fee };
    }
  }
  return next;
}

const isMoney = (v: unknown): v is { amountMinor: number; currency: string } =>
  isObject(v) && typeof v["amountMinor"] === "number" && Number.isInteger(v["amountMinor"]) && typeof v["currency"] === "string";
const isFeePct = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;

/**
 * v0.18.85 (contract.json#waitingPriceShown; owner 2026-11-02 "Show price incl. fee", Rules decisions/driver-g6.md:96):
 * the SERVED rider document's waiting.perMinShown and waiting.byCategory[c].perMinShown, the waiting price per minute with
 * the category's app fee, as the rider pays it. The headline terms take the headline category's fee. Never stored (the
 * published document keeps only the pricing values, configDocs.mustMatch); a category without a fee gets none.
 */
export function withShownWaitingPrices(document: Doc, pricing: PricingForApps): Doc {
  const categories = pricing.categories ?? {};
  const waiting: Doc = isObject(document["waiting"]) ? { ...document["waiting"] } : {};
  const byCategory: Doc = isObject(waiting["byCategory"]) ? { ...waiting["byCategory"] } : {};
  const shownOf = (perMin: unknown, pct: unknown) => (isMoney(perMin) && isFeePct(pct) ? perMinWithAppFee(perMin, pct) : undefined);
  for (const [id, row] of Object.entries(byCategory)) {
    const shown = isObject(row) ? shownOf(row["perMin"], categories[id]?.appFeePct) : undefined;
    if (shown && isObject(row)) byCategory[id] = { ...row, perMinShown: shown };
  }
  const head = headlineCategory(Object.keys(categories).filter((id) => categories[id]?.waiting !== undefined));
  const headShown = head ? shownOf(waiting["perMin"], categories[head]?.appFeePct) : undefined;
  return { ...document, waiting: { ...waiting, ...(headShown ? { perMinShown: headShown } : {}), byCategory } };
}

/**
 * v0.18.7 (contract.json#pickupWaiting.servedConfig): an app document as it is SERVED: waiting terms and rider pickup fees
 * from the zone's live pricing document (configDocs.mustMatch applied on every read, so an app document published before
 * the prices, or edited by hand, never shows other amounts), and RiderAppConfig.waiting.cancelAfterArrivedIsNoShow copied
 * from the zone's driver document (Q2). Without a pricing document the app document is served as published.
 */
export async function withLivePricing(ex: Executor, doc: ConfigDoc, zoneId: string, document: Doc): Promise<Doc> {
  if (doc !== "rider_app_config" && doc !== "driver_app_config") return document;
  // One query for the zone's (or its country standard's) pricing and driver documents.
  const zone = countryOfKey(zoneId) === null ? await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst() : undefined;
  const keys = zone ? [zoneId, standardKey(zone.country)] : [zoneId];
  const rows = await ex.selectFrom("config_live").select(["doc", "zone_id", "document"]).where("doc", "in", ["pricing", "driver_app_config"]).where("zone_id", "in", keys).execute();
  const pick = <T,>(name: ConfigDoc): T | null => {
    const own = rows.find((r) => r.doc === name && r.zone_id === zoneId) ?? rows.find((r) => r.doc === name);
    return (own?.document as T | undefined) ?? null;
  };
  const pricing = pick<PricingForApps>("pricing");
  let next = pricing ? appDocWithPricing(doc, document, pricing) : document;
  if (doc === "rider_app_config") {
    if (pricing) next = withShownWaitingPrices(next, pricing);
    const driver = pick<{ waiting?: Doc & { cancelAfterArrivedIsNoShow?: unknown } }>("driver_app_config");
    const flag = driver?.waiting?.cancelAfterArrivedIsNoShow;
    const waiting: Doc = isObject(next["waiting"]) ? next["waiting"] : {};
    // v0.18.8 (contract.json#arrivedWaiting.rules.source): the zone's extra waiting rules too, for the rider's terms.
    const extras: Doc = {};
    for (const key of ["farPickup", "rideTypes", "stopFreeWaitMin"]) if (driver?.waiting && key in driver.waiting) extras[key] = driver.waiting[key];
    next = { ...next, waiting: { ...waiting, ...extras, cancelAfterArrivedIsNoShow: typeof flag === "boolean" ? flag : CANCEL_AFTER_ARRIVED_DEFAULT } };
    // v0.18.9 (contract.json#onTrip): the zone's ride check and route change settings live in the driver document; the
    // rider gets the same numbers.
    const own = driver as (Doc & { rideCheck?: unknown; routeChange?: unknown }) | null;
    if (own && isObject(own.rideCheck)) next = { ...next, rideCheck: own.rideCheck };
    if (own && isObject(own.routeChange)) next = { ...next, routeChange: own.routeChange };
    // v0.18.17 (contract.json#bookLater.window): the booking window and free-change time come from the zone's driver document.
    const resv = reservationSettings((driver as Doc | null)?.["reservations"]);
    const booking: Doc = isObject(next["booking"]) ? next["booking"] : {};
    next = { ...next, booking: { ...booking, bookingHorizonDays: resv.maxAheadDays, minAheadMin: resv.minAheadMin, maxAheadDays: resv.maxAheadDays, freeChangeBeforeMin: resv.freeChangeBeforeMin, reservationsOn: resv.on } };
  }
  return withoutLegacyEndFar(next);
}

/**
 * G7 live fix (owner item 6): the old RideCheck field finishFarFromDropoffKm (a shared km value from before v0.18.9)
 * is not served any more; rideCheck.endFarMeters (per zone, metres) is the one setting, and the server's own check
 * reads only it. A document without endFarMeters gets the value the server uses (the contract default), so the apps
 * never fall back to the old km.
 */
export function withoutLegacyEndFar(document: Doc): Doc {
  const rc = document["rideCheck"];
  if (!isObject(rc) || !("finishFarFromDropoffKm" in rc)) return document;
  const rest: Doc = { ...rc };
  delete rest["finishFarFromDropoffKm"];
  return { ...document, rideCheck: { ...rest, endFarMeters: rideCheckSettingsOf({ rideCheck: rest }).endFarMeters } };
}
const CANCEL_AFTER_ARRIVED_DEFAULT = (contract as unknown as { configDefaults: { cancelAfterArrivedIsNoShow: boolean } }).configDefaults.cancelAfterArrivedIsNoShow;

/**
 * contract.json#configDocs.useStandard (v0.8.0, owner 2026-10-27): the zone's own document and draft go (the
 * history keeps every version); the standard is re-stamped above the zone's last own version so the zone's apps
 * never see a lower number, and every zone using it is told.
 */
export async function useStandard(trx: Trx, input: { doc: ConfigDoc; zoneId: string; expectedVersion: number; adminId: string; role?: string }, now: Date): Promise<Publication> {
  const zone = await getZone(trx, input.zoneId);
  const key = standardKey(zone.country);
  const current = await lockDraftVersion(trx, input.doc, input.zoneId);
  await lockDraftVersion(trx, input.doc, key);
  const own = await trx.selectFrom("config_live").select("version").where("doc", "=", input.doc).where("zone_id", "=", input.zoneId).executeTakeFirst();
  if (own === undefined) throw new ApiError("conflict", "This zone already uses the standard.", { reason: "already_standard" });
  if (current.version !== input.expectedVersion) throw new ApiError("version_mismatch", "The settings changed since you last saw them.", { reason: "draft_changed" });
  const standard = await trx.selectFrom("config_live").select(["version", "document"]).where("doc", "=", input.doc).where("zone_id", "=", key).executeTakeFirst();
  if (standard === undefined) throw new ApiError("conflict", "No standard is published for this country.", { reason: "standard_not_published" });
  // v0.18.272 (contract.json#bankPayouts.whoMayChange): without its own document the zone is off.
  refuseSuperSwitchChange(input.doc, await ownLive(trx, input.doc, input.zoneId), null, input.role, false);
  await trx.deleteFrom("config_live").where("doc", "=", input.doc).where("zone_id", "=", input.zoneId).execute();
  await trx.deleteFrom("config_drafts").where("doc", "=", input.doc).where("zone_id", "=", input.zoneId).execute();
  const version = Math.max(standard.version, own.version) + 1;
  const publishedAt = now.toISOString();
  const json = JSON.stringify({ ...(standard.document as Doc), version, publishedAt });
  const row = { doc: input.doc, zone_id: key, version, document: json, published_at: now, published_by: input.adminId };
  await trx.updateTable("config_live").set(row).where("doc", "=", input.doc).where("zone_id", "=", key).execute();
  await trx.insertInto("config_history").values({ ...row, approved_by: null, note: `re-stamped: ${input.zoneId} went back to the standard` }).execute();
  await notifyPublished(trx, input.doc, key, version, publishedAt);
  await audit(trx, { adminId: input.adminId, action: "config.use_standard", targetType: "config", targetId: input.doc, zoneId: input.zoneId, detail: { version, from: own.version }, at: now });
  // v0.8.1: back on the standard tips and limits, the zone's own app documents take the standard's rules.
  if (RULES_DOCS.includes(input.doc)) {
    await rewriteAppDocs(trx, [input.zoneId], (doc, d) => withCountryRules(doc, d, standard.document as CountryRules), { publishedBy: input.adminId, approvedBy: null, note: `tips and limits: back to the standard v${version}` }, now);
  }
  return { doc: input.doc, zoneId: input.zoneId, version, publishedAt };
}

export type CountryRules = { tips?: unknown; raiseSteps?: unknown; driverBonus?: unknown };

/** v0.8.0 §6.5: an app document with the country's tips and raise steps (rider) or driver bonus limits (driver). */
export function withCountryRules(doc: ConfigDoc, appDocument: Doc, rules: CountryRules): Doc {
  if (doc === "rider_app_config") return { ...appDocument, tips: rules.tips, raiseSteps: rules.raiseSteps };
  if (doc === "driver_app_config") return { ...appDocument, driverBonus: rules.driverBonus };
  return appDocument;
}

/** v0.8.1: the tips and limits of a scope: a zone's own, else its country's standard; a standard key its own. */
async function liveRules(ex: Executor, key: string): Promise<CountryRules | null> {
  return (await liveDocument<CountryRules>(ex, "country_rules", key))?.document ?? null;
}

/**
 * contract.json#configDocs.publishPricing (v0.6.0) and #configDocs.countryRules (v0.8.0): the live rider and
 * driver documents of the scopes are written again through `change`, as the next version with config_published;
 * a document already equal stays as it is; a scope with no app document gets none. A draft takes the same values
 * and its version goes up by 1, so a later app publish does not undo them.
 */
async function rewriteAppDocs(trx: Trx, keys: string[], change: (doc: ConfigDoc, document: Doc) => Doc, by: { publishedBy: string; approvedBy: string | null; note: string; adoptStandard?: boolean }, now: Date): Promise<Array<{ doc: ConfigDoc; version: number }>> {
  const rewritten: Array<{ doc: ConfigDoc; version: number }> = [];
  for (const key of keys) {
    const zone = await getScope(trx, key);
    for (const doc of APP_DOCS) {
      const draftRow = await lockDraftVersion(trx, doc, key);
      const own = await trx.selectFrom("config_live").select(["version", "document"]).where("doc", "=", doc).where("zone_id", "=", key).executeTakeFirst();
      // A zone's own pricing and the country's standard app document: the zone's apps must show the zone's prices,
      // so the zone takes the standard as its own document with the new values (it no longer uses the standard).
      const adopted = own === undefined && by.adoptStandard === true && zone.kind !== "standard" ? await liveDocument<Doc>(trx, doc, key) : null;
      // v0.18.300 (contract.json#bankPayouts.copiedDocuments): the standard's bank payouts switch is never copied into a zone.
      const live = own ?? (adopted === null ? undefined : { version: adopted.version, document: withoutSuperSwitches(doc, adopted.document) });
      if (live === undefined) continue;
      const current = live.document as Doc;
      const synced = change(doc, current);
      if (adopted !== null) delete synced["usesStandard"];
      if (adopted !== null || JSON.stringify(synced) !== JSON.stringify(current)) {
        const version = live.version + 1;
        const document = { ...synced, version, publishedAt: now.toISOString() };
        checkDocument(doc, zone, document);
        const json = JSON.stringify(document);
        const row = { doc, zone_id: key, version, document: json, published_at: now, published_by: by.publishedBy };
        await trx.insertInto("config_live").values(row).onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet(row)).execute();
        await trx.insertInto("config_history").values({ ...row, approved_by: by.approvedBy, note: by.note }).execute();
        await notifyPublished(trx, doc, key, version, document.publishedAt);
        rewritten.push({ doc, version });
      }
      const draft = await trx.selectFrom("config_drafts").select(["document"]).where("doc", "=", doc).where("zone_id", "=", key).executeTakeFirst();
      if (draft !== undefined && isObject(draft.document)) {
        const next = change(doc, draft.document);
        if (JSON.stringify(next) !== JSON.stringify(draft.document)) {
          await trx.updateTable("config_drafts").set({ document: JSON.stringify(next), version: draftRow.version + 1, updated_at: now, updated_by: by.publishedBy }).where("doc", "=", doc).where("zone_id", "=", key).execute();
        }
      }
    }
  }
  return rewritten;
}

/* ---------------------------------------------------------------- v0.7.1: history, restore (contract.json#pricingHistory) */

export type HistoryEntry = { doc: ConfigDoc; zoneId?: string; country?: string; version: number; publishedAt: string; publishedBy?: string; note?: string; action: "publish" | "restore"; restoredFrom?: number; document: unknown };

/** GET /admin/config/{doc}/history: newest first; cursor = the last row's version. A zone, or a country's standard-<CC> key. */
export async function configHistory(ex: Executor, doc: ConfigDoc, zoneId: string, input: { cursor?: string | undefined; limit: number }): Promise<{ items: HistoryEntry[]; nextCursor: string | null }> {
  await getScope(ex, zoneId);
  let q = ex.selectFrom("config_history").selectAll().where("doc", "=", doc).where("zone_id", "=", zoneId);
  if (input.cursor !== undefined) {
    if (!/^\d{1,9}$/.test(input.cursor)) throw badRequest("The cursor is not valid.", "invalid_cursor");
    q = q.where("version", "<", Number(input.cursor));
  }
  const rows = await q.orderBy("version", "desc").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit);
  return {
    items: page.map((row) => ({
      doc,
      ...scopeFields(zoneId),
      version: row.version,
      publishedAt: row.published_at.toISOString(),
      ...(row.published_by ? { publishedBy: row.published_by } : {}),
      ...(row.note ? { note: row.note } : {}),
      action: row.action,
      ...(row.restored_from ? { restoredFrom: row.restored_from } : {}),
      document: row.document,
    })),
    nextCursor: rows.length > input.limit ? String(page[page.length - 1]!.version) : null,
  };
}

/**
 * Owner Q-SCS-2 (2026-11-16 20:06 UTC, "No, keep current (Rec.)"; Rules audits/impact/safe-config-saves.md): Undo /
 * Restore of Tips & limits does not bring back the old payout mode, payout day and time or debt limits (MONEY): they
 * stay as they are live now (set, or absent), and are changed in Finance › Payouts settings only.
 */
export const KEPT_ON_RESTORE: Partial<Record<ConfigDoc, readonly string[]>> = {
  // Owner 2026-11-17: the current call settings stay too (calls.adminCallRoles, calls.phoneProvider; dotted paths).
  // v0.18.139 (pricingHistory.restoreKeeps): the monthly pay request (switch, day, payment link, minimum) stays too.
  // Map cars on roads (review of #385, 2026-12-11): mapCars stays too, so a Restore or Undo never brings back an old
  // kill-switch state or old limits; it is changed by PUT /admin/maps/cars-on-roads only.
  country_rules: ["payoutMode", "payoutSchedule", "maxRiderDebt", "driverOwesLimit", "calls.adminCallRoles", "calls.phoneProvider", "driverPayRequest", "riderFeeStripe", "smsSignInOtherCountries", "mapCars"],
  // v0.18.157 (pricingHistory.restoreKeeps): the SMS sign-in for other countries stays too (super admins only change it).
  // v0.18.136 (pricingHistory.restoreKeeps): the Stripe rider fee switch stays too.
  // v0.18.300 (contract.json#bankPayouts.kept): the bank payouts switch stays as it is live (another value is refused before).
  // v0.18.281 (contract.json#driverBankDetails.modeSwitch): so does the way drivers give their bank.
  driver_app_config: SUPER_SWITCH_KEYS,
};

/**
 * v0.18.222 (contract.json#pickupLock.setting: "with history and Undo / Restore; not in pricingHistory.restoreKeeps"):
 * pickupLock is a kept key of pricing (a save that leaves it out keeps it) but Restore brings the old version back as it
 * was: an old version without it restores "not set" (the default 300), so it is named in removeKeys for that save.
 */
const RESTORED_AS_THEY_WERE: Partial<Record<ConfigDoc, readonly string[]>> = { pricing: ["pickupLock"] };
function restoredAbsent(doc: ConfigDoc, old: unknown): string[] {
  return (RESTORED_AS_THEY_WERE[doc] ?? []).filter((key) => !(isObject(old) && key in (old as Record<string, unknown>)));
}

function withoutPickupLockSource(document: unknown): unknown {
  if (!isObject(document)) return document;
  const lock = (document as Record<string, unknown>)["pickupLock"];
  if (!isObject(lock) || !("source" in (lock as Record<string, unknown>))) return document;
  const { source: _served, ...stored } = lock as Record<string, unknown>;
  void _served;
  return { ...(document as Record<string, unknown>), pickupLock: stored };
}

function keepOnRestore(doc: ConfigDoc, old: Record<string, unknown>, live: { document: unknown } | undefined): { document: Record<string, unknown>; removed: string[] } {
  const keys = KEPT_ON_RESTORE[doc];
  if (keys === undefined) return { document: old, removed: [] };
  const now = isObject(live?.document) ? (live.document as Record<string, unknown>) : {};
  const document = structuredClone(old);
  const removed: string[] = [];
  for (const path of keys) {
    const parts = path.split(".");
    const leaf = parts.pop()!;
    let from: unknown = now;
    for (const part of parts) from = isObject(from) ? (from as Record<string, unknown>)[part] : undefined;
    const has = isObject(from) && leaf in (from as Record<string, unknown>);
    let into: Record<string, unknown> | undefined = document;
    for (const part of parts) {
      if (!has && !isObject(into[part])) { into = undefined; break; }
      if (!isObject(into[part])) into[part] = {};
      into = into[part] as Record<string, unknown>;
    }
    if (has) into![leaf] = structuredClone((from as Record<string, unknown>)[leaf]);
    else {
      if (into !== undefined) delete into[leaf];
      removed.push(path);
    }
  }
  return { document, removed };
}

/**
 * POST /admin/config/{doc}/restore: an earlier published version becomes live again as the next version, with every
 * effect of a publish. expectedVersion is the live version the admin saw. Undo last publish = the version before it.
 */
export async function restoreVersion(trx: Trx, input: { doc: ConfigDoc; zoneId: string; version: number; expectedVersion: number; note?: string | undefined; by: string }, now: Date): Promise<Publication> {
  await lockDraftVersion(trx, input.doc, input.zoneId);
  const live = await liveVersion(trx, input.doc, input.zoneId);
  if (live !== input.expectedVersion) throw new ApiError("version_mismatch", "The settings changed since you last saw them.", { reason: "live_changed" });
  if (input.version === live) throw new ApiError("invalid_transition", "That version is already live.", { reason: "already_live" });
  const old = await trx.selectFrom("config_history").select("document").where("doc", "=", input.doc).where("zone_id", "=", input.zoneId).where("version", "=", input.version).executeTakeFirst();
  if (old === undefined) throw new ApiError("not_found", "That version is not in the history.", { reason: "version_not_found" });
  const liveNow = await trx.selectFrom("config_live").select("document").where("doc", "=", input.doc).where("zone_id", "=", input.zoneId).executeTakeFirst();
  // v0.18.272 / v0.18.300 (contract.json#bankPayouts): a version with another value than the live one is not restored.
  if (input.doc === "driver_app_config" && isObject(old.document) && SUPER_SWITCH_KEYS.some((key) => key in (old.document as Doc))) {
    refuseSuperSwitchChange(input.doc, liveNow?.document, old.document, (await trx.selectFrom("admins").select("role").where("admin_id", "=", input.by).executeTakeFirst())?.role, countryOfKey(input.zoneId) !== null);
  }
  const { document, removed } = keepOnRestore(input.doc, old.document as Record<string, unknown>, liveNow);
  // v0.18.123 kept keys: a payout / debt key Restore removes (live lacks it) is named in removeKeys, else putDraft would
  // copy it back from the unpublished draft (Q-SCS-2: Restore keeps the payout / debt settings as they are live now).
  const kept = KEPT_KEYS[input.doc] ?? [];
  const removedKept = [...removed.filter((key) => kept.includes(key)), ...restoredAbsent(input.doc, old.document)];
  const draft = await trx.selectFrom("config_drafts").select("version").where("doc", "=", input.doc).where("zone_id", "=", input.zoneId).executeTakeFirst();
  const saved = await putDraft(trx, { doc: input.doc, zoneId: input.zoneId, expectedVersion: draft?.version ?? 1, document, adminId: input.by, restore: true, ...(removedKept.length > 0 ? { removeKeys: removedKept } : {}) }, now);
  return publishDraft(trx, { doc: input.doc, zoneId: input.zoneId, expectedVersion: saved.version, note: input.note ?? `Restore version ${input.version}`, publishedBy: input.by, approvedBy: null, restoredFrom: input.version }, now);
}

/**
 * Writes a new live version of a document that the server itself changes (v0.7.1: a car type archived in every
 * zone), with history and config_published; the draft takes the same change and its version goes up by 1.
 */
export async function rewriteLive(trx: Trx, doc: ConfigDoc, zoneId: string, change: (document: Doc) => Doc | null, note: string, by: string, now: Date): Promise<number | null> {
  const zone = await getScope(trx, zoneId);
  const draftRow = await lockDraftVersion(trx, doc, zoneId);
  const live = await trx.selectFrom("config_live").select(["version", "document"]).where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  if (live === undefined) return null;
  const changed = change(structuredClone(live.document as Doc));
  if (changed === null) return null;
  const version = live.version + 1;
  const document = { ...changed, version, publishedAt: now.toISOString() };
  checkDocument(doc, zone, document);
  const json = JSON.stringify(document);
  const row = { doc, zone_id: zoneId, version, document: json, published_at: now, published_by: by };
  await trx.updateTable("config_live").set(row).where("doc", "=", doc).where("zone_id", "=", zoneId).execute();
  await trx.insertInto("config_history").values({ ...row, approved_by: null, note }).execute();
  await notifyPublished(trx, doc, zoneId, version, document.publishedAt);
  const draft = await trx.selectFrom("config_drafts").select("document").where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  if (draft !== undefined && isObject(draft.document)) {
    const next = change(structuredClone(draft.document));
    if (next !== null) await trx.updateTable("config_drafts").set({ document: JSON.stringify(next), version: draftRow.version + 1, updated_at: now, updated_by: by }).where("doc", "=", doc).where("zone_id", "=", zoneId).execute();
  }
  return version;
}

export const PUBLISH_ACTION = "config.publish";

registerApprovalHandler(PUBLISH_ACTION, async (trx, payload, approvedBy, requestedBy, now) =>
  typeof payload["restoreVersion"] === "number"
    ? restoreVersion(trx, { doc: payload["doc"] as ConfigDoc, zoneId: payload["zoneId"] as string, version: payload["restoreVersion"], expectedVersion: payload["expectedVersion"] as number, note: payload["note"] as string | undefined, by: requestedBy }, now)
    : publishDraft(
    trx,
    {
      doc: payload["doc"] as ConfigDoc,
      zoneId: payload["zoneId"] as string,
      expectedVersion: payload["expectedVersion"] as number,
      note: payload["note"] as string | undefined,
      publishedBy: requestedBy,
      approvedBy,
    },
    now,
  ),
);

export type LiveDocument<T> = { version: number; document: T; usesStandard: boolean; scope: string };

/**
 * The live document of a zone, or null (the apps keep their own seed; the server treats pricing/dispatch as
 * required). v0.8.0 §6.4: a zone with no own document uses its country's standard, with the zone's id and
 * usesStandard: true; a zone with its own document never does.
 */
export async function liveDocument<T = Record<string, unknown>>(ex: Executor, doc: ConfigDoc, zoneId: string): Promise<LiveDocument<T> | null> {
  if (liveCache.ttlMs <= 0) return readLiveDocument<T>(ex, doc, zoneId);
  const key = `${doc}\u0000${zoneId}`;
  const now = Date.now();
  const hit = liveCache.entries.get(key);
  if (hit !== undefined && hit.until > now) return hit.value as LiveDocument<T> | null;
  // S04 A3: callers that miss while a read of the same (doc, zone) runs share it (one DB read, not one per stream).
  const running = liveCache.inFlight.get(key);
  if (running !== undefined) return running as Promise<LiveDocument<T> | null>;
  const generation = liveCache.generation;
  const read = readLiveDocument<T>(ex, doc, zoneId).then(
    (value) => {
      // A publish that happened while this read ran must not be hidden by the older value it read.
      if (generation === liveCache.generation) liveCache.entries.set(key, { value, until: now + liveCache.ttlMs });
      return value;
    },
  );
  liveCache.inFlight.set(key, read);
  // Cleared on settle either way; an error is never cached (the next caller reads again). A publish drops the map
  // (forgetLiveDocuments), so a read started before it is not shared after it; only its own entry is removed here.
  const clear = (): void => {
    if (liveCache.inFlight.get(key) === read) liveCache.inFlight.delete(key);
  };
  read.then(clear, clear);
  return read;
}

/**
 * Job 1 (fix plan R23, audits/stress-test-2026-11-04.md M5: config_live was read 141 000 times in 10 min): the live
 * documents are kept in memory. Off until `cacheLiveDocuments` turns it on (main.ts, with the realtime hub); then an
 * entry lives at most `ttlMs` and EVERY config_published notification (any instance, any document) empties the cache,
 * as does any publish made by this instance (at once, before its commit and again on the notification after it).
 */
const liveCache = { ttlMs: 0, generation: 0, entries: new Map<string, { value: unknown; until: number }>(), inFlight: new Map<string, Promise<unknown>>() };

export function cacheLiveDocuments(ttlMs: number): void {
  liveCache.ttlMs = Math.max(0, ttlMs);
  forgetLiveDocuments();
}

/** How long a live document stays in memory at most (main.ts). */
export const LIVE_DOCUMENTS_TTL_MS = 15_000;

/**
 * B1.8: the production wiring of the live-document cache, used by main.ts and by the tests that must run as
 * production does. The forget listener is subscribed FIRST (before any stream subscribes on the hub, whose listeners
 * run in subscription order), so on a config_published every open settings stream misses together and shares ONE
 * read per (doc, zone) through the in-flight map of liveDocument. Returns the undo (tests).
 */
export function cacheLiveDocumentsOn(hub: { subscribe(channel: string, listener: (payload: Record<string, unknown> | null) => void): () => void }, ttlMs = LIVE_DOCUMENTS_TTL_MS): () => void {
  const unsubscribe = hub.subscribe(CONFIG_CHANNEL, () => forgetLiveDocuments());
  cacheLiveDocuments(ttlMs);
  return () => {
    unsubscribe();
    cacheLiveDocuments(0);
  };
}

export function forgetLiveDocuments(): void {
  liveCache.generation += 1;
  liveCache.entries.clear();
  liveCache.inFlight.clear();
}

async function readLiveDocument<T>(ex: Executor, doc: ConfigDoc, zoneId: string): Promise<LiveDocument<T> | null> {
  const row = await ex.selectFrom("config_live").select(["version", "document"]).where("doc", "=", doc).where("zone_id", "=", zoneId).executeTakeFirst();
  if (row !== undefined) return { version: row.version, document: row.document as T, usesStandard: false, scope: zoneId };
  if (countryOfKey(zoneId) !== null) return null;
  const zone = await ex.selectFrom("zones").select("country").where("zone_id", "=", zoneId).executeTakeFirst();
  if (zone === undefined) return null;
  const key = standardKey(zone.country);
  const standard = await ex.selectFrom("config_live").select(["version", "document"]).where("doc", "=", doc).where("zone_id", "=", key).executeTakeFirst();
  if (standard === undefined) return null;
  return { version: standard.version, document: { ...(standard.document as Doc), zoneId, usesStandard: true } as T, usesStandard: true, scope: key };
}
