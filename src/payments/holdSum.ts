import type { Executor } from "../db/db.js";
import "./cardSchema.js";

/** The trip fields the hold sum reads. */
export type HoldTrip = { trip_id: string; card_state?: string | null; hold_amount_minor?: string | number | null };

/**
 * Every hold on the card: the first one and the extra ones (route changes, a raised price); null = there was none.
 * One helper for the admin's card box (cardAdmin.ts) and the rider's trip (v0.18.252 L-HOLD-SUM, withHoldSum below).
 */
export async function holdSumOf(ex: Executor, trip: HoldTrip): Promise<number | null> {
  // Still running: also one that is about to be given back. After the end: only the ones that were used.
  const counted = trip.card_state === "held" || !trip.card_state ? (["held", "to_release", "captured"] as const) : (["held", "captured"] as const);
  const extras = await ex.selectFrom("trip_card_holds").select("amount_minor").where("trip_id", "=", trip.trip_id).where("status", "in", [...counted]).execute();
  const main = trip.hold_amount_minor ?? null;
  return main === null && extras.length === 0 ? null : extras.reduce((sum, x) => sum + Number(x.amount_minor), Number(main ?? 0));
}

/**
 * v0.18.252 (contract.json#cardPayments.holdShown, L-HOLD-SUM): TripProjection.cardHold.amount is the sum of everything held
 * on the card now, the main hold and the extra holds. tripProjection() shows the main hold (it reads the trips row only);
 * this adds the extras to a projection that carries cardHold, in place. Only a number shown: no money read changes.
 */
export async function withHoldSum<T>(ex: Executor, projection: T): Promise<T> {
  if (projection === null || typeof projection !== "object" || Array.isArray(projection)) return projection;
  const p = projection as Record<string, unknown>;
  const hold = p["cardHold"] as { amount?: { amountMinor?: number; currency?: string } } | undefined;
  const tripId = p["tripId"];
  if (!hold?.amount || typeof hold.amount.amountMinor !== "number" || typeof tripId !== "string") return projection;
  const sum = await holdSumOf(ex, { trip_id: tripId, card_state: "held", hold_amount_minor: hold.amount.amountMinor });
  if (sum !== null && sum !== hold.amount.amountMinor) p["cardHold"] = { ...hold, amount: { ...hold.amount, amountMinor: sum } };
  return projection;
}
