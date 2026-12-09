import { debtsByCurrency } from "./debt.js";
import { feesPayableByCard } from "./feeStripe.js";
import type { Executor, Trx } from "../db/db.js";
import { schemaProblem } from "../contract/schemas.js";
import { ApiError, badRequest } from "../http/errors.js";
import { moderationView } from "./moderation.js";
import { audit } from "../admin/audit.js";

/** The rider's own profile (contract §2 Rider, v0.5.1 outstanding / language / consents). */

type RiderRow = {
  rider_id: string;
  phone: string;
  first_name: string;
  email: string | null;
  email_verified_at?: Date | null;
  status: "active" | "suspended";
  language: string | null;
  rating_sum: number;
  rating_count: number;
  version: number;
  outstanding_minor: string;
  outstanding_currency: string | null;
  consents: unknown;
  pin_always?: boolean;
  ride_profile?: "personal" | "business";
};

/**
 * v0.18.7 (Q3, contract.json#pickupWaiting.debtByCurrency): what the rider owes per currency, oldest debt first.
 * Rider.outstanding is the first of them (riders.outstanding_minor / outstanding_currency keep that one).
 */
export async function outstandingByCurrency(ex: Executor, riderId: string): Promise<Array<{ amountMinor: number; currency: string }>> {
  // S5 J8 (contract v0.18.84 debtModel.riderWallet): derived from the wallet — the debt per currency = −min(0, balance).
  return (await debtsByCurrency(ex, riderId)).map(({ amountMinor, currency }) => ({ amountMinor, currency }));
}

export function riderView(row: RiderRow, currency: string, byCurrency?: Array<{ amountMinor: number; currency: string }>): Record<string, unknown> {
  const outstanding = Number(row.outstanding_minor);
  return {
    riderId: row.rider_id,
    firstName: row.first_name,
    phone: row.phone,
    ...(row.email ? { email: row.email } : {}),
    // G30 v0.18.76 (contract.json#emailVerified.field): when the current e-mail was proven; never masked.
    ...(row.email && row.email_verified_at ? { emailVerifiedAt: row.email_verified_at.toISOString() } : {}),
    ...(row.rating_count > 0 ? { rating: Math.round((row.rating_sum / row.rating_count) * 100) / 100 } : {}),
    status: row.status,
    version: row.version,
    // v0.18.7 (Q3): the owed fees in the rider's oldest owed currency; every currency in outstandingByCurrency.
    outstanding: outstanding > 0 ? { amountMinor: outstanding, currency: row.outstanding_currency ?? currency } : null,
    ...(byCurrency !== undefined ? { outstandingByCurrency: byCurrency } : {}),
    ...(row.language ? { language: row.language } : {}),
    consents: row.consents ?? {},
    // v0.18.175 (contract.json#pinPerZone.riderChoice): the rider's own PIN choice, always sent (default off).
    safety: { pinAlways: row.pin_always === true },
    // v0.18.208 (contract.json#rideProfile): always sent; personal when never set.
    rideProfile: row.ride_profile === "business" ? "business" : "personal",
    // v0.18.39 A2 (G16): the rider sees a warning or pause with its reason.
    moderation: moderationView(row as never),
  };
}

async function loadRider(ex: Executor, riderId: string, lock = false): Promise<RiderRow> {
  let query = ex.selectFrom("riders").selectAll().where("rider_id", "=", riderId);
  if (lock) query = query.forUpdate();
  const row = await query.executeTakeFirst();
  if (row === undefined) throw new ApiError("not_found", "No such rider.", { reason: "rider_not_found" });
  return row as unknown as RiderRow;
}

export async function getRiderProfile(ex: Executor, riderId: string, currency: string) {
  const view = riderView(await loadRider(ex, riderId), currency, await outstandingByCurrency(ex, riderId));
  // v0.18.136 (DRAFT, contract.json#stripeFees.profile): the owed fees she can pay with Stripe in the app now.
  const payable = await feesPayableByCard(ex, riderId);
  return payable.length > 0 ? { ...view, feesPayableByCard: payable } : view;
}

export async function updateRiderProfile(trx: Trx, riderId: string, body: unknown, currency: string, now: Date) {
  // G30 v0.18.76 (contract.json#emailVerified.writePaths.riderPatch): the e-mail changes only by code; refused before
  // the schema and version checks, nothing saved.
  if (typeof body === "object" && body !== null && "email" in body) {
    throw badRequest("Change the e-mail with a code: POST /account/email/change.", "email_needs_code");
  }
  // v0.18.208 (contract.json#rideProfile.error): another value is 400 invalid_request reason invalid_ride_profile.
  if (typeof body === "object" && body !== null && "rideProfile" in body && !["personal", "business"].includes((body as { rideProfile: unknown }).rideProfile as string)) {
    throw badRequest("The ride profile is personal or business.", "invalid_ride_profile");
  }
  const problem = schemaProblem("RiderProfileUpdate", body);
  if (problem !== null) throw badRequest(`The profile change is not valid: ${problem}.`, "invalid_body");
  const update = body as { expectedVersion: number; firstName?: string; language?: string; consents?: Record<string, boolean>; safety?: { pinAlways: boolean }; rideProfile?: "personal" | "business" };
  const row = await loadRider(trx, riderId, true);
  if (row.version !== update.expectedVersion) {
    throw new ApiError("version_mismatch", "Your profile changed since you last saw it.", { projection: riderView(row, currency) });
  }
  if (update.firstName !== undefined && update.firstName.trim() === "") throw badRequest("The first name cannot be empty.", "invalid_body");
  await trx
    .updateTable("riders")
    .set({
      ...(update.firstName !== undefined ? { first_name: update.firstName.trim() } : {}),
      ...(update.language !== undefined ? { language: update.language } : {}),
      ...(update.consents !== undefined ? { consents: JSON.stringify({ ...((row.consents as object) ?? {}), ...update.consents }) } : {}),
      ...(update.safety !== undefined ? { pin_always: update.safety.pinAlways } : {}),
      ...(update.rideProfile !== undefined ? { ride_profile: update.rideProfile } : {}),
      version: row.version + 1,
      updated_at: now,
    })
    .where("rider_id", "=", riderId)
    .execute();
  // v0.18.175 (contract.json#pinPerZone.riderChoice): who turned the PIN on all his rides on or off, and when.
  const was = row.pin_always === true;
  if (update.safety !== undefined && update.safety.pinAlways !== was) {
    await audit(trx, { adminId: null, action: "rider.safety_changed", targetType: "rider", targetId: riderId, detail: { pinAlways: { from: was, to: update.safety.pinAlways } }, at: now });
  }
  // v0.18.208 (contract.json#rideProfile.patch): audit-logged like the other profile changes.
  const wasProfile = row.ride_profile === "business" ? "business" : "personal";
  if (update.rideProfile !== undefined && update.rideProfile !== wasProfile) {
    await audit(trx, { adminId: null, action: "rider.ride_profile_changed", targetType: "rider", targetId: riderId, detail: { rideProfile: { from: wasProfile, to: update.rideProfile } }, at: now });
  }
  return riderView(await loadRider(trx, riderId), currency, await outstandingByCurrency(trx, riderId));
}
