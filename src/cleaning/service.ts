import { createHash } from "node:crypto";
import { sql } from "kysely";
import type { Principal } from "../auth/guard.js";
import { adminCoversZone } from "../auth/guard.js";
import { audit } from "../admin/audit.js";
import type { Db, Executor } from "../db/db.js";
import { openFile, sealFile, type DocumentKey } from "../documents/files.js";
import { sniffMediaType } from "../documents/service.js";
import { ApiError, badRequest } from "../http/errors.js";
import { hasStoredAnswer, readIdempotencyKey, runIdempotent, type IdempotencyRequest } from "../http/idempotency.js";
import { newId } from "../ids.js";
import { alertOnce } from "../payments/cardEvents.js";
import { OpBusy, recordOp, stripeOnce, type OpAnswer } from "../payments/cardOps.js";
import { CardDeclined, type StripeCardApi } from "../payments/stripe.js";
import type { CleaningClaimState } from "./schema.js";
import { cleaningMaxMinor, cleaningSettingsOf } from "./settings.js";
import "./schema.js";
import "../payments/cardSchema.js";

/**
 * v0.18.259 (contract.json#cleaningClaims; owner decisions 185-188; MONEY). A driver's cleaning fee claim after a
 * finished ride: asked -> approved (answerBy = +7 days) or refused; approved -> paid, disagreed or no_answer;
 * disagreed / no_answer -> upheld or refused; upheld -> paid. One claim per trip. Nothing is ever charged by itself
 * (neverCharged): only the customer's own Pay tap charges a card, and silence is never a yes.
 */
export const ANSWER_DAYS = 7;
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const PHOTOS_MAX = 4;
export const WORDS_MAX = 500;
/** A bank check the customer left open is ended (paid if it succeeded, else cancelled) by the card job after this. */
export const PAY_CHECK_LEASE_MS = 30 * 60_000;
const DAY_MS = 24 * 3_600_000;
const PAY_OP = (claimId: string, n: number) => `cleaning:${claimId}:pay:${n}`;
const PAY_OP_LIKE = (claimId: string) => `cleaning:${claimId}:pay:%`;

type Audience = "driver" | "rider" | "admin";
type Money = { amountMinor: number; currency: string };
const money = (amountMinor: number | string, currency: string): Money => ({ amountMinor: Number(amountMinor), currency });

const CLAIM_COLUMNS = ["claim_id", "trip_id", "driver_id", "rider_id", "zone_id", "currency", "state", "amount_asked_minor", "amount_approved_minor", "words", "rider_words", "admin_note", "asked_at", "decided_at", "first_approved_at", "answer_by", "paid_at"] as const;
type ClaimRow = {
  claim_id: string;
  trip_id: string;
  driver_id: string;
  rider_id: string;
  zone_id: string;
  currency: string;
  state: CleaningClaimState;
  amount_asked_minor: string;
  amount_approved_minor: string | null;
  words: string;
  rider_words: string | null;
  admin_note: string | null;
  asked_at: Date;
  decided_at: Date | null;
  first_approved_at: Date | null;
  answer_by: Date | null;
  paid_at: Date | null;
};

const notFoundClaim = () => new ApiError("not_found", "No such cleaning fee claim.", { reason: "cleaning_claim_not_found" });
const settled = () => new ApiError("conflict", "This claim is already decided.", { reason: "cleaning_claim_settled" });
const overMax = (max: number, currency: string) => new ApiError("invalid_request", `The amount can be at most ${max / 100} ${currency}.`, { reason: "cleaning_claim_over_max" });
const declined = () => new ApiError("conflict", "Your card was declined.", { reason: "payment_declined", httpStatus: 402 });
const actionRequired = (pi: string) => new ApiError("conflict", "Your bank asks you to confirm this payment.", { reason: "payment_action_required", httpStatus: 402, details: [`paymentIntentId:${pi}`] });
const busy = () => new ApiError("unavailable", "This payment is being made right now. Try again in a moment.", { reason: "payments_unavailable", retryAfterSeconds: 5 });

async function photosOf(ex: Executor, claimIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (claimIds.length === 0) return out;
  const rows = await ex.selectFrom("cleaning_claim_photos").select(["claim_id", "photo_id"]).where("claim_id", "in", claimIds).orderBy("claim_id").orderBy("n").execute();
  for (const r of rows) out.set(r.claim_id, [...(out.get(r.claim_id) ?? []), r.photo_id]);
  return out;
}

type ViewExtra = { now: Date; chargeOn?: boolean; driverFirstName?: string | null; rideEndedAt?: Date | null };
/** CleaningClaim as each reader sees it (contract.json#cleaningClaims: rider and admin extras; the driver without riderWords / adminNote). */
export function claimView(c: ClaimRow, photoIds: string[], audience: Audience, extra: ViewExtra): Record<string, unknown> {
  const view: Record<string, unknown> = {
    claimId: c.claim_id,
    tripId: c.trip_id,
    state: c.state,
    amountAsked: money(c.amount_asked_minor, c.currency),
    ...(c.amount_approved_minor !== null ? { amountApproved: money(c.amount_approved_minor, c.currency) } : {}),
    words: c.words,
    photos: photoIds.map((photoId) => ({ photoId, url: `/api/v1/${audience}/cleaning-claims/${c.claim_id}/photos/${photoId}` })),
    askedAt: c.asked_at.toISOString(),
    ...(c.decided_at ? { decidedAt: c.decided_at.toISOString() } : {}),
    ...(c.answer_by ? { answerBy: c.answer_by.toISOString() } : {}),
    ...(c.paid_at ? { paidAt: c.paid_at.toISOString() } : {}),
  };
  if (audience === "rider") {
    view["canPay"] = extra.chargeOn === true && (c.state === "approved" || c.state === "upheld");
    view["canDisagree"] = c.state === "approved" && c.answer_by !== null && extra.now.getTime() < c.answer_by.getTime();
    if (extra.rideEndedAt) view["rideEndedAt"] = extra.rideEndedAt.toISOString();
    if (extra.driverFirstName) view["driverFirstName"] = extra.driverFirstName.slice(0, 60);
  }
  if (audience === "admin") {
    const max = cleaningMaxMinor(c.currency);
    if (max !== undefined) view["maxAmount"] = money(max, c.currency);
    view["zoneId"] = c.zone_id;
    view["driverId"] = c.driver_id;
    if (c.rider_words !== null) view["riderWords"] = c.rider_words;
    if (c.admin_note !== null) view["adminNote"] = c.admin_note;
  }
  return view;
}

async function claimOne(ex: Executor, claimId: string, forUpdate = false): Promise<ClaimRow | undefined> {
  const q = ex.selectFrom("cleaning_claims").select([...CLAIM_COLUMNS]).where("claim_id", "=", claimId);
  return (await (forUpdate ? q.forUpdate() : q).executeTakeFirst()) as ClaimRow | undefined;
}
async function oneView(ex: Executor, c: ClaimRow, audience: Audience, now: Date): Promise<Record<string, unknown>> {
  const photos = (await photosOf(ex, [c.claim_id])).get(c.claim_id) ?? [];
  if (audience !== "rider") return claimView(c, photos, audience, { now });
  return (await riderViews(ex, [c], now))[0]!;
}
async function riderViews(ex: Executor, claims: ClaimRow[], now: Date): Promise<Record<string, unknown>[]> {
  const photos = await photosOf(ex, claims.map((c) => c.claim_id));
  const trips = claims.length === 0 ? [] : await ex.selectFrom("trips as t").leftJoin("drivers as d", "d.driver_id", "t.driver_id").select(["t.trip_id", "t.ended_at", "d.first_name"]).where("t.trip_id", "in", claims.map((c) => c.trip_id)).execute();
  const chargeOn = new Map<string, boolean>();
  const out: Record<string, unknown>[] = [];
  for (const c of claims) {
    if (!chargeOn.has(c.zone_id)) chargeOn.set(c.zone_id, (await cleaningSettingsOf(ex, c.zone_id)).chargeOn);
    const t = trips.find((x) => x.trip_id === c.trip_id);
    out.push(claimView(c, photos.get(c.claim_id) ?? [], "rider", { now, chargeOn: chargeOn.get(c.zone_id)!, driverFirstName: t?.first_name ?? null, rideEndedAt: t?.ended_at ?? null }));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------- driver

type DriverTrip = { trip_id: string; rider_id: string; zone_id: string; currency: string; status: string; ended_at: Date | null };
export async function driverTrip(ex: Executor, driverId: string, tripId: string): Promise<DriverTrip> {
  const trip = await ex.selectFrom("trips").select(["trip_id", "rider_id", "zone_id", "currency", "status", "ended_at"]).where("trip_id", "=", tripId).where("driver_id", "=", driverId).executeTakeFirst();
  if (!trip) throw new ApiError("not_found", "No such trip.", { reason: "trip_not_found" });
  return trip;
}
const askUntilOf = (trip: DriverTrip, hours: number): Date | null => (trip.status === "completed" && trip.ended_at ? new Date(trip.ended_at.getTime() + hours * 3_600_000) : null);

/** GET /driver/trips/{tripId}/cleaning-claim (the trip's driver): DriverCleaningClaimView. */
export async function driverClaimView(db: Db, driverId: string, tripId: string, now: Date) {
  const trip = await driverTrip(db, driverId, tripId);
  const settings = await cleaningSettingsOf(db, trip.zone_id);
  const max = cleaningMaxMinor(trip.currency);
  const claim = (await db.selectFrom("cleaning_claims").select([...CLAIM_COLUMNS]).where("trip_id", "=", tripId).executeTakeFirst()) as ClaimRow | undefined;
  const askUntil = askUntilOf(trip, settings.askWithinHours);
  const canAsk = settings.on && max !== undefined && askUntil !== null && now.getTime() < askUntil.getTime() && !claim;
  return {
    canAsk,
    ...(askUntil ? { askUntil: askUntil.toISOString() } : {}),
    maxAmount: money(max ?? 0, trip.currency),
    ...(claim ? { claim: await oneView(db, claim, "driver", now) } : {}),
  };
}

export type ClaimUpload = { fields: Record<string, string>; files: Array<{ bytes: Buffer; truncated: boolean }>; tooMany: boolean };

/**
 * POST /driver/trips/{tripId}/cleaning-claim: the trip and its state first (404, 409), then the body. Once per trip;
 * the photos are sealed with the documents key, their type decided from the bytes.
 */
export async function askClaim(db: Db, key: DocumentKey, driverId: string, tripId: string, upload: ClaimUpload, idem: Omit<IdempotencyRequest, "body">, now: Date) {
  const trip = await driverTrip(db, driverId, tripId);
  if (trip.status !== "completed") throw new ApiError("invalid_transition", "Only a finished ride can have a cleaning fee.", { reason: "trip_not_finished" });
  const settings = await cleaningSettingsOf(db, trip.zone_id);
  const max = cleaningMaxMinor(trip.currency);
  if (!settings.on || max === undefined) throw new ApiError("conflict", "Cleaning fees are not on in this zone.", { reason: "cleaning_claims_off" });
  const requestKey = readIdempotencyKey(idem.key);
  // A repeated request (same key) gets the first answer, even once the claim exists.
  const replay = await hasStoredAnswer(db, { actor: idem.actor, subjectId: idem.subjectId, key: requestKey });
  if (!replay) {
    if (await db.selectFrom("cleaning_claims").select("claim_id").where("trip_id", "=", tripId).executeTakeFirst()) throw new ApiError("conflict", "This ride already has a cleaning fee claim.", { reason: "cleaning_claim_exists" });
    const until = askUntilOf(trip, settings.askWithinHours);
    if (!until || now.getTime() >= until.getTime()) throw new ApiError("conflict", "The time to ask for a cleaning fee for this ride is over.", { reason: "cleaning_claim_too_late" });
  }
  const amountText = upload.fields["amountMinor"] ?? "";
  if (!/^\d{1,12}$/.test(amountText) || Number(amountText) < 1) throw badRequest("amountMinor must be a whole number of at least 1.", "invalid_body");
  const amount = Number(amountText);
  const words = (upload.fields["words"] ?? "").trim();
  if (words.length === 0) throw badRequest("Say what happened.", "cleaning_claim_words_required");
  if (words.length > WORDS_MAX) throw badRequest(`The words can be at most ${WORDS_MAX} characters.`, "invalid_body");
  if (upload.files.length === 0) throw badRequest("Add at least one photo.", "cleaning_claim_photo_required");
  if (upload.tooMany || upload.files.length > PHOTOS_MAX) throw badRequest(`At most ${PHOTOS_MAX} photos.`, "invalid_body");
  const photos = upload.files.map((f) => {
    const type = f.bytes.length > 0 && !f.truncated && f.bytes.length <= PHOTO_MAX_BYTES ? sniffMediaType(f.bytes) : null;
    if (type !== "image/jpeg" && type !== "image/png" && type !== "image/heic") throw badRequest("A photo must be a JPEG, PNG or HEIC picture of at most 10 MB.", "cleaning_claim_photo_bad");
    return { type: type as "image/jpeg" | "image/png" | "image/heic", bytes: f.bytes };
  });
  if (amount > max) throw overMax(max, trip.currency);
  const body = { tripId, amountMinor: amount, words, photos: photos.map((p) => createHash("sha256").update(p.bytes).digest("hex")) };
  const result = await runIdempotent(db, { ...idem, key: requestKey, body }, async (trx) => {
    const claimId = newId("cln", now.getTime());
    const inserted = await trx
      .insertInto("cleaning_claims")
      .values({ claim_id: claimId, trip_id: tripId, driver_id: driverId, rider_id: trip.rider_id, zone_id: trip.zone_id, currency: trip.currency, state: "asked", amount_asked_minor: amount, amount_approved_minor: null, words, rider_words: null, admin_note: null, asked_at: now })
      .onConflict((oc) => oc.column("trip_id").doNothing())
      .returning("claim_id")
      .executeTakeFirst();
    if (!inserted) throw new ApiError("conflict", "This ride already has a cleaning fee claim.", { reason: "cleaning_claim_exists" });
    let n = 0;
    for (const p of photos) await trx.insertInto("cleaning_claim_photos").values({ photo_id: newId("clp", now.getTime()), claim_id: claimId, n: ++n, media_type: p.type, file_size: p.bytes.length, ...sealFile(key, p.bytes) }).execute();
    return { status: 201, body: await oneView(trx, (await claimOne(trx, claimId))!, "driver", now) };
  });
  return result;
}

// ----------------------------------------------------------------------------------------------------------------- admin

const CURSOR = /^[A-Za-z0-9_-]{1,200}$/;
const encodeCursor = (c: ClaimRow) => Buffer.from(JSON.stringify([c.asked_at.toISOString(), c.claim_id])).toString("base64url");
function decodeCursor(cursor: string | undefined): [Date, string] | null {
  if (cursor === undefined) return null;
  try {
    if (!CURSOR.test(cursor)) throw new Error("bad");
    const [at, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [string, string];
    const d = new Date(at);
    if (Number.isNaN(d.getTime()) || typeof id !== "string") throw new Error("bad");
    return [d, id];
  } catch {
    throw badRequest("The cursor is not valid.", "invalid_cursor");
  }
}
const STATES: readonly CleaningClaimState[] = ["asked", "refused", "approved", "paid", "disagreed", "no_answer", "upheld"];

/** One page, newest first, of claims that `where` keeps. */
async function page(ex: Executor, filter: (q: ReturnType<typeof base>) => ReturnType<typeof base>, cursor: string | undefined, limit: number) {
  const after = decodeCursor(cursor);
  let q = filter(base(ex));
  if (after) q = q.where(sql<boolean>`(asked_at, claim_id) < (${after[0]}, ${after[1]})`);
  const rows = (await q.orderBy("asked_at", "desc").orderBy("claim_id", "desc").limit(limit + 1).execute()) as ClaimRow[];
  const more = rows.length > limit;
  const items = rows.slice(0, limit);
  return { items, nextCursor: more ? encodeCursor(items[items.length - 1]!) : undefined };
}
const base = (ex: Executor) => ex.selectFrom("cleaning_claims").select([...CLAIM_COLUMNS]);
function limitOf(raw: string | undefined): number {
  if (raw === undefined) return 50;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 100) throw badRequest("limit must be a whole number from 1 to 100.", "invalid_query");
  return Number(raw);
}

/** GET /admin/cleaning-claims (finance.read): the admin's zones only, newest first. */
export async function adminClaimList(db: Db, who: Principal, query: { state?: string; zoneId?: string; cursor?: string; limit?: string }, now: Date) {
  if (query.state !== undefined && !STATES.includes(query.state as CleaningClaimState)) throw badRequest("state is not a claim state.", "invalid_query");
  const limit = limitOf(query.limit);
  const { items, nextCursor } = await page(
    db,
    (q) => {
      let out = q;
      if (!who.zones.includes("*")) out = out.where("zone_id", "in", who.zones.length > 0 ? who.zones : ["-"]);
      if (query.zoneId !== undefined) out = out.where("zone_id", "=", query.zoneId);
      if (query.state !== undefined) out = out.where("state", "=", query.state as CleaningClaimState);
      return out;
    },
    query.cursor,
    limit,
  );
  const photos = await photosOf(db, items.map((c) => c.claim_id));
  return { items: items.map((c) => claimView(c, photos.get(c.claim_id) ?? [], "admin", { now })), ...(nextCursor ? { nextCursor } : {}) };
}

/** The claim when it is in the admin's zones, else 404 (nothing leaks). */
export async function adminClaim(ex: Executor, who: Principal, claimId: string): Promise<ClaimRow> {
  const c = await claimOne(ex, claimId);
  if (!c || !adminCoversZone(who, c.zone_id)) throw notFoundClaim();
  return c;
}
export async function adminClaimDetail(db: Db, who: Principal, claimId: string, now: Date) {
  return oneView(db, await adminClaim(db, who, claimId), "admin", now);
}

/**
 * POST /admin/cleaning-claims/{claimId}/approve (finance.edit): from asked it becomes approved (answerBy = now + 7 days);
 * from disagreed or no_answer it becomes upheld. The amount is 1..min(amountAsked, maxAmount). Audited.
 */
export async function approveClaim(db: Db, card: StripeCardApi | null, who: Principal, claimId: string, body: { amountMinor: number; note?: string | undefined }, idem: Omit<IdempotencyRequest, "body">, now: Date) {
  await adminClaim(db, who, claimId);
  if ((await endPendingPay(db, card, claimId, now)) === "open") throw busy();
  return runIdempotent(db, { ...idem, body }, async (trx) => {
    const c = (await claimOne(trx, claimId, true))!;
    if (c.state !== "asked" && c.state !== "disagreed" && c.state !== "no_answer") throw settled();
    const max = Math.min(Number(c.amount_asked_minor), cleaningMaxMinor(c.currency) ?? 0);
    if (body.amountMinor > max) throw overMax(max, c.currency);
    const next: CleaningClaimState = c.state === "asked" ? "approved" : "upheld";
    await trx
      .updateTable("cleaning_claims")
      .set({
        state: next,
        amount_approved_minor: body.amountMinor,
        decided_at: now,
        ...(body.note !== undefined ? { admin_note: body.note } : {}),
        ...(next === "approved" ? { answer_by: new Date(now.getTime() + ANSWER_DAYS * DAY_MS), first_approved_at: c.first_approved_at ?? now } : {}),
      })
      .where("claim_id", "=", claimId)
      .execute();
    await audit(trx, { adminId: who.subjectId, action: "cleaning_claim.approve", targetType: "cleaning_claim", targetId: claimId, zoneId: c.zone_id, detail: { from: c.state, to: next, amountMinor: body.amountMinor, currency: c.currency, note: body.note ?? null }, at: now });
    return { status: 200, body: await oneView(trx, (await claimOne(trx, claimId))!, "admin", now) };
  });
}

/** POST /admin/cleaning-claims/{claimId}/refuse (finance.edit): only from asked, disagreed or no_answer. Audited. */
export async function refuseClaim(db: Db, card: StripeCardApi | null, who: Principal, claimId: string, body: { note: string }, idem: Omit<IdempotencyRequest, "body">, now: Date) {
  await adminClaim(db, who, claimId);
  if ((await endPendingPay(db, card, claimId, now)) === "open") throw busy();
  return runIdempotent(db, { ...idem, body }, async (trx) => {
    const c = (await claimOne(trx, claimId, true))!;
    if (c.state !== "asked" && c.state !== "disagreed" && c.state !== "no_answer") throw settled();
    await trx.updateTable("cleaning_claims").set({ state: "refused", decided_at: now, admin_note: body.note }).where("claim_id", "=", claimId).execute();
    await audit(trx, { adminId: who.subjectId, action: "cleaning_claim.refuse", targetType: "cleaning_claim", targetId: claimId, zoneId: c.zone_id, detail: { from: c.state, note: body.note }, at: now });
    return { status: 200, body: await oneView(trx, (await claimOne(trx, claimId))!, "admin", now) };
  });
}

// ----------------------------------------------------------------------------------------------------------------- rider

/** The rider's claim once support approved it at least once, else 404 (another rider's, or still in asked / refused from asked). */
async function riderClaim(ex: Executor, riderId: string, claimId: string, forUpdate = false): Promise<ClaimRow> {
  const c = await claimOne(ex, claimId, forUpdate);
  if (!c || c.rider_id !== riderId || c.first_approved_at === null) throw notFoundClaim();
  return c;
}
/** GET /rider/cleaning-claims: her claims support approved at least once, newest first (CleaningClaimList). */
export async function riderClaimList(db: Db, riderId: string, query: { cursor?: string; limit?: string }, now: Date) {
  const { items, nextCursor } = await page(db, (q) => q.where("rider_id", "=", riderId).where("first_approved_at", "is not", null), query.cursor, limitOf(query.limit));
  return { items: await riderViews(db, items, now), ...(nextCursor ? { nextCursor } : {}) };
}
export async function ownRiderClaim(ex: Executor, riderId: string, claimId: string): Promise<void> {
  await riderClaim(ex, riderId, claimId);
}

/** POST /rider/cleaning-claims/{claimId}/disagree { words? }: only from approved, before answerBy, once. */
export async function disagreeClaim(db: Db, card: StripeCardApi | null, riderId: string, claimId: string, body: { words?: string | undefined }, idem: Omit<IdempotencyRequest, "body">, now: Date) {
  await riderClaim(db, riderId, claimId);
  if ((await endPendingPay(db, card, claimId, now)) === "open") throw busy();
  return runIdempotent(db, { ...idem, body }, async (trx) => {
    const c = await riderClaim(trx, riderId, claimId, true);
    if (c.state !== "approved" || c.answer_by === null || now.getTime() >= c.answer_by.getTime()) throw settled();
    const words = body.words?.trim();
    await trx.updateTable("cleaning_claims").set({ state: "disagreed", rider_words: words ? words : null }).where("claim_id", "=", claimId).execute();
    return { status: 200, body: await oneView(trx, (await claimOne(trx, claimId))!, "rider", now) };
  });
}

/** The card a claim is paid with: the trip's card when it is still hers, else her newest saved card; null = none. */
async function cardFor(ex: Executor, riderId: string, tripId: string): Promise<string | null> {
  const trip = await ex.selectFrom("trips").select("payment_method_id").where("trip_id", "=", tripId).executeTakeFirst();
  const mine = (pm: string) => ex.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("rider_id", "=", riderId).where("removed_at", "is", null).executeTakeFirst();
  if (trip?.payment_method_id && (await mine(trip.payment_method_id))) return trip.payment_method_id;
  const newest = await ex.selectFrom("rider_cards").select("payment_method_id").where("rider_id", "=", riderId).where("removed_at", "is", null).orderBy("created_at", "desc").orderBy("payment_method_id", "desc").executeTakeFirst();
  return newest?.payment_method_id ?? null;
}

class ActionRequired extends Error {
  constructor(readonly paymentIntentId: string) {
    super(`cleaning fee payment ${paymentIntentId} needs the bank check`);
  }
}
type PayPayload = { amountMinor: number; currency: string; customerId: string; paymentMethodId: string; riderId: string };

/**
 * Records a claim paid, once, in one transaction: state paid and ONE earnings entry of kind cleaning_fee for the whole
 * amount charged, no commission (owner decision 188). Money taken by her own tap on a claim that meanwhile went back to
 * support (disagreed / no_answer) still pays it; on a refused claim it is never booked, only alerted.
 */
async function markPaid(trx: Executor, claimId: string, charged: { amountMinor: number; intentId: string }, now: Date): Promise<void> {
  const c = (await claimOne(trx, claimId, true))!;
  if (c.state === "paid") return;
  if (c.state === "refused" || c.state === "asked") {
    await alertOnce(trx, `cleaning_paid_after_refusal:${claimId}`, { zoneId: c.zone_id, tripId: c.trip_id, driverId: c.driver_id, title: "A cleaning fee was paid on a claim that is not open", detail: `${claimId}: ${charged.intentId} ${charged.amountMinor} ${c.currency} (minor units); not booked to the driver` }, now);
    return;
  }
  await trx.updateTable("cleaning_claims").set({ state: "paid", paid_at: now, paid_intent_id: charged.intentId }).where("claim_id", "=", claimId).execute();
  const booked = await trx.selectFrom("earnings_entries").select("entry_id").where("trip_id", "=", c.trip_id).where("kind", "=", "cleaning_fee").executeTakeFirst();
  if (!booked) {
    await trx.insertInto("earnings_entries").values({ entry_id: newId("ern", now.getTime()), driver_id: c.driver_id, trip_id: c.trip_id, kind: "cleaning_fee", currency: c.currency, amount_minor: charged.amountMinor, gross_minor: charged.amountMinor, commission_minor: 0, cash_minor: 0, at: now }).execute();
  }
}

/** L (1): books a claim paid from its DONE try when the claim is not paid yet (a stop between the charge and "paid"). */
export async function bookDonePay(db: Db, claimId: string, now: Date): Promise<boolean> {
  const done = await db.selectFrom("card_ops").select(["stripe_id", "payload"]).where("ref_id", "=", claimId).where("kind", "=", "charge").where("op_key", "like", PAY_OP_LIKE(claimId)).where("status", "=", "done").executeTakeFirst();
  if (!done) return false;
  const claim = await claimOne(db, claimId);
  if (!claim || claim.state === "paid") return false;
  await db.transaction().execute((trx) => markPaid(trx, claimId, { amountMinor: (done.payload as PayPayload).amountMinor, intentId: done.stripe_id ?? "" }, now));
  return true;
}

async function pendingPayOp(ex: Executor, claimId: string) {
  return ex.selectFrom("card_ops").select(["op_key", "stripe_id", "payload", "created_at", "lease_until"]).where("ref_id", "=", claimId).where("kind", "=", "charge").where("op_key", "like", PAY_OP_LIKE(claimId)).where("status", "=", "pending").orderBy("created_at", "desc").executeTakeFirst();
}

/**
 * Ends a claim's open bank check: succeeded at Stripe = paid; otherwise it is cancelled and its op closed (not a try).
 * "open": Stripe could not answer or is still taking the money; nothing is closed. "none": no open check.
 */
export async function endPendingPay(db: Db, card: StripeCardApi | null, claimId: string, now: Date): Promise<"none" | "paid" | "closed" | "open"> {
  // L (1): a charge that went through while the server stopped before "claim paid" is booked from its done try.
  if (await bookDonePay(db, claimId, now)) return "paid";
  const op = await pendingPayOp(db, claimId);
  if (!op) return "none";
  if (!op.stripe_id) {
    // L (3): her charge call is still in flight (its lease is live): nothing is decided until it answers.
    if (op.lease_until && op.lease_until.getTime() > now.getTime()) return "open";
    // A call that died before Stripe's answer was written: Stripe is asked whether it made the payment.
    if (!card) return "open";
    const found = await card.findIntentByOp(op.op_key).catch(() => undefined);
    if (found === undefined) return "open";
    if (found === null) {
      await recordOp(db, op.op_key, { id: "", ok: false, result: { abandoned: true } }, now);
      return "closed";
    }
    await db.updateTable("card_ops").set({ stripe_id: found.id }).where("op_key", "=", op.op_key).where("status", "=", "pending").execute();
    op.stripe_id = found.id;
  }
  if (!card) return "open";
  const read = () => card.retrieveIntent(op.stripe_id!).catch(() => null);
  const paidBy = async (pi: { id: string; amountReceivedMinor?: number; amountMinor: number }) => {
    await db.transaction().execute(async (trx) => {
      await recordOp(trx, op.op_key, { id: pi.id, ok: true }, now);
      await markPaid(trx, claimId, { amountMinor: (op.payload as PayPayload).amountMinor, intentId: pi.id }, now);
    });
    return "paid" as const;
  };
  let pi = await read();
  if (pi?.status === "succeeded") return paidBy(pi);
  if (pi?.status === "processing") return "open";
  if (pi?.status !== "canceled") {
    try {
      await card.cancel(op.stripe_id);
    } catch {
      pi = await read();
      if (pi?.status === "succeeded") return paidBy(pi);
      if (pi?.status !== "canceled") return "open";
    }
  }
  await recordOp(db, op.op_key, { id: op.stripe_id, ok: false, result: { abandoned: true } }, now);
  return "closed";
}

/**
 * POST /rider/cleaning-claims/{claimId}/pay: one charge of amountApproved, on-session, on the trip's card (else her newest
 * saved card). The bank check works as at booking: 402 payment_action_required with the intent id only; after the check
 * she sends Pay again (a new Idempotency-Key) and the server uses its own waiting intent, never a second charge.
 */
export async function payClaim(db: Db, card: StripeCardApi | null, riderId: string, claimId: string, idem: Omit<IdempotencyRequest, "body">, customerOf: (riderId: string) => Promise<string>, now: Date) {
  const claim = await riderClaim(db, riderId, claimId);
  const requestKey = readIdempotencyKey(idem.key);
  const request = { ...idem, key: requestKey, body: { claimId } };
  const answer = (amountMinor: number, intentId: string, opKey: string | null) =>
    runIdempotent(db, request, async (trx) => {
      if (opKey) await recordOp(trx, opKey, { id: intentId, ok: true }, now);
      await markPaid(trx, claimId, { amountMinor, intentId }, now);
      return { status: 200, body: await oneView(trx, (await claimOne(trx, claimId))!, "rider", now) };
    });
  // A repeated request: the first answer.
  if (await hasStoredAnswer(db, request)) return answer(0, "", null);
  if (!(await cleaningSettingsOf(db, claim.zone_id)).chargeOn) throw new ApiError("conflict", "Paying a cleaning fee in the app is not on in this zone.", { reason: "cleaning_charging_off" });
  if (!card) throw new ApiError("unavailable", "Card payment is not available now.", { reason: "payments_unavailable" });
  // Her earlier tap whose bank check is open: its intent is used, never a second charge.
  const waiting = await pendingPayOp(db, claimId);
  if (waiting?.stripe_id) {
    const pi = await card.retrieveIntent(waiting.stripe_id).catch(() => null);
    if (!pi) throw busy();
    if (pi.status === "succeeded") return answer((waiting.payload as PayPayload).amountMinor, pi.id, waiting.op_key);
    if (pi.status === "processing") throw busy();
    if (pi.status === "requires_action" || pi.status === "requires_confirmation") throw actionRequired(pi.id);
    // Cancelled or refused at the bank: that try is closed and a new charge may go out below.
    await recordOp(db, waiting.op_key, { id: pi.id, ok: false, result: { status: pi.status } }, now);
  } else if (waiting) throw busy();
  // A charge that already went through (her other press, recorded but not yet booked): that is the answer, never a new charge.
  const done = await db.selectFrom("card_ops").select(["op_key", "stripe_id", "payload"]).where("ref_id", "=", claimId).where("kind", "=", "charge").where("op_key", "like", PAY_OP_LIKE(claimId)).where("status", "=", "done").executeTakeFirst();
  if (done && claim.state !== "paid") return answer((done.payload as PayPayload).amountMinor, done.stripe_id ?? "", null);
  if (claim.state !== "approved" && claim.state !== "upheld") throw settled();
  const paymentMethodId = await cardFor(db, riderId, claim.trip_id);
  if (!paymentMethodId) throw new ApiError("conflict", "Add a card to pay.", { reason: "cleaning_no_card" });
  // The key counts only DECLINED tries: two presses at the same moment get the SAME key, so the outbox (one row, one
  // lease) and Stripe's idempotency make it one charge; only after a decline does a new try get a new key.
  const tries = await db.selectFrom("card_ops").select(sql<string>`count(*)`.as("n")).where("ref_id", "=", claimId).where("op_key", "like", PAY_OP_LIKE(claimId)).where("status", "=", "declined").executeTakeFirst();
  const key = PAY_OP(claimId, Number(tries?.n ?? 0) + 1);
  const payload: PayPayload = { amountMinor: Number(claim.amount_approved_minor), currency: claim.currency, customerId: await customerOf(riderId), paymentMethodId, riderId };
  const decide = async (i: { id: string; status: string }): Promise<OpAnswer> => {
    if (i.status === "succeeded") return { id: i.id, ok: true };
    if (i.status === "canceled" || i.status === "requires_payment_method") return { id: i.id, ok: false, result: { status: i.status } };
    await db.updateTable("card_ops").set({ stripe_id: i.id }).where("op_key", "=", key).where("status", "=", "pending").execute();
    throw new ActionRequired(i.id);
  };
  let op;
  try {
    op = await stripeOnce<PayPayload>(
      db,
      { key, kind: "charge", ref: claimId, payload },
      now,
      async (p, stripeKey) => {
        try {
          const intent = await card.charge({ amountMinor: p.amountMinor, currency: p.currency, customerId: p.customerId, paymentMethodId: p.paymentMethodId, metadata: { purpose: "cleaning_fee", claimId, riderId: p.riderId, op: key }, idempotencyKey: stripeKey, offSession: false });
          return await decide(intent);
        } catch (e) {
          if (e instanceof CardDeclined) return { id: "", ok: false, result: { declineCode: e.declineCode } };
          throw e;
        }
      },
      async () => {
        const found = await card.findIntentByOp(key);
        return found ? decide(found) : null;
      },
    );
  } catch (e) {
    if (e instanceof ActionRequired) throw actionRequired(e.paymentIntentId);
    if (e instanceof OpBusy) throw busy();
    throw e;
  }
  if (op.status !== "done") throw declined();
  return answer(payload.amountMinor, op.stripeId ?? "", null);
}

// ---------------------------------------------------------------------------------------------------------------- photos

/** GET /{driver|admin|rider}/cleaning-claims/{claimId}/photos/{photoId}: the bytes, for the claim's readers only. */
export async function claimPhoto(db: Db, key: DocumentKey, reader: { audience: Audience; subjectId?: string; who?: Principal }, claimId: string, photoId: string) {
  const c = await claimOne(db, claimId);
  const allowed =
    c !== undefined &&
    (reader.audience === "driver" ? c.driver_id === reader.subjectId : reader.audience === "rider" ? c.rider_id === reader.subjectId && c.first_approved_at !== null : reader.who !== undefined && adminCoversZone(reader.who, c.zone_id));
  if (!allowed) throw notFoundClaim();
  const row = await db.selectFrom("cleaning_claim_photos").select(["media_type", "key_id", "iv", "tag", "ciphertext"]).where("photo_id", "=", photoId).where("claim_id", "=", claimId).executeTakeFirst();
  if (!row) throw notFoundClaim();
  const ext = row.media_type === "image/png" ? "png" : row.media_type === "image/heic" ? "heic" : "jpg";
  return { mediaType: row.media_type, fileName: `${photoId}.${ext}`, bytes: openFile(key, row) };
}

// ------------------------------------------------------------------------------------------------------------------- job

/**
 * The card job's cleaning part: (1) an approved claim past answerBy becomes no_answer and goes back to support with ONE
 * staff alert; it is never charged and silence is never a yes; (2) a bank check left open past PAY_CHECK_LEASE_MS is
 * ended (paid if it succeeded, else cancelled). Returns how many claims went to no_answer.
 */
export async function cleaningClaimsJob(db: Db, card: StripeCardApi | null, now: Date, limit = 50): Promise<number> {
  const open = await db.selectFrom("card_ops").select(["ref_id"]).where("kind", "=", "charge").where("status", "=", "pending").where("op_key", "like", "cleaning:%:pay:%").where("stripe_id", "is not", null).where("created_at", "<=", new Date(now.getTime() - PAY_CHECK_LEASE_MS)).limit(limit).execute();
  for (const o of open) await endPendingPay(db, card, o.ref_id, now).catch((e: Error) => console.warn(JSON.stringify({ msg: "card job: cleaning bank check not ended; tried again next run", error: e.message.slice(0, 200) })));
  // L (1): claims whose charge went through but were never booked paid (a stop between the two steps).
  const unbooked = await db.selectFrom("card_ops as o").innerJoin("cleaning_claims as c", "c.claim_id", "o.ref_id").select("c.claim_id").where("o.kind", "=", "charge").where("o.status", "=", "done").where("o.op_key", "like", "cleaning:%:pay:%").where("c.state", "!=", "paid")
    // L small: a claim refused while its charge went through is alerted once and never booked; it leaves this list then.
    .where(({ not, exists, selectFrom }) => not(exists(selectFrom("card_alerts").select("card_alerts.alert_key").where("card_alerts.alert_key", "=", sql<string>`'cleaning_paid_after_refusal:' || c.claim_id`))))
    .orderBy("o.created_at").limit(limit).execute();
  for (const u of unbooked) await bookDonePay(db, u.claim_id, now).catch((e: Error) => console.warn(JSON.stringify({ msg: "card job: cleaning fee not booked; tried again next run", error: e.message.slice(0, 200) })));
  const due = await db.selectFrom("cleaning_claims").select(["claim_id"]).where("state", "=", "approved").where("answer_by", "<=", now).orderBy("answer_by").limit(limit).execute();
  let moved = 0;
  for (const d of due) {
    // Her tap whose bank check is still open decides first (it may have paid).
    if ((await endPendingPay(db, card, d.claim_id, now)) === "open") continue;
    await db.transaction().execute(async (trx) => {
      const c = await claimOne(trx, d.claim_id, true);
      if (!c || c.state !== "approved" || c.answer_by === null || c.answer_by.getTime() > now.getTime()) return;
      await trx.updateTable("cleaning_claims").set({ state: "no_answer" }).where("claim_id", "=", c.claim_id).execute();
      await alertOnce(trx, `cleaning_no_answer:${c.claim_id}`, { zoneId: c.zone_id, tripId: c.trip_id, driverId: c.driver_id, title: "A cleaning fee claim got no answer from the customer", detail: `${c.claim_id}: approved ${Number(c.amount_approved_minor) / 100} ${c.currency}, no answer by ${c.answer_by.toISOString()}; never charged by itself` }, now);
      moved++;
    });
  }
  return moved;
}
