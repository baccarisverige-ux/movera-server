import { liveDocument } from "../config/service.js";
import type { Db } from "../db/db.js";
import { alertOnce } from "./cardEvents.js";
import { cardSettingsOf } from "./cardZone.js";
import { cardFlows } from "./rideCard.js";
import { clearStripeAuthRefused, stripeAuthRefusedAt } from "./stripe.js";

/**
 * Fable security M9 (2026-12-15): a card health check of the card job. Card payments on in a zone while the Connect
 * webhook secret is not set means Stripe Connect events (driver accounts, payouts, failed payouts) are lost: one card
 * alert (payment_failed) for the admin. The server sets whether the secret is set at start (app.ts).
 */
let connectSecretSet = true;
export function setConnectSecretSet(set: boolean): void {
  connectSecretSet = set;
}

/** True when an alert is (or already was) raised. */
export async function cardHealth(db: Db, now: Date): Promise<boolean> {
  // Fable security M8: Stripe refused this server's key (401 / 403): one alert per day it happens.
  const refused = stripeAuthRefusedAt();
  if (refused) {
    await alertOnce(db, `stripe_auth_refused:${refused.toISOString().slice(0, 10)}`, { title: "Stripe refused this server's key (401 / 403)", detail: "Check STRIPE_SECRET_KEY (expired, rolled or missing a right). Card payments fail until it is fixed." }, now);
    clearStripeAuthRefused();
    return true;
  }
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
