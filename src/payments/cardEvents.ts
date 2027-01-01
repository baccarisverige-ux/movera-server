import { sql } from "kysely";
import { resumTripDay } from "../admin/kpis.js";
import type { Executor, Trx } from "../db/db.js";
import { credit } from "../trips/ride/money.js";
import "./cardSchema.js";
import { refundReported } from "./cardRefundOutcome.js";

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
async function tripOfIntent(trx: Trx, intentId: string | null, /** also a no-show fee paid by card (only for a failed refund: its other events are the fee's own) */ withFee = false) {
  if (!intentId) return undefined;
  const main = await trx.selectFrom("trips").selectAll().where("payment_intent_id", "=", intentId).executeTakeFirst();
  if (main) return main;
  const extra = await trx.selectFrom("trip_card_holds").select("trip_id").where("payment_intent_id", "=", intentId).executeTakeFirst();
  const op = extra ? undefined : await trx.selectFrom("card_ops").select(["ref_id"]).where("stripe_id", "=", intentId).where("kind", "in", ["charge", "capture"]).executeTakeFirst();
  const debtTrip = op?.ref_id.startsWith("cdb") ? await trx.selectFrom("rider_card_debts").select("trip_id").where("debt_id", "=", op.ref_id).executeTakeFirst() : undefined;
  // Leading session 2026-12-23: a no-show fee paid by card (stripe_payments, purpose rider_fee) belongs to its ride too,
  // so a failed refund of it is told, not lost in silence.
  const fee = extra || op || !withFee ? undefined : await trx.selectFrom("stripe_payments").select("ref_id").where("payment_intent_id", "=", intentId).where("purpose", "=", "rider_fee").executeTakeFirst();
  const tripId = extra?.trip_id ?? debtTrip?.trip_id ?? op?.ref_id ?? fee?.ref_id;
  return tripId ? trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirst() : undefined;
}

/** Fable 2 (SHOULD): Connect payout.failed (the driver's bank refused his payout): one alert per payout. */
export async function connectPayoutFailed(trx: Executor, event: { account?: string; data: { object: Obj } }, now: Date): Promise<void> {
  const o = event.data?.object ?? {};
  const account = event.account ? await trx.selectFrom("driver_payout_accounts").select("driver_id").where("account_id", "=", event.account).executeTakeFirst() : undefined;
  await alertOnce(trx, `payout_failed:${String(o["id"] ?? "")}`, { driverId: account?.driver_id ?? null, title: "A driver's bank payout failed", detail: `${event.account ?? ""} · ${String(o["failure_code"] ?? o["failure_message"] ?? "")}` }, now);
}

/**
 * B1 (PROD 2026-12-21; rule of Fable 1, 2026-12-22): how much of a ride charge was really refunded. A cancelled hold and
 * the not captured part of a hold are only released, but can be inside the charge's amount_refunded. The version of the
 * REQUEST that cancelled or captured decides that, never the version of the event (measured on Stripe's TEST side):
 *   (1) nothing captured: nothing can be refunded, all of it is a released hold;
 *   (2) captured by Movera (moveraCaptured): our requests use STRIPE_API_VERSION, before 2025-03-31.basil, so the released
 *       part (amount - captured) is in amount_refunded. Raising that version changes this rule;
 *   (3) captured by hand, or not known: nothing is taken off, so the alert comes, except when more is refunded than was
 *       captured: then the released part must be in it.
 * A missing number: all of it counts as refunded (an alert too many, never one hidden).
 */
export function reallyRefunded(charge: Obj, weCaptured: boolean): number {
  const amount = charge["amount"];
  const refunded = charge["amount_refunded"];
  const captured = (charge["amount_captured"] ?? null) === null && charge["captured"] !== true ? 0 : charge["amount_captured"];
  if (typeof amount !== "number" || typeof captured !== "number" || typeof refunded !== "number") return Number(refunded) || 0;
  if (captured === 0) return 0;
  return weCaptured || refunded > captured ? Math.max(0, refunded - Math.max(0, amount - captured)) : refunded;
}
/**
 * Movera itself captured this payment: its capture steps (card_ops kind capture, the ride's hold and each extra hold) name
 * this payment and add up to what Stripe says was captured. A pending step counts (Stripe's event can come before our
 * answer is written down); one that found the hold captured by hand (outcome captured_outside) does not.
 */
async function moveraCaptured(trx: Trx, tripId: string, intentId: string, captured: unknown): Promise<boolean> {
  const steps = await trx.selectFrom("card_ops").select(["payload", "result"]).where("kind", "=", "capture").where("ref_id", "=", tripId).where("status", "in", ["pending", "done"]).execute();
  const own = steps.filter((s) => (s.payload as { paymentIntentId?: string } | null)?.paymentIntentId === intentId && (s.result as { outcome?: string } | null)?.outcome !== "captured_outside");
  return own.length > 0 && own.reduce((sum, s) => sum + Number((s.payload as { amountMinor?: number }).amountMinor ?? 0), 0) === captured;
}

/** A ride's charge was refunded. `asked`: amount_refunded is what Stripe lists now, without the refunds that failed. */
export async function rideChargeRefunded(trx: Trx, o: Obj, now: Date, asked = false): Promise<boolean> {
  // Fable 2 (SHOULD): a ride charge refunded. More refunded at Stripe than Movera sent (a refund made outside Movera,
  // e.g. in Stripe's dashboard) is an alert, so the admin's books follow Stripe.
  const intentId = str(o["payment_intent"]);
  const trip = await tripOfIntent(trx, intentId);
  if (!trip || !intentId) return false;
  // Row L-GIVEN-BACK-TWICE: a refund an admin marked as given back outside Movera never went through Stripe, so it
  // is not "known" here; Stripe refunding more after that mark means the rider got it twice.
  const ours = await trx.selectFrom("card_ops").select(["op_key", "ref_id", "payload", "result", "done_at"]).where("kind", "=", "refund").where("ref_id", "=", trip.trip_id)
    // Also one that failed here and that the card took after all: it is ours, and it has its own paid-twice alert.
    .where((eb) => eb.or([eb("status", "in", ["pending", "done"]), eb(sql<string>`result->>'paidTwice'`, "=", "true")])).execute();
  const onIntent = ours.filter((r) => (r.payload as { paymentIntentId?: string } | null)?.paymentIntentId === intentId);
  const byHand = onIntent.filter((r) => (r.result as { givenBack?: boolean } | null)?.givenBack === true);
  const known = onIntent.filter((r) => !byHand.includes(r)).reduce((sum, r) => sum + Number((r.payload as { amountMinor?: number }).amountMinor ?? 0), 0);
  const refunded = Number(o["amount_refunded"] ?? 0);
  const real = reallyRefunded(o, await moveraCaptured(trx, trip.trip_id, intentId, o["amount_captured"]));
  // v0.18.356: a refund of this payment failed before, and a late message can still count it: Stripe is asked first.
  if (real > known && !asked) {
    const { chargeWordWaits } = await import("./cardRefundOutcome.js");
    if (await chargeWordWaits(trx, intentId, o, now)) return true;
  }
  if (real > known && byHand.length > 0) {
    // Seen before the mark, this outside refund IS the money the admin then marked as given back: no alarm then.
    const firstMark = byHand.map((r) => r.done_at!.getTime()).sort((a, b) => a - b)[0]!;
    const seenBefore = await trx.selectFrom("card_alerts").select("alert_key").where("trip_id", "=", trip.trip_id).where("alert_key", "like", `refund_outside:${String(o["id"])}:%`).where("created_at", "<=", new Date(firstMark)).executeTakeFirst();
    if (!seenBefore) {
      const { paidTwiceAlert } = await import("./cardRefundOutcome.js");
      // L's note on a75690db: each refund given back gets its own alarm with its own amount (oldest mark first),
      // as far as the extra money Stripe refunded reaches.
      let rest = real - known;
      for (const op of [...byHand].sort((a, b) => a.done_at!.getTime() - b.done_at!.getTime())) {
        const part = Math.min(rest, Number((op.payload as { amountMinor?: number } | null)?.amountMinor ?? rest));
        if (part <= 0) break;
        await paidTwiceAlert(trx, { ...op, payload: op.payload ?? {}, result: op.result ?? {} } as never, part, now);
        rest -= part;
      }
    }
  }
  if (real > known) await alertOnce(trx, `refund_outside:${String(o["id"])}:${refunded}`, { zoneId: trip.zone_id, tripId: trip.trip_id, title: "A card refund was made outside Movera", detail: `${intentId} · ${refunded} refunded at Stripe, ${refunded - real} of it a released hold, ${known} by Movera` }, now);
  return true;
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
      // 0.18.343 (contract.json#kpis.money.cardLosses): a lost dispute counts on its trip's day; a stored day is re-summed.
      if (status === "lost" && trip) await resumTripDay(trx, trip.trip_id, now);
      if (status === "lost" && trip?.driver_id) {
        // Loaded here, not at the top: trips/projection pulls in the incident and alert modules, and a static import
        // from this card module makes a start-up import cycle (main.ts).
        const { driverCarriedShare } = await import("../finance/driverCarried.js");
        // v0.18.242: the same rule as a refund taken from him (finance/driverCarried.ts): his share x all he carries / what
        // she paid for the ride, less what refunds and other lost disputes of this ride already took, never more than he
        // still has (Fable security M10, F1: the same money never twice; pickup pay, bonus and tip are never reached).
        const locked = await trx.selectFrom("trips").selectAll().where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirstOrThrow();
        const share = await driverCarriedShare(trx, locked);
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
    case "refund.updated":
    case "charge.refund.updated": {
      // Plan job 13: the refund itself follows Stripe (sent / failed); the alert below stays for the admin.
      const status = event.type === "refund.failed" ? "failed" : String(o["status"] ?? "");
      const meta = (o["metadata"] ?? {}) as Record<string, unknown>;
      const ours = await refundReported(trx, { id: str(o["id"]), status, opKey: str(meta["op"]), reason: str(o["failure_reason"]) }, now);
      if (status !== "failed" && status !== "canceled") return ours;
      const trip = await tripOfIntent(trx, str(o["payment_intent"]), true);
      if (!trip) return false;
      await alertOnce(trx, `refund_failed:${String(o["id"])}`, { zoneId: trip.zone_id, tripId: trip.trip_id, title: "A card refund failed", detail: `${String(o["id"])} · ${o["failure_reason"] ?? ""}` }, now);
      return true;
    }
    case "charge.refunded":
      return rideChargeRefunded(trx, o, now);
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
