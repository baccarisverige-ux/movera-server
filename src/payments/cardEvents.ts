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

/**
 * The ride a PaymentIntent belongs to. Fable 2 M6: not only the trip's main hold but also an extra hold of a route
 * change or an old switched-away hold (trip_card_holds), and an off-session charge of the ride's rest or of its card
 * debt (card_ops: the charge's id with ref = the trip, or the debt whose trip it is).
 */
async function tripOfIntent(trx: Trx, intentId: string | null) {
  if (!intentId) return undefined;
  const main = await trx.selectFrom("trips").selectAll().where("payment_intent_id", "=", intentId).executeTakeFirst();
  if (main) return main;
  const extra = await trx.selectFrom("trip_card_holds").select("trip_id").where("payment_intent_id", "=", intentId).executeTakeFirst();
  const op = extra ? undefined : await trx.selectFrom("card_ops").select(["ref_id"]).where("stripe_id", "=", intentId).where("kind", "in", ["charge", "capture"]).executeTakeFirst();
  const debtTrip = op?.ref_id.startsWith("cdb") ? await trx.selectFrom("rider_card_debts").select("trip_id").where("debt_id", "=", op.ref_id).executeTakeFirst() : undefined;
  const tripId = extra?.trip_id ?? debtTrip?.trip_id ?? op?.ref_id;
  return tripId ? trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirst() : undefined;
}

/** Fable 2 (SHOULD): Connect payout.failed (the driver's bank refused his payout): one alert per payout. */
export async function connectPayoutFailed(trx: Executor, event: { account?: string; data: { object: Obj } }, now: Date): Promise<void> {
  const o = event.data?.object ?? {};
  const account = event.account ? await trx.selectFrom("driver_payout_accounts").select("driver_id").where("account_id", "=", event.account).executeTakeFirst() : undefined;
  await alertOnce(trx, `payout_failed:${String(o["id"] ?? "")}`, { driverId: account?.driver_id ?? null, title: "A driver's bank payout failed", detail: `${event.account ?? ""} · ${String(o["failure_code"] ?? o["failure_message"] ?? "")}` }, now);
}

/**
 * B1 (PROD 2026-12-21): the part of a ride charge that was only held and released, never a refund. Before Stripe's API
 * version 2025-03-31.basil a cancelled hold and the not captured part of a hold are inside the charge's amount_refunded
 * (docs.stripe.com/changelog/basil/2025-03-31/remove-refund-from-partial-capture-and-payment-cancellation-flow); from that
 * version on they are not. Any doubt (no / newer version, a missing amount, captured without an amount) = 0, so the alert
 * is raised, never hidden. amount_captured is null after a cancel.
 */
const RELEASE_NOT_REFUND_SINCE = "2025-03-31";
export function releasedInRefunded(apiVersion: unknown, charge: Obj): number {
  if (typeof apiVersion !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(apiVersion) || apiVersion.slice(0, 10) >= RELEASE_NOT_REFUND_SINCE) return 0;
  const amount = charge["amount"];
  const captured = charge["amount_captured"] === null && charge["captured"] !== true ? 0 : charge["amount_captured"];
  return typeof amount === "number" && typeof captured === "number" ? Math.max(0, amount - captured) : 0;
}

export async function handleCardEvent(trx: Trx, event: { type: string; api_version?: unknown; data: { object: Obj } }, now: Date): Promise<boolean> {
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
      // Fable 2 N1: a dispute is closed once. A second charge.dispute.closed (Stripe may send it again under a new event
      // id) changes nothing: the share kept the first time stays kept, nothing is taken twice or given back.
      const known = await trx.selectFrom("card_disputes").select(["closed_at"]).where("dispute_id", "=", disputeId).forUpdate().executeTakeFirst();
      if (known?.closed_at) return true;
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
        // Fable security M10: never more than he still has on this trip: his total there (earnings, pay, bonus, tip and
        // the adjustments already taken, e.g. a refund "taken from the driver" or an earlier lost dispute's payout line)
        // less what earlier lost disputes kept from his held share (not an adjustment, so not in that total).
        const keptBefore = await trx.selectFrom("card_dispute_adjustments").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("held_kept_minor"), sql<string>`0`).as("n")).where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
        // Loaded here, not at the top: trips/projection pulls in the incident and alert modules, and a static import
        // from this card module makes a start-up import cycle (main.ts).
        const { driverTotalOf } = await import("../trips/projection.js");
        const stillHas = Math.max(0, driverTotalOf(trip) - Number(keptBefore.n));
        // v0.18.226 P1 step 5 (Fable F1): the driver's TRIP share is taken back at most once for money going back to the
        // rider: less what refunds (driver_fault) and other lost disputes of this ride already took (an inquiry refunded,
        // then escalated and lost for the same money, never takes it twice; pickup pay, bonus and tip are never reached).
        const otherClaws = await trx.selectFrom("card_disputes").select((eb) => eb.fn.coalesce(eb.fn.sum<string>("clawed_back_minor"), sql<string>`0`).as("n")).where("trip_id", "=", trip.trip_id).where("dispute_id", "<>", disputeId).executeTakeFirstOrThrow();
        const tripShareLeft = Math.max(0, Number(trip.driver_earnings_minor ?? 0) - Number(trip.driver_refund_taken_minor ?? 0) - Number(otherClaws.n));
        const share = Number(row.clawed_back_minor) > 0 || fare <= 0 ? 0 : Math.min(stillHas, tripShareLeft, Math.round((Math.min(Number(o["amount"] ?? 0), fare) * Number(trip.driver_earnings_minor ?? 0)) / fare));
        // Owner 2026-12-14 (lost dispute = only the disputed amount; e.g. a 300 kr ride, 30 kr disputed): the rider gets
        // the disputed money back through Stripe; the driver loses ONLY his share of that amount. From a share held out
        // of his transfer Movera keeps up to that (forfeited_minor); the rest is released to him by the card job. What
        // the held share does not cover is one "Other" line on his next payout (an adjustment), named with the reason
        // and the trip in card_dispute_adjustments. Never the same money twice.
        // Fable 2 N2: the kept part is ADDED to what an earlier lost dispute of this ride kept (never overwritten), and
        // never more than the share still held (CHECK card_transfer_items_forfeit_range, migration 0175).
        const heldItems = await trx.selectFrom("card_transfer_items").select(["payout_id", "amount_minor", "forfeited_minor"]).where("trip_id", "=", trip.trip_id).where("held", "=", true).where("outcome", "is", null).orderBy("payout_id").forUpdate().execute();
        let left = share;
        // v0.18.225 (driverPayoutDetails.disputes): the payout whose transfer held the kept share, named once on the row.
        let heldPayoutId: string | null = null;
        for (const item of heldItems) {
          const room = Number(item.amount_minor) - Number(item.forfeited_minor);
          const keep = Math.min(left, room);
          if (keep <= 0) continue;
          left -= keep;
          if (keep > 0 && heldPayoutId === null) heldPayoutId = item.payout_id;
          const all = keep === room;
          await trx.updateTable("card_transfer_items").set(all ? { forfeited_minor: sql`forfeited_minor + ${keep}`, outcome: "forfeited", released_at: now } : { forfeited_minor: sql`forfeited_minor + ${keep}` }).where("payout_id", "=", item.payout_id).where("trip_id", "=", trip.trip_id).execute();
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
      const cancelled = str(o["id"]);
      const trip = await tripOfIntent(trx, cancelled);
      if (!trip) return false; // not a ride hold: the fee / invoice handling goes on
      // Fable final review (BLOCKER): only the trip's CURRENT hold being cancelled means its hold is gone. The cancel of an
      // old hold (after a card ↔ card switch) or of an extra hold (a refused / withdrawn / expired stop) never touches it.
      if (trip.card_state === "held" && trip.payment_intent_id === cancelled) await trx.updateTable("trips").set({ hold_expires_at: now }).where("trip_id", "=", trip.trip_id).execute();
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
    case "charge.refunded": {
      // Fable 2 (SHOULD): a ride charge refunded. More refunded at Stripe than Movera sent (a refund made outside Movera,
      // e.g. in Stripe's dashboard) is an alert, so the admin's books follow Stripe.
      const intentId = str(o["payment_intent"]);
      const trip = await tripOfIntent(trx, intentId);
      if (!trip || !intentId) return false;
      const ours = await trx.selectFrom("card_ops").select(["payload"]).where("kind", "=", "refund").where("ref_id", "=", trip.trip_id).where("status", "in", ["pending", "done"]).execute();
      const known = ours.reduce((sum, r) => sum + ((r.payload as { paymentIntentId?: string; amountMinor?: number } | null)?.paymentIntentId === intentId ? Number((r.payload as { amountMinor?: number }).amountMinor ?? 0) : 0), 0);
      const refunded = Number(o["amount_refunded"] ?? 0);
      const released = releasedInRefunded(event.api_version, o);
      if (refunded - released > known) await alertOnce(trx, `refund_outside:${String(o["id"])}:${refunded}`, { zoneId: trip.zone_id, tripId: trip.trip_id, title: "A card refund was made outside Movera", detail: `${intentId} · ${refunded} refunded at Stripe, ${released} of it a released hold, ${known} by Movera` }, now);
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
