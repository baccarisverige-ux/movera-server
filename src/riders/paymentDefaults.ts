import "./paymentDefaultsSchema.js";
import type { Executor } from "../db/db.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { riderInZones, zonesOf } from "../admin/lists.js";
import type { Principal } from "../auth/guard.js";
import { checkPaymentMethod } from "../trips/finish.js";

/**
 * Payment screens D-1 (P2b foundations, Fable P2 ruling 2026-12-16): the rider's default payment method PER PROFILE
 * (personal | business), so the Business profile can pay with another method than the personal one.
 * - the method must be one the rider's zone offers now (the booking check: payment_method_off / _not_available /
 *   _coming_soon); Pay in car is always there;
 * - method 'card' names an ACTIVE saved card of THIS rider (not removed, not expired); anything else is card_not_found,
 *   the same answer for a card of another rider and one that never existed;
 * - the old single default (POST /payment-methods/default) is not touched;
 * - the apps fall back themselves when a stored default can no longer be used (removed or expired card, method off) and
 *   write the fallback back with PUT.
 */
export const PROFILES = ["personal", "business"] as const;
export type RideProfile = (typeof PROFILES)[number];
export type PaymentDefault = { method: string; paymentMethodId: string | null; updatedAt: string };

/** GET /rider/payment-defaults: both profiles, each null until set. */
export async function paymentDefaults(ex: Executor, riderId: string): Promise<Record<RideProfile, PaymentDefault | null>> {
  const rows = await ex.selectFrom("rider_payment_defaults").select(["profile", "method", "payment_method_id", "updated_at"]).where("rider_id", "=", riderId).execute();
  const of = (profile: RideProfile) => {
    const row = rows.find((r) => r.profile === profile);
    return row ? { method: row.method, paymentMethodId: row.payment_method_id, updatedAt: row.updated_at.toISOString() } : null;
  };
  return { personal: of("personal"), business: of("business") };
}

/** A card valid through the end of its expiry month (UTC); no expiry known = active. */
const notExpired = (month: number | null, year: number | null, now: Date) =>
  month === null || year === null || year > now.getUTCFullYear() || (year === now.getUTCFullYear() && month >= now.getUTCMonth() + 1);

/** PUT /rider/payment-defaults: sets one profile's default after the zone and card checks; answers both. */
export async function setPaymentDefault(
  ex: Executor,
  riderId: string,
  input: { profile: RideProfile; method: string; paymentMethodId?: string | undefined },
  zoneId: string,
  supported: readonly string[],
  now: Date,
): Promise<Record<RideProfile, PaymentDefault | null>> {
  await checkPaymentMethod(ex, zoneId, input.method, supported);
  let card: string | null = null;
  if (input.method === "card") {
    const row = await ex
      .selectFrom("rider_cards")
      .select(["payment_method_id", "exp_month", "exp_year"])
      .where("payment_method_id", "=", input.paymentMethodId ?? "")
      .where("rider_id", "=", riderId)
      .where("removed_at", "is", null)
      .executeTakeFirst();
    if (!row || !notExpired(row.exp_month, row.exp_year, now)) throw badRequest("This card is not one of your saved cards.", "card_not_found");
    card = row.payment_method_id;
  }
  await ex
    .insertInto("rider_payment_defaults")
    .values({ rider_id: riderId, profile: input.profile, method: input.method, payment_method_id: card, updated_at: now })
    .onConflict((oc) => oc.columns(["rider_id", "profile"]).doUpdateSet({ method: input.method, payment_method_id: card, updated_at: now }))
    .execute();
  return paymentDefaults(ex, riderId);
}

/** GET /admin/riders/:riderId/payment-defaults (riders.read, zone scope): the two methods only (no card id). */
export async function adminPaymentDefaults(ex: Executor, who: Principal, riderId: string) {
  const zones = zonesOf(who);
  let q = ex.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId);
  if (zones) q = q.where(riderInZones(zones));
  if (!(await q.executeTakeFirst())) {
    const exists = await ex.selectFrom("riders").select("rider_id").where("rider_id", "=", riderId).executeTakeFirst();
    if (!exists) throw notFound("No such rider.", "rider_not_found");
    throw new ApiError("forbidden", "This rider has not ridden in your zones.", { reason: "zone_out_of_scope" });
  }
  const d = await paymentDefaults(ex, riderId);
  return { riderId, personal: d.personal?.method ?? null, business: d.business?.method ?? null };
}
