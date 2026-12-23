import { sql } from "kysely";
import type { Db, Executor } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { hhmm } from "../alerts/kinds.js";
import { renewalRefusals } from "./rideCard.js";
import { touchTrip } from "../trips/commands.js";
import { paymentMethodProblem } from "../trips/finish.js";
import { notify } from "../notifications/service.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { alertOnce } from "./cardEvents.js";
import { CARD_METHODS } from "./cardZone.js";
import type { StripeCardApi } from "./stripe.js";

/**
 * Owner decision 122 (row L-REHOLD-SILENT, 2026-12-23, money; contract v0.18.252 cardPayments.renewalRefused). A booked
 * card ride gets ONE new hold about a day before pickup (rideCard.renewHold). When the bank refuses it:
 *   - the rider is told at once, once per ride (card_renewal_refused { tripId, payInCarAt }), and may choose another card
 *     (PATCH, switchMethod); a bank that wants a check keeps its own one notice (card_confirm_needed);
 *   - if no hold covers the ride at payInCarAt (pickup less 2 h), it is paid in the car at the same price
 *     (card_renewal_pay_in_car { tripId }); refused under 2 h before: at once, and that is the only notice;
 *   - noPayInCar is NOT decided (owner's question): a zone without pay in the car changes nothing, no rider notice,
 *     one staff alert (rehold_no_car, server only);
 *   - the ride is never cancelled; old holds go to the release queue; a hold that answers after the move is given back.
 * TripProjection.cardRenewal { state, payInCarAt } is read from these facts (cardRenewalOf), on the rider and admin reads.
 * Words: en decided by the owner (A 03:17); sv / fr are the server's until D's contract names them.
 */
export const MOVE_TO_CAR_BEFORE_MS = 2 * 60 * 60 * 1000;
type Lang = "en" | "sv" | "fr";
type Words = { title: Record<Lang, string>; body: Record<Lang, string> };
const WORDS: Record<"card_renewal_refused" | "card_renewal_pay_in_car", Words> = {
  card_renewal_refused: {
    title: { en: "Your card was refused", sv: "Ditt kort nekades", fr: "Votre carte a été refusée" },
    body: { en: "Choose another card by {time}. Otherwise you pay in the car.", sv: "Välj ett annat kort senast {time}. Annars betalar du i bilen.", fr: "Choisissez une autre carte avant {time}. Sinon, vous payez dans la voiture." },
  },
  card_renewal_pay_in_car: {
    title: { en: "You pay in the car", sv: "Du betalar i bilen", fr: "Vous payez dans la voiture" },
    body: { en: "Your card was refused. Your ride stays booked, at the same price.", sv: "Ditt kort nekades. Din resa är fortfarande bokad, till samma pris.", fr: "Votre carte a été refusée. Votre course reste réservée, au même prix." },
  },
};
const payInCarAtOf = (pickup: Date): Date => new Date(pickup.getTime() - MOVE_TO_CAR_BEFORE_MS);

type RideRef = { trip_id: string; rider_id: string; zone_id: string };

/** One notice of this kind per ride, in her language, opening the ride (the row is written before the push goes). */
async function tellOnce(db: Db, trip: RideRef, kind: keyof typeof WORDS, data: Record<string, string>, now: Date, time?: Date): Promise<void> {
  const sent = await db.selectFrom("notifications").select("notification_id").where("subject_id", "=", trip.rider_id).where("kind", "=", kind).where("trip_id", "=", trip.trip_id).executeTakeFirst();
  if (sent) return;
  const lang = await noticeLanguage(db, { actor: "rider", id: trip.rider_id }, trip.zone_id);
  const zone = time ? await db.selectFrom("zones").select("time_zone").where("zone_id", "=", trip.zone_id).executeTakeFirst() : undefined;
  const clock = time ? hhmm(time, zone?.time_zone ?? "Europe/Stockholm") : "";
  const { texts: _texts, ...text } = noticeTexts(lang, (l) => ({ title: WORDS[kind].title[l], body: WORDS[kind].body[l].replace("{time}", clock) }));
  await notify(db, { audience: "rider", subjectId: trip.rider_id, kind, ...text, deepLink: `movera-rider://trips/${trip.trip_id}`, tripId: trip.trip_id, data }, now);
}

/** The bank refused a booked ride's new hold (not a check): told at once, unless the move to the car is already due. */
export async function tellHoldRefused(db: Db, trip: RideRef, now: Date): Promise<void> {
  const ride = await db.selectFrom("trips").select(["kind", "scheduled_at"]).where("trip_id", "=", trip.trip_id).executeTakeFirst();
  if (ride?.kind !== "scheduled" || !ride.scheduled_at) return;
  const payInCarAt = payInCarAtOf(ride.scheduled_at);
  if (payInCarAt.getTime() <= now.getTime()) return; // the move tells her
  await tellOnce(db, trip, "card_renewal_refused", { tripId: trip.trip_id, payInCarAt: payInCarAt.toISOString() }, now, payInCarAt);
}

/**
 * The card job, after the new holds: a booked card ride 2 h or less before pickup whose hold does not cover the ride and
 * whose new hold the bank refused is moved to pay in the car (same price), or keeps the card where the zone has no in-car
 * method. A ride she put on another card that was held covers the ride and is not touched.
 */
export async function moveRefusedToCar(db: Db, now: Date, limit: number): Promise<number> {
  const due = await db
    .selectFrom("trips")
    .select(["trip_id", "rider_id", "zone_id", "payment_intent_id", "hold_expires_at", "hold_amount_minor"])
    .where("kind", "=", "scheduled")
    .where("card_state", "=", "held")
    .where("ended_at", "is", null)
    .where("payment_method", "in", [...CARD_METHODS])
    .where("scheduled_at", "<=", new Date(now.getTime() + MOVE_TO_CAR_BEFORE_MS))
    .where(sql<boolean>`hold_expires_at < scheduled_at + interval '12 hours'`)
    .where(({ exists, selectFrom }) => exists(selectFrom("card_ops as o").select("o.op_key").whereRef("o.ref_id", "=", "trips.trip_id").where("o.kind", "=", "hold").where("o.status", "=", "declined").where(sql<boolean>`o.op_key like 'ride_hold:' || trips.trip_id || ':' || (extract(epoch from trips.hold_expires_at) * 1000)::bigint || '%'`)))
    .orderBy("scheduled_at")
    .limit(limit)
    .execute();
  let moved = 0;
  for (const t of due) {
    try {
      if (await paymentMethodProblem(db, t.zone_id, "cash", ["cash"])) {
        // noPayInCar NOT decided: nothing changes, no rider notice; the staff are told once.
        await alertOnce(db, `rehold_no_car:${t.trip_id}`, { zoneId: t.zone_id, tripId: t.trip_id, title: "A booked ride's card was refused and this zone has no pay in the car", detail: `${t.trip_id}: the ride keeps the card; the end charges it off-session or opens a card debt` }, now);
        continue;
      }
      const done = await db.transaction().execute(async (trx) => {
        const trip = await trx.selectFrom("trips").selectAll().where("trip_id", "=", t.trip_id).forUpdate().executeTakeFirstOrThrow();
        if (trip.card_state !== "held" || trip.ended_at !== null || trip.payment_intent_id !== t.payment_intent_id) return false;
        if (trip.payment_intent_id) {
          const live = trip.hold_expires_at !== null && trip.hold_expires_at.getTime() > now.getTime();
          await trx.insertInto("trip_card_holds").values({ payment_intent_id: trip.payment_intent_id, trip_id: trip.trip_id, change_id: `to_car:${trip.version}`, amount_minor: Math.max(1, Number(trip.hold_amount_minor ?? 1)), hold_expires_at: trip.hold_expires_at ?? now, status: live ? "to_release" : "released", created_at: now }).onConflict((oc) => oc.column("payment_intent_id").doNothing()).execute();
        }
        await trx.updateTable("trip_card_holds").set({ status: "to_release" }).where("trip_id", "=", trip.trip_id).where("status", "=", "held").execute();
        await touchTrip(trx, trip, { payment_method: "cash", payment_method_id: null, card_state: null, payment_intent_id: null, hold_amount_minor: null, hold_expires_at: null }, now);
        return true;
      });
      if (!done) continue;
      moved++;
      await tellOnce(db, t, "card_renewal_pay_in_car", { tripId: t.trip_id }, now);
    } catch (error) {
      console.warn(JSON.stringify({ msg: "card job: a refused booked ride was not moved to pay in the car; tried again next run", tripId: t.trip_id, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return moved;
}

/**
 * A new hold of a ride that left the card (moved to the car, or ended) whose answer was lost: found by its op key and
 * given back, and the op closed. Never a capture.
 */
export async function giveBackLateHolds(db: Db, card: StripeCardApi, now: Date, limit: number): Promise<void> {
  const late = await db
    .selectFrom("card_ops as o")
    .innerJoin("trips as t", "t.trip_id", "o.ref_id")
    .select(["o.op_key", "t.trip_id", "t.payment_intent_id"])
    .where("o.kind", "=", "hold")
    .where("o.status", "=", "pending")
    .where("o.op_key", "like", "ride_hold:%")
    .where((eb) => eb.or([eb("t.payment_method", "not in", [...CARD_METHODS]), eb("t.ended_at", "is not", null)]))
    .limit(limit)
    .execute();
  for (const op of late) {
    try {
      const found = await card.findIntentByOp(op.op_key);
      // Never one the ride holds or used (written on the trip or as its extra / captured hold).
      const used = found && (found.id === op.payment_intent_id || (await db.selectFrom("trip_card_holds").select("payment_intent_id").where("payment_intent_id", "=", found.id).where("status", "in", ["held", "captured"]).executeTakeFirst()));
      if (used) continue;
      if (found && found.status !== "canceled") await card.cancel(found.id);
      await db.updateTable("card_ops").set({ status: "declined", stripe_id: found?.id ?? null, done_at: now }).where("op_key", "=", op.op_key).where("status", "=", "pending").execute();
    } catch (error) {
      console.warn(JSON.stringify({ msg: "card job: a late hold was not given back; tried again next run", opKey: op.op_key, error: (error as Error).message.slice(0, 200) }));
    }
  }
}

/**
 * TripProjection.cardRenewal (contract v0.18.252): moved_to_pay_in_car once the server moved the ride (for the rest of
 * the ride); refused / confirm_needed while a booked card ride's hold does not cover it and its new hold was refused
 * (authentication_required = confirm_needed); absent otherwise, and gone once a new hold covers the ride.
 */
export async function cardRenewalOf(ex: Executor, trip: Pick<TripRow, "trip_id" | "kind" | "scheduled_at" | "card_state" | "hold_expires_at" | "payment_method">): Promise<{ state: "refused" | "confirm_needed" | "moved_to_pay_in_car"; payInCarAt: string } | null> {
  if (trip.kind !== "scheduled" || !trip.scheduled_at) return null;
  const payInCarAt = payInCarAtOf(trip.scheduled_at).toISOString();
  const moved = await ex.selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", trip.trip_id).where("change_id", "like", "to_car:%").executeTakeFirst();
  if (moved && !CARD_METHODS.includes(trip.payment_method as never)) return { state: "moved_to_pay_in_car", payInCarAt };
  if (trip.card_state !== "held" || !trip.hold_expires_at || !CARD_METHODS.includes(trip.payment_method as never)) return null;
  if (trip.hold_expires_at.getTime() >= trip.scheduled_at.getTime() + 12 * 60 * 60 * 1000) return null;
  const refused = await renewalRefusals(ex, trip.trip_id, trip.hold_expires_at);
  if (refused.length === 0) return null;
  const check = refused.some((o) => (o.result as { declineCode?: string } | null)?.declineCode === "authentication_required");
  return { state: check ? "confirm_needed" : "refused", payInCarAt };
}
