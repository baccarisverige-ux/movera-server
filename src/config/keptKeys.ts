import { contract } from "../contract/contract.js";
import type { ConfigDoc } from "../db/schema.js";
import { ApiError } from "../http/errors.js";

/**
 * v0.18.123 SF-F1-3 (owner 2026-11-17 Q-SCS-1 "Keep values, save rest (Rec.)", contract.json#configDocs.keptKeys): the
 * kept keys per document (dotted paths), read from the contract copy. A save that leaves one out does not wipe it.
 */
const listed = (contract as unknown as { configDocs: { keptKeys: Record<string, unknown> } }).configDocs.keptKeys;
// v0.18.130 (configDocs.keptKeys.driver_app_config): the driver document keeps realtime.oneStream (v0.18.122 switch).
// v0.18.150: and realtime.oneStreamFallback (the two backup numbers under the switch), from the same contract list.
// v0.18.154 P16c (configDocs.keptKeys.appUpdateNote): both app documents keep appUpdate.minVersion and appUpdate.storeUrls.
export const KEPT_KEYS: Partial<Record<ConfigDoc, readonly string[]>> = {
  // Map cars on roads (review of #385, 2026-12-11): CountryRules.mapCars is changed by its own API only (PUT
  // /admin/maps/cars-on-roads), so a whole-document save from another screen that leaves it out must not reset the
  // kill switch or the limits. Listed here until the contract copy's configDocs.keptKeys.country_rules carries it.
  country_rules: [...new Set([...(listed["country_rules"] as string[]), "mapCars"])],
  // v0.18.232 (contract.json#dispatch.searchStop): the dispatch list carries searchStopAfterMin, and reoffer (v0.18.241).
  // contract.json#ownTurns.setting: DispatchDocument.ownTurns (the turns, one switch per zone). Listed here until the
  // contract copy's configDocs.keptKeys.dispatch carries it.
  dispatch: [...new Set([...(listed["dispatch"] as string[]), "ownTurns"])],
  // v0.18.220 (contract.json#silentWhileOnline.settings): the two silence settings are kept keys. Listed here until the
  // contract copy's configDocs.keptKeys.driver_app_config carries them.
  // v0.18.300 (contract.json#bankPayouts.kept): the bank payouts switch too, and bankDetails (v0.18.281), until the copy carries them.
  driver_app_config: [...new Set([...(listed["driver_app_config"] as string[]), "offers.autoOffline.silentExcludeSeconds", "offers.autoOffline.silentPushSeconds", "bankPayouts", "bankDetails"])],
  rider_app_config: listed["rider_app_config"] as string[],
  // v0.18.222 (contract.json#pickupLock.setting, configDocs.keptKeys.pricing): a pricing save that leaves pickupLock out
  // keeps the stored radius; with none stored nothing is written (GET still serves the default 300, read-only).
  pricing: listed["pricing"] as string[],
};

type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc => value !== null && typeof value === "object" && !Array.isArray(value);

/** removeKeys may name only kept keys of this document (else 400 unknown_kept_key, nothing saved). */
export function checkRemoveKeys(doc: ConfigDoc, removeKeys: readonly string[]): void {
  const kept = KEPT_KEYS[doc] ?? [];
  const unknown = removeKeys.filter((key) => !kept.includes(key));
  if (unknown.length > 0) throw new ApiError("invalid_request", "removeKeys may name only the kept keys of this document.", { reason: "unknown_kept_key", details: unknown.map((key) => `key:${key}`) });
}

/**
 * The sent document with every kept key put back that the stored document (the scope's draft, else its own live
 * document; null when the scope has none) has and the sent one leaves out, unless removeKeys names it. Never refuses.
 */
export function withKeptKeys(doc: ConfigDoc, stored: unknown, sent: unknown, removeKeys: readonly string[]): { document: unknown; kept: string[] } {
  const keys = KEPT_KEYS[doc];
  if (keys === undefined || !isObject(stored) || !isObject(sent)) return { document: sent, kept: [] };
  const document: Doc = structuredClone(sent);
  const kept: string[] = [];
  for (const path of keys) {
    if (removeKeys.includes(path)) continue;
    const parts = path.split(".");
    const leaf = parts.pop()!;
    let from: unknown = stored;
    for (const part of parts) from = isObject(from) ? from[part] : undefined;
    if (!isObject(from) || !(leaf in from)) continue;
    let into: Doc = document;
    let ok = true;
    for (const part of parts) {
      if (into[part] === undefined) into[part] = {};
      if (!isObject(into[part])) { ok = false; break; }
      into = into[part] as Doc;
    }
    if (!ok || leaf in into) continue;
    into[leaf] = structuredClone(from[leaf]);
    kept.push(path);
  }
  return { document: kept.length > 0 ? document : sent, kept };
}
