import { liveDocument } from "../config/service.js";
import type { Db } from "../db/db.js";
import { alertOnce } from "./cardEvents.js";
import { cardSettingsOf } from "./cardZone.js";
import { cardFlows } from "./rideCard.js";

/**
 * Fable security M9 (2026-12-15): a card health check of the card job. Card payments on in a zone while the Connect
 * webhook secret is not set means Stripe Connect events (driver accounts, payouts, failed payouts) are lost: one card
 * alert (payment_failed) for the admin. The server sets whether the secret is set at start (app.ts).
 */
let connectSecretSet = true;
export function setConnectSecretSet(set: boolean): void {
  connectSecretSet = set;
}

/** True when the alert is (or already was) raised. */
export async function cardHealth(db: Db, now: Date): Promise<boolean> {
  if (connectSecretSet || !cardFlows()) return false;
  const zones = await db.selectFrom("zones").select(["zone_id", "country"]).execute();
  for (const zone of zones) {
    const doc = await liveDocument(db, "rider_app_config", zone.zone_id);
    if (!cardSettingsOf(doc?.document, zone.country).on) continue;
    await alertOnce(db, "connect_webhook_secret_missing", { title: "Card payments are on but the Stripe Connect webhook secret is not set", detail: "STRIPE_CONNECT_WEBHOOK_SECRET is missing: driver account and payout events from Stripe are not received." }, now);
    return true;
  }
  return false;
}
