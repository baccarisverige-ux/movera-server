import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { dayIn, isoDay } from "./days.js";
import { ApiError } from "../http/errors.js";
import { newId } from "../ids.js";
import { tripCardShown } from "../payments/rideCard.js";
import { scrubText } from "../telemetry/scrub.js";

/**
 * v0.18.226 P1b step 2B (contract.json#sellerDetails.invoice; owner 2026-12-16: a simple receipt for every ride and an
 * invoice on request with the driver's FLEET as the seller, no Movera company block; Fable's VAT rulings): the seller
 * snapshot written at every paid or fee end (never rewritten), the invoice made on the first request with a gap-free
 * number from the seller's own series, its VAT computed once from the country's settings, and a credit note for every
 * refund (also one made before the invoice; the invoice itself never shows a refund, owner 2026-12-21). Data only: the PDF comes after the owner approves the pictures.
 */

const IV = (contract as unknown as { sellerDetails: { invoice: { lineTypes: string[] } } }).sellerDetails.invoice;
export const LINE_TYPES: readonly string[] = IV.lineTypes;
const NOT_LINES = new Set(["discount", "pickup_pay", "driver_bonus"]);

/** The VAT inside an amount that includes it, rounded half away from zero to the minor unit; ex + vat = the amount. */
export function vatSplit(amountMinor: number, ratePct: number): { exMinor: number; vatMinor: number } {
  const bp = BigInt(Math.round(ratePct * 100));
  if (bp === 0n || amountMinor === 0) return { exMinor: amountMinor, vatMinor: 0 };
  const a = BigInt(Math.abs(amountMinor));
  const d = 10000n + bp;
  const vat = Number((2n * a * bp + d) / (2n * d)) * Math.sign(amountMinor);
  return { exMinor: amountMinor - vat, vatMinor: vat };
}

export type VatPeriod = { vatRegistered: boolean | null; vatRegisteredFrom: string | null; vatNumber: string | null };

/**
 * The seller's VAT status on `day` from its periods IN WRITE ORDER: each answered entry replaces every earlier-written
 * entry dated on or after its own from-date (an admin's later back-dated correction wins), then the entry with the
 * latest from-date on or before `day` gives the status. Unanswered entries (no answer / no date) are skipped.
 */
export function vatStatusOn(periods: readonly VatPeriod[], day: string): { vatRegistered: boolean; vatNumber: string | null } | null {
  let timeline: VatPeriod[] = [];
  for (const p of periods) {
    if (p.vatRegistered === null || p.vatRegisteredFrom === null) continue;
    timeline = timeline.filter((q) => q.vatRegisteredFrom! < p.vatRegisteredFrom!);
    timeline.push(p);
  }
  const best = timeline.filter((p) => p.vatRegisteredFrom! <= day).sort((a, b) => a.vatRegisteredFrom!.localeCompare(b.vatRegisteredFrom!)).pop();
  if (!best) return null;
  return { vatRegistered: best.vatRegistered as boolean, vatNumber: best.vatRegistered ? best.vatNumber : null };
}

/** A refund spread over the lines in proportion to their amounts (largest remainder), summing to the refund exactly. */
export function splitRefund(amounts: readonly number[], refund: number): number[] {
  const total = amounts.reduce((s, a) => s + a, 0);
  if (total === 0) return amounts.map((_, i) => (i === 0 ? refund : 0));
  const exact = amounts.map((a) => (a * refund) / total);
  const parts = exact.map((x) => Math.floor(x));
  let rest = refund - parts.reduce((s, p) => s + p, 0);
  const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (rest <= 0) break;
    parts[i]! += 1;
    rest -= 1;
  }
  return parts;
}

type Money = { amountMinor: number; currency: string };
type FareLine = { code: string; amount: Money; paidBy?: string };
type Place = { address?: string } | null;

/**
 * Fable 2B M1: the snapshot must NEVER break the end of a ride. It runs in a savepoint of the ending transaction; any
 * error rolls back the savepoint only, is logged at error level with the trip id, and the ride ends as without it (that
 * trip then has no invoice: no_invoice_for_trip). Every ending path calls this, never writeSellerSnapshot directly.
 */
export async function guardSellerSnapshot(trx: Trx, trip: TripRow, now: Date): Promise<void> {
  await sql`SAVEPOINT seller_snapshot`.execute(trx);
  try {
    await writeSellerSnapshot(trx, trip, now);
    await sql`RELEASE SAVEPOINT seller_snapshot`.execute(trx);
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT seller_snapshot`.execute(trx);
    console.error(JSON.stringify({ level: "error", msg: "seller snapshot failed", tripId: trip.trip_id, error: (error as { code?: string }).code ?? scrubText(String((error as Error)?.message ?? error)) }));
  }
}

/** The seller snapshot of an ended trip (sellerDetails.invoice.snapshot); written once, in the ending transaction. */
export async function writeSellerSnapshot(trx: Executor, trip: TripRow, now: Date): Promise<void> {
  if (trip.ended_at === null) return;
  const cancellation = (trip.cancellation ?? null) as { feeKind?: string; driverShare?: Money } | null;
  const fareLines = ((trip.fare_lines as FareLine[] | null) ?? []).filter((l) => !NOT_LINES.has(l.code));
  const lines = fareLines.map((l) => ({ lineType: l.code === "cancel_fee" ? (cancellation?.feeKind === "no_show" ? "no_show" : "cancel") : l.code, amountMinor: Number(l.amount.amountMinor) }));
  if (lines.length === 0) return; // a free end: no money, no snapshot
  const feeTrip = lines.some((l) => l.lineType === "cancel" || l.lineType === "no_show");
  const share = Number(cancellation?.driverShare?.amountMinor ?? 0);
  type FleetSeller = { fleet_id: string; name: string; org_number: string; address: string; vat_registered: boolean | null; vat_registered_from: Date | null; vat_number: string | null; licence_number: string | null };
  let seller: { type: "fleet" | "movera" | "none"; fleet?: FleetSeller } = { type: "none" };
  if (feeTrip && (trip.driver_id === null || share <= 0)) seller = { type: "movera" };
  else if (trip.driver_id !== null) {
    const fleet = await trx.selectFrom("drivers").innerJoin("fleets", "fleets.fleet_id", "drivers.fleet_id")
      .select(["fleets.fleet_id", "fleets.name", "fleets.org_number", "fleets.address", "fleets.vat_registered", "fleets.vat_registered_from", "fleets.vat_number", "fleets.licence_number"]).where("drivers.driver_id", "=", trip.driver_id).executeTakeFirst();
    if (fleet) seller = { type: "fleet", fleet };
  }
  const zone = await trx.selectFrom("zones").select(["country", "time_zone"]).where("zone_id", "=", trip.zone_id).executeTakeFirst();
  // Fable 2B S3: no silent default country or time zone on a legal document.
  if (!zone?.country || !zone.time_zone) throw new Error(`zone ${trip.zone_id} has no country or time zone`);
  const category = await trx.selectFrom("categories").select("label").where("category_id", "=", trip.category_id).executeTakeFirst();
  const rider = await trx.selectFrom("riders").select("first_name").where("rider_id", "=", trip.rider_id).executeTakeFirst();
  const summary = (trip.driver_summary ?? null) as { vehicle?: { plate?: string; make?: string; model?: string } } | null;
  const started = trip.boarded_at ?? trip.started_at;
  const promotion = ((trip.fare_lines as FareLine[] | null) ?? []).filter((l) => l.code === "discount" && l.paidBy === "movera").reduce((s, l) => s - Number(l.amount.amountMinor), 0);
  // P1 step 8(b) B2 (tripCardShown): the card stored at hold time (also behind Apple Pay / Google Pay), else the old fallback.
  const card = await tripCardShown(trx, trip);
  const v = summary?.vehicle;
  await trx.insertInto("trip_seller_snapshots").values({
    trip_id: trip.trip_id,
    seller_type: seller.type,
    seller_id: seller.fleet?.fleet_id ?? null,
    // Fable 2B M2: the VAT answer, from-date and number as they are at the end (erase-proof fallback for the invoice).
    // Release 1 fix 2: and the company's licence number (P1d, fleets.licence_number) when it has one.
    seller: seller.fleet ? JSON.stringify({ fleetId: seller.fleet.fleet_id, name: seller.fleet.name, orgNumber: seller.fleet.org_number, address: seller.fleet.address, vatRegistered: seller.fleet.vat_registered, vatRegisteredFrom: isoDay(seller.fleet.vat_registered_from), vatNumber: seller.fleet.vat_number, ...(seller.fleet.licence_number ? { licenceNumber: seller.fleet.licence_number } : {}) }) : null,
    vehicle: v?.plate ? JSON.stringify({ plate: v.plate, ...(v.make ? { make: v.make } : {}), ...(v.model ? { model: v.model } : {}) }) : null,
    category_label: category?.label ?? null,
    route: JSON.stringify({ ...((trip.pickup as Place)?.address ? { pickup: (trip.pickup as Place)!.address } : {}), ...((trip.dropoff as Place)?.address ? { dropoff: (trip.dropoff as Place)!.address } : {}), ...(started ? { startedAt: started.toISOString() } : {}), endedAt: trip.ended_at.toISOString() }),
    distance_meters: trip.distance_meters ?? null,
    duration_seconds: started ? Math.max(0, Math.round((trip.ended_at.getTime() - started.getTime()) / 1000)) : null,
    recipient: JSON.stringify({ ...(rider?.first_name ? { name: rider.first_name } : {}), ...(trip.guest_name ? { guestName: trip.guest_name } : {}) }),
    lines: JSON.stringify(lines),
    picked_up: started !== null,
    fee: feeTrip ? JSON.stringify({ feeKind: cancellation?.feeKind ?? "cancel", driverShareMinor: share }) : null,
    payment: JSON.stringify({ method: trip.payment_method, ...(card ? { brand: card.brand, last4: card.last4 } : {}), paidByPromotionMinor: promotion }),
    currency: trip.currency,
    country: zone.country,
    ride_day: dayIn(trip.ended_at, zone.time_zone),
    created_at: now,
  }).onConflict((c) => c.column("trip_id").doNothing()).execute();
}

/* ---------------------------------------------------------------- settings (sellerDetails.invoice.settings) */

export const INVOICE_COUNTRIES = ["SE", "FR"] as const;
type Rule = { rule: "country_rate" | "other_rate" | "no_vat" | "not_on_invoice"; pct?: number };
type Texts = { sv: string; fr: string; en: string };
export type InvoiceSettings = {
  country: string; version: number; vatRatePct: number | null; lineRules: Record<string, Rule>; exemptText: Texts | null; onBehalfOn: boolean; onBehalfText: Texts | null;
  invoiceRetentionYears: number | null; platformRetentionYears: number | null; updatedAt?: string;
};

export function knownInvoiceCountry(country: string): string {
  if (!(INVOICE_COUNTRIES as readonly string[]).includes(country)) throw new ApiError("not_found", "No invoices in this country.", { reason: "country_unknown" });
  return country;
}

export async function readInvoiceSettings(ex: Executor, country: string): Promise<InvoiceSettings> {
  const row = await ex.selectFrom("invoice_settings").selectAll().where("country", "=", knownInvoiceCountry(country)).executeTakeFirst();
  if (!row) return { country, version: 0, vatRatePct: null, lineRules: {}, exemptText: null, onBehalfOn: false, onBehalfText: null, invoiceRetentionYears: null, platformRetentionYears: null };
  return {
    country, version: row.version, vatRatePct: row.vat_rate_pct === null ? null : Number(row.vat_rate_pct), lineRules: (row.line_rules ?? {}) as Record<string, Rule>,
    exemptText: (row.exempt_text ?? null) as Texts | null, onBehalfOn: row.on_behalf_on, onBehalfText: (row.on_behalf_text ?? null) as Texts | null,
    invoiceRetentionYears: row.invoice_retention_years, platformRetentionYears: row.platform_retention_years, ...(row.updated_at ? { updatedAt: row.updated_at.toISOString() } : {}),
  };
}

const SETTING_KEYS = ["vatRatePct", "lineRules", "exemptText", "onBehalfOn", "onBehalfText", "invoiceRetentionYears", "platformRetentionYears"] as const;

/** PUT /admin/invoice-settings/{country} (settings.publish): the whole document, a reason, audited with the changed names. */
export async function saveInvoiceSettings(trx: Trx, adminId: string, country: string, body: Omit<InvoiceSettings, "country" | "version" | "updatedAt"> & { expectedVersion: number; reason: string }, now: Date): Promise<InvoiceSettings> {
  knownInvoiceCountry(country);
  const reason = body.reason.trim();
  if (reason.length < 3) throw new ApiError("invalid_request", "Say why.", { reason: "reason_required" });
  for (const [type, rule] of Object.entries(body.lineRules)) {
    if (rule.rule === "other_rate" && !(typeof rule.pct === "number")) throw new ApiError("invalid_request", `Give the rate of ${type}.`, { reason: "invalid_request" });
  }
  // Owner 2026-12-16 "Do like Bolt": the on-behalf line is off by default; switching it on needs its text.
  if (body.onBehalfOn && body.onBehalfText === null) throw new ApiError("invalid_request", "Give the text of the line.", { reason: "invalid_request" });
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice_settings:${country}`}))`.execute(trx);
  const now0 = await readInvoiceSettings(trx, country);
  if (now0.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The settings changed since you last saw them.", { projection: now0 });
  const changed = SETTING_KEYS.filter((k) => JSON.stringify(now0[k]) !== JSON.stringify(body[k]));
  const values = {
    vat_rate_pct: body.vatRatePct, line_rules: JSON.stringify(body.lineRules), exempt_text: body.exemptText === null ? null : JSON.stringify(body.exemptText),
    on_behalf_on: body.onBehalfOn, on_behalf_text: body.onBehalfText === null ? null : JSON.stringify(body.onBehalfText), invoice_retention_years: body.invoiceRetentionYears,
    platform_retention_years: body.platformRetentionYears, version: now0.version + 1, updated_at: now, updated_by: adminId,
  };
  await trx.insertInto("invoice_settings").values({ country, ...values }).onConflict((c) => c.column("country").doUpdateSet(values)).execute();
  await audit(trx, { adminId, action: "invoice.settings", targetType: "config", targetId: `invoice-${country}`, zoneId: null, detail: { country, reason, changed }, at: now });
  return readInvoiceSettings(trx, country);
}

/* ---------------------------------------------------------------- the invoice (sellerDetails.invoice) */

type Snapshot = {
  trip_id: string; seller_type: string; seller_id: string | null;
  seller: { fleetId: string; name: string; orgNumber: string; address: string; vatRegistered?: boolean | null; vatRegisteredFrom?: string | null; vatNumber?: string | null; licenceNumber?: string } | null;
  vehicle: Record<string, string> | null; category_label: string | null; route: Record<string, string>; distance_meters: number | null; duration_seconds: number | null;
  recipient: Record<string, string>; lines: Array<{ lineType: string; amountMinor: number }>; payment: { method: string; brand?: string; last4?: string; paidByPromotionMinor: number };
  currency: string; country: string; ride_day: Date; picked_up: boolean;
};
type InvoiceLine = { lineType: string; amountMinor: number; ratePct: number; exMinor: number; vatMinor: number };
export type InvoiceActor = { actor: "rider" | "admin"; id: string };

/**
 * Owner 2026-12-16 (sellerDetails.invoice.seller): an invoice only when the seller is a fleet, the pickup happened
 * (boarded, else started) and the ride's own price is above 0 (a ride paid 100 % by a Movera promotion keeps it).
 */
export function invoiceable(snap: { seller_type: string; seller_id: string | null; picked_up: boolean; lines: unknown }): boolean {
  const price = ((snap.lines as Array<{ amountMinor: number }>) ?? []).reduce((s, l) => s + Number(l.amountMinor), 0);
  return snap.seller_type === "fleet" && snap.seller_id !== null && snap.picked_up && price > 0;
}

/** Receipt.pickedUp / Receipt.invoiceAvailable for the rider (finish.receipt.fields226). */
export async function invoiceFacts(ex: Executor, trip: TripRow): Promise<{ pickedUp: boolean; invoiceAvailable: boolean }> {
  const snap = await ex.selectFrom("trip_seller_snapshots").select(["seller_type", "seller_id", "picked_up", "lines"]).where("trip_id", "=", trip.trip_id).executeTakeFirst();
  return { pickedUp: (trip.boarded_at ?? trip.started_at) !== null, invoiceAvailable: snap ? invoiceable(snap) : false };
}

const noInvoice = () => new ApiError("invalid_transition", "This trip has no invoice.", { reason: "no_invoice_for_trip" });

/** The seller's VAT status periods: every history `after`, then the fleet as it is now. */
async function vatPeriods(ex: Executor, fleetId: string): Promise<VatPeriod[]> {
  const history = await ex.selectFrom("seller_details_history").select(["after"]).where("subject_type", "=", "fleet").where("subject_id", "=", fleetId).orderBy("at").orderBy("change_id").execute();
  const fleet = await ex.selectFrom("fleets").select(["vat_registered", "vat_registered_from", "vat_number"]).where("fleet_id", "=", fleetId).executeTakeFirst();
  const periods = history.map((h) => h.after as VatPeriod).filter((p) => p && "vatRegistered" in p);
  if (fleet) periods.push({ vatRegistered: fleet.vat_registered, vatRegisteredFrom: isoDay(fleet.vat_registered_from), vatNumber: fleet.vat_number });
  return periods;
}

/**
 * The seller's next invoice / credit-note number <prefix>-NNNNNN (sellerDetails.invoice.number), taken under the row
 * lock of its series. The prefix is fixed at the seller's first number: its fleet code (fleets.code, UNIQUE, set at
 * approval, MV-XXXXX), else F + a number from the sequence seller_invoice_prefix_seq (Fable 2B M3: ids start with the
 * time, so a prefix cut from the id could clash). The two forms never meet (MV- vs F).
 */
export async function invoiceNumberFor(trx: Trx, sellerId: string): Promise<string> {
  const bump = () => trx.updateTable("seller_invoice_sequences").set({ last_number: sql`last_number + 1` }).where("seller_id", "=", sellerId).returning(["prefix", "last_number"]).executeTakeFirst();
  let row = await bump();
  if (!row) {
    const fleet = await trx.selectFrom("fleets").select(["code"]).where("fleet_id", "=", sellerId).executeTakeFirst();
    const serial = (await sql<{ n: string }>`SELECT nextval('seller_invoice_prefix_seq')::text AS n`.execute(trx)).rows[0]!.n;
    const prefix = fleet?.code ?? `F${Number(serial).toString(36).toUpperCase().padStart(4, "0")}`;
    await trx.insertInto("seller_invoice_sequences").values({ seller_id: sellerId, prefix, last_number: 0 }).onConflict((c) => c.column("seller_id").doNothing()).execute();
    row = await bump();
  }
  return `${row!.prefix}-${String(row!.last_number).padStart(6, "0")}`;
}

function totalsOf(lines: readonly InvoiceLine[]) {
  const byRate = new Map<number, { ratePct: number; exMinor: number; vatMinor: number }>();
  for (const l of lines) {
    const r = byRate.get(l.ratePct) ?? { ratePct: l.ratePct, exMinor: 0, vatMinor: 0 };
    r.exMinor += l.exMinor;
    r.vatMinor += l.vatMinor;
    byRate.set(l.ratePct, r);
  }
  const sum = (k: "exMinor" | "vatMinor" | "amountMinor") => lines.reduce((s, l) => s + l[k], 0);
  return { exMinor: sum("exMinor"), vatMinor: sum("vatMinor"), amountMinor: sum("amountMinor"), byRate: [...byRate.values()].sort((a, b) => b.ratePct - a.ratePct) };
}

/**
 * Every check of making an invoice and its lines, without a number or a write (Fable admin plan C): the create path
 * and the admin's read-only status use this one function, so they always give the same decision and reason.
 */
async function prepareInvoice(trx: Executor, snap: Snapshot, trip: TripRow) {
  if (!invoiceable(snap)) throw noInvoice();
  const settings = await readInvoiceSettings(trx, snap.country);
  const tip = (trip.tip ?? null) as { amount?: Money } | null;
  const raw = [...snap.lines, ...(tip?.amount && Number(tip.amount.amountMinor) > 0 ? [{ lineType: "tip", amountMinor: Number(tip.amount.amountMinor) }] : [])];
  const missing = [...new Set(raw.filter((l) => !settings.lineRules[l.lineType]).map((l) => l.lineType))];
  if (missing.length === 0 && settings.vatRatePct === null && raw.some((l) => settings.lineRules[l.lineType]!.rule === "country_rate")) missing.push("vatRatePct");
  if (missing.length > 0) throw new ApiError("invalid_transition", "The invoice settings are not complete.", { reason: "invoice_vat_rules_missing", details: missing });
  const day = isoDay(snap.ride_day)!;
  // Fable 2B S4: an empty seller address is never printed.
  if (!snap.seller?.address?.trim()) throw new ApiError("invalid_transition", "The seller's details are not complete.", { reason: "invoice_seller_details_missing", details: ["address"] });
  // Fable 2B M2: the history periods (an admin's later back-dated correction counts); when they give nothing, or
  // "registered" without a number (erased), the seller's answer as it was at the ride's end.
  let status = vatStatusOn(await vatPeriods(trx, snap.seller_id!), day);
  const atEnd = snap.seller;
  if ((status === null || (status.vatRegistered && !status.vatNumber)) && atEnd && typeof atEnd.vatRegistered === "boolean") {
    status = { vatRegistered: atEnd.vatRegistered, vatNumber: atEnd.vatRegistered ? atEnd.vatNumber ?? null : null };
  }
  if (status === null) throw new ApiError("invalid_transition", "The seller's VAT status on the ride's day is not known.", { reason: "invoice_seller_vat_unknown" });
  if (!status.vatRegistered && settings.exemptText === null) throw new ApiError("invalid_transition", "The invoice settings are not complete.", { reason: "invoice_vat_rules_missing", details: ["exemptText"] });
  const lines: InvoiceLine[] = [];
  for (const l of raw) {
    const rule = settings.lineRules[l.lineType]!;
    if (rule.rule === "not_on_invoice") continue;
    const ratePct = !status.vatRegistered || rule.rule === "no_vat" ? 0 : rule.rule === "other_rate" ? rule.pct! : settings.vatRatePct!;
    lines.push({ lineType: l.lineType, amountMinor: l.amountMinor, ratePct, ...vatSplit(l.amountMinor, ratePct) });
  }
  // Fable 2C n1: nothing left after the settings' rules (every line "not on invoice", or a price of 0): no invoice, and
  // no number is used (the number comes after this check).
  if (lines.length === 0 || lines.reduce((sum, l) => sum + l.amountMinor, 0) <= 0) throw noInvoice();
  return { settings, status, lines, day };
}

async function createInvoice(trx: Trx, snap: Snapshot, trip: TripRow, by: InvoiceActor, now: Date) {
  const { settings, status, lines, day } = await prepareInvoice(trx, snap, trip);
  const totals = totalsOf(lines);
  const number = await invoiceNumberFor(trx, snap.seller_id!);
  const invoiceId = newId("riv", now.getTime());
  const data = {
    invoiceId, number, issuedAt: now.toISOString(), tripId: snap.trip_id, rideDay: day,
    seller: { fleetId: snap.seller!.fleetId, name: snap.seller!.name, orgNumber: snap.seller!.orgNumber, address: snap.seller!.address, vatRegistered: status.vatRegistered, ...(status.vatNumber ? { vatNumber: status.vatNumber } : {}), ...(snap.seller!.licenceNumber ? { licenceNumber: snap.seller!.licenceNumber } : {}) },
    ...(snap.vehicle ? { vehicle: snap.vehicle } : {}), ...(snap.category_label ? { categoryLabel: snap.category_label } : {}),
    route: snap.route, ...(snap.distance_meters !== null ? { distanceMeters: snap.distance_meters } : {}), ...(snap.duration_seconds !== null ? { durationSeconds: snap.duration_seconds } : {}),
    recipient: snap.recipient, currency: snap.currency, country: snap.country, lines, totals,
    payment: { ...snap.payment, chargedMinor: totals.amountMinor - snap.payment.paidByPromotionMinor },
    ...(!status.vatRegistered && settings.exemptText ? { exemptText: settings.exemptText } : {}),
    ...(settings.onBehalfOn && settings.onBehalfText ? { onBehalfText: settings.onBehalfText } : {}),
  };
  await trx.insertInto("ride_invoices").values({ invoice_id: invoiceId, trip_id: snap.trip_id, seller_id: snap.seller_id!, number, issued_at: now, data: JSON.stringify(data), created_by: `${by.actor}:${by.id}` }).execute();
  await audit(trx, { adminId: by.actor === "admin" ? by.id : null, action: "invoice.create", targetType: "trip", targetId: snap.trip_id, zoneId: trip.zone_id, detail: { by: by.actor, number }, at: now });
  return { id: invoiceId, data };
}

export type RefundForNote = { refund_id: string; amount_minor: string | number; created_at: Date; reason_code: string | null; from_driver: boolean; driver_share_minor: string | number };

/**
 * THE ONE PLACE that decides whether a refund gets a credit note in the taxi company's name. Today: every refund (owner
 * 2026-12-21). The accountant may answer that a refund Movera carries itself, with the driver keeping his full pay, is
 * not a credit to the company's invoice; who carries the money is on the refund (reason_code, from_driver,
 * driver_share_minor), so that answer is a change of this function only. Everything else reads the notes that exist.
 */
export function refundGetsCreditNote(_refund: RefundForNote): boolean {
  return true;
}

/**
 * Credit notes for the refunds of the ride that have none yet (sellerDetails.invoice.creditNotes): every refund that
 * gets one (refundGetsCreditNote), also one made before the invoice (owner 2026-12-21), the oldest first. The caller holds the ride's lock (lockRideForInvoice).
 */
export async function creditNotes(trx: Trx, invoice: { invoice_id: string; trip_id: string; seller_id: string; issued_at: Date; data: { number: string; issuedAt: string; lines: InvoiceLine[] } }, now: Date) {
  const done = await trx.selectFrom("ride_credit_notes").select("refund_id").where("invoice_id", "=", invoice.invoice_id).execute();
  const have = new Set(done.map((d) => d.refund_id));
  const refunds = await trx.selectFrom("refunds").select(["refund_id", "amount_minor", "created_at", "reason_code", "from_driver", "driver_share_minor"]).where("trip_id", "=", invoice.trip_id).where("status", "=", "done")
    .orderBy("created_at").orderBy("refund_id").execute();
  const invoiceTotal = invoice.data.lines.reduce((s, l) => s + l.amountMinor, 0);
  const credited = await trx.selectFrom("ride_credit_notes").select("data").where("invoice_id", "=", invoice.invoice_id).execute();
  let left = invoiceTotal - credited.reduce((s, c) => s + Number((c.data as { totals: { amountMinor: number } }).totals.amountMinor), 0);
  for (const r of refunds) {
    if (have.has(r.refund_id) || !refundGetsCreditNote(r)) continue;
    // Fable 2B S1: the credit notes never add up to more than the invoice (a refund may cover the tip or lines that
    // are not on the invoice); what is above the invoice is not a credit to it.
    const amount = Math.min(Number(r.amount_minor), left);
    if (amount <= 0) continue;
    left -= amount;
    const base = invoice.data.lines;
    const parts = splitRefund(base.map((l) => l.amountMinor), amount);
    const lines = base.map((l, i) => ({ lineType: l.lineType, amountMinor: parts[i]!, ratePct: l.ratePct, ...vatSplit(parts[i]!, l.ratePct) })).filter((l) => l.amountMinor !== 0);
    const t = totalsOf(lines);
    const number = await invoiceNumberFor(trx, invoice.seller_id);
    const id = newId("rcn", now.getTime());
    const data = { creditNoteId: id, number, issuedAt: now.toISOString(), invoiceNumber: invoice.data.number, invoiceIssuedAt: invoice.data.issuedAt, refundId: r.refund_id, lines, totals: { exMinor: t.exMinor, vatMinor: t.vatMinor, amountMinor: t.amountMinor } };
    await trx.insertInto("ride_credit_notes").values({ credit_note_id: id, invoice_id: invoice.invoice_id, refund_id: r.refund_id, number, issued_at: now, data: JSON.stringify(data) }).execute();
  }
  const all = await trx.selectFrom("ride_credit_notes as c").leftJoin("refunds as r", "r.refund_id", "c.refund_id").select(["c.data", "r.created_at as refunded_at"]).where("c.invoice_id", "=", invoice.invoice_id).orderBy("c.issued_at").orderBy("c.number").execute();
  return all.map((c) => ({ ...(c.data as Record<string, unknown>), ...(c.refunded_at ? { refundedAt: c.refunded_at.toISOString() } : {}) }));
}

/** Receipt.creditNotes (finish.receipt.fields232), rider view: the credit notes that exist, oldest refund first. Read only: makes none. */
export async function receiptCreditNotes(ex: Executor, trip: TripRow): Promise<{ creditNotes?: Array<Record<string, unknown>> }> {
  const rows = await ex.selectFrom("ride_credit_notes as c").innerJoin("ride_invoices as i", "i.invoice_id", "c.invoice_id").innerJoin("refunds as r", "r.refund_id", "c.refund_id")
    .select(["c.credit_note_id", "c.number", "c.refund_id", "c.issued_at", "c.data", "r.created_at"]).where("i.trip_id", "=", trip.trip_id).orderBy("r.created_at").orderBy("c.number").execute();
  if (rows.length === 0) return {};
  return { creditNotes: rows.map((c) => ({ creditNoteId: c.credit_note_id, number: c.number, refundId: c.refund_id, amount: { amountMinor: (c.data as { totals: { amountMinor: number } }).totals.amountMinor, currency: trip.currency }, refundedAt: c.created_at.toISOString(), issuedAt: c.issued_at.toISOString() })) };
}

/**
 * The one lock of a ride's invoice and credit notes: its trip row, always taken FIRST. A refund holds it already (lockTrip,
 * FOR NO KEY UPDATE); FOR SHARE waits for that and makes the refund wait for this read. So a refund and a read never make
 * the note of one refund twice (refund_id is unique: one of them would fail) and never miss one. No deadlock: nobody asks
 * for the trip row while holding the snapshot row or the seller's number row. Two reads share it and queue on the snapshot.
 */
async function lockRideForInvoice(trx: Trx, tripId: string): Promise<TripRow | undefined> {
  return trx.selectFrom("trips").selectAll().where("trip_id", "=", tripId).forShare().executeTakeFirst();
}

/** The RideInvoiceView of a trip: made on the first read (one invoice, one number under parallel reads), then fixed. */
export async function rideInvoiceView(trx: Trx, tripRead: TripRow, by: InvoiceActor, now: Date) {
  // Read again under the lock: a refund or a tip may have been saved while this waited.
  const trip = await lockRideForInvoice(trx, tripRead.trip_id);
  if (!trip) throw noInvoice();
  const snap = (await trx.selectFrom("trip_seller_snapshots").selectAll().where("trip_id", "=", trip.trip_id).forUpdate().executeTakeFirst()) as Snapshot | undefined;
  if (!snap || !invoiceable(snap)) throw noInvoice();
  let row = await trx.selectFrom("ride_invoices").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirst();
  if (!row) {
    await createInvoice(trx, snap, trip, by, now);
    row = await trx.selectFrom("ride_invoices").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirstOrThrow();
  }
  // An invoice made before the rule of 2026-12-21 may hold the refunds before it: never sent (its stored row stays as it is).
  const { refundedBeforeMinor: _old, ...data } = row.data as { number: string; issuedAt: string; lines: InvoiceLine[]; refundedBeforeMinor?: number };
  void _old;
  return { invoice: data, creditNotes: await creditNotes(trx, { invoice_id: row.invoice_id, trip_id: row.trip_id, seller_id: row.seller_id, issued_at: row.issued_at, data }, now) };
}

/**
 * GET /admin/trips/{tripId}/invoice/status (Fable admin plan C): read-only, creates nothing, uses no number, not
 * audited. Not made yet: the create path's own decision (prepareInvoice) and, when refused, its reason and details.
 */
export async function invoiceStatus(ex: Executor, trip: TripRow): Promise<Record<string, unknown>> {
  const row = await ex.selectFrom("ride_invoices").select(["invoice_id", "number", "issued_at"]).where("trip_id", "=", trip.trip_id).executeTakeFirst();
  if (row) {
    const notes = await ex.selectFrom("ride_credit_notes").select((eb) => eb.fn.countAll<string>().as("n")).where("invoice_id", "=", row.invoice_id).executeTakeFirstOrThrow();
    return { exists: true, number: row.number, issuedAt: row.issued_at.toISOString(), creditNotes: Number(notes.n), invoiceable: true };
  }
  const snap = (await ex.selectFrom("trip_seller_snapshots").selectAll().where("trip_id", "=", trip.trip_id).executeTakeFirst()) as Snapshot | undefined;
  try {
    if (!snap) throw noInvoice();
    await prepareInvoice(ex, snap, trip);
    return { exists: false, creditNotes: 0, invoiceable: true };
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== "invalid_transition") throw err;
    const extra = err.options;
    return { exists: false, creditNotes: 0, invoiceable: false, reason: extra?.reason ?? "no_invoice_for_trip", ...(extra?.details ? { details: extra.details } : {}) };
  }
}

/**
 * Fable 2B S2: credit notes of one trip from anywhere (e.g. one line after a refund is done, in the refund's
 * transaction): makes the missing credit notes of its invoice; nothing when the trip has no invoice yet.
 */
export async function syncCreditNotes(trx: Trx, tripId: string, now: Date): Promise<void> {
  // The refund holds the ride's lock (lockTrip); another caller gets the same lock here (lockRideForInvoice).
  await trx.selectFrom("trips").select("trip_id").where("trip_id", "=", tripId).forNoKeyUpdate().executeTakeFirst();
  const row = await trx.selectFrom("ride_invoices").selectAll().where("trip_id", "=", tripId).forUpdate().executeTakeFirst();
  if (!row) return;
  await creditNotes(trx, { invoice_id: row.invoice_id, trip_id: row.trip_id, seller_id: row.seller_id, issued_at: row.issued_at, data: row.data as { number: string; issuedAt: string; lines: InvoiceLine[] } }, now);
}
