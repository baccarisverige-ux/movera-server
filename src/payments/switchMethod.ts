import { sql } from "kysely";
import type { Db, Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { ApiError, badRequest } from "../http/errors.js";
import { expectVersion, lockOwnTrip, readOwnTrip, touchTrip } from "../trips/commands.js";
import { checkPaymentMethod } from "../trips/finish.js";
import { changeToPayInCar, OWN_TO_CAR, payInCarUntilOf } from "./bookedToCar.js";
import { holdAmountOf, isCardMethod, laterRideRefuses } from "./cardZone.js";
import { isPaidInApp } from "./appMethods.js";
import { cardPays } from "./cardPays.js";
import { cancelHoldQuietly, holdChanged, placeCardHold, recordCardHold, renewalRefusals, shownHoldPercentOf, type PlacedHold } from "./rideCard.js";
import { chargeable } from "./stripe.js";
import "./cardSchema.js";

/**
 * Owner 2026-12-14 (contract.json#cardPayments.switchMethod): PATCH /trips/{tripId} { expectedVersion, paymentMethod,
 * paymentMethodId? } after booking and during the ride.
 *   - to card / apple_pay / google_pay (from cash, the wallet or another non-cash method): a hold of the current price
 *     + zone % on the new method first (off-session, key ride_switch:<trip>:<version>:<method>:<pm>, so a repeated
 *     request is the same hold). Refused = 402 payment_declined, 3-D Secure = 402 payment_action_required; the ride
 *     keeps its old method. On success the trip's method, card and hold change; the old holds are released by the card job.
 *   - to cash: never from card / apple_pay / google_pay / an app method (400 payment_method_locked, routes.ts); from the wallet: allowed.
 *     Contract 0.18.277: a ride booked for later by card / apple_pay / google_pay may, until 2 h before pickup (bookedToCar.ts).
 * The same method and card again: nothing changes. An ended ride cannot switch (409 invalid_transition).
 * Fable 2 M10: the hold is placed by prepareSwitchHold with NO transaction open and no row lock; the transaction then
 * locks the trip, checks its version is still the one the hold was priced on, and records it. A hold whose transaction
 * fails is cancelled at once (switchRoute), and the orphan sweep is the second net.
 * Fable 2 (SHOULD): at most MAX_SWITCHES card switches per ride (409 payment_switch_limit), so a ride never collects a
 * pile of holds on the rider's cards.
 */
export const MAX_SWITCHES = 3;
type SwitchBody = { expectedVersion: number; paymentMethod: string; paymentMethodId?: string | undefined; walletAgreement?: { version: number; accepted: boolean } | undefined; /** Contract 0.18.247: TripProjection.switchCardHold as she saw it. */ cardHoldShown?: { amountMinor: number; currency: string } | undefined };

const switchKey = (trip: TripRow, body: SwitchBody) => `ride_switch:${trip.trip_id}:${trip.version}:${body.paymentMethod}:${body.paymentMethodId ?? ""}`;

/**
 * Fable 3b (contract.json#cardPayments.holdReconfirm): the SAME method and card again re-confirms the ride's hold, but
 * only when it needs it: the hold has ended, it ends before the booked pickup, or its renewal was refused (the bank
 * wanted the rider). Then a NEW hold is placed while she is in the app (on-session; 3-D Secure = the usual 402 and
 * adopt), recorded, and the old one released. Not counted as a switch. A healthy hold: nothing changes.
 */
export async function needsReconfirm(ex: Db | Trx, trip: TripRow, now: Date): Promise<boolean> {
  if (trip.card_state !== "held" || !trip.payment_intent_id || !trip.hold_expires_at || trip.ended_at !== null) return false;
  if (trip.hold_expires_at.getTime() <= now.getTime()) return true;
  if (trip.kind === "scheduled" && trip.scheduled_at && trip.hold_expires_at.getTime() < trip.scheduled_at.getTime()) return true;
  return (await renewalRefusals(ex, trip.trip_id, trip.hold_expires_at)).length > 0;
}
const sameMethod = (trip: TripRow, body: SwitchBody) => body.paymentMethod === trip.payment_method && (body.paymentMethodId ?? null) === (trip.payment_method_id ?? null);
/** The repeat after a bank check of a re-confirm: the same method, and the pi_ the 402 named. */
const reconfirmAdopt = (trip: TripRow, body: SwitchBody) => body.paymentMethod === trip.payment_method && (body.paymentMethodId ?? "").startsWith("pi_");

async function switchesOf(ex: Executor, tripId: string): Promise<number> {
  const row = await ex.selectFrom("trip_card_holds").select((eb) => eb.fn.countAll<string>().as("n")).where("trip_id", "=", tripId).where("change_id", "like", "switch:%").executeTakeFirstOrThrow();
  return Number(row.n);
}
/**
 * No card hold is placed any more: MAX_SWITCHES moves to another card while one is held. Contract 0.18.277: a booked ride's
 * moves from the card to pay in the car count too, so going to and fro never makes a pile of holds; live rides as before.
 */
async function atSwitchLimit(ex: Executor, trip: TripRow): Promise<boolean> {
  const own = Number((await ex.selectFrom("trip_card_holds").select((eb) => eb.fn.countAll<string>().as("n")).where("trip_id", "=", trip.trip_id).where("change_id", "like", `${OWN_TO_CAR}%`).executeTakeFirstOrThrow()).n);
  if (trip.card_state !== "held" && own === 0) return false;
  return own + (await switchesOf(ex, trip.trip_id)) >= MAX_SWITCHES;
}
const limitReached = () => new ApiError("conflict", "The payment method of this ride cannot be changed again.", { reason: "payment_switch_limit" });

const holdFor = (trip: TripRow, percent: number): number => (chargeable(cardPays(trip), trip.currency) ? holdAmountOf(cardPays(trip), percent) : 0);

/**
 * TripProjection.switchCardHold (contract 0.18.247, Fable 1): what a move to card, Apple Pay or Google Pay would hold now, the
 * same for each of them. Null when the ride has ended, the zone has no card, no switch is possible (the limit; a ride booked
 * for later while cardPayments.laterRides is closed), or nothing would be held.
 */
export async function switchCardHoldOf(ex: Executor, trip: TripRow): Promise<{ amountMinor: number; currency: string } | null> {
  if (trip.ended_at !== null || laterRideRefuses({ kind: trip.kind, has: trip.payment_method }, "card")) return null;
  const percent = await shownHoldPercentOf(ex, trip.zone_id);
  if (percent === null) return null;
  const amountMinor = holdFor(trip, percent);
  if (amountMinor <= 0 || (await atSwitchLimit(ex, trip))) return null;
  return { amountMinor, currency: trip.currency };
}

/** The Stripe step of a switch to a card method, with no transaction open. Null when no hold is needed (or the trx answers). */
export async function prepareSwitchHold(db: Db, riderId: string, tripId: string, body: SwitchBody, supported: readonly string[], now: Date): Promise<PlacedHold | null> {
  if (!isCardMethod(body.paymentMethod)) return null;
  const trip = await readOwnTrip(db, tripId, { actor: "rider", subjectId: riderId });
  // A wrong version, an ended ride or the same method: the transaction gives the answer; nothing is held.
  if (trip.version !== body.expectedVersion || trip.ended_at !== null) return null;
  const reconfirm = (sameMethod(trip, body) || reconfirmAdopt(trip, body)) && (await needsReconfirm(db, trip, now));
  if (sameMethod(trip, body) && !reconfirm) return null;
  await checkPaymentMethod(db, trip.zone_id, body.paymentMethod, supported, { ride: { kind: trip.kind, has: trip.payment_method } });
  if (!reconfirm && (await atSwitchLimit(db, trip))) throw limitReached();
  // As at booking (holdShown): never more than she saw, and asked before the bank is.
  const shown = body.cardHoldShown;
  const percent = shown ? await shownHoldPercentOf(db, trip.zone_id) : null;
  const need = percent === null ? 0 : holdFor(trip, percent);
  const above = (minor: number) => shown !== undefined && percent !== null && (minor > shown.amountMinor || shown.currency !== trip.currency);
  if (above(need)) throw holdChanged(need);
  const base = reconfirm ? `ride_reconfirm:${trip.trip_id}:${trip.hold_expires_at!.getTime()}` : switchKey(trip, body);
  // Fable 3b should-fix: Stripe keeps a decline on its key, so each declined try is noted and the next try of the same
  // card uses a new key (<base>:<declined tries>), as the renewal does.
  const tries = await db.selectFrom("card_ops").select("op_key").where("kind", "=", "switch_hold").where("ref_id", "=", trip.trip_id).where("status", "=", "declined").where((eb) => eb.or([eb("op_key", "=", base), eb(sql<string>`starts_with(op_key, ${`${base}:`})`, "=", sql<string>`true`)])).execute();
  const key = tries.length > 0 ? `${base}:${tries.length}` : base;
  try {
    const placed = await placeCardHold(db, { tripId: trip.trip_id, riderId, zoneId: trip.zone_id, method: body.paymentMethod, paymentMethodId: body.paymentMethodId ?? null, walletAgreement: body.walletAgreement, currency: trip.currency, amountMinor: cardPays(trip), idempotencyKey: key, bindToTrip: true, attempt: reconfirm ? "reconfirm" : "switch" }, now, db);
    // The hold of a finished bank check (pi_) may be an older, higher one.
    if (placed && above(placed.holdMinor)) {
      await cancelHoldQuietly(placed.intentId);
      throw holdChanged(need);
    }
    return placed;
  } catch (e) {
    if (e instanceof ApiError && e.options.reason === "payment_declined" && !(body.paymentMethodId ?? "").startsWith("pi_")) {
      await db.insertInto("card_ops").values({ op_key: key, kind: "switch_hold", ref_id: trip.trip_id, status: "declined", stripe_id: null, result: null, payload: null, created_at: now, done_at: now }).onConflict((oc) => oc.column("op_key").doNothing()).execute();
    }
    throw e;
  }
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
  // Fable 3b: the same card again with a hold placed for it is a re-confirm (the hold needed it); otherwise nothing.
  const reconfirm = placed !== null && wanted === trip.payment_method && placed.paymentMethodId === trip.payment_method_id && (await needsReconfirm(trx, trip, now));
  if (sameMethod(trip, body) && !reconfirm) return trip;
  if (trip.ended_at !== null) throw new ApiError("invalid_transition", "This ride has ended.", { reason: "trip_ended" });
  if (wanted === "cash") {
    if ((await payInCarUntilOf(trx, trip, now)) !== null) return changeToPayInCar(trx, trip, now);
    // F 2026-12-23: Klarna, Revolut Pay and Link (paid in the app) are locked like card.
    if (isPaidInApp(trip.payment_method)) throw badRequest("A ride paid by card, Apple Pay or Google Pay is always paid that way.", "payment_method_locked");
    await checkPaymentMethod(trx, trip.zone_id, "cash", supported);
    return touchTrip(trx, trip, { payment_method: "cash", payment_method_id: null }, now);
  }
  if (!isCardMethod(wanted)) throw badRequest("This payment method cannot be used. Choose another one.", "payment_method_not_available");
  await checkPaymentMethod(trx, trip.zone_id, wanted, supported, { ride: { kind: trip.kind, has: trip.payment_method } });
  const oldIntent = trip.card_state === "held" ? trip.payment_intent_id : null;
  if (!reconfirm && (await atSwitchLimit(trx, trip))) throw limitReached();
  const oldHold = Number(trip.hold_amount_minor ?? 0);
  // The hold placed before this transaction (prepareSwitchHold, same version = same price) is recorded on the trip.
  if (placed) await recordCardHold(trx, trip.trip_id, placed);
  const held = placed?.intentId ?? null;
  if (held && oldIntent && oldIntent !== held) {
    // The old hold and any extra holds are released by the card job (trip_card_holds to_release).
    await trx.insertInto("trip_card_holds").values({ payment_intent_id: oldIntent, trip_id: trip.trip_id, change_id: `${reconfirm ? "reconfirm" : "switch"}:${trip.version}`, amount_minor: Math.max(1, oldHold), hold_expires_at: trip.hold_expires_at ?? now, status: "to_release", created_at: now }).onConflict((oc) => oc.column("payment_intent_id").doNothing()).execute();
    await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", trip.trip_id).where("status", "=", "held").execute();
  }
  const fresh = await trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
  // Row L-METHOD-CARD-EMPTY-ID: with no hold (the wallet pays it all, or the card part is under Stripe's smallest charge)
  // the card the rider chose is still the ride's card, as at booking (service.ts); a placed hold wrote it already.
  return touchTrip(trx, fresh, { payment_method: wanted, ...(placed ? {} : { payment_method_id: body.paymentMethodId ?? fresh.payment_method_id }) }, now);
}
