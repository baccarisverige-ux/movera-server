import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { audit } from "../admin/audit.js";
import { driverInScope } from "./service.js";
import type { Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import { addressMissing, dayIn, recordSellerDetailsFromDocument, validateSellerDetailsFromDocument, vatUnknown } from "../drivers/sellerDetails.js";

/**
 * Contract v0.18.226 (contract.json#documentNumbers, P1d, owner 2026-12-16): the numbers the invoice needs are confirmed
 * by the admin when he approves the document that proves them.
 * - Licence number (SE taxi_traffic_permit = taxitrafiktillstånd, FR vtc_register_certificate = REVTC): the admin types
 *   it; approve is refused without it; it is stored on the company's fleet (normalised) with a history row.
 * - Org number (company_registration): the admin ticks "matches the document" for the value the company typed; the
 *   exact value he saw is kept, so a later change shows "not confirmed" again (the document stays approved).
 * - P1d-2 (owner 2026-12-17): the plate (vehicle_registration) is TYPED and must be the car's plate (never written);
 *   the VAT answer (SE tax_settings, FR company_registration) and the address (company_registration) are typed and
 *   stored only through P1b's seller-details writer. contract.json#documentNumbers.fields says which type takes what;
 *   versionGate: required only from an admin panel that declares 0.18.226 or later.
 * A legal number is never in an error text or a log; the audit keeps the last 4 characters only.
 */

export const LICENCE_TYPES: readonly string[] = ["taxi_traffic_permit", "vtc_register_certificate"];
/** The document types this file looks at. */
export const NUMBER_TYPES: readonly string[] = [...LICENCE_TYPES, "company_registration", "vehicle_registration", "tax_settings"];

const LICENCE_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} -]{0,29}$/u;

/** Trim, one space between words, upper case; 1-30 letters, digits, spaces or hyphens, starting with a letter or digit. */
export function normaliseLicenceNumber(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ").toUpperCase() : "";
  if (!LICENCE_PATTERN.test(text)) throw badRequest("The licence number is not valid: 1 to 30 letters, digits, spaces or hyphens.", "invalid_licence_number");
  return text;
}

/** The org number or plate as compared: no spaces, hyphens or dots, upper case. */
export const canonical = (value: string): string => value.replace(/[\s.-]+/g, "").toUpperCase();

/** For the audit only: the last 4 characters. */
export const last4 = (value: string): string => `…${value.slice(-4)}`;

type DocLike = { document_id: string; owner_kind: "driver" | "vehicle"; owner_id: string; type: string };
export type NumbersBody = {
  licenceNumber?: string | undefined;
  confirm?: { orgNumber?: string | undefined } | undefined;
  /** P1d-2: typed by the admin (vehicle_registration). */
  plate?: string | undefined;
  /** P1d-2: the VAT answer of the document (SE tax_settings, FR company_registration). */
  vat?: { registered: boolean; number?: string | undefined } | undefined;
  /** P1d-2: the company address (company_registration). */
  address?: string | undefined;
};
type Who = { subjectId: string };

/** v0.18.226 versionGate: the typed fields are required only from an admin panel that declares this version or later. */
export const NUMBERS_SINCE = "0.18.226";
/** The words of the document.review audit when an older panel approved without them. */
export const OLDER_PANEL = "approved without numbers (older panel)";

/** A typed field of contract.json#documentNumbers.fields. */
export type NumberField = "licenceNumber" | "orgNumber" | "plate" | "vat" | "address";
const FIELD_MAP = (contract as unknown as { documentNumbers: { fields: Record<string, Record<string, NumberField[]> | string> } }).documentNumbers.fields;

/** The typed fields an Approve of `type` needs for the company's country ('*' = any country); [] = none. One map, the contract's. */
export function fieldsOf(type: string, country: string | null | undefined): NumberField[] {
  const by = FIELD_MAP[type];
  if (by === undefined || typeof by === "string") return [];
  return by[country ?? ""] ?? by["*"] ?? [];
}

const REQUIRED: Record<NumberField, [string, string]> = {
  licenceNumber: ["Type the licence number shown on the document to approve it.", "licence_number_required"],
  orgNumber: ["Tick that the org number matches the document to approve it.", "org_number_confirm_required"],
  plate: ["Type the plate shown on the document to approve it.", "plate_required"],
  vat: ["Say whether the company is VAT registered, as on the document, to approve it.", "vat_required"],
  address: ["Type the company address shown on the document to approve it.", "address_required"],
};

/** Which typed fields the body carries (undefined = not sent). */
function sentFields(body: NumbersBody): NumberField[] {
  const out: NumberField[] = [];
  if (body.licenceNumber !== undefined) out.push("licenceNumber");
  if (body.confirm?.orgNumber !== undefined) out.push("orgNumber");
  if (body.plate !== undefined) out.push("plate");
  if (body.vat !== undefined) out.push("vat");
  if (body.address !== undefined) out.push("address");
  return out;
}
const blank = (value: string | undefined): boolean => value === undefined || value.trim() === "";

async function companyOf(ex: Executor, ownerId: string, lock: boolean) {
  let q = ex.selectFrom("fleets").selectAll().where("owner_driver_id", "=", ownerId);
  if (lock) q = q.forUpdate();
  return q.executeTakeFirst();
}

function noCompany(): ApiError {
  return new ApiError("invalid_transition", "This account has no company yet, so the number cannot be stored. Approve the company first.", { reason: "no_company" });
}

/** Writes a licence number on the fleet with one history row (when it changed) and a masked audit line. */
async function writeLicence(trx: Trx, who: Who, fleet: { fleet_id: string; licence_number: string | null; zone_id: string; version: number }, value: string, source: "document_review" | "admin_edit", extra: { documentId?: string; reason?: string }, now: Date): Promise<number> {
  if (fleet.licence_number === value) return fleet.version;
  await trx.updateTable("fleets").set({ licence_number: value, licence_number_updated_at: now, licence_number_updated_by: who.subjectId, version: fleet.version + 1, updated_at: now }).where("fleet_id", "=", fleet.fleet_id).execute();
  await trx.insertInto("fleet_licence_number_history").values({ fleet_id: fleet.fleet_id, licence_number: value, source, document_id: extra.documentId ?? null, reason: extra.reason ?? null, set_by: who.subjectId, set_at: now }).execute();
  await audit(trx, { adminId: who.subjectId, action: "fleet.licence_number", targetType: "fleet", targetId: fleet.fleet_id, zoneId: fleet.zone_id, detail: { source, ...(extra.documentId ? { documentId: extra.documentId } : {}), ...(extra.reason ? { reason: extra.reason } : {}), had: fleet.licence_number !== null, last4: last4(value) }, at: now });
  return fleet.version + 1;
}

/** A confirmation row (org number ticked = the stored value; plate = the typed value, canonical) with a masked audit. */
async function writeConfirmation(trx: Trx, who: Who, doc: DocLike, field: "org_number" | "plate", value: string, now: Date): Promise<void> {
  const row = { document_id: doc.document_id, field, value_confirmed: value, confirmed_by: who.subjectId, confirmed_at: now };
  await trx.insertInto("document_confirmations").values(row).onConflict((c) => c.columns(["document_id", "field"]).doUpdateSet({ value_confirmed: value, confirmed_by: who.subjectId, confirmed_at: now })).execute();
  await audit(trx, { adminId: who.subjectId, action: "document.confirm", targetType: "document", targetId: doc.document_id, detail: { type: doc.type, field, last4: last4(value) }, at: now });
}

/**
 * Called by the review endpoints (documents/service.ts) when a document is APPROVED (a renewal too), before the
 * document is written, in the same transaction. The fields of contract.json#documentNumbers.fields are REQUIRED only when
 * `strict` (the admin panel declared X-Contract-Version >= NUMBERS_SINCE); a field that is sent is checked either way.
 * Order: every sent field is checked first (nothing is written when one fails), then the licence number, the org number
 * tick, the plate, then ONE seller-details write (VAT answer / address, P1b's writer). Returns olderPanel = true when a
 * non-strict approval left out a field the type takes (the document.review audit says so).
 */
export async function applyDocumentNumbers(trx: Trx, who: Principal, doc: DocLike, body: NumbersBody, now: Date, gate: { strict: boolean }): Promise<{ olderPanel: boolean }> {
  const fleet = doc.owner_kind === "driver" ? await companyOf(trx, doc.owner_id, true) : undefined;
  const country = doc.owner_kind === "driver"
    ? fleet?.country ?? (await trx.selectFrom("drivers").select("country").where("driver_id", "=", doc.owner_id).executeTakeFirst())?.country ?? null
    : null;
  const wanted = fieldsOf(doc.type, country);
  const sent = sentFields(body);
  if (sent.some((f) => !wanted.includes(f))) throw badRequest("A typed number was sent for a document that does not take it.", "field_not_for_type");
  const missing = wanted.filter((f) => !sent.includes(f));
  if (gate.strict && missing.length > 0) throw badRequest(REQUIRED[missing[0]!][0], REQUIRED[missing[0]!][1]);

  // 1. Every sent field, checked before any write.
  const licence = body.licenceNumber !== undefined ? (blank(body.licenceNumber) ? fail("licenceNumber") : normaliseLicenceNumber(body.licenceNumber)) : undefined;
  if (body.confirm?.orgNumber !== undefined && blank(body.confirm.orgNumber)) fail("orgNumber");
  if (body.plate !== undefined && blank(body.plate)) fail("plate");
  if (body.address !== undefined && blank(body.address)) fail("address");
  // The VAT number is typed from the document whenever the answer is yes (a stored one is never reused silently).
  if (body.vat?.registered === true && blank(body.vat.number)) throw badRequest(sellerRefusalText("vat_number_required"), "vat_number_required");
  const needsFleet = licence !== undefined || body.confirm?.orgNumber !== undefined || body.vat !== undefined || body.address !== undefined;
  if (needsFleet && fleet === undefined) throw noCompany();
  const seller = { ...(body.address !== undefined ? { address: body.address.trim() } : {}), ...(body.vat !== undefined ? { vatRegistered: body.vat.registered, ...(body.vat.number !== undefined ? { vatNumber: body.vat.number } : {}) } : {}) };
  const writesSeller = body.vat !== undefined || body.address !== undefined;
  if (writesSeller) {
    const zone = await trx.selectFrom("zones").select("time_zone").where("zone_id", "=", fleet!.zone_id).executeTakeFirst();
    const check = validateSellerDetailsFromDocument(fleet!, seller, dayIn(now, zone?.time_zone ?? "UTC"));
    if (!check.ok) throw new ApiError(check.code as never, sellerRefusalText(check.reason), { reason: check.reason });
  }
  if (body.confirm?.orgNumber !== undefined) compareStored("org_number", body.confirm.orgNumber, fleet!.org_number);
  let plateValue: string | undefined;
  if (body.plate !== undefined) {
    const car = doc.owner_kind === "vehicle" ? await trx.selectFrom("vehicles").select("plate").where("vehicle_id", "=", doc.owner_id).executeTakeFirst() : undefined;
    if (car === undefined) throw new ApiError("not_found", "The car of this document was not found.", { reason: "vehicle_not_found" });
    compareStored("plate", body.plate, car.plate);
    plateValue = canonical(body.plate);
  }

  // 2. The writes, in one transaction (the caller's).
  if (licence !== undefined) await writeLicence(trx, who, fleet!, licence, "document_review", { documentId: doc.document_id }, now);
  if (body.confirm?.orgNumber !== undefined) await writeConfirmation(trx, who, doc, "org_number", fleet!.org_number, now);
  if (plateValue !== undefined) await writeConfirmation(trx, who, doc, "plate", plateValue, now);
  if (writesSeller) await recordSellerDetailsFromDocument(trx, fleet!.fleet_id, seller, who, doc.document_id, now);
  return { olderPanel: !gate.strict && missing.length > 0 };
}

function fail(field: NumberField): never {
  throw badRequest(REQUIRED[field][0], REQUIRED[field][1]);
}

/** The seller-details refusals keep their reason; the text is ours (no number in it). */
function sellerRefusalText(reason: string): string {
  switch (reason) {
    case "vat_org_mismatch": return "The VAT number does not belong to this company's org number.";
    case "invalid_vat_number": return "The VAT number is not valid.";
    case "vat_number_required": return "Type the VAT number of a VAT registered company.";
    case "vat_number_without_registration": return "A company that is not VAT registered has no VAT number.";
    case "fleet_address_required": return REQUIRED.address[0];
    default: return "The company details cannot be recorded like this.";
  }
}

/** The org number tick must be the CURRENT value; the typed plate must be the car's plate (never written). */
function compareStored(field: "org_number" | "plate", sent: string, current: string | null | undefined): void {
  // fleets.org_number and vehicles.plate are NOT NULL, but may hold an empty or blank text: nothing to compare with.
  if (current === null || current === undefined || canonical(current) === "") {
    throw new ApiError("invalid_transition", field === "org_number" ? "The company has no org number stored. Have it added first." : "The car has no plate stored. Have it added first.", { reason: field === "org_number" ? "org_number_missing" : "plate_missing" });
  }
  if (canonical(sent) === canonical(current)) return;
  throw new ApiError("conflict", field === "org_number" ? "The org number changed since the page was loaded. Reload and check it again." : "The plate typed is not the car's plate. Check the document and the car.", { reason: field === "org_number" ? "org_number_changed" : "plate_mismatch" });
}

/* ------------------------------------------------------------------ admin edit */

/** PATCH /admin/fleets/{fleetId}/licence-number (drivers.activate): a corrected number, with a reason. */
export async function adminSetLicenceNumber(trx: Trx, who: Who & { zones: string[] }, fleetId: string, body: { expectedVersion: number; licenceNumber: string; reason: string }, now: Date) {
  const fleet = await trx.selectFrom("fleets").select(["fleet_id", "licence_number", "zone_id", "version"]).where("fleet_id", "=", fleetId).forUpdate().executeTakeFirst();
  if (fleet === undefined) throw new ApiError("not_found", "No such fleet.", { reason: "fleet_not_found" });
  if (!who.zones.includes("*") && !who.zones.includes(fleet.zone_id)) throw new ApiError("forbidden", "This fleet is outside your zones.", { reason: "zone_out_of_scope" });
  if (fleet.version !== body.expectedVersion) throw new ApiError("version_mismatch", "The fleet changed since you last saw it.", {});
  const value = normaliseLicenceNumber(body.licenceNumber);
  const version = await writeLicence(trx, who, fleet, value, "admin_edit", { reason: body.reason.trim() }, now);
  const fresh = await trx.selectFrom("fleets").select(["licence_number_updated_at"]).where("fleet_id", "=", fleetId).executeTakeFirstOrThrow();
  return { fleetId, licenceNumber: value, version, ...(fresh.licence_number_updated_at ? { updatedAt: fresh.licence_number_updated_at.toISOString() } : {}) };
}

/* ------------------------------------------------------------------ reads */

type Check = {
  documentId: string;
  documentType: string;
  documentStatus: string;
  field: NumberField;
  state: "confirmed" | "not_confirmed" | "approved_before" | "missing" | "recorded";
  value?: string;
  confirmedAt?: string;
  fleetId?: string;
  vehicleId?: string;
};

function inZones(who: { zones: string[] }, zone: string | null | undefined): void {
  if (!who.zones.includes("*") && (!zone || !who.zones.includes(zone))) throw new ApiError("forbidden", "This driver is outside your zones.", { reason: "zone_out_of_scope" });
}

/** GET /admin/document-numbers?driverId=|vehicleId= (drivers.read): the number check of each document concerned. */
export async function documentNumberChecks(ex: Executor, who: { zones: string[] }, input: { driverId?: string | undefined; vehicleId?: string | undefined }): Promise<{ items: Check[] }> {
  if ((input.driverId === undefined) === (input.vehicleId === undefined)) throw badRequest("Give driverId or vehicleId.", "invalid_query");
  const items: Check[] = [];
  if (input.driverId !== undefined) {
    // The rule of the document endpoints that take a driverId (driverInScope: one of his zones).
    await driverInScope(ex, who, input.driverId);
    const fleet = await companyOf(ex, input.driverId, false);
    const country = fleet?.country ?? (await ex.selectFrom("drivers").select("country").where("driver_id", "=", input.driverId).executeTakeFirst())?.country ?? null;
    const docs = await ex.selectFrom("documents").select(["document_id", "type", "status"]).where("owner_kind", "=", "driver").where("owner_id", "=", input.driverId).where("type", "in", [...LICENCE_TYPES, "company_registration", "tax_settings"]).orderBy("type").execute();
    const confirmations = await confirmationsOf(ex, docs.map((d) => d.document_id));
    for (const d of docs) {
      const base = { documentId: d.document_id, documentType: d.type, documentStatus: d.status, ...(fleet ? { fleetId: fleet.fleet_id } : {}) };
      // One item per typed field of contract.json#documentNumbers.fields, in the map's order.
      for (const field of fieldsOf(d.type, country)) {
        if (field === "licenceNumber") items.push({ ...base, field, state: fleet?.licence_number ? "confirmed" : "missing", ...(fleet?.licence_number ? { value: fleet.licence_number } : {}) });
        else if (fleet === undefined) continue;
        else if (field === "orgNumber") items.push({ ...base, field, ...confirmState(confirmations.get(d.document_id), fleet.org_number, d.status) });
        // P1d-2: the same rules as P1b's approval lock (Fleet.vatUnknown / addressMissing); no value served.
        else if (field === "vat") items.push({ ...base, field, state: vatUnknown(fleet) ? "missing" : "recorded" });
        else if (field === "address") items.push({ ...base, field, state: addressMissing(fleet) ? "missing" : "recorded" });
      }
    }
  } else {
    const car = await ex.selectFrom("vehicles").leftJoin("fleets", "fleets.fleet_id", "vehicles.fleet_id").leftJoin("drivers", "drivers.driver_id", "vehicles.driver_id")
      .select(["vehicles.vehicle_id", "vehicles.plate", "vehicles.fleet_id", "fleets.zone_id as fleet_zone", "drivers.zone_ids"]).where("vehicles.vehicle_id", "=", input.vehicleId!).executeTakeFirst();
    if (car === undefined) throw new ApiError("not_found", "No such car.", { reason: "vehicle_not_found" });
    // The rule of the car endpoints (zoneOfVehicle, admin/peopleRoutes.ts): the fleet's zone, else its driver's first zone.
    inZones(who, car.fleet_zone ?? car.zone_ids?.[0]);
    const docs = await ex.selectFrom("documents").select(["document_id", "type", "status"]).where("owner_kind", "=", "vehicle").where("owner_id", "=", car.vehicle_id).where("type", "=", "vehicle_registration").execute();
    const confirmations = await confirmationsOf(ex, docs.map((d) => d.document_id));
    for (const d of docs) items.push({ documentId: d.document_id, documentType: d.type, documentStatus: d.status, field: "plate", vehicleId: car.vehicle_id, ...(car.fleet_id ? { fleetId: car.fleet_id } : {}), ...confirmState(confirmations.get(d.document_id), car.plate, d.status) });
  }
  return { items };
}

async function confirmationsOf(ex: Executor, documentIds: string[]) {
  if (documentIds.length === 0) return new Map<string, { value_confirmed: string; confirmed_at: Date }>();
  const rows = await ex.selectFrom("document_confirmations").select(["document_id", "value_confirmed", "confirmed_at"]).where("document_id", "in", documentIds).execute();
  return new Map(rows.map((r) => [r.document_id, r]));
}

/** confirmed = the tick matches the current value; not_confirmed = a tick of another value (changed since); approved_before = never ticked (approved before 0.18.226); missing = not approved and never ticked. */
function confirmState(row: { value_confirmed: string; confirmed_at: Date } | undefined, current: string, documentStatus: string) {
  if (row === undefined) return { state: documentStatus === "approved" || documentStatus === "expired" ? ("approved_before" as const) : ("missing" as const), value: current };
  const ok = canonical(row.value_confirmed) === canonical(current);
  return { state: ok ? ("confirmed" as const) : ("not_confirmed" as const), value: current, ...(ok ? { confirmedAt: row.confirmed_at.toISOString() } : {}) };
}

const TODO_KINDS = ["licence_number_missing", "org_number_not_confirmed", "plate_not_confirmed"] as const;
type TodoKind = (typeof TODO_KINDS)[number];
type Todo = { kind: TodoKind; documentId: string; documentType: string; driverId: string; fleetId?: string; fleetName?: string; vehicleId?: string; country?: string };
const TODO_MAX = 500;
/** The org number / plate as compared, in SQL (same as canonical()). */
const canon = (column: string) => sql<string>`upper(regexp_replace(${sql.ref(column)}, '[[:space:].-]+', '', 'g'))`;

/**
 * GET /admin/document-numbers/todo (drivers.read): APPROVED documents whose number is still to do — a licence document
 * of a company with no licence number, or a company registration / car registration whose TICK no longer matches the
 * current value (changed since). A document approved before 0.18.226 and never ticked is not listed (state
 * approved_before in the checks). Zone and country are filtered in SQL (the company's zone; a car without a company: its
 * driver's first zone); at most 500 items in kind order, total counts them all. No number is in the answer.
 */
export async function documentNumberTodo(ex: Executor, who: { zones: string[] }, input: { kind?: string | undefined; country?: string | undefined }): Promise<{ items: Todo[]; total: number }> {
  if (input.kind !== undefined && !(TODO_KINDS as readonly string[]).includes(input.kind)) throw badRequest("Unknown kind.", "invalid_query");
  const all = who.zones.includes("*");
  if (!all && who.zones.length === 0) return { items: [], total: 0 };
  const wants = (kind: TodoKind) => input.kind === undefined || input.kind === kind;
  const out: Todo[] = [];
  let total = 0;
  const room = () => Math.max(0, TODO_MAX - out.length);

  if (wants("licence_number_missing")) {
    let q = ex.selectFrom("documents").innerJoin("fleets", "fleets.owner_driver_id", "documents.owner_id")
      .where("documents.owner_kind", "=", "driver").where("documents.type", "in", [...LICENCE_TYPES]).where("documents.status", "=", "approved").where("fleets.licence_number", "is", null);
    if (!all) q = q.where("fleets.zone_id", "in", who.zones);
    if (input.country) q = q.where("fleets.country", "=", input.country);
    total += Number((await q.select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n);
    if (room() > 0) {
      const rows = await q.select(["documents.document_id", "documents.type", "documents.owner_id", "fleets.fleet_id", "fleets.name", "fleets.country"]).orderBy("fleets.name").orderBy("documents.document_id").limit(room()).execute();
      for (const r of rows) out.push({ kind: "licence_number_missing", documentId: r.document_id, documentType: r.type, driverId: r.owner_id, fleetId: r.fleet_id, fleetName: r.name, country: r.country });
    }
  }
  if (wants("org_number_not_confirmed")) {
    let q = ex.selectFrom("documents").innerJoin("fleets", "fleets.owner_driver_id", "documents.owner_id")
      .innerJoin("document_confirmations as c", (j) => j.onRef("c.document_id", "=", "documents.document_id").on("c.field", "=", "org_number"))
      .where("documents.owner_kind", "=", "driver").where("documents.type", "=", "company_registration").where("documents.status", "=", "approved")
      .where(({ eb }) => eb(canon("c.value_confirmed"), "!=", canon("fleets.org_number")));
    if (!all) q = q.where("fleets.zone_id", "in", who.zones);
    if (input.country) q = q.where("fleets.country", "=", input.country);
    total += Number((await q.select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n);
    if (room() > 0) {
      const rows = await q.select(["documents.document_id", "documents.type", "documents.owner_id", "fleets.fleet_id", "fleets.name", "fleets.country"]).orderBy("fleets.name").orderBy("documents.document_id").limit(room()).execute();
      for (const r of rows) out.push({ kind: "org_number_not_confirmed", documentId: r.document_id, documentType: r.type, driverId: r.owner_id, fleetId: r.fleet_id, fleetName: r.name, country: r.country });
    }
  }
  if (wants("plate_not_confirmed")) {
    const zone = sql<string | null>`coalesce(fleets.zone_id, drivers.zone_ids[1])`;
    const country = sql<string | null>`coalesce(fleets.country, drivers.country)`;
    let q = ex.selectFrom("documents").innerJoin("vehicles", "vehicles.vehicle_id", "documents.owner_id")
      .leftJoin("fleets", "fleets.fleet_id", "vehicles.fleet_id").leftJoin("drivers", "drivers.driver_id", "documents.driver_id")
      .innerJoin("document_confirmations as c", (j) => j.onRef("c.document_id", "=", "documents.document_id").on("c.field", "=", "plate"))
      .where("documents.owner_kind", "=", "vehicle").where("documents.type", "=", "vehicle_registration").where("documents.status", "=", "approved")
      .where(({ eb }) => eb(canon("c.value_confirmed"), "!=", canon("vehicles.plate")));
    if (!all) q = q.where(({ eb }) => eb(zone, "in", who.zones));
    if (input.country) q = q.where(({ eb }) => eb(country, "=", input.country!));
    total += Number((await q.select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n);
    if (room() > 0) {
      const rows = await q.select(["documents.document_id", "documents.type", "documents.driver_id", "vehicles.vehicle_id", "fleets.fleet_id", "fleets.name", country.as("country")])
        .orderBy(sql`coalesce(fleets.name, '')`).orderBy("documents.document_id").limit(room()).execute();
      for (const r of rows) out.push({ kind: "plate_not_confirmed", documentId: r.document_id, documentType: r.type, driverId: r.driver_id, vehicleId: r.vehicle_id, ...(r.fleet_id ? { fleetId: r.fleet_id, fleetName: r.name! } : {}), ...(r.country ? { country: r.country } : {}) });
    }
  }
  return { items: out, total };
}

/* ------------------------------------------------------------------ erase */

/**
 * Account erasure of a fleet OWNER (the rule of contract.json#sellerDetails.erase): a fleet with no other member (no
 * other driver, not erased, in it) loses its licence number (with when / by whom), and its history rows lose the number and the reason
 * (rows kept, erased true). A fleet with other members is a company that lives on: untouched. The confirmations go
 * with the documents (ON DELETE CASCADE). Called from accounts/deletion.ts (driver branch).
 */
export async function eraseFleetDocumentNumbers(trx: Executor, ownerId: string): Promise<void> {
  for (const fleet of await trx.selectFrom("fleets").select("fleet_id").where("owner_driver_id", "=", ownerId).execute()) {
    const other = await trx.selectFrom("drivers").select("driver_id").where("fleet_id", "=", fleet.fleet_id).where("driver_id", "!=", ownerId).where("erased_at", "is", null).limit(1).executeTakeFirst();
    if (other) continue;
    await trx.updateTable("fleets").set({ licence_number: null, licence_number_updated_at: null, licence_number_updated_by: null }).where("fleet_id", "=", fleet.fleet_id).execute();
    await trx.updateTable("fleet_licence_number_history").set({ licence_number: null, reason: null, erased: true }).where("fleet_id", "=", fleet.fleet_id).execute();
  }
}
