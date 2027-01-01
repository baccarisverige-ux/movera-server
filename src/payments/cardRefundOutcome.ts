import { randomUUID } from "node:crypto";
import { sql, type Selectable } from "kysely";
import { audit } from "../admin/audit.js";
import { adminCoversZone, type Principal } from "../auth/guard.js";
import type { Db, Executor, Trx } from "../db/db.js";
import type { RefundsTable } from "../db/schema/payments.js";
import { ApiError } from "../http/errors.js";
import { newId } from "../ids.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";
import { notify } from "../notifications/service.js";
import { moneyText, type CurrencyCode } from "../rules/money.js";
import { alertOnce, rideChargeRefunded } from "./cardEvents.js";
import { StripeRefused, type StripeApi } from "./stripe.js";
import "./cardSchema.js";

/**
 * Plan job 13 (Fable 1, 2026-12-22): what really happened to a card refund. Each Stripe refund (card_ops kind refund) names
 * its refund row (payload refundId).
 *   - The rider is told on_its_way / sent / failed / not_charged (RiderRefund.cardRefund); nothing for a refund made before.
 *   - A FINAL no (Stripe took the refund and says failed or canceled; never pending, never no answer) closes that Stripe
 *     refund for good and makes its money hers to choose again: Movera credit, Swish or bank. The same money, once.
 *   - Stripe refused the REQUEST (already refunded there, a dispute, Movera's balance): this says nothing about her card. It
 *     is not sent again, an alert is raised, the rider still reads on_its_way, and an admin who looked in Stripe may let her
 *     choose (letRiderChoose). Never by itself.
 *   - Stripe says succeeded after all: still waiting for her choice = back to sent; already chosen = a loud alert, nothing by
 *     itself; and "Mark as paid" is refused (markRefundPaid).
 *   - v0.18.356: Stripe's messages can come late and in the wrong order. A word that would undo a newer state is never
 *     believed by itself (Result.ask): Stripe is asked how the refund stands now, and only that answer is written.
 *   - v0.18.293: an admin marked a failed one as given back outside Movera = given_back, never sent: it did not reach her
 *     card through Movera, and nobody is told that it did.
 */
type Payload = { paymentIntentId?: string; amountMinor?: number; refundId?: string };
type Result = { stripeStatus?: string; succeededAt?: string; closed?: boolean; reason?: string | null; closedAt?: string; paidTwice?: boolean; givenBack?: boolean; ask?: Ask };
/** A late word is waiting until Stripe is asked. n: new for every word, so an older answer never counts for a newer one. */
type Ask = { n: string; at: string; refundId?: string; reason?: string; charge?: Record<string, unknown> };
type OpRow = { op_key: string; ref_id: string; status: "pending" | "done" | "declined"; stripe_id: string | null; payload: Payload; result: Result; created_at: Date; done_at: Date | null };
const COLUMNS = ["op_key", "ref_id", "status", "stripe_id", "payload", "result", "created_at", "done_at"] as const;
const asOp = (r: Record<string, unknown>) => ({ ...r, payload: r["payload"] ?? {}, result: r["result"] ?? {} }) as unknown as OpRow;
/** What Stripe says of a refund it took and could not give. */
export const REFUND_FINAL_NO: readonly string[] = ["failed", "canceled"];

export type CardRefund = { state: "on_its_way" | "sent" | "failed" | "not_charged" | "given_back"; sentAt?: string; givenBackAt?: string; amount?: { amountMinor: number; currency: string } };
/** RiderRefund.cardRefund / Refund.cardRefund of these refund rows; a row that is not in the map: not known (or no card part). */
export async function cardRefundStates(ex: Executor, rows: ReadonlyArray<{ refund_id: string; card_tracked?: boolean; amount_minor: string | number; currency: string }>): Promise<Map<string, CardRefund>> {
  const out = new Map<string, CardRefund>();
  const tracked = rows.filter((r) => r.card_tracked);
  const ids = tracked.map((r) => r.refund_id);
  if (ids.length === 0) return out;
  const ops = (await ex.selectFrom("card_ops").select([...COLUMNS]).where("kind", "=", "refund").where(sql<string>`payload->>'refundId'`, "in", ids).execute()).map(asOp);
  for (const r of tracked) {
    const id = r.refund_id;
    const mine = ops.filter((o) => o.payload.refundId === id);
    // Less than the row: a part first lowered her open card debt. Then the app names what really goes to the card.
    const toCard = mine.reduce((sum, o) => sum + Number(o.payload.amountMinor ?? 0), 0);
    const part = toCard < Number(r.amount_minor) ? { amount: { amountMinor: toCard, currency: r.currency } } : {};
    if (mine.length === 0) out.set(id, { state: "not_charged" });
    else if (mine.some((o) => o.status === "declined" && o.result.closed)) out.set(id, { state: "failed" });
    else if (mine.every((o) => o.status === "done" && (o.result.stripeStatus ?? "succeeded") === "succeeded")) {
      const at = mine.map((o) => o.result.succeededAt ?? o.done_at!.toISOString()).sort().at(-1)!;
      // setGivenBack gives such money a row of its own, so this never speaks for money that did go to the card.
      out.set(id, mine.some((o) => o.result.givenBack) ? { state: "given_back", givenBackAt: at, ...part } : { state: "sent", sentAt: at, ...part });
    } else out.set(id, { state: "on_its_way", ...part });
  }
  return out;
}

const TEXT = {
  en: { title: "Your card could not take the refund", body: "We could not give {amount} back to your card. Choose in Wallet where it should go." },
  sv: { title: "Ditt kort kunde inte ta emot återbetalningen", body: "Vi kunde inte betala tillbaka {amount} till ditt kort. Välj i Plånbok vart pengarna ska gå." },
  fr: { title: "Votre carte n'a pas accepté le remboursement", body: "Nous n'avons pas pu rembourser {amount} sur votre carte. Choisissez dans Portefeuille où envoyer l'argent." },
} as const;

/** A part of a card refund row becomes a row of its own (the same trip, rider and reason; together they stay the refund). */
async function splitRow(trx: Trx, row: Selectable<RefundsTable>, amount: number, destination: "card" | null, now: Date): Promise<string> {
  const id = newId("rfd", now.getTime());
  await trx.updateTable("refunds").set({ amount_minor: Number(row.amount_minor) - amount }).where("refund_id", "=", row.refund_id).execute();
  // The driver's share stays on the first row; from_driver goes with the money, so what he carries keeps its sum.
  await trx.insertInto("refunds").values({ refund_id: id, trip_id: row.trip_id, rider_id: row.rider_id, currency: row.currency, amount_minor: amount, reason: row.reason, status: "done", approval_id: null, from_driver: row.from_driver, reason_code: row.reason_code, destination, payout_to: null, payout_status: null, created_by: row.created_by, created_at: row.created_at, card_tracked: true, split_of: row.refund_id }).execute();
  return id;
}

/**
 * The flip: this Stripe refund is over for good (never sent again, by the job or by an admin) and its money is hers to
 * choose. A refund that went over two card payments: only the part that failed gets its own row. False = nothing to do.
 */
export async function closeFailedRefund(trx: Trx, opKey: string, reason: string | null, now: Date): Promise<boolean> {
  const found = await trx.selectFrom("card_ops").select([...COLUMNS]).where("op_key", "=", opKey).where("kind", "=", "refund").forUpdate().executeTakeFirst();
  const op = found ? asOp(found) : undefined;
  if (!op || op.result.closed) return false;
  const amount = Number(op.payload.amountMinor ?? 0);
  const row = op.payload.refundId ? await trx.selectFrom("refunds").selectAll().where("refund_id", "=", op.payload.refundId).forUpdate().executeTakeFirst() : undefined;
  const result: Result = { closed: true, reason, closedAt: now.toISOString() };
  let payload = op.payload;
  if (row && row.destination === "card" && amount > 0 && amount <= Number(row.amount_minor)) {
    if (amount === Number(row.amount_minor)) await trx.updateTable("refunds").set({ destination: null, card_tracked: true }).where("refund_id", "=", row.refund_id).execute();
    else payload = { ...payload, refundId: await splitRow(trx, row, amount, null, now) };
  }
  await trx.updateTable("card_ops").set({ status: "declined", done_at: now, result: JSON.stringify(result), payload: JSON.stringify(payload) }).where("op_key", "=", opKey).execute();
  if (!row || row.destination !== "card") return true;
  const trip = await trx.selectFrom("trips").select("zone_id").where("trip_id", "=", row.trip_id).executeTakeFirst();
  const rider = await trx.selectFrom("riders").select("erased_at").where("rider_id", "=", row.rider_id).executeTakeFirst();
  if (rider?.erased_at) return true;
  const lang = await noticeLanguage(trx, { actor: "rider", id: row.rider_id }, trip?.zone_id ?? null);
  await notify(trx, { audience: "rider", subjectId: row.rider_id, kind: "refund", title: TEXT[lang].title, body: TEXT[lang].body.replace("{amount}", moneyText({ amountMinor: amount, currency: row.currency as CurrencyCode })), deepLink: `movera://trips/${row.trip_id}/receipt`, tripId: row.trip_id, data: { tripId: row.trip_id, amount: { amountMinor: amount, currency: row.currency } } }, now);
  return true;
}

/** The state a refund was in when Stripe was asked about it: the answer counts only while it is still in that state. */
const stampOf = (op: Pick<OpRow, "status" | "result">) => JSON.stringify([op.status, op.result.closedAt ?? null, op.result.succeededAt ?? null, op.result.ask?.n ?? null]);
/** The stamp of a row read as it is stored (the card job's own list). */
export const refundStamp = (row: { status: string; result: unknown }): string => stampOf(asOp(row as Record<string, unknown>));
/** Nothing changes now: the word waits on the refund until Stripe is asked (askAboutRefund). */
async function markToAsk(trx: Trx, op: OpRow, word: { refundId?: string | null; reason?: string | null; charge?: Record<string, unknown> }, now: Date): Promise<void> {
  const ask: Ask = { ...op.result.ask, ...(word.refundId ? { refundId: word.refundId } : {}), ...(word.reason ? { reason: word.reason } : {}), ...(word.charge ? { charge: word.charge } : {}), n: randomUUID(), at: now.toISOString() };
  await trx.updateTable("card_ops").set({ result: JSON.stringify({ ...op.result, ask }) }).where("op_key", "=", op.op_key).execute();
}
/** This refund failed at Stripe before (also one an admin then gave back by hand): a late "it arrived" may be old. */
const hadFailed = (op: OpRow) => op.result.closed === true && (!op.result.givenBack || op.stripe_id !== null);
/**
 * A charge's late "refunded" may still count a refund of this payment that failed since. True: it waits until Stripe is
 * asked. Called by the charge.refunded message, before any alert.
 */
export async function chargeWordWaits(trx: Trx, intentId: string, charge: Record<string, unknown>, now: Date): Promise<boolean> {
  const rows = (await trx.selectFrom("card_ops").select([...COLUMNS]).where("kind", "=", "refund").where(sql<string>`payload->>'paymentIntentId'`, "=", intentId).orderBy("op_key").forUpdate().execute()).map(asOp);
  const failed = rows.find(hadFailed);
  if (!failed) return false;
  const { id, amount, amount_captured, captured, amount_refunded, payment_intent } = charge;
  await markToAsk(trx, failed, { charge: { id, amount, amount_captured, captured, amount_refunded, payment_intent } }, now);
  return true;
}

/**
 * What Stripe says about one refund. Returns false when it is not one of our card refunds. `asked`: this is Stripe's
 * answer to a question, asked while the refund was in that state (refundStamp); without it, it is a message, which can
 * be old.
 */
export async function refundReported(trx: Trx, refund: { id: string | null; status: string; opKey?: string | null; reason?: string | null }, now: Date, asked?: string): Promise<boolean> {
  // By the key it carries, else by Stripe's id (a refund sent before it carried one).
  const by = (column: "op_key" | "stripe_id", value: string | null | undefined) =>
    value ? trx.selectFrom("card_ops").select([...COLUMNS]).where("kind", "=", "refund").where(column, "=", value).forUpdate().executeTakeFirst() : undefined;
  const found = (await by("op_key", refund.opKey)) ?? (await by("stripe_id", refund.id));
  if (!found) return false;
  const op = asOp(found);
  const believed = asked !== undefined && asked === stampOf(op);
  // A refund stored before the provider's word was kept reads as arrived (as in cardRefundStates).
  const done = op.status === "done" && (op.result.stripeStatus ?? "succeeded") === "succeeded";
  if (REFUND_FINAL_NO.includes(refund.status)) {
    // Stripe may tell one failure up to three times, and late. After "succeeded", or while a word waits to be asked about,
    // a "failed" can be older or newer than that: Stripe is asked.
    if (!believed && ((done && !op.result.closed) || op.result.ask)) {
      await markToAsk(trx, op, { refundId: refund.id, reason: refund.reason ?? null }, now);
      return true;
    }
    await closeFailedRefund(trx, op.op_key, refund.reason ?? null, now);
    return true;
  }
  // Row L-GIVEN-BACK-TWICE: an admin said this money already reached her outside Movera, and now the card has it too.
  if (refund.status === "succeeded" && op.result.givenBack) {
    if (op.result.paidTwice) return true;
    if (!believed && hadFailed(op)) {
      await markToAsk(trx, op, { refundId: refund.id }, now);
      return true;
    }
    await trx.updateTable("card_ops").set({ stripe_id: refund.id ?? op.stripe_id, result: JSON.stringify({ ...op.result, paidTwice: true }) }).where("op_key", "=", op.op_key).execute();
    await paidTwiceAlert(trx, op, Number(op.payload.amountMinor ?? 0), now);
    return true;
  }
  if (refund.status !== "succeeded") return true;
  // A word waits to be asked about: another message never answers it, it only makes the question newer.
  if (!believed && op.result.ask) {
    await markToAsk(trx, op, { refundId: refund.id }, now);
    return true;
  }
  if (done) return true;
  const sent = { status: "done" as const, stripe_id: refund.id ?? op.stripe_id, done_at: op.done_at ?? now, result: JSON.stringify({ stripeStatus: "succeeded", succeededAt: now.toISOString() } satisfies Result) };
  if (op.result.closed) {
    if (op.result.paidTwice) return true;
    if (!believed) {
      await markToAsk(trx, op, { refundId: refund.id }, now);
      return true;
    }
    const row = op.payload.refundId ? await trx.selectFrom("refunds").selectAll().where("refund_id", "=", op.payload.refundId).forUpdate().executeTakeFirst() : undefined;
    if (row && row.destination !== null) {
      const zone = (await trx.selectFrom("trips").select("zone_id").where("trip_id", "=", row.trip_id).executeTakeFirst())?.zone_id ?? null;
      await trx.updateTable("card_ops").set({ result: JSON.stringify({ ...op.result, paidTwice: true }) }).where("op_key", "=", op.op_key).execute();
      await alertOnce(trx, `refund_paid_twice:${row.refund_id}`, { zoneId: zone, tripId: row.trip_id, title: "A refund was paid twice: the card took it after all", detail: `${row.refund_id} · ${moneyText({ amountMinor: Number(row.amount_minor), currency: row.currency as CurrencyCode })} · also ${row.destination}${row.payout_status === "pending" ? ", not sent yet: do not send it" : ""}` }, now);
      return true;
    }
    if (row) await trx.updateTable("refunds").set({ destination: "card" }).where("refund_id", "=", row.refund_id).execute();
  }
  await trx.updateTable("card_ops").set(sent).where("op_key", "=", op.op_key).execute();
  return true;
}

/**
 * v0.18.356: asks Stripe about a refund that carries a late word, with no transaction open, and writes the answer if the
 * refund still stands as it did when asked. Called after the message is stored, and by the card job (the message may have
 * found Stripe not answering). Throws when Stripe does not answer: the word stays and is asked again.
 */
export async function askAboutRefund(db: Db, server: StripeApi | null, opKey: string, now: Date): Promise<boolean> {
  const found = await db.selectFrom("card_ops").select([...COLUMNS]).where("op_key", "=", opKey).where("kind", "=", "refund").executeTakeFirst();
  const op = found ? asOp(found) : undefined;
  const ask = op?.result.ask;
  if (!op || !ask || !server?.refundStatus || (ask.charge && !server.refundsOf)) return false;
  const asked = stampOf(op);
  const refundId = ask.refundId ?? op.stripe_id;
  let seen: { id: string; status?: string } | null;
  try {
    seen = refundId ? await server.refundStatus(refundId) : ((await server.findRefundByOp?.(op.payload.paymentIntentId ?? "", op.op_key)) ?? null);
  } catch (e) {
    if (!(e instanceof StripeRefused)) throw e;
    seen = null; // Stripe does not know it: nothing was given back
  }
  const status = seen?.status ?? "failed";
  if (status !== "succeeded" && !REFUND_FINAL_NO.includes(status)) return false; // not Stripe's last word yet
  // What the charge gave back really, without the refunds that failed.
  const listed = ask.charge ? (await server.refundsOf!(op.payload.paymentIntentId ?? "")).filter((r) => !REFUND_FINAL_NO.includes(r.status)).reduce((sum, r) => sum + r.amountMinor, 0) : 0;
  return db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("card_ops").select([...COLUMNS]).where("op_key", "=", opKey).forUpdate().executeTakeFirst();
    if (!row || stampOf(asOp(row)) !== asked) return false; // another copy wrote it, or a newer word came
    if (seen) await refundReported(trx, { id: seen.id, status, opKey, reason: ask.reason ?? null }, now, asked);
    await trx.updateTable("card_ops").set({ result: sql`result - 'ask'` } as never).where("op_key", "=", opKey).execute();
    if (ask.charge) await rideChargeRefunded(trx, { ...ask.charge, amount_refunded: listed }, now, true);
    return true;
  });
}
/** The refunds of this message (its refund, or its payment) that wait to be asked about. */
export async function refundsToAsk(db: Db, word: { intentId: string | null; refundId: string | null }): Promise<string[]> {
  return (await db.selectFrom("card_ops").select("op_key").where("kind", "=", "refund").where(sql<boolean>`result->'ask' IS NOT NULL`)
    .where((eb) => eb.or([eb(sql<string>`payload->>'paymentIntentId'`, "=", word.intentId ?? ""), eb("stripe_id", "=", word.refundId ?? "")])).orderBy("op_key").execute()).map((r) => r.op_key);
}

const sentAfterAll = () => new ApiError("conflict", "The card got this refund after all. Do not send it.", { reason: "card_refund_sent" });
/** Asks Stripe once more about a closed refund (no transaction open). Succeeded, or still open, = 409 card_refund_sent. */
async function askStripe(db: Db, server: StripeApi | null, op: OpRow, now: Date): Promise<void> {
  if (op.result.paidTwice) throw sentAfterAll();
  const unavailable = () => new ApiError("unavailable", "Stripe did not answer. Try again in a moment.", { reason: "payments_unavailable" });
  if (!server?.refundStatus) throw unavailable();
  let seen: { id: string; status?: string } | null;
  try {
    seen = op.stripe_id ? await server.refundStatus(op.stripe_id) : ((await server.findRefundByOp?.(op.payload.paymentIntentId ?? "", op.op_key)) ?? null);
  } catch (e) {
    if (!(e instanceof StripeRefused)) throw unavailable();
    seen = null; // Stripe does not know it: nothing was given back
  }
  if (seen === null || REFUND_FINAL_NO.includes(seen.status ?? "")) return;
  await db.transaction().execute((trx) => refundReported(trx, { id: seen.id, status: seen.status ?? "pending", opKey: op.op_key }, now, stampOf(op)));
  throw sentAfterAll();
}
/** Before an admin marks a refund as paid: when it was a card refund that failed, the card must really not have it. */
export async function checkCardRefundNotSent(db: Db, server: StripeApi | null, refundId: string, now: Date): Promise<void> {
  const ops = (await db.selectFrom("card_ops").select([...COLUMNS]).where("kind", "=", "refund").where(sql<string>`payload->>'refundId'`, "=", refundId).execute()).map(asOp);
  for (const op of ops) if (op.result.closed) await askStripe(db, server, op, now);
}
/** The same from what is written down (an approval that runs later, in its transaction). */
export async function refuseIfPaidTwice(ex: Executor, refundId: string): Promise<void> {
  const twice = await ex.selectFrom("card_ops").select("op_key").where("kind", "=", "refund").where(sql<string>`payload->>'refundId'`, "=", refundId).where(sql<boolean>`result->>'paidTwice' = 'true'`).executeTakeFirst();
  if (twice) throw sentAfterAll();
}

/* ---- card refunds a person must look at: failed before this (no link to their row), or the request was refused: a list, one button per row */
async function oldFailed(ex: Executor, only?: string) {
  const rows = await sql<Record<string, unknown> & { zone_id: string; rider_id: string; currency: string; first_name: string | null }>`
    SELECT o.op_key, o.ref_id, o.status, o.stripe_id, o.payload, o.result, o.created_at, o.done_at, t.zone_id, t.rider_id, t.currency, r.first_name
      FROM card_ops o JOIN trips t ON t.trip_id = o.ref_id LEFT JOIN riders r ON r.rider_id = t.rider_id
     WHERE o.kind = 'refund' AND (o.payload->>'refundId' IS NULL OR o.status = 'declined') AND coalesce(o.result->>'closed', 'false') <> 'true'
       AND (o.status = 'declined' OR EXISTS (SELECT 1 FROM card_alerts a WHERE a.alert_key = 'refund_failed:' || o.stripe_id))
       AND (${only ?? null}::text IS NULL OR o.op_key = ${only ?? null})
     ORDER BY o.created_at DESC LIMIT 200`.execute(ex);
  return rows.rows.map((r) => ({ op: asOp(r), zoneId: r.zone_id, riderId: r.rider_id, currency: r.currency, riderName: r.first_name }));
}
/** The refund row that money belongs to: the one it names, else the same amount first, else the smallest card row that holds it. */
const rowFor = (ex: Executor, op: OpRow, amount: number) =>
  op.payload.refundId
    ? ex.selectFrom("refunds").select("refund_id").where("refund_id", "=", op.payload.refundId).where("destination", "=", "card").executeTakeFirst()
    : ex.selectFrom("refunds").select("refund_id").where("trip_id", "=", op.ref_id).where("destination", "=", "card").where("status", "=", "done").where("card_tracked", "=", false).where("amount_minor", ">=", String(amount)).orderBy("amount_minor").orderBy("created_at").executeTakeFirst();

/** GET /admin/refunds/card-failed. */
export async function failedCardRefunds(ex: Executor, who: Principal) {
  const items = [];
  for (const f of await oldFailed(ex)) {
    if (!adminCoversZone(who, f.zoneId)) continue;
    const amountMinor = Number(f.op.payload.amountMinor ?? 0);
    const row = await rowFor(ex, f.op, amountMinor);
    items.push({ failureId: f.op.op_key, tripId: f.op.ref_id, riderId: f.riderId, ...(f.riderName ? { riderName: f.riderName } : {}), amount: { amountMinor, currency: f.currency }, createdAt: f.op.created_at.toISOString(), canLetChoose: row !== undefined });
  }
  // Leading session 2026-12-23: a no-show fee's card refund that failed (stripe_payments, not card_ops) is listed too, while
  // its alert is open. It is not a ride refund, so the rider is not asked to choose: the admin acts in Stripe.
  const fees = await sql<{ payment_intent_id: string; ref_id: string; subject_id: string; currency: string; amount_minor: string; overpaid_minor: string; paid_twice: boolean; refund_id: string; zone_id: string; first_name: string | null; created_at: Date }>`
    SELECT p.payment_intent_id, p.ref_id, p.subject_id, p.currency, p.amount_minor, p.overpaid_minor, p.paid_twice, p.refund_id, t.zone_id, r.first_name, a.created_at
      FROM stripe_payments p JOIN card_alerts a ON a.alert_key = 'refund_failed:' || p.refund_id
      JOIN trips t ON t.trip_id = p.ref_id LEFT JOIN riders r ON r.rider_id = p.subject_id
     WHERE p.purpose = 'rider_fee' AND p.refund_id IS NOT NULL AND a.solved_at IS NULL
     ORDER BY a.created_at DESC LIMIT 200`.execute(ex);
  for (const f of fees.rows) {
    if (!adminCoversZone(who, f.zone_id)) continue;
    items.push({ failureId: `fee_refund:${f.refund_id}`, tripId: f.ref_id, riderId: f.subject_id, ...(f.first_name ? { riderName: f.first_name } : {}), amount: { amountMinor: f.paid_twice && Number(f.overpaid_minor) > 0 ? Number(f.overpaid_minor) : Number(f.amount_minor), currency: f.currency } /* as feeStripe refundMinorOf */, createdAt: new Date(f.created_at).toISOString(), canLetChoose: false });
  }
  return { items };
}
/** POST /admin/refunds/card-failed/{failureId}/let-rider-choose: the same flip, by hand. */
export async function letRiderChoose(db: Db, server: StripeApi | null, who: Principal, failureId: string, reason: string, now: Date): Promise<(trx: Trx) => Promise<Record<string, unknown>>> {
  const gone = () => new ApiError("not_found", "No such failed card refund.", { reason: "card_refund_failure_not_found" });
  const before = (await oldFailed(db, failureId))[0];
  if (before) {
    if (!adminCoversZone(who, before.zoneId)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
    await askStripe(db, server, before.op, now);
  }
  return async (trx) => {
    await trx.selectFrom("card_ops").select("op_key").where("op_key", "=", failureId).forUpdate().executeTakeFirst();
    const f = (await oldFailed(trx, failureId))[0];
    if (!f || !before) throw gone();
    const amountMinor = Number(f.op.payload.amountMinor ?? 0);
    const row = await rowFor(trx, f.op, amountMinor);
    if (!row) throw new ApiError("conflict", "There is no card refund of this amount left to change.", { reason: "no_card_refund" });
    await trx.updateTable("card_ops").set({ payload: JSON.stringify({ ...f.op.payload, refundId: row.refund_id }) }).where("op_key", "=", failureId).execute();
    await closeFailedRefund(trx, failureId, "let_rider_choose", now);
    await trx.updateTable("card_alerts").set({ solved_at: now, solved_by: who.subjectId }).where("alert_key", "in", [`refund_failed:${f.op.stripe_id ?? ""}`, `refund_refused:${failureId}`]).where("solved_at", "is", null).execute();
    await audit(trx, { adminId: who.subjectId, action: "refund.let_rider_choose", targetType: "trip", targetId: f.op.ref_id, zoneId: f.zoneId, detail: { failureId, amountMinor, currency: f.currency, reason }, at: now });
    return { failureId, tripId: f.op.ref_id, amount: { amountMinor, currency: f.currency }, letChooseAt: now.toISOString() };
  };
}

/* ---- v0.18.254 (contract.json#cardPayments.cardRefundFailedAdmin.givenBack, row L-REFUND-GIVEN-BY-HAND) */
export const REFUND_GIVEN_BACK_ACTION = "refund.given_back";
const settled = () => new ApiError("invalid_transition", "This failed card refund is already settled.", { reason: "card_refund_failure_settled" });
const noFailure = () => new ApiError("not_found", "No such failed card refund.", { reason: "card_refund_failure_not_found" });

/** Before the money gate: the row exists in the admin's zones, and Stripe is asked once more (sentAfterAll). */
export async function givenBackCheck(db: Db, server: StripeApi | null, who: Principal, failureId: string, now: Date): Promise<{ failureId: string; tripId: string; zoneId: string; amountMinor: number; currency: string; hasRow: boolean }> {
  const before = (await oldFailed(db, failureId))[0];
  if (!before) {
    const known = await db.selectFrom("card_ops").select("op_key").where("op_key", "=", failureId).where("kind", "=", "refund").executeTakeFirst();
    throw known ? settled() : noFailure();
  }
  if (!adminCoversZone(who, before.zoneId)) throw new ApiError("forbidden", "This trip is outside your zones.", { reason: "zone_out_of_scope" });
  await askStripe(db, server, before.op, now);
  const amountMinor = Number(before.op.payload.amountMinor ?? 0);
  // A refund row holds this money already (it is in the trip's refunds total): counted once, never twice.
  const hasRow = (await rowFor(db, before.op, amountMinor)) !== undefined;
  return { failureId, tripId: before.op.ref_id, zoneId: before.zoneId, amountMinor, currency: before.currency, hasRow };
}

/**
 * The money already reached the rider outside Movera: the row leaves the list, its alerts are solved, her card refund
 * reads given_back (givenBackAt = now, v0.18.293), a part of a row as a row of its own; the gate writes audit refund.given_back. Runs in the transaction (directly, or when a second admin approves).
 */
export async function setGivenBack(trx: Trx, failureId: string, note: string, adminId: string, now: Date): Promise<Record<string, unknown>> {
  await trx.selectFrom("card_ops").select("op_key").where("op_key", "=", failureId).forUpdate().executeTakeFirst();
  const f = (await oldFailed(trx, failureId))[0];
  if (!f) {
    const known = await trx.selectFrom("card_ops").select("op_key").where("op_key", "=", failureId).where("kind", "=", "refund").executeTakeFirst();
    throw known ? settled() : noFailure();
  }
  const amountMinor = Number(f.op.payload.amountMinor ?? 0);
  const found = await rowFor(trx, f.op, amountMinor);
  const row = found ? await trx.selectFrom("refunds").selectAll().where("refund_id", "=", found.refund_id).forUpdate().executeTakeFirst() : undefined;
  let refundId = row?.refund_id;
  if (row && amountMinor > 0 && amountMinor < Number(row.amount_minor)) refundId = await splitRow(trx, row, amountMinor, "card", now);
  else if (row) await trx.updateTable("refunds").set({ card_tracked: true }).where("refund_id", "=", row.refund_id).execute();
  const result: Result = { ...f.op.result, stripeStatus: "succeeded", succeededAt: now.toISOString(), closed: true, reason: "given_back", closedAt: now.toISOString(), givenBack: true };
  const payload = refundId ? { ...f.op.payload, refundId } : f.op.payload;
  await trx.updateTable("card_ops").set({ status: "done", done_at: now, result: JSON.stringify(result), payload: JSON.stringify(payload) }).where("op_key", "=", failureId).execute();
  await trx.updateTable("card_alerts").set({ solved_at: now, solved_by: adminId }).where("alert_key", "in", [`refund_failed:${f.op.stripe_id ?? ""}`, `refund_refused:${failureId}`]).where("solved_at", "is", null).execute();
  void note; // audited by the money gate (runOrRequest) with the payload, once
  return { failureId, tripId: f.op.ref_id, amount: { amountMinor, currency: f.currency }, givenBackAt: now.toISOString() };
}

/** Row L-GIVEN-BACK-TWICE: the loud alert that a refund given back outside Movera reached the card as well (once per op). */
export async function paidTwiceAlert(trx: Trx, op: OpRow, amountMinor: number, now: Date): Promise<void> {
  const trip = await trx.selectFrom("trips").select(["zone_id", "currency"]).where("trip_id", "=", op.ref_id).executeTakeFirst();
  const amount = moneyText({ amountMinor, currency: (trip?.currency ?? "SEK") as CurrencyCode });
  await alertOnce(trx, `refund_paid_twice:${op.payload.refundId ?? op.op_key}`, { zoneId: trip?.zone_id ?? null, tripId: op.ref_id, title: "A refund was paid twice: it was given back by hand and the card took it too", detail: `${op.op_key} · ${amount}` }, now);
}
