import { contract } from "../contract/contract.js";

/**
 * Contract v0.18.207 (contract.json#tabBarSwitch; owner 2026-12-07 "Add switch", APPLEBAR off-switch): the zone's switch
 * for the rider app's native iOS tab bar, RiderAppConfig.tabBar { nativeIos } (Admin Dispatch › Safety, next to Crash
 * reports). The zone's own rider document, else its country standard (the same lookup as every rider document field).
 * Never saved = configDefaults.tabBarNativeIosOn (true). Served always. Off = the classic bar at the next cold start.
 */
export const DEFAULT_TAB_BAR_NATIVE_IOS_ON: boolean = (contract as unknown as { configDefaults: { tabBarNativeIosOn?: boolean } }).configDefaults.tabBarNativeIosOn ?? true;

type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);

/** Why a rider document's tabBar is not valid (null = valid or absent). Checked here whatever contract copy the schema reads. */
export function tabBarProblem(document: unknown): string | null {
  if (!isObject(document) || !("tabBar" in document)) return null;
  const value = document["tabBar"];
  if (!isObject(value)) return "tabBar must be an object { nativeIos }";
  for (const key of Object.keys(value)) if (key !== "nativeIos") return `tabBar.${key} is not a field`;
  if ("nativeIos" in value && typeof value["nativeIos"] !== "boolean") return "tabBar.nativeIos must be true or false";
  return null;
}

/** The served rider document: tabBar.nativeIos is always there (the stored value, else the default). */
export function withTabBar(document: Doc): Doc {
  const own = isObject(document["tabBar"]) ? document["tabBar"] : {};
  const nativeIos = typeof own["nativeIos"] === "boolean" ? own["nativeIos"] : DEFAULT_TAB_BAR_NATIVE_IOS_ON;
  return { ...document, tabBar: { ...own, nativeIos } };
}
