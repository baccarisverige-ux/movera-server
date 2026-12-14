import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { credit } from "../trips/ride/money.js";
import "./cardSchema.js";

/**
 * v0.18.223 (Fable security 3, 2026-12-14): Stripe events of ride fares and driver transfers. They are never
 * stripe_payments rows, so the rider_fee / driver_invoice handling is not reached for them. Each event id is handled
 * once (stripe_events, before this). Admin-visible problems are card_alerts rows, served as payment_failed alerts.
 *   - charge.dispute.created / updated: a card_disputes row with the evidence pack (trip, times, route, price accepted,
 *     receipt) and an alert. Movera is liable (separate charges and transfers).
 *   - charge.dispute.closed lost: the driver's share of the disputed amount is taken back as an adjustment (a line on
 *     his next payout, or owed to Movera when no later payout comes); won: nothing taken.
 *   - payment_intent.canceled on a held ride: the hold is gone; the end charges the whole price off-session.
 *   - refund.failed / charge.refund.updated failed, transfer.reversed, transfer.failed: an alert (reversed: recorded).
 * Returns true when the event was a ride / transfer event (handled here).
 */
type Obj = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : v && typeof v === "object" && typeof (v as Obj)["id"] === "string" ? String((v as Obj)["id"]) : null);

export async function alertOnce(trx: Executor, key: string, row: { zoneId?: string | null; tripId?: string | null; driverId?: string | null; title: string; detail?: string | null }, now: Date) {
  await trx
    .insertInto("card_alerts")
    .values({ alert_key: key, zone_id: row.zoneId ?? null, trip_id: row.tripId ?? null, driver_id: row.driverId ?? null, title: row.title.slice(0, 200), detail: row.detail?.slice(0, 500) ?? null, created_at: now, solved_at: null })
    .onConflict((oc) => oc.column("alert_key").doNothing())
    .execute();
}

async function tripOfIntent(trx: Trx, intentId: string | null) {
  if (!intentId) return undefined;
  return trx.selectFrom("trips").selectAll().where("payment_intent_id", "=", intentId).executeTakeFirst();
}

export async function handleCardEvent(trx: Trx, event: { type: string; data: { object: Obj } }, now: Date): Promise<boolean> {
  const o = event.data?.object ?? {};
  switch (event.type) {
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const intentId = str(o["payment_intent"]);
      const trip = await tripOfIntent(trx, intentId);
      if (!trip && !intentId) return false;
      const disputeId = String(o["id"]);
      const status = String(o["status"] ?? "needs_response");
      const evidence = trip
        ? {
            tripId: trip.trip_id,
            riderId: trip.rider_id,
            driverId: trip.driver_id,
            bookedAt: trip.created_at,
            acceptedAt: trip.accepted_at,
            boardedAt: trip.boarded_at ?? null,
            endedAt: trip.ended_at,
            pickup: trip.pickup,
            dropoff: trip.dropoff,
            route: trip.route_polyline ?? null,
            priceAccepted: { amountMinor: Number(trip.booked_fare_minor ?? trip.fare_minor), currency: trip.currency },
            finalPrice: { amountMinor: Number(trip.fare_minor), currency: trip.currency },
            receiptNumber: trip.receipt_number ?? null,
            status: trip.status,
          }
        : { paymentIntentId: intentId };
      await trx
        .insertInto("card_disputes")
        .values({ dispute_id: disputeId, trip_id: trip?.trip_id ?? null, payment_intent_id: intentId ?? "", currency: String(o["currency"] ?? trip?.currency ?? "").toUpperCase().slice(0, 3), amount_minor: Number(o["amount"] ?? 0), reason: o["reason"] ? String(o["reason"]) : null, status, evidence: JSON.stringify(evidence), created_at: now, closed_at: null })
        .onConflict((oc) => oc.column("dispute_id").doUpdateSet({ status, reason: o["reason"] ? String(o["reason"]) : null }))
        .execute();
      await alertOnce(trx, `dispute:${disputeId}`, { zoneId: trip?.zone_id ?? null, tripId: trip?.trip_id ?? null, driverId: trip?.driver_id ?? null, title: "Card dispute (chargeback) on a ride", detail: `${disputeId} · ${o["reason"] ?? ""}` }, now);
      if (event.type !== "charge.dispute.closed") return true;
      await trx.updateTable("card_disputes").set({ closed_at: now }).where("dispute_id", "=", disputeId).execute();
      if (status === "lost" && trip?.driver_id) {
        const row = await trx.selectFrom("card_disputes").select("clawed_back_minor").where("dispute_id", "=", disputeId).forUpdate().executeTakeFirstOrThrow();
        const fare = Number(trip.fare_minor ?? 0);
        const share = Number(row.clawed_back_minor) > 0 || fare <= 0 ? 0 : Math.min(Number(trip.driver_earnings_minor ?? 0), Math.round((Math.min(Number(o["amount"] ?? 0), fare) * Number(trip.driver_earnings_minor ?? 0)) / fare));
        // Owner 2026-12-14 (lost dispute = only the disputed amount; e.g. a 300 kr ride, 30 kr disputed): the rider gets
        // the disputed money back through Stripe; the driver loses ONLY his share of that amount. From a share held out
        // of his transfer Movera keeps up to that (forfeited_minor); the rest is released to him by the card job. What
        // the held share does not cover is one "Other" line on his next payout (an adjustment), named with the reason
        // and the trip in card_dispute_adjustments. Never the same money twice.
        const heldItems = await trx.selectFrom("card_transfer_items").select(["payout_id", "amount_minor"]).where("trip_id", "=", trip.trip_id).where("held", "=", true).where("outcome", "is", null).orderBy("payout_id").forUpdate().execute();
        let left = share;
        // v0.18.225 (driverPayoutDetails.disputes): the payout whose transfer held the kept share, named once on the row.
        let heldPayoutId: string | null = null;
        for (const item of heldItems) {
          const keep = Math.min(left, Number(item.amount_minor));
          left -= keep;
          if (keep > 0 && heldPayoutId === null) heldPayoutId = item.payout_id;
          const all = keep === Number(item.amount_minor);
          await trx.updateTable("card_transfer_items").set(all ? { forfeited_minor: keep, outcome: "forfeited", released_at: now } : { forfeited_minor: keep }).where("payout_id", "=", item.payout_id).where("trip_id", "=", trip.trip_id).execute();
        }
        const take = left;
        let entryId: string | null = null;
        if (take > 0) {
          entryId = (await credit(trx, { driverId: trip.driver_id, tripId: trip.trip_id, kind: "adjustment", currency: trip.currency, amount: -take }, now)) ?? null;
          await trx.updateTable("trips").set({ driver_adjustments_minor: sql`driver_adjustments_minor - ${take}` }).where("trip_id", "=", trip.trip_id).execute();
        }
        if (share > 0) {
          await trx
            .insertInto("card_dispute_adjustments")
            .values({ dispute_id: disputeId, driver_id: trip.driver_id, trip_id: trip.trip_id, currency: trip.currency, held_kept_minor: share - take, payout_line_minor: take, reason: "card_dispute_lost", created_at: now, entry_id: entryId, held_payout_id: share - take > 0 ? heldPayoutId : null })
            .onConflict((oc) => oc.column("dispute_id").doNothing())
            .execute();
        }
        if (share > 0) {
          await trx.updateTable("card_disputes").set({ clawed_back_minor: share }).where("dispute_id", "=", disputeId).execute();
        }
      } else {
        await trx.updateTable("card_alerts").set({ solved_at: now }).where("alert_key", "=", `dispute:${disputeId}`).execute();
      }
      return true;
    }
    case "payment_intent.canceled": {
      const trip = await tripOfIntent(trx, str(o["id"]));
      if (!trip) return false; // not a ride hold: the fee / invoice handling goes on
      if (trip.card_state === "held") await trx.updateTable("trips").set({ hold_expires_at: now }).where("trip_id", "=", trip.trip_id).execute();
      return true;
    }
    case "refund.failed":
    case "charge.refund.updated": {
      if (event.type === "charge.refund.updated" && o["status"] !== "failed") return false;
      const trip = await tripOfIntent(trx, str(o["payment_intent"]));
      if (!trip) return false;
      await alertOnce(trx, `refund_failed:${String(o["id"])}`, { zoneId: trip.zone_id, tripId: trip.trip_id, title: "A card refund failed", detail: `${String(o["id"])} · ${o["failure_reason"] ?? ""}` }, now);
      return true;
    }
    case "transfer.reversed":
    case "transfer.failed": {
      const transferId = str(o["id"]);
      const sent = transferId ? await trx.selectFrom("card_transfers").selectAll().where("transfer_id", "=", transferId).executeTakeFirst() : undefined;
      if (!sent) return true;
      if (event.type === "transfer.reversed") await trx.updateTable("card_transfers").set({ reversed_minor: Number(o["amount_reversed"] ?? 0) }).where("transfer_id", "=", transferId!).execute();
      await alertOnce(trx, `${event.type}:${transferId}`, { driverId: sent.driver_id, title: event.type === "transfer.failed" ? "A driver card payout transfer failed" : "A driver card payout transfer was reversed", detail: `${sent.payout_id} · ${transferId}` }, now);
      return true;
    }
    default:
      return false;
  }
}
