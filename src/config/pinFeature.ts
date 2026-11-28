import type { Executor } from "../db/db.js";
import { pinSettingsOf } from "../trips/ride/settings.js";
import { draftForPreview } from "./preview.js";
import { liveDocument } from "./service.js";

/**
 * Contract v0.18.175 (contract.json#pinPerZone.riderConfigFeature; owner 2026-11-28 "PIN per zone - Fix now"): the rider
 * app's features.pin is the zone's live DriverAppConfig.pickupPin.required (its own driver document, else its country
 * Standard's — liveDocument falls back —, else configDefaults.pickupPin.required = false). The same function POST /trips
 * uses (pinSettingsOf), so the app and a new trip's zone PIN never differ. The rider document's own features.pin is
 * ignored on read (kept as stored, Rule 21). A preview admin asking ?draft=1 gets the driver DRAFT when there is one.
 */
export async function zonePinOn(ex: Executor, zoneId: string, previewDraft: boolean): Promise<boolean> {
  const driver = (previewDraft ? await draftForPreview(ex, "driver_app_config", zoneId) : null) ?? (await liveDocument(ex, "driver_app_config", zoneId));
  return pinSettingsOf(driver?.document).required;
}

type Doc = Record<string, unknown>;
const isObject = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value);

/** GET /rider/config: features.pin from the zone; nothing else changes. */
export function withPinFeature(document: Doc, pin: boolean): Doc {
  return { ...document, features: { ...(isObject(document["features"]) ? document["features"] : {}), pin } };
}
