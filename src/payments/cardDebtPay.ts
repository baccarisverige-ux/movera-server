import { createHash } from "node:crypto";
import type { Db, Executor } from "../db/db.js";
import { contractAtLeast } from "../drivers/reminders.js";
import { ApiError, badRequest } from "../http/errors.js";
import { CARD_DEBT_WALLET_SINCE, cardDebtsOf } from "./cardDebtWallet.js";
import {
  DEBT_LEASE_MS, DebtActionRequired, PAY_NOW_LEASE_MS, chargeDebtTry, claimDebt, guardCounts, mayTry, recordDebtTry, retrySettingsOfZone, stoppedCards,
  type DebtRow,
} from "./cardDebtRetry.js";
import { OpBusy, plannedOp, recordOp, type OpRow } from "./cardOps.js";
import { CardDeclined, type StripeCardApi } from "./stripe.js";
import "./cardSchema.js";

/**
 * v0.18.228 (contract.json#debtWallet.nextRide / payNow; owner W2): the next ride paid in the app takes the rider's
 * card debts, each as its OWN charge, and the rider can Pay now on-session. Both use the daily try's path
 * (cardDebtRetry.ts: one claim per debt on paid_by, one outbox op per try, one tries row).
 */
const CARD_METHODS = ["card", "apple_pay", "google_pay"];
const DEBT_COLUMNS = ["debt_id", "rider_id", "trip_id", "currency", "amount_minor", "payment_method_id", "retries", "status", "created_at", "last_try_at", "paid_by"] as const;
const rowsOf = (ex: Executor, debtId: string) => ex.selectFrom("rider_card_debt_tries").select(["payment_method_id", "off_session", "result", "decline_code", "advice_code", "at"]).where("debt_id", "=", debtId).execute();

/**
 * After a card / Apple Pay / Google Pay ride's capture (settleTrip, state captured): every open + next_payment debt of
 * the rider in that currency, oldest first, never the ride's own debt, is tried once with the RIDE's payment method,
 * when mayTry allows it (W2: also after the 8; never a stopped card; the network guard on real rows). A pay-in-car or
 * wallet ride takes nothing (Q15). A debt another path is trying now (a live claim) is left to it. Returns the tries.
 */
export async function nextRideTakesDebts(db: Db, card: StripeCardApi, trip: { trip_id: string; rider_id: string; currency: string; payment_method_id: string | null; payment_method?: string | null }, now: Date): Promise<number> {
  if (!trip.payment_method_id || !CARD_METHODS.includes(trip.payment_method ?? "card")) return 0;
  const debts = await db.selectFrom("rider_card_debts").select([...DEBT_COLUMNS]).where("rider_id", "=", trip.rider_id).where("currency", "=", trip.currency).where("status", "in", ["open", "next_payment"]).where("trip_id", "<>", trip.trip_id).orderBy("created_at").orderBy("debt_id").execute();
  let tried = 0;
  for (const d of debts) {
    try {
      const rows = await rowsOf(db, d.debt_id);
      const k = d.retries + rows.length;
      const stopped = stoppedCards(rows);
      const settings = await retrySettingsOfZone(db, null);
      const rule = mayTry({ kind: "next_ride", debt: { status: d.status, tries: k, stoppedPaymentMethodIds: stopped.hard, offSessionStoppedPaymentMethodIds: stopped.offSession }, hoursSinceLastTry: 0, method: trip.payment_method ?? "card", paymentMethodId: trip.payment_method_id, settings, cardOffSessionTries: guardCounts(rows, trip.payment_method_id, now) });
      if (!rule.ok) continue;
      const key = `card_debt:${d.debt_id}:${k}`;
      if (!(await claimDebt(db, d.debt_id, "next_ride", key, DEBT_LEASE_MS, now))) continue;
      const { op } = await chargeDebtTry(db, card, d as DebtRow, now, { kind: "next_ride", paymentMethodId: trip.payment_method_id, key });
      if ((await recordDebtTry(db, d.debt_id, key, op, now)) !== "skipped") tried++;
    } catch (error) {
      // One debt's Stripe outage never undoes the ride's capture or stops the next debt; the op stays in the outbox
      // and the job's unrecorded pass finishes it with its own kind.
      console.warn(JSON.stringify({ msg: "card debt: next-ride try failed; finished later", debtId: d.debt_id, error: (error as Error).message.slice(0, 200) }));
    }
  }
  return tried;
}

const notFound = () => new ApiError("not_found", "This payment was not found.", { reason: "card_debt_not_found" });
/** 404 card_debt_not_found unless this rider has a card debt on that trip (checked first: another rider's trip never leaks). */
export async function ownCardDebt(ex: Executor, riderId: string, tripId: string): Promise<void> {
  const d = await ex.selectFrom("rider_card_debts").select("debt_id").where("trip_id", "=", tripId).where("rider_id", "=", riderId).executeTakeFirst();
  if (!d) throw notFound();
}
const declined = () => new ApiError("conflict", "Your card was declined. Choose another card.", { reason: "payment_declined", httpStatus: 402 });
const actionRequired = (pi: string) => new ApiError("conflict", "Your bank asks you to confirm this payment.", { reason: "payment_action_required", httpStatus: 402, details: [`paymentIntentId:${pi}`] });
const busy = () => new ApiError("conflict", "This payment is being made right now. Try again in a moment.", { reason: "card_job_running" });

/**
 * POST /rider/card-debts/{tripId}/pay (contract.json#debtWallet.payNow): the FULL amount, on-session, with the rider's
 * saved card or Apple / Google Pay. Counts as a try (row pay_now, off_session false); allowed after the 8, with the
 * zone switch off and on an authentication-stopped card. Its outbox key is card_debt:<debtId>:pay:<hash of the
 * request's Idempotency-Key>, so a repeated request is the same charge and an unfinished bank check never holds the
 * daily key. The debt is claimed for PAY_NOW_LEASE_MS while the bank check is open (cleanupPayNowIntents ends it).
 */
export async function payCardDebtNow(db: Db, card: StripeCardApi, riderId: string, tripId: string, body: { paymentMethodId: string; paymentIntentId?: string }, requestKey: string, customerOf: (riderId: string) => Promise<string>, now: Date) {
  const d = await db.selectFrom("rider_card_debts").select([...DEBT_COLUMNS]).where("trip_id", "=", tripId).where("rider_id", "=", riderId).executeTakeFirst();
  if (!d) throw notFound();
  const key = `card_debt:${d.debt_id}:pay:${createHash("sha256").update(`${riderId}:${requestKey}`).digest("hex").slice(0, 32)}`;
  const view = async () => (await cardDebtsOf(db, riderId, undefined, { debtId: d.debt_id }))[0]!;
  const before = await plannedOp(db, key);
  // A repeated request: the answer of the first one.
  if (before && before.status === "done") return finishPay(db, d.debt_id, key, before, now).then(view);
  if (before && before.status === "declined" && (before.result as { abandoned?: boolean })["abandoned"] !== true) {
    await recordDebtTry(db, d.debt_id, key, before, now);
    throw declined();
  }
  if (body.paymentIntentId) return adopt(db, card, d, key, body.paymentIntentId, riderId, now).then(view);
  if (before && before.status === "pending" && before.stripeId) throw actionRequired(before.stripeId);
  if (d.status === "disputed") throw new ApiError("conflict", "Our support team is looking at this amount.", { reason: "card_debt_disputed" });
  if (d.status !== "open" && d.status !== "next_payment") throw new ApiError("conflict", "This amount is already paid.", { reason: "card_debt_not_open" });
  // The card must be the rider's own (as placeCardHold): a saved card, or an Apple / Google Pay method on her customer.
  const saved = await db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", body.paymentMethodId).where("rider_id", "=", riderId).where("removed_at", "is", null).executeTakeFirst();
  if (!saved) {
    const pm = await card.paymentMethod(body.paymentMethodId).catch(() => null);
    if (!pm || pm.customerId !== (await customerOf(riderId))) throw badRequest("This card is not one of your saved cards.", "card_not_found");
  }
  const rows = await rowsOf(db, d.debt_id);
  const rule = mayTry({ kind: "pay_now", debt: { status: d.status, tries: d.retries + rows.length, stoppedPaymentMethodIds: stoppedCards(rows).hard }, hoursSinceLastTry: 0, method: "card", paymentMethodId: body.paymentMethodId, settings: await retrySettingsOfZone(db, null) });
  if (!rule.ok) throw new ApiError("conflict", "This card cannot be used for this payment. Choose another method.", { reason: "card_debt_card_stopped" });
  if (!(await claimDebt(db, d.debt_id, "pay_now", key, PAY_NOW_LEASE_MS, now))) throw busy();
  let op;
  try {
    ({ op } = await chargeDebtTry(db, card, d as DebtRow, now, { kind: "pay_now", paymentMethodId: body.paymentMethodId, key }));
  } catch (e) {
    if (e instanceof DebtActionRequired) throw actionRequired(e.paymentIntentId);
    if (e instanceof OpBusy) throw busy();
    throw e;
  }
  const state = await recordDebtTry(db, d.debt_id, key, op, now);
  if (op.status !== "done" && state !== "paid") throw declined();
  return view();
}

/** The second call after the bank check: the intent must be this rider's, for THIS debt, succeeded. */
async function adopt(db: Db, card: StripeCardApi, d: { debt_id: string; currency: string }, key: string, paymentIntentId: string, riderId: string, now: Date) {
  const pi = await card.retrieveIntent(paymentIntentId).catch(() => null);
  if (!pi || pi.metadata["riderId"] !== riderId || pi.metadata["purpose"] !== "ride_debt" || pi.metadata["debtId"] !== d.debt_id || pi.currency !== d.currency || pi.status !== "succeeded") throw declined();
  const op = await db.selectFrom("card_ops").select(["op_key"]).where("stripe_id", "=", pi.id).where("ref_id", "=", d.debt_id).where("kind", "=", "charge").executeTakeFirst();
  const opKey = op?.op_key ?? key;
  const answered = await recordOp(db, opKey, { id: pi.id, ok: true }, now);
  return finishPay(db, d.debt_id, opKey, answered, now);
}
/** Records a succeeded Pay now (once); what was charged above what is still owed goes back to the card. */
async function finishPay(db: Db, debtId: string, key: string, op: OpRow, now: Date) {
  await recordDebtTry(db, debtId, key, op, now);
}

/**
 * A Pay now bank check left open (the rider never came back): after PAY_NOW_LEASE_MS its intent is read once more; a
 * check that succeeded meanwhile is recorded as paid, otherwise the intent is cancelled and the op closed as abandoned:
 * NOT a try (no row), and the debt's claim is released for the daily try. Run by the card sweep.
 */
export async function cleanupPayNowIntents(db: Db, card: StripeCardApi, now: Date, limit = 50): Promise<number> {
  const open = await db.selectFrom("card_ops").select(["op_key", "ref_id", "stripe_id", "created_at", "status", "payload", "result"]).where("kind", "=", "charge").where("status", "=", "pending").where("op_key", "like", "card_debt:%:pay:%").where("stripe_id", "is not", null).where("created_at", "<=", new Date(now.getTime() - PAY_NOW_LEASE_MS)).limit(limit).execute();
  let cancelled = 0;
  for (const o of open) {
    const pi = await card.retrieveIntent(o.stripe_id!).catch(() => null);
    if (pi?.status === "succeeded") {
      const answered = await recordOp(db, o.op_key, { id: pi.id, ok: true }, now);
      await recordDebtTry(db, o.ref_id, o.op_key, answered, now);
      continue;
    }
    try {
      await card.cancel(o.stripe_id!);
    } catch (error) {
      if (!(error instanceof CardDeclined)) console.warn(JSON.stringify({ msg: "card debt: pay-now intent cancel failed; tried again", op: o.op_key, error: (error as Error).message.slice(0, 200) }));
    }
    await db.updateTable("card_ops").set({ status: "declined", result: JSON.stringify({ abandoned: true }), done_at: now }).where("op_key", "=", o.op_key).where("status", "=", "pending").execute();
    await db.updateTable("rider_card_debts").set({ paid_by: null }).where("debt_id", "=", o.ref_id).where("paid_by", "like", `%:${o.op_key}`).execute();
    cancelled++;
  }
  return cancelled;
}

/** GET /rider/card-debts: the CardDebt view for 0.18.228 or later; older contract versions keep today's answer. */
export async function riderCardDebtsFor(db: Db, riderId: string, contractVersion: unknown, older: () => Promise<unknown[]>) {
  return { debts: contractAtLeast(contractVersion, CARD_DEBT_WALLET_SINCE) ? await cardDebtsOf(db, riderId) : await older() };
}
