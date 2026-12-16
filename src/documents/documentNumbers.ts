import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest } from "../http/errors.js";
import { audit } from "../admin/audit.js";
import { driverInScope } from "./service.js";

/**
 * Contract v0.18.226 (contract.json#documentNumbers, P1d, owner 2026-12-16): the numbers the invoice needs are confirmed
 * by the admin when he approves the document that proves them.
 * - Licence number (SE taxi_traffic_permit = taxitrafiktillstånd, FR vtc_register_certificate = REVTC): the admin types
 *   it; approve is refused without it; it is stored on the company's fleet (normalised) with a history row.
 * - Org number (company_registration) and plate (vehicle_registration): the admin ticks "matches the document" for the
 *   value the company typed; the exact value he saw is kept, so a later change shows "not confirmed" again (the
 *   document stays approved).
 * A legal number is never in an error text or a log; the audit keeps the last 4 characters only.
 */

export const LICENCE_TYPES: readonly string[] = ["taxi_traffic_permit", "vtc_register_certificate"];
const CONFIRM_TYPES: Record<string, "org_number" | "plate"> = { company_registration: "org_number", vehicle_registration: "plate" };
/** The document types this file looks at. */
export const NUMBER_TYPES: readonly string[] = [...LICENCE_TYPES, ...Object.keys(CONFIRM_TYPES)];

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
export type NumbersBody = { licenceNumber?: string | undefined; confirm?: { orgNumber?: string | undefined; plate?: string | undefined } | undefined };
type Who = { subjectId: string };

async function companyOf(ex: Executor, ownerId: string, lock: boolean) {
  let q = ex.selectFrom("fleets").select(["fleet_id", "org_number", "licence_number", "zone_id", "version"]).where("owner_driver_id", "=", ownerId);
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

/**
 * Called by the review endpoints (documents/service.ts) when a document is APPROVED (a renewal too), before the
 * document is written, in the same transaction. Refuses what is missing or stale; stores the number or the tick.
 */
export async function applyDocumentNumbers(trx: Trx, who: Who, doc: DocLike, body: NumbersBody, now: Date): Promise<void> {
  if (LICENCE_TYPES.includes(doc.type)) {
    if (body.licenceNumber === undefined || body.licenceNumber.trim() === "") throw badRequest("Type the licence number shown on the document to approve it.", "licence_number_required");
    const value = normaliseLicenceNumber(body.licenceNumber);
    const fleet = doc.owner_kind === "driver" ? await companyOf(trx, doc.owner_id, true) : undefined;
    if (fleet === undefined) throw noCompany();
    await writeLicence(trx, who, fleet, value, "document_review", { documentId: doc.document_id }, now);
    return;
  }
  const field = CONFIRM_TYPES[doc.type];
  if (field === undefined) return;
  const sent = field === "org_number" ? body.confirm?.orgNumber : body.confirm?.plate;
  if (sent === undefined || sent.trim() === "") {
    throw badRequest(field === "org_number" ? "Tick that the org number matches the document to approve it." : "Tick that the plate matches the document to approve it.", field === "org_number" ? "org_number_confirm_required" : "plate_confirm_required");
  }
  let current: string | null | undefined;
  if (field === "org_number") {
    const fleet = doc.owner_kind === "driver" ? await companyOf(trx, doc.owner_id, false) : undefined;
    if (fleet === undefined) throw noCompany();
    current = fleet.org_number;
  } else {
    const car = doc.owner_kind === "vehicle" ? await trx.selectFrom("vehicles").select("plate").where("vehicle_id", "=", doc.owner_id).executeTakeFirst() : undefined;
    if (car === undefined) throw new ApiError("not_found", "The car of this document was not found.", { reason: "vehicle_not_found" });
    current = car.plate;
  }
  // fleets.org_number and vehicles.plate are NOT NULL, but may hold an empty or blank text: nothing to tick against.
  if (current === null || current === undefined || canonical(current) === "") {
    throw new ApiError("invalid_transition", field === "org_number" ? "The company has no org number stored. Have it added first." : "The car has no plate stored. Have it added first.", { reason: field === "org_number" ? "org_number_missing" : "plate_missing" });
  }
  if (canonical(sent) !== canonical(current)) {
    throw new ApiError("conflict", field === "org_number" ? "The org number changed since the page was loaded. Reload and check it again." : "The plate changed since the page was loaded. Reload and check it again.", { reason: field === "org_number" ? "org_number_changed" : "plate_changed" });
  }
  const row = { document_id: doc.document_id, field, value_confirmed: current, confirmed_by: who.subjectId, confirmed_at: now };
  await trx.insertInto("document_confirmations").values(row).onConflict((c) => c.columns(["document_id", "field"]).doUpdateSet({ value_confirmed: current, confirmed_by: who.subjectId, confirmed_at: now })).execute();
  await audit(trx, { adminId: who.subjectId, action: "document.confirm", targetType: "document", targetId: doc.document_id, detail: { type: doc.type, field, last4: last4(current) }, at: now });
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
  field: "licenceNumber" | "orgNumber" | "plate";
  state: "confirmed" | "not_confirmed" | "approved_before" | "missing";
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
    const docs = await ex.selectFrom("documents").select(["document_id", "type", "status"]).where("owner_kind", "=", "driver").where("owner_id", "=", input.driverId).where("type", "in", [...LICENCE_TYPES, "company_registration"]).orderBy("type").execute();
    const confirmations = await confirmationsOf(ex, docs.map((d) => d.document_id));
    for (const d of docs) {
      const base = { documentId: d.document_id, documentType: d.type, documentStatus: d.status, ...(fleet ? { fleetId: fleet.fleet_id } : {}) };
      if (LICENCE_TYPES.includes(d.type)) items.push({ ...base, field: "licenceNumber", state: fleet?.licence_number ? "confirmed" : "missing", ...(fleet?.licence_number ? { value: fleet.licence_number } : {}) });
      else if (fleet) items.push({ ...base, field: "orgNumber", ...confirmState(confirmations.get(d.document_id), fleet.org_number, d.status) });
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
