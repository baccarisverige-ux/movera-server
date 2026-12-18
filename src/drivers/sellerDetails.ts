import { audit } from "../admin/audit.js";
import { maskFleetView } from "../admin/masking.js";
import type { Principal } from "../auth/guard.js";
import { schemaProblem } from "../contract/schemas.js";
import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { newId } from "../ids.js";
import { dayIn, isoDay } from "../finance/days.js";
import { loadFleet, type FleetRow } from "./fleets.js";
import { fleetView } from "./onboarding.js";

/**
 * v0.18.226 P1b (contract.json#sellerDetails; fix-plan step 10, owner 2026-12-16: the seller of a ride is the driver's
 * fleet (company); seller details are required for a new fleet approval; the VAT number stays optional). The per-country
 * normalising and checks, the owner's and admin's company-details writes with their history and audit, and the history
 * read. An org or VAT number is a legal identifier (for a Swedish sole trader the org number is his personnummer): it is
 * never put in an error message, a log line or an audit detail in full (sellerDetails.privacy).
 */

const TEXT = {
  vat: "This VAT number is not valid.",
  mismatch: "This VAT number does not belong to the registration number.",
  vatRequired: "Enter the VAT number.",
  fromDate: "The date cannot be after today.",
  vatAnswer: "Answer the VAT question first.",
  vatWithout: "Remove the VAT number or answer Yes to the VAT question.",
  addressRequired: "Enter the company address.",
  reason: "Say why.",
} as const;

function luhn(digits: string): boolean {
  let total = 0;
  for (let i = 0; i < digits.length; i++) {
    const x = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
    total += x > 9 ? x - 9 : x;
  }
  return total % 10 === 0;
}

/** contract.json#sellerDetails.validation: the canonical org number of `country`, or null when not valid. */
export function normaliseOrgNumber(raw: string, country: string): string | null {
  const typed = raw.trim();
  if (country !== "SE" && country !== "FR") return typed.length > 0 && typed.length <= 32 ? typed : null;
  let d = typed.replace(/[\s.-]/g, "");
  if (country === "SE") {
    if (/^(16|19|20)\d{10}$/.test(d)) d = d.slice(2);
    return /^\d{10}$/.test(d) && luhn(d) ? `${d.slice(0, 6)}-${d.slice(6)}` : null;
  }
  if (!/^(\d{9}|\d{14})$/.test(d)) return null;
  // La Poste's establishments share one SIREN; their SIRET is checked by its digit sum instead of Luhn.
  if (d.length === 14 && d.startsWith("356000000")) return [...d].reduce((s, c) => s + Number(c), 0) % 5 === 0 ? d : null;
  return luhn(d.slice(0, 9)) && luhn(d) ? d : null;
}

export type VatResult = { ok: true; value: string | null } | { ok: false; reason: "invalid_vat_number" | "vat_org_mismatch" };

/** contract.json#sellerDetails: the canonical VAT number (null = none), linked to the org number when one is given. */
export function normaliseVatNumber(raw: string | null | undefined, country: string, orgNumber: string | null): VatResult {
  const v = (raw ?? "").replace(/[\s.-]/g, "").toUpperCase();
  if (v === "") return { ok: true, value: null };
  const bad = { ok: false, reason: "invalid_vat_number" } as const;
  // The org number as stored (not re-checked): its digits only. SE: the last 10 (a 16/19/20 prefix dropped).
  const orgDigits = orgNumber === null ? null : orgNumber.replace(/\D/g, "");
  if (country === "SE") {
    if (!/^SE\d{12}$/.test(v) || !v.endsWith("01") || normaliseOrgNumber(v.slice(2, 12), "SE") === null) return bad;
    if (orgDigits !== null && v.slice(2, 12) !== orgDigits.slice(-10)) return { ok: false, reason: "vat_org_mismatch" };
    return { ok: true, value: v };
  }
  if (country === "FR") {
    const m = /^FR([0-9A-HJ-NP-Z]{2})(\d{9})$/.exec(v);
    if (!m || !luhn(m[2]!)) return bad;
    if (/^\d\d$/.test(m[1]!) && Number(m[1]) !== (12 + 3 * Number(BigInt(m[2]!) % 97n)) % 97) return bad;
    if (orgDigits !== null && m[2] !== orgDigits.slice(0, 9)) return { ok: false, reason: "vat_org_mismatch" };
    return { ok: true, value: v };
  }
  return /^[A-Z0-9]{2,32}$/.test(v) ? { ok: true, value: v } : bad;
}

/** The VAT number of a write, or the 400 of its reason (no number in the message). */
export function checkedVat(raw: string | null | undefined, country: string, orgNumber: string | null): string | null {
  const r = normaliseVatNumber(raw, country, orgNumber);
  if (!r.ok) throw badRequest(r.reason === "vat_org_mismatch" ? TEXT.mismatch : TEXT.vat, r.reason);
  return r.value;
}

type Snapshot = { address: string; vatRegistered: boolean | null; vatRegisteredFrom: string | null; vatNumber: string | null };

export { dayIn, isoDay } from "../finance/days.js";

const snapshotOf = (f: FleetRow): Snapshot => ({ address: f.address, vatRegistered: f.vat_registered ?? null, vatRegisteredFrom: isoDay(f.vat_registered_from), vatNumber: f.vat_number ?? null });
const end4 = (v: string) => v.slice(-4);

type Body = { expectedVersion: number; address?: string; vatRegistered?: boolean; vatNumber?: string | null; vatRegisteredFrom?: string; reason?: string };

/**
 * The next company details of a fleet from the admin's write (sellerDetails.adminWrite / vatAnswer), or the 400 / 409
 * of the first rule it breaks.
 */
export function nextSellerDetails(fleet: FleetRow, body: Body, today: string): Snapshot {
  const now = snapshotOf(fleet);
  const next: Snapshot = { ...now };
  if (body.address !== undefined) {
    const address = body.address.trim().replace(/\s+/g, " ");
    if (!address) throw badRequest(TEXT.addressRequired, "fleet_address_required");
    next.address = address;
  }
  if (body.vatNumber !== undefined) next.vatNumber = checkedVat(body.vatNumber, fleet.country, fleet.org_number);
  // "Not VAT registered" with a VAT number is a contradiction: refused, never guessed (Fable step-1 ruling).
  if (body.vatRegistered === false && body.vatNumber !== undefined && next.vatNumber !== null) throw badRequest(TEXT.vatWithout, "vat_number_without_registration");
  if (body.vatRegistered === false) next.vatNumber = null;
  if (body.vatRegistered !== undefined) next.vatRegistered = body.vatRegistered;
  else if (body.vatNumber !== undefined) next.vatRegistered = next.vatNumber !== null ? true : now.vatRegistered === true ? null : now.vatRegistered;
  if (next.vatRegistered === true && next.vatNumber === null) throw badRequest(TEXT.vatRequired, "vat_number_required");
  // sellerDetails.vatFrom: the day of each change of the answer; gone with the answer; an admin may set another day.
  if (next.vatRegistered !== now.vatRegistered) next.vatRegisteredFrom = next.vatRegistered === null ? null : today;
  if (body.vatRegisteredFrom !== undefined) {
    if (body.vatRegisteredFrom > today) throw badRequest(TEXT.fromDate, "invalid_vat_from_date");
    if (next.vatRegistered === null) throw badRequest(TEXT.vatAnswer, "invalid_vat_from_date");
    next.vatRegisteredFrom = body.vatRegisteredFrom;
  }
  return next;
}

/**
 * PUT /admin/fleets/{fleetId}/seller-details (reason, audit): the ONLY write of a company's address and VAT details (step 2G,
 * owner 2026-12-17: the admin records them from the company's documents). Runs in the caller's transaction.
 */
export async function saveFleetSellerDetails(trx: Trx, fleetId: string, raw: unknown, admin: Principal, now: Date) {
  const problem = schemaProblem("AdminFleetSellerCommand", raw);
  if (problem !== null) throw badRequest(`The company details are not valid: ${problem}.`, "invalid_body");
  const body = raw as Body;
  const reason = (body.reason ?? "").trim();
  if (reason.length < 3) throw badRequest(TEXT.reason, "reason_required");
  const fleet = await loadFleet(trx, fleetId, true);
  const view = async (f: FleetRow) => maskFleetView(await fleetView(trx, f, "admin"), admin);
  if (fleet.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The fleet changed since you last saw it.", { projection: await view(fleet) });
  const before = snapshotOf(fleet);
  const zone = await trx.selectFrom("zones").select("time_zone").where("zone_id", "=", fleet.zone_id).executeTakeFirst();
  const after = nextSellerDetails(fleet, body, dayIn(now, zone?.time_zone ?? "UTC"));
  const fields = (["address", "vatRegistered", "vatRegisteredFrom", "vatNumber"] as const).filter((k) => before[k] !== after[k]);
  if (fields.length === 0) return view(fleet);
  await trx.updateTable("fleets").set({ address: after.address, vat_registered: after.vatRegistered, vat_registered_from: after.vatRegisteredFrom, vat_number: after.vatNumber, version: fleet.version + 1, updated_at: now }).where("fleet_id", "=", fleetId).execute();
  await trx.insertInto("seller_details_history").values({
    change_id: newId("sdh"), subject_type: "fleet", subject_id: fleetId, changed_by: "admin",
    admin_id: admin.subjectId, reason, before: JSON.stringify(before), after: JSON.stringify(after), at: now,
  }).execute();
  await audit(trx, {
    adminId: admin.subjectId, action: "fleet.seller_details", targetType: "fleet", targetId: fleetId, zoneId: fleet.zone_id, at: now,
    detail: { reason, fields, ...(fields.includes("vatNumber") && after.vatNumber ? { vatNumberEnd: end4(after.vatNumber) } : {}), ...(body.vatRegisteredFrom !== undefined ? { vatRegisteredFrom: after.vatRegisteredFrom } : {}) },
  });
  return view(await loadFleet(trx, fleetId));
}

/** GET /admin/fleets/{fleetId}/seller-details/history (sellerDetails.history, drivers.viewSensitive): newest first, at most 200. */
export async function sellerHistory(ex: Executor, fleetId: string) {
  const rows = await ex.selectFrom("seller_details_history").selectAll().where("subject_type", "=", "fleet").where("subject_id", "=", fleetId).orderBy("at", "desc").orderBy("change_id", "desc").limit(200).execute();
  return {
    items: rows.map((r) => ({ at: r.at.toISOString(), by: r.changed_by, ...(r.admin_id ? { adminId: r.admin_id } : {}), ...(r.reason ? { reason: r.reason } : {}), before: r.before, after: r.after, ...(r.erased ? { erased: true } : {}) })),
  };
}

/** A fleet whose address is empty (sellerDetails.approval / reminder / adminList). */
export const addressMissing = (fleet: Pick<FleetRow, "address">): boolean => (fleet.address ?? "").trim() === "";

/** Step 2F (sellerDetails.vatReminder): the VAT question is not answered (vat_registered unset; never read as false). */
export const vatUnknown = (fleet: Pick<FleetRow, "vat_registered">): boolean => fleet.vat_registered === null || fleet.vat_registered === undefined;

/**
 * Account erasure of a fleet OWNER (sellerDetails.erase): a fleet with no other member (no other driver, not erased, in
 * it) loses its VAT number, answer and from-date, and the address / VAT number in its history rows are blanked (rows
 * kept, erased true). A fleet with other members is a company that lives on: untouched. The fleet row's name, org
 * number and address are today's behaviour and stay (reported to the orchestrator, not changed here).
 */
export async function eraseOwnedFleetSellerData(trx: Executor, ownerId: string): Promise<void> {
  // Every fleet he owns (nothing in the schema stops an old rejected company and a newer one from both being his).
  for (const fleet of await trx.selectFrom("fleets").select("fleet_id").where("owner_driver_id", "=", ownerId).execute()) {
    const other = await trx.selectFrom("drivers").select("driver_id").where("fleet_id", "=", fleet.fleet_id).where("driver_id", "!=", ownerId).where("erased_at", "is", null).limit(1).executeTakeFirst();
    if (other) continue;
    await trx.updateTable("fleets").set({ vat_number: null, vat_registered: null, vat_registered_from: null }).where("fleet_id", "=", fleet.fleet_id).execute();
    await sql`UPDATE seller_details_history SET before = jsonb_set(jsonb_set(before, '{address}', '""'), '{vatNumber}', 'null'),
      after = jsonb_set(jsonb_set(after, '{address}', '""'), '{vatNumber}', 'null'), erased = true
      WHERE subject_type = 'fleet' AND subject_id = ${fleet.fleet_id}`.execute(trx);
  }
}

/** What a document review may record (sellerDetails.adminWrite; Fable 2G for P1d's document review). */
export type DocumentSellerValues = { vatRegistered?: boolean; vatNumber?: string | null; address?: string };
type FromDocumentCheck = { ok: true; changed: string[] } | { ok: false; reason: string; status: number; code: string };

const definedValues = (values: DocumentSellerValues) => ({
  ...(values.address !== undefined ? { address: values.address } : {}),
  ...(values.vatRegistered !== undefined ? { vatRegistered: values.vatRegistered } : {}),
  ...(values.vatNumber !== undefined ? { vatNumber: values.vatNumber } : {}),
});

/**
 * Pure: would recording these values from a document pass the seller-details rules, and which fields would change?
 * The refusals are the write's own (all 400 invalid_request: invalid_vat_number, vat_org_mismatch, vat_number_required,
 * vat_number_without_registration, fleet_address_required). `today` = YYYY-MM-DD in the fleet's zone (the from-date).
 */
export function validateSellerDetailsFromDocument(fleet: FleetRow, values: DocumentSellerValues, today: string): FromDocumentCheck {
  try {
    const before = snapshotOf(fleet);
    const after = nextSellerDetails(fleet, { expectedVersion: fleet.version, ...definedValues(values) }, today);
    return { ok: true, changed: (["address", "vatRegistered", "vatRegisteredFrom", "vatNumber"] as const).filter((k) => before[k] !== after[k]) };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, reason: error.options.reason ?? error.code, status: error.status, code: error.code };
    throw error;
  }
}

/**
 * v0.18.226 step 2G (owner 2026-12-17: VAT beside the F-skattsedel / Kbis, the address beside the company registration):
 * records address / VAT answer / VAT number from an approved document through the ONE writer (saveFleetSellerDetails) in
 * the CALLER's transaction. It reads the fleet's current version itself, refuses (the 400s above) before any write, and is
 * a no-op when nothing changes (no version bump, no history row, no audit: a renewal approval does not churn the fleet).
 * The history and audit reason is "Document review: <document type> <documentId>". Returns the admin Fleet view.
 */
export async function recordSellerDetailsFromDocument(trx: Trx, fleetId: string, values: DocumentSellerValues, admin: Principal, documentId: string, now: Date) {
  const fleet = await loadFleet(trx, fleetId, true);
  const zone = await trx.selectFrom("zones").select("time_zone").where("zone_id", "=", fleet.zone_id).executeTakeFirst();
  const body = { expectedVersion: fleet.version, ...definedValues(values) };
  const after = nextSellerDetails(fleet, body, dayIn(now, zone?.time_zone ?? "UTC")); // throws the refusal before any write
  const before = snapshotOf(fleet);
  if ((["address", "vatRegistered", "vatRegisteredFrom", "vatNumber"] as const).every((k) => before[k] === after[k])) {
    return maskFleetView(await fleetView(trx, fleet, "admin"), admin);
  }
  const doc = await trx.selectFrom("documents").select("type").where("document_id", "=", documentId).executeTakeFirst();
  return saveFleetSellerDetails(trx, fleetId, { ...body, reason: `Document review: ${doc?.type ?? "document"} ${documentId}` }, admin, now);
}
