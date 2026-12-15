import type { Db, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { expectVersion, lockOwnTrip, readOwnTrip, touchTrip } from "../trips/commands.js";
import { checkPaymentMethod } from "../trips/finish.js";
import { isCardMethod } from "./cardZone.js";
import { cancelHoldQuietly, placeCardHold, recordCardHold, type PlacedHold } from "./rideCard.js";
import "./cardSchema.js";

/**
 * Owner 2026-12-14 (contract.json#cardPayments.switchMethod): PATCH /trips/{tripId} { expectedVersion, paymentMethod,
 * paymentMethodId? } after booking and during the ride.
 *   - to card / apple_pay / google_pay (from cash, the wallet or another non-cash method): a hold of the current price
 *     + zone % on the new method first (off-session, key ride_switch:<trip>:<version>:<method>:<pm>, so a repeated
 *     request is the same hold). Refused = 402 payment_declined, 3-D Secure = 402 payment_action_required; the ride
 *     keeps its old method. On success the trip's method, card and hold change; the old holds are released by the card job.
 *   - to cash: never from card / apple_pay / google_pay (400 payment_method_locked, routes.ts); from the wallet: allowed.
 * The same method and card again: nothing changes. An ended ride cannot switch (409 invalid_transition).
 * Fable 2 M10: the hold is placed by prepareSwitchHold with NO transaction open and no row lock; the transaction then
 * locks the trip, checks its version is still the one the hold was priced on, and records it. A hold whose transaction
 * fails is cancelled at once (switchRoute), and the orphan sweep is the second net.
 * Fable 2 (SHOULD): at most MAX_SWITCHES card switches per ride (409 payment_switch_limit), so a ride never collects a
 * pile of holds on the rider's cards.
 */
export const MAX_SWITCHES = 3;
type SwitchBody = { expectedVersion: number; paymentMethod: string; paymentMethodId?: string | undefined };

const switchKey = (trip: TripRow, body: SwitchBody) => `ride_switch:${trip.trip_id}:${trip.version}:${body.paymentMethod}:${body.paymentMethodId ?? ""}`;

async function switchesOf(ex: Db | Trx, tripId: string): Promise<number> {
  const row = await ex.selectFrom("trip_card_holds").select((eb) => eb.fn.countAll<string>().as("n")).where("trip_id", "=", tripId).where("change_id", "like", "switch:%").executeTakeFirstOrThrow();
  return Number(row.n);
}
const limitReached = () => new ApiError("conflict", `The payment method of a ride can be changed at most ${MAX_SWITCHES} times.`, { reason: "payment_switch_limit" });

/** The Stripe step of a switch to a card method, with no transaction open. Null when no hold is needed (or the trx answers). */
export async function prepareSwitchHold(db: Db, riderId: string, tripId: string, body: SwitchBody, supported: readonly string[], now: Date): Promise<PlacedHold | null> {
  if (!isCardMethod(body.paymentMethod)) return null;
  const trip = await readOwnTrip(db, tripId, { actor: "rider", subjectId: riderId });
  // A wrong version, an ended ride or the same method: the transaction gives the answer; nothing is held.
  if (trip.version !== body.expectedVersion || trip.ended_at !== null) return null;
  if (body.paymentMethod === trip.payment_method && (body.paymentMethodId ?? null) === (trip.payment_method_id ?? null)) return null;
  await checkPaymentMethod(db, trip.zone_id, body.paymentMethod, supported);
  if (trip.card_state === "held" && (await switchesOf(db, trip.trip_id)) >= MAX_SWITCHES) throw limitReached();
  return placeCardHold(db, { tripId: trip.trip_id, riderId, zoneId: trip.zone_id, method: body.paymentMethod, paymentMethodId: body.paymentMethodId ?? null, currency: trip.currency, amountMinor: Number(trip.fare_minor ?? 0) - Number(trip.wallet_applied_minor ?? 0), idempotencyKey: switchKey(trip, body), bindToTrip: true }, now);
}

/** Cancels a prepared switch hold when its transaction did not record it (never throws). */
export async function dropUnusedSwitchHold(db: Db, tripId: string, placed: PlacedHold | null): Promise<void> {
  if (!placed) return;
  const row = await db.selectFrom("trips").select("payment_intent_id").where("trip_id", "=", tripId).executeTakeFirst();
  if (row?.payment_intent_id !== placed.intentId) await cancelHoldQuietly(placed.intentId);
}

export async function switchPaymentMethod(trx: Trx, riderId: string, tripId: string, body: SwitchBody, supported: readonly string[], now: Date, placed: PlacedHold | null = null): Promise<TripRow> {
  const trip = await lockOwnTrip(trx, tripId, { actor: "rider", subjectId: riderId });
  expectVersion(trip, body.expectedVersion, "rider");
  const wanted = body.paymentMethod;
  if (wanted === trip.payment_method && (body.paymentMethodId ?? null) === (trip.payment_method_id ?? null)) return trip;
  if (trip.ended_at !== null) throw new ApiError("invalid_transition", "This ride has ended.", { reason: "trip_ended" });
  if (wanted === "cash") {
    if (isCardMethod(trip.payment_method) || trip.ride_profile === "business") throw badRequest("A ride paid by card, Apple Pay or Google Pay is always paid that way.", "payment_method_locked");
    await checkPaymentMethod(trx, trip.zone_id, "cash", supported);
    return touchTrip(trx, trip, { payment_method: "cash", payment_method_id: null }, now);
  }
  if (!isCardMethod(wanted)) throw badRequest("This payment method cannot be used. Choose another one.", "payment_method_not_available");
  await checkPaymentMethod(trx, trip.zone_id, wanted, supported);
  const oldIntent = trip.card_state === "held" ? trip.payment_intent_id : null;
  if (oldIntent && (await switchesOf(trx, trip.trip_id)) >= MAX_SWITCHES) throw limitReached();
  const oldHold = Number(trip.hold_amount_minor ?? 0);
  // The hold placed before this transaction (prepareSwitchHold, same version = same price) is recorded on the trip.
  if (placed) await recordCardHold(trx, trip.trip_id, placed);
  const held = placed?.intentId ?? null;
  if (held && oldIntent && oldIntent !== held) {
    // The old hold and any extra holds are released by the card job (trip_card_holds to_release).
    await trx.insertInto("trip_card_holds").values({ payment_intent_id: oldIntent, trip_id: trip.trip_id, change_id: `switch:${trip.version}`, amount_minor: Math.max(1, oldHold), hold_expires_at: trip.hold_expires_at ?? now, status: "to_release", created_at: now }).onConflict((oc) => oc.column("payment_intent_id").doNothing()).execute();
    await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", trip.trip_id).where("status", "=", "held").execute();
  }
  const fresh = await trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
  return touchTrip(trx, fresh, { payment_method: wanted }, now);
}
