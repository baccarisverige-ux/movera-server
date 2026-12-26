import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { documentKeyFrom } from "../../src/documents/files.js";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { eraseFleetDocumentNumbers } from "../../src/documents/documentNumbers.js";
import { activationBlockers, expiredBlockers } from "../../src/drivers/readiness.js";
import { DEFAULT_TEST_ACCOUNTS, seedTestAccounts, type TestAccounts } from "../../src/drivers/seedTest.js";
import { newId } from "../../src/ids.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, openPaper, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * v0.18.226 (contract.json#documentNumbers, P1d, owner 2026-12-16): the admin types the licence number when he approves
 * the company's licence document (SE taxi_traffic_permit, FR vtc_register_certificate) and ticks "matches the document"
 * for the org number (company_registration) and the plate (vehicle_registration). The server refuses an approval
 * without them, so an old admin build cannot skip it. A legal number is never in an error text; the audit keeps the
 * last 4 characters only.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-16T10:00:00Z") };
let sup: Record<string, string> = {};
let other: Record<string, string> = {};
let viewer: Record<string, string> = {};

const FR: TestAccounts = {
  fleet: { name: "Garnier VTC", orgNumber: "987 654 321", address: "1 rue de Paris, 75001 Paris", country: "FR", cityId: "paris", zoneId: "FR-PC", code: "MV-FRTST" },
  drivers: [{ phone: "+33612340001", firstName: "Hugo", lastName: "Garnier", email: "hugo@movera.test", owner: true, car: { make: "Peugeot", model: "508", year: 2022, color: "Noir", plate: "AB-123-CD", categoryIds: ["economy"] } }],
  riders: [],
};

type Ids = { fleetId: string; ownerId: string; vehicleId: string };
const se: Ids = { fleetId: "", ownerId: "", vehicleId: "" };
const fr: Ids = { fleetId: "", ownerId: "", vehicleId: "" };

async function ids(orgNumber: string, out: Ids) {
  const fleet = await database.db.selectFrom("fleets").select(["fleet_id", "owner_driver_id"]).where("org_number", "=", orgNumber).executeTakeFirstOrThrow();
  out.fleetId = fleet.fleet_id;
  out.ownerId = fleet.owner_driver_id;
  out.vehicleId = (await database.db.selectFrom("drivers").select("vehicle_id").where("driver_id", "=", out.ownerId).executeTakeFirstOrThrow()).vehicle_id!;
}

/** The document of `type`, put back in review (as a new upload would). */
async function inReview(ownerKind: "driver" | "vehicle", ownerId: string, type: string): Promise<string> {
  const row = await database.db.updateTable("documents").set({ status: "in_review", reviewed_at: null, reviewed_by: null }).where("owner_kind", "=", ownerKind).where("owner_id", "=", ownerId).where("type", "=", type).returning("document_id").executeTakeFirstOrThrow();
  return row.document_id;
}

/** v0.18.226 versionGate: an admin panel of this version declares it; the fields are required only then. */
const NEW_PANEL = { "x-contract-version": "0.18.226" };
const review = async (id: string, body: unknown, headers: Record<string, string> = { ...sup, ...NEW_PANEL }) => {
  if ((body as { decision?: string }).decision === "approved") await openPaper(app, headers, id);
  return call(app, "POST", `/admin/documents/${id}/review`, headers, body);
};
/** The other typed fields of a company_registration (P1d-2): the address in SE; the address and the VAT answer in FR. */
const SE_KBIS = { address: "Testgatan 1, 151 72 Södertälje" };
const FR_KBIS = { address: "1 rue de Paris, 75001 Paris", vat: { registered: false } };
const fleetOf = (fleetId: string) => database.db.selectFrom("fleets").selectAll().where("fleet_id", "=", fleetId).executeTakeFirstOrThrow();
const audits = async () => JSON.stringify((await database.db.selectFrom("admin_audit").select(["action", "detail"]).execute()));

/** An answer as text without its ids (tripId, documentId, requestId …): they are random, so one can hold "TST" or "987" by chance. */
const withoutIds = (body: unknown): string => JSON.stringify(body, (key, value: unknown) => (key.endsWith("Id") ? undefined : value));

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  other = (await adminSession(app, database.db, "compliance", { zoneIds: ["Z002"], now: clock.now })).headers;
  viewer = (await adminSession(app, database.db, "viewer", { now: clock.now })).headers;
  const key = documentKeyFrom({ MOVERA_ENV: "development" }, WORLD_JWT_SECRET);
  await database.db.transaction().execute((trx) => seedTestAccounts(trx, DEFAULT_TEST_ACCOUNTS, clock.now, key));
  await database.db.transaction().execute((trx) => seedTestAccounts(trx, FR, clock.now, key));
  await ids(DEFAULT_TEST_ACCOUNTS.fleet.orgNumber, se);
  await ids(FR.fleet.orgNumber, fr);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("versionGate: a panel of 0.18.226 without the fields is refused; an older panel approves as before", () => {
  it("a 0.18.226 panel: approve is 400 with its reason and a plain text without a number; reject still works", async () => {
    const cases: Array<[string, () => Promise<string>, Record<string, unknown>, string]> = [
      ["taxi_traffic_permit", () => inReview("driver", se.ownerId, "taxi_traffic_permit"), { expiresAt: "2028-01-01T00:00:00Z" }, "licence_number_required"],
      ["vtc_register_certificate", () => inReview("driver", fr.ownerId, "vtc_register_certificate"), { issuedAt: "2026-01-02T00:00:00Z" }, "licence_number_required"],
      ["company_registration", () => inReview("driver", fr.ownerId, "company_registration"), { issuedAt: "2026-12-01T00:00:00Z" }, "org_number_confirm_required"],
      ["vehicle_registration", () => inReview("vehicle", se.vehicleId, "vehicle_registration"), { expiresAt: "2028-01-01T00:00:00Z" }, "plate_required"],
      ["tax_settings", () => inReview("driver", se.ownerId, "tax_settings"), {}, "vat_required"],
    ];
    for (const [type, open, dates, reason] of cases) {
      const id = await open();
      const res = await review(id, { decision: "approved", ...dates });
      expect(res.statusCode, type).toBe(400);
      expect(res.json(), type).toMatchObject({ code: "invalid_request", reason });
      expect(res.json().message, type).toMatch(/^[A-Za-z ,.:-]+$/);
      expect((await review(id, { decision: "rejected", note: "Unreadable" })).json(), type).toMatchObject({ status: "rejected" });
    }
  });
});

describe("versionGate: older panel (no X-Contract-Version, or a lower one)", () => {
  it("approves each type as before, stores no number, audits \"approved without numbers (older panel)\"; a sent field is still checked", async () => {
    const fleetBefore = await fleetOf(se.fleetId);
    const cases: Array<[string, () => Promise<string>, Record<string, unknown>, Record<string, string>]> = [
      ["taxi_traffic_permit", () => inReview("driver", se.ownerId, "taxi_traffic_permit"), { expiresAt: "2028-01-01T00:00:00Z" }, sup],
      ["company_registration", () => inReview("driver", se.ownerId, "company_registration"), {}, { ...sup, "x-contract-version": "0.18.225" }],
      ["vehicle_registration", () => inReview("vehicle", se.vehicleId, "vehicle_registration"), { expiresAt: "2028-01-01T00:00:00Z" }, { ...sup, "x-contract-version": "nonsense" }],
      ["tax_settings", () => inReview("driver", se.ownerId, "tax_settings"), {}, sup],
    ];
    for (const [type, open, dates, headers] of cases) {
      const id = await open();
      const res = await review(id, { decision: "approved", ...dates }, headers);
      expect(res.statusCode, `${type} ${res.body}`).toBe(200);
      expect(res.json(), type).toMatchObject({ status: "approved" });
      const rows = await database.db.selectFrom("admin_audit").select("detail").where("action", "=", "document.review").where("target_id", "=", id).execute();
      const approval = rows.map((r) => JSON.stringify(r.detail)).filter((d) => d.includes('"to":"approved"'));
      expect(approval.at(-1), type).toContain("approved without numbers (older panel)");
      expect(await database.db.selectFrom("document_confirmations").select("field").where("document_id", "=", id).execute(), type).toEqual([]);
    }
    const fleetAfter = await fleetOf(se.fleetId);
    expect([fleetAfter.licence_number, fleetAfter.vat_registered, fleetAfter.version]).toEqual([fleetBefore.licence_number, fleetBefore.vat_registered, fleetBefore.version]);
    // The paper then shows the number as still to do (licence missing; org / plate never ticked = approved_before).
    const items = (await call(app, "GET", `/admin/document-numbers?driverId=${se.ownerId}`, sup)).json().items as Array<{ field: string; state: string }>;
    expect(items.find((i) => i.field === "licenceNumber")?.state).toBe("missing");
    expect(items.find((i) => i.field === "orgNumber")?.state).toBe("approved_before");
    expect(items.find((i) => i.field === "vat")?.state).toBe("missing");
    // A field that IS sent by an older panel is still checked.
    const reg = await inReview("vehicle", se.vehicleId, "vehicle_registration");
    const wrong = await review(reg, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "XYZ 999" }, sup);
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json()).toMatchObject({ code: "conflict", reason: "plate_mismatch" });
    expect(wrong.body).not.toContain("XYZ");
    expect((await review(reg, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "TST 001" })).statusCode).toBe(200);
  });
});

describe("licence number typed at approval (taxi_traffic_permit / vtc_register_certificate)", () => {
  it("SE: the old admin build body (no licenceNumber) is 400 licence_number_required with a text and no number; nothing changes", async () => {
    const id = await inReview("driver", se.ownerId, "taxi_traffic_permit");
    const res = await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z" });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ reason: "licence_number_required", message: expect.stringContaining("licence number") });
    expect((await database.db.selectFrom("documents").select("status").where("document_id", "=", id).executeTakeFirstOrThrow()).status).toBe("in_review");
    expect((await fleetOf(se.fleetId)).licence_number).toBeNull();
  });
  it("SE: a bad licence number is 400 invalid_licence_number and the error text never repeats it", async () => {
    const id = await inReview("driver", se.ownerId, "taxi_traffic_permit");
    const res = await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", licenceNumber: "#SECRET-4711!" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ reason: "invalid_licence_number" });
    expect(withoutIds(res.json())).not.toContain("4711");
  });
  it("SE: approving with the number stores it on the fleet normalised, with history and a masked audit", async () => {
    const id = await inReview("driver", se.ownerId, "taxi_traffic_permit");
    const before = await fleetOf(se.fleetId);
    const res = await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", licenceNumber: "  tt   123-4567 " });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: "approved" });
    const fleet = await fleetOf(se.fleetId);
    expect(fleet.licence_number).toBe("TT 123-4567");
    expect(fleet.licence_number_updated_at).toEqual(clock.now);
    expect(fleet.version).toBe(before.version + 1);
    const history = await database.db.selectFrom("fleet_licence_number_history").selectAll().where("fleet_id", "=", se.fleetId).execute();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ licence_number: "TT 123-4567", source: "document_review", document_id: id, erased: false });
    const log = await audits();
    expect(log).toContain("fleet.licence_number");
    expect(log).toContain("4567");
    expect(log).not.toContain("123-4567");
  });
  it("FR: vtc_register_certificate needs the number too", async () => {
    const id = await inReview("driver", fr.ownerId, "vtc_register_certificate");
    expect((await review(id, { decision: "approved", issuedAt: "2026-01-02T00:00:00Z" })).json()).toMatchObject({ reason: "licence_number_required" });
    const ok = await review(id, { decision: "approved", issuedAt: "2026-01-02T00:00:00Z", licenceNumber: "evtc075220001" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await fleetOf(fr.fleetId)).licence_number).toBe("EVTC075220001");
  });
  it("rejecting needs no number", async () => {
    const id = await inReview("driver", fr.ownerId, "vtc_register_certificate");
    const res = await review(id, { decision: "rejected", note: "Illisible" });
    expect(res.statusCode, res.body).toBe(200);
  });
  it("a renewal of the licence document needs the number; the same number adds no history row", async () => {
    // The SE permit is approved (test 3); a renewal waits apart.
    const doc = await database.db.selectFrom("documents").select(["document_id", "file_name"]).where("owner_id", "=", se.ownerId).where("type", "=", "taxi_traffic_permit").executeTakeFirstOrThrow();
    const renewalId = newId("doc", clock.now.getTime());
    const file = await database.db.selectFrom("document_files").selectAll().where("document_id", "=", doc.document_id).executeTakeFirstOrThrow();
    await database.db.insertInto("document_renewals").values({ renewal_id: renewalId, document_id: doc.document_id, status: "in_review", expires_at: null, file_name: "new.png", media_type: "image/png", file_size: 10, uploaded_at: clock.now, key_id: file.key_id, iv: file.iv, tag: file.tag, ciphertext: file.ciphertext, created_at: clock.now, updated_at: clock.now } as never).execute();
    expect((await review(renewalId, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z" })).json()).toMatchObject({ reason: "licence_number_required" });
    const ok = await review(renewalId, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z", licenceNumber: "TT 123-4567" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await database.db.selectFrom("fleet_licence_number_history").select("history_id").where("fleet_id", "=", se.fleetId).execute()).toHaveLength(1);
  });
  it("an admin outside the zone is refused before anything is read", async () => {
    const id = await inReview("driver", fr.ownerId, "vtc_register_certificate");
    const res = await review(id, { decision: "approved", issuedAt: "2026-01-02T00:00:00Z", licenceNumber: "EVTC1" }, other);
    expect(res.json()).toMatchObject({ reason: "zone_out_of_scope" });
    await review(id, { decision: "approved", issuedAt: "2026-01-02T00:00:00Z", licenceNumber: "EVTC075220001" });
  });
});

describe("org number tick (company_registration) and typed plate (vehicle_registration)", () => {
  it("org number: missing tick 400; a value that is not the current one 409 org_number_changed; the right one is stored", async () => {
    const id = await inReview("driver", fr.ownerId, "company_registration");
    const old = await review(id, { decision: "approved", issuedAt: "2026-12-01T00:00:00Z" });
    expect(old.statusCode).toBe(400);
    expect(old.json()).toMatchObject({ reason: "org_number_confirm_required" });
    expect(withoutIds(old.json())).not.toContain("987");
    const stale = await review(id, { decision: "approved", issuedAt: "2026-12-01T00:00:00Z", confirm: { orgNumber: "111 222 333" }, ...FR_KBIS });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ reason: "org_number_changed" });
    expect(stale.body).not.toContain("111 222 333");
    // Spaces and hyphens do not matter.
    const ok = await review(id, { decision: "approved", issuedAt: "2026-12-01T00:00:00Z", confirm: { orgNumber: "987654321" }, ...FR_KBIS });
    expect(ok.statusCode, ok.body).toBe(200);
    const row = await database.db.selectFrom("document_confirmations").selectAll().where("document_id", "=", id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ field: "org_number", value_confirmed: "987 654 321" });
  });
  it("plate typed: missing 400 plate_required (the old confirm.plate is not read); another plate 409 plate_mismatch and the car keeps its plate; the typed one is stored canonical", async () => {
    const id = await inReview("vehicle", se.vehicleId, "vehicle_registration");
    expect((await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z" })).json()).toMatchObject({ code: "invalid_request", reason: "plate_required" });
    expect((await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", confirm: { plate: "TST 001" } })).json()).toMatchObject({ reason: "plate_required" });
    expect((await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "  " })).json()).toMatchObject({ reason: "plate_required" });
    const wrong = await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "XYZ 999" });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json()).toMatchObject({ code: "conflict", reason: "plate_mismatch" });
    expect(wrong.body).not.toContain("XYZ");
    expect(wrong.body).not.toContain("TST");
    expect((await database.db.selectFrom("vehicles").select("plate").where("vehicle_id", "=", se.vehicleId).executeTakeFirstOrThrow()).plate).toBe("TST 001");
    expect((await database.db.selectFrom("documents").select("status").where("document_id", "=", id).executeTakeFirstOrThrow()).status).toBe("in_review");
    const ok = await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "tst-001" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await database.db.selectFrom("document_confirmations").select(["field", "value_confirmed"]).where("document_id", "=", id).executeTakeFirstOrThrow())).toEqual({ field: "plate", value_confirmed: "TST001" });
    expect((await database.db.selectFrom("vehicles").select("plate").where("vehicle_id", "=", se.vehicleId).executeTakeFirstOrThrow()).plate).toBe("TST 001");
    expect(await audits()).not.toContain("TST001\"");
  });
  it("another type needs nothing (insurance)", async () => {
    const id = await inReview("vehicle", se.vehicleId, "insurance");
    expect((await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z" })).statusCode).toBe(200);
  });
});

describe("read side: checks per document, the to-do list, the owner's fleet", () => {
  it("GET /admin/document-numbers?driverId= lists the company documents with their state", async () => {
    const res = await call(app, "GET", `/admin/document-numbers?driverId=${fr.ownerId}`, sup);
    expect(res.statusCode, res.body).toBe(200);
    const byField = Object.fromEntries(res.json().items.map((i: { field: string }) => [i.field, i]));
    expect(byField.licenceNumber).toMatchObject({ documentType: "vtc_register_certificate", state: "confirmed", value: "EVTC075220001", fleetId: fr.fleetId });
    expect(byField.orgNumber).toMatchObject({ documentType: "company_registration", state: "confirmed", value: "987 654 321", confirmedAt: clock.now.toISOString() });
    // P1d-2: the Kbis also carries the address and (FR) the VAT answer, recorded by its approval; no value is served for them.
    expect(byField.address).toEqual(expect.objectContaining({ documentType: "company_registration", state: "recorded" }));
    expect(byField.vat).toEqual(expect.objectContaining({ documentType: "company_registration", state: "recorded" }));
    expect(byField.vat.value).toBeUndefined();
    expect(byField.address.value).toBeUndefined();
  });
  it("an org number edited after the tick is not confirmed again; the document stays approved", async () => {
    await database.db.updateTable("fleets").set({ org_number: "987 654 000" }).where("fleet_id", "=", fr.fleetId).execute();
    const items = (await call(app, "GET", `/admin/document-numbers?driverId=${fr.ownerId}`, sup)).json().items;
    expect(items.find((i: { field: string }) => i.field === "orgNumber")).toMatchObject({ documentType: "company_registration", state: "not_confirmed", documentStatus: "approved" });
    const todo = (await call(app, "GET", "/admin/document-numbers/todo", sup)).json();
    expect(todo.items).toContainEqual(expect.objectContaining({ kind: "org_number_not_confirmed", fleetId: fr.fleetId, documentType: "company_registration" }));
    expect(JSON.stringify(todo)).not.toContain("987 654");
  });
  it("the to-do list: licence documents without a number and STALE ticks only; never-ticked documents are approved_before, not listed; zone-scoped", async () => {
    // An approved permit of a fleet with no number (every fleet before this release).
    await database.db.updateTable("fleets").set({ licence_number: null }).where("fleet_id", "=", se.fleetId).execute();
    const todo = (await call(app, "GET", "/admin/document-numbers/todo", sup)).json();
    expect(todo.items).toContainEqual(expect.objectContaining({ kind: "licence_number_missing", fleetId: se.fleetId, documentType: "taxi_traffic_permit" }));
    // The FR org number changed after its tick (test above): listed. The SE car's tick still matches: not listed.
    expect(todo.items).toContainEqual(expect.objectContaining({ kind: "org_number_not_confirmed", fleetId: fr.fleetId }));
    expect(todo.items.filter((i: { kind: string }) => i.kind === "plate_not_confirmed")).toEqual([]);
    // The seeded (pre-release) SE company registration and the other cars were never ticked: not in the list ...
    expect(todo.items.filter((i: { fleetId?: string; kind: string }) => i.fleetId === se.fleetId).map((i: { kind: string }) => i.kind)).toEqual(["licence_number_missing"]);
    expect(todo.total).toBe(todo.items.length);
    // ... and read approved_before (neutral) in the checks.
    const checks = (await call(app, "GET", `/admin/document-numbers?driverId=${se.ownerId}`, sup)).json().items;
    expect(checks.find((i: { field: string }) => i.field === "orgNumber")).toMatchObject({ documentType: "company_registration", state: "approved_before", documentStatus: "approved", value: DEFAULT_TEST_ACCOUNTS.fleet.orgNumber });
    expect(checks.find((i: { documentType: string }) => i.documentType === "taxi_traffic_permit")).toMatchObject({ state: "missing", documentStatus: "approved" });
    const otherCar = (await database.db.selectFrom("drivers").select("vehicle_id").where("phone", "=", DEFAULT_TEST_ACCOUNTS.drivers[1]!.phone).executeTakeFirstOrThrow()).vehicle_id!;
    expect((await call(app, "GET", `/admin/document-numbers?vehicleId=${otherCar}`, sup)).json().items).toEqual([expect.objectContaining({ state: "approved_before", documentStatus: "approved" })]);
    const theirs = (await call(app, "GET", "/admin/document-numbers/todo", other)).json();
    expect(theirs.items).toEqual([]);
    expect((await call(app, "GET", "/admin/document-numbers/todo?kind=licence_number_missing", sup)).json().items.every((i: { kind: string }) => i.kind === "licence_number_missing")).toBe(true);
  });
  it("a car plate edited after the tick is not confirmed again", async () => {
    await database.db.updateTable("vehicles").set({ plate: "TST 0010" }).where("vehicle_id", "=", se.vehicleId).execute();
    const items = (await call(app, "GET", `/admin/document-numbers?vehicleId=${se.vehicleId}`, sup)).json().items;
    expect(items).toEqual([expect.objectContaining({ documentType: "vehicle_registration", field: "plate", state: "not_confirmed", value: "TST 0010", documentStatus: "approved" })]);
    const todo = (await call(app, "GET", "/admin/document-numbers/todo?kind=plate_not_confirmed", sup)).json();
    expect(todo).toEqual({ items: [expect.objectContaining({ kind: "plate_not_confirmed", vehicleId: se.vehicleId, fleetId: se.fleetId, country: "SE" })], total: 1 });
    expect(withoutIds(todo)).not.toContain("TST");
    expect((await call(app, "GET", "/admin/document-numbers/todo?kind=plate_not_confirmed&country=FR", sup)).json()).toEqual({ items: [], total: 0 });
  });
  it("Fleet.licenceNumber: the owner and admins see it, a member does not", async () => {
    await database.db.updateTable("fleets").set({ licence_number: "TT 123-4567" }).where("fleet_id", "=", se.fleetId).execute();
    const owner = await call(app, "GET", "/driver/fleet", (await signIn(app, DEFAULT_TEST_ACCOUNTS.drivers[0]!.phone, "driver")).headers);
    expect(owner.statusCode, owner.body).toBe(200);
    expect(JSON.stringify(owner.json())).toContain("\"licenceNumber\":\"TT 123-4567\"");
    const member = await call(app, "GET", "/driver/fleet", (await signIn(app, DEFAULT_TEST_ACCOUNTS.drivers[1]!.phone, "driver")).headers);
    expect(member.statusCode, member.body).toBe(200);
    expect(member.body).not.toContain("licenceNumber");
    expect((await call(app, "GET", `/admin/fleets/${se.fleetId}`, sup)).json().fleet).toMatchObject({ licenceNumber: "TT 123-4567" });
    expect((await call(app, "GET", "/admin/fleets", sup)).json().items).toContainEqual(expect.objectContaining({ fleetId: se.fleetId, licenceNumber: "TT 123-4567" }));
  });
  it("other zone: 403 zone_out_of_scope on a driver's checks", async () => {
    expect((await call(app, "GET", `/admin/document-numbers?driverId=${fr.ownerId}`, other)).json()).toMatchObject({ reason: "zone_out_of_scope" });
  });
});

describe("PATCH /admin/fleets/{fleetId}/licence-number (edit with a reason)", () => {
  it("needs drivers.activate, a reason, the current version; keeps history; masks the audit", async () => {
    const fleet = await fleetOf(fr.fleetId);
    expect((await call(app, "PATCH", `/admin/fleets/${fr.fleetId}/licence-number`, viewer, { expectedVersion: fleet.version, licenceNumber: "EVTC1", reason: "Typo fixed" })).statusCode).toBe(403);
    expect((await call(app, "PATCH", `/admin/fleets/${fr.fleetId}/licence-number`, sup, { expectedVersion: fleet.version, licenceNumber: "EVTC1" })).statusCode).toBe(400);
    const stale = await call(app, "PATCH", `/admin/fleets/${fr.fleetId}/licence-number`, sup, { expectedVersion: fleet.version - 1, licenceNumber: "EVTC1", reason: "Typo fixed" });
    expect(stale.json()).toMatchObject({ code: "version_mismatch" });
    expect((await call(app, "PATCH", `/admin/fleets/${fr.fleetId}/licence-number`, other, { expectedVersion: fleet.version, licenceNumber: "EVTC1", reason: "Typo fixed" })).json()).toMatchObject({ reason: "zone_out_of_scope" });
    const ok = await call(app, "PATCH", `/admin/fleets/${fr.fleetId}/licence-number`, sup, { expectedVersion: fleet.version, licenceNumber: "evtc 0752 2000 2", reason: "Typo fixed" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ fleetId: fr.fleetId, licenceNumber: "EVTC 0752 2000 2", version: fleet.version + 1 });
    const history = await database.db.selectFrom("fleet_licence_number_history").selectAll().where("fleet_id", "=", fr.fleetId).orderBy("history_id").execute();
    expect(history.at(-1)).toMatchObject({ source: "admin_edit", reason: "Typo fixed", licence_number: "EVTC 0752 2000 2" });
    expect(await audits()).not.toContain("0752 2000");
  });
});

describe("supervisor rulings 2026-12-16", () => {
  it("a renewal needs the tick and the typed plate too", async () => {
    const renew = async (documentId: string) => {
      const file = await database.db.selectFrom("document_files").selectAll().where("document_id", "=", documentId).executeTakeFirstOrThrow();
      const renewalId = newId("doc", clock.now.getTime());
      await database.db.insertInto("document_renewals").values({ renewal_id: renewalId, document_id: documentId, status: "in_review", expires_at: null, file_name: "new.png", media_type: "image/png", file_size: 10, uploaded_at: clock.now, key_id: file.key_id, iv: file.iv, tag: file.tag, ciphertext: file.ciphertext, created_at: clock.now, updated_at: clock.now } as never).execute();
      return renewalId;
    };
    const kbis = (await database.db.selectFrom("documents").select("document_id").where("owner_id", "=", fr.ownerId).where("type", "=", "company_registration").executeTakeFirstOrThrow()).document_id;
    const r1 = await renew(kbis);
    expect((await review(r1, { decision: "approved", issuedAt: "2026-12-01T00:00:00Z" })).json()).toMatchObject({ reason: "org_number_confirm_required" });
    expect((await review(r1, { decision: "approved", issuedAt: "2026-12-01T00:00:00Z", confirm: { orgNumber: "987 654 321" }, ...FR_KBIS })).json()).toMatchObject({ reason: "org_number_changed" });
    expect((await review(r1, { decision: "approved", issuedAt: "2026-12-01T00:00:00Z", confirm: { orgNumber: "987654000" }, ...FR_KBIS })).statusCode).toBe(200);
    expect((await call(app, "GET", `/admin/document-numbers?driverId=${fr.ownerId}`, sup)).json().items.find((i: { field: string }) => i.field === "orgNumber")).toMatchObject({ documentType: "company_registration", state: "confirmed" });
    const reg = (await database.db.selectFrom("documents").select("document_id").where("owner_id", "=", se.vehicleId).where("type", "=", "vehicle_registration").executeTakeFirstOrThrow()).document_id;
    const r2 = await renew(reg);
    expect((await review(r2, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z" })).json()).toMatchObject({ reason: "plate_required" });
    expect((await review(r2, { decision: "approved", expiresAt: "2029-01-01T00:00:00Z", plate: "TST 0010" })).statusCode).toBe(200);
    expect((await call(app, "GET", "/admin/document-numbers/todo?kind=plate_not_confirmed", sup)).json().total).toBe(0);
  });
  it("an empty stored org number or plate is a clean 409 (org_number_missing / plate_missing), never a 500", async () => {
    // Both columns are NOT NULL (migrations 0011 fleets.org_number, 0007 vehicles.plate); an empty text is the only gap.
    const kbis = await inReview("driver", se.ownerId, "company_registration");
    await database.db.updateTable("fleets").set({ org_number: " " }).where("fleet_id", "=", se.fleetId).execute();
    const a = await review(kbis, { decision: "approved", confirm: { orgNumber: "559999-0001" }, ...SE_KBIS });
    expect(a.statusCode).toBe(409);
    expect(a.json()).toMatchObject({ reason: "org_number_missing" });
    await database.db.updateTable("fleets").set({ org_number: DEFAULT_TEST_ACCOUNTS.fleet.orgNumber }).where("fleet_id", "=", se.fleetId).execute();
    expect((await review(kbis, { decision: "approved", confirm: { orgNumber: DEFAULT_TEST_ACCOUNTS.fleet.orgNumber }, ...SE_KBIS })).statusCode).toBe(200);
    const car = (await database.db.selectFrom("drivers").select("vehicle_id").where("phone", "=", DEFAULT_TEST_ACCOUNTS.drivers[2]!.phone).executeTakeFirstOrThrow()).vehicle_id!;
    const reg = await inReview("vehicle", car, "vehicle_registration");
    await database.db.updateTable("vehicles").set({ plate: "" }).where("vehicle_id", "=", car).execute();
    const b = await review(reg, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "TST 003" });
    expect(b.statusCode).toBe(409);
    expect(b.json()).toMatchObject({ reason: "plate_missing" });
    await database.db.updateTable("vehicles").set({ plate: "TST 003" }).where("vehicle_id", "=", car).execute();
    expect((await review(reg, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "TST 003" })).statusCode).toBe(200);
  });
  it("the licence number edit cannot clear the number: empty / blank is 400 invalid_licence_number", async () => {
    const fleet = await fleetOf(se.fleetId);
    for (const licenceNumber of ["", "   "]) {
      const res = await call(app, "PATCH", `/admin/fleets/${se.fleetId}/licence-number`, sup, { expectedVersion: fleet.version, licenceNumber, reason: "Try to clear" });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ reason: "invalid_licence_number" });
    }
    expect((await fleetOf(se.fleetId)).licence_number).toBe(fleet.licence_number);
  });
  it("an already-approved company without a number stays online-able: no activation or expiry blocker", async () => {
    await database.db.updateTable("fleets").set({ licence_number: null }).where("fleet_id", "=", se.fleetId).execute();
    const owner = await database.db.selectFrom("drivers").select(["driver_id", "country", "account_type"]).where("driver_id", "=", se.ownerId).executeTakeFirstOrThrow();
    expect(await activationBlockers(database.db, owner, clock.now)).toEqual([]);
    expect(await expiredBlockers(database.db, owner, clock.now)).toEqual([]);
    expect((await database.db.selectFrom("documents").select("status").where("owner_id", "=", se.ownerId).where("type", "=", "taxi_traffic_permit").executeTakeFirstOrThrow()).status).toBe("approved");
  });
  it("a licence number written by a review raises Fleet.version: a fleet page with the old version gets a clean version_mismatch", async () => {
    const before = await fleetOf(se.fleetId);
    const id = await inReview("driver", se.ownerId, "taxi_traffic_permit");
    expect((await review(id, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", licenceNumber: "TT 999" })).statusCode).toBe(200);
    expect((await fleetOf(se.fleetId)).version).toBe(before.version + 1);
    const stale = await call(app, "POST", `/admin/fleets/${se.fleetId}/review`, sup, { expectedVersion: before.version, decision: "approved" });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "version_mismatch" });
    expect((await call(app, "PATCH", `/admin/fleets/${se.fleetId}/licence-number`, sup, { expectedVersion: before.version, licenceNumber: "TT 1", reason: "Old page" })).json()).toMatchObject({ code: "version_mismatch" });
    expect((await call(app, "POST", `/admin/fleets/${se.fleetId}/review`, sup, { expectedVersion: before.version + 1, decision: "approved" })).statusCode).toBe(200);
  });
});

/** A French VAT number for a SIREN: FR + key + SIREN, key = (12 + 3 × (SIREN mod 97)) mod 97. */
const frVat = (siren: string) => `FR${String((12 + 3 * (Number(siren) % 97)) % 97).padStart(2, "0")}${siren}`;
const history = (fleetId: string) => database.db.selectFrom("seller_details_history").select(["reason"]).where("subject_id", "=", fleetId).execute();

describe("P1d-2: VAT and address typed beside the document (stored only through sellerDetails)", () => {
  it("FR Kbis: org tick + address + VAT in ONE approval: one Fleet.version bump, one seller-details history row, the tick; the same values again change nothing", async () => {
    // A real SIREN shape (Luhn) so the VAT number can be checked against it.
    await database.db.updateTable("fleets").set({ org_number: "732 829 320", address: "Ancienne adresse 1, 75002 Paris", vat_registered: null, vat_number: null, vat_registered_from: null }).where("fleet_id", "=", fr.fleetId).execute();
    const before = await fleetOf(fr.fleetId);
    const rowsBefore = (await history(fr.fleetId)).length;
    const id = await inReview("driver", fr.ownerId, "company_registration");
    const body = { decision: "approved", issuedAt: "2026-12-01T00:00:00Z", confirm: { orgNumber: before.org_number }, address: "2 avenue de Lyon, 69001 Lyon", vat: { registered: true, number: frVat(before.org_number.replace(/\D/g, "")) } };
    const res = await review(id, body);
    expect(res.statusCode, res.body).toBe(200);
    const after = await fleetOf(fr.fleetId);
    expect(after.version).toBe(before.version + 1);
    expect([after.address, after.vat_registered, after.vat_number]).toEqual(["2 avenue de Lyon, 69001 Lyon", true, frVat(before.org_number.replace(/\D/g, ""))]);
    const rows = await history(fr.fleetId);
    expect(rows).toHaveLength(rowsBefore + 1);
    expect(rows.map((r) => r.reason)).toContain(`Document review: company_registration ${id}`);
    expect(await database.db.selectFrom("document_confirmations").select("field").where("document_id", "=", id).execute()).toEqual([{ field: "org_number" }]);
    // The same values again (a renewal or a second upload): no bump, no history row.
    await inReview("driver", fr.ownerId, "company_registration");
    expect((await review(id, body)).statusCode).toBe(200);
    expect((await fleetOf(fr.fleetId)).version).toBe(after.version);
    expect(await history(fr.fleetId)).toHaveLength(rowsBefore + 1);
    const items = (await call(app, "GET", `/admin/document-numbers?driverId=${fr.ownerId}`, sup)).json().items as Array<{ field: string; state: string }>;
    expect(items.filter((i) => i.field === "vat" || i.field === "address").map((i) => i.state)).toEqual(["recorded", "recorded"]);
  });
  it("FR Kbis: a refusal of the seller-details writer passes unchanged and NOTHING is written (no tick, no fleet change, document still in review)", async () => {
    const before = await fleetOf(fr.fleetId);
    const id = await inReview("driver", fr.ownerId, "company_registration");
    const tickBefore = await database.db.selectFrom("document_confirmations").select("confirmed_at").where("document_id", "=", id).executeTakeFirst();
    const base = { decision: "approved", issuedAt: "2026-12-01T00:00:00Z", confirm: { orgNumber: before.org_number }, address: "3 rue Neuve, 69001 Lyon" };
    const mismatch = await review(id, { ...base, vat: { registered: true, number: frVat("552100554") } });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json()).toMatchObject({ code: "invalid_request", reason: "vat_org_mismatch" });
    expect((await review(id, { ...base, vat: { registered: true } })).json()).toMatchObject({ code: "invalid_request", reason: "vat_number_required" });
    expect((await review(id, { ...base, vat: { registered: false, number: frVat("732829320") } })).json()).toMatchObject({ code: "invalid_request", reason: "vat_number_without_registration" });
    expect((await review(id, { ...base, vat: { registered: true, number: "FR00" } })).json()).toMatchObject({ code: "invalid_request", reason: "invalid_vat_number" });
    expect((await review(id, { ...base, address: " ", vat: { registered: false } })).json()).toMatchObject({ code: "invalid_request", reason: "address_required" });
    expect((await review(id, { decision: "approved", issuedAt: "2026-12-01T00:00:00Z", confirm: { orgNumber: before.org_number }, address: "x 1" })).json()).toMatchObject({ code: "invalid_request", reason: "vat_required" });
    const after = await fleetOf(fr.fleetId);
    expect([after.version, after.address, after.vat_number]).toEqual([before.version, before.address, before.vat_number]);
    expect((await database.db.selectFrom("document_confirmations").select("confirmed_at").where("document_id", "=", id).executeTakeFirst())).toEqual(tickBefore);
    expect((await database.db.selectFrom("documents").select("status").where("document_id", "=", id).executeTakeFirstOrThrow()).status).toBe("in_review");
    expect((await review(id, { ...base, vat: { registered: false } })).statusCode).toBe(200);
  });
  it("SE: the Kbis takes the address (no VAT: 400 field_not_for_type); the F-skattsedel (tax_settings) takes the VAT answer only", async () => {
    await database.db.updateTable("fleets").set({ org_number: "556036-0793" }).where("fleet_id", "=", se.fleetId).execute();
    const kbis = await inReview("driver", se.ownerId, "company_registration");
    const org = (await fleetOf(se.fleetId)).org_number;
    expect((await review(kbis, { decision: "approved", confirm: { orgNumber: org } })).json()).toMatchObject({ code: "invalid_request", reason: "address_required" });
    expect((await review(kbis, { decision: "approved", confirm: { orgNumber: org }, ...SE_KBIS, vat: { registered: false } })).json()).toMatchObject({ code: "invalid_request", reason: "field_not_for_type" });
    expect((await review(kbis, { decision: "approved", confirm: { orgNumber: org }, ...SE_KBIS })).statusCode).toBe(200);
    const fskatt = await inReview("driver", se.ownerId, "tax_settings");
    expect((await review(fskatt, { decision: "approved" })).json()).toMatchObject({ code: "invalid_request", reason: "vat_required" });
    expect((await review(fskatt, { decision: "approved", vat: { registered: true }, address: "x" })).json()).toMatchObject({ code: "invalid_request", reason: "field_not_for_type" });
    expect((await review(fskatt, { decision: "approved", vat: { registered: true } })).json()).toMatchObject({ code: "invalid_request", reason: "vat_number_required" });
    const before = await fleetOf(se.fleetId);
    const ok = await review(fskatt, { decision: "approved", vat: { registered: true, number: "SE556036079301" } });
    expect(ok.statusCode, ok.body).toBe(200);
    const after = await fleetOf(se.fleetId);
    expect([after.vat_registered, after.vat_number, after.version]).toEqual([true, "SE556036079301", before.version + 1]);
    const items = (await call(app, "GET", `/admin/document-numbers?driverId=${se.ownerId}`, sup)).json().items as Array<{ field: string; state: string; documentType: string }>;
    expect(items.find((i) => i.field === "vat")).toMatchObject({ documentType: "tax_settings", state: "recorded" });
    expect(items.find((i) => i.field === "address")).toMatchObject({ documentType: "company_registration", state: "recorded" });
    // A plate or a licence number sent on another type is not for it either.
    const ins = await inReview("vehicle", se.vehicleId, "insurance");
    expect((await review(ins, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "TST 001" })).json()).toMatchObject({ reason: "field_not_for_type" });
  });
  it("the F-skattsedel of an account without a company is 409 no_company (the fleet is found by its owner account)", async () => {
    const member = (await database.db.selectFrom("drivers").select("driver_id").where("phone", "=", DEFAULT_TEST_ACCOUNTS.drivers[1]!.phone).executeTakeFirstOrThrow()).driver_id;
    const ownerDoc = await database.db.selectFrom("documents").innerJoin("document_files", "document_files.document_id", "documents.document_id").selectAll("document_files").where("documents.owner_id", "=", se.ownerId).where("documents.type", "=", "tax_settings").executeTakeFirstOrThrow();
    const id = newId("doc", clock.now.getTime());
    await database.db.insertInto("documents").values({ document_id: id, driver_id: member, owner_kind: "driver", owner_id: member, type: "tax_settings", status: "in_review", file_name: "f.png", media_type: "image/png", file_size: 10, uploaded_at: clock.now, created_at: clock.now, updated_at: clock.now } as never).execute();
    await database.db.insertInto("document_files").values({ ...ownerDoc, document_id: id } as never).execute();
    const res = await review(id, { decision: "approved", vat: { registered: false } });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: "invalid_transition", reason: "no_company" });
  });
});

describe("account erase of the fleet owner (rule of sellerDetails.erase)", () => {
  it("a one-person fleet loses its licence number and its history numbers; its documents and their ticks are deleted; a fleet with members keeps them", async () => {
    // His car's registration ticked too (value = the plate).
    const carReg = await inReview("vehicle", fr.vehicleId, "vehicle_registration");
    expect((await review(carReg, { decision: "approved", expiresAt: "2028-01-01T00:00:00Z", plate: "AB-123-CD" })).statusCode).toBe(200);
    const docs = await database.db.selectFrom("documents").select(["document_id", "owner_kind"]).where("driver_id", "=", fr.ownerId).execute();
    const docIds = docs.map((d) => d.document_id);
    expect(docs).toContainEqual({ document_id: carReg, owner_kind: "vehicle" });
    const ticks = await database.db.selectFrom("document_confirmations").select(["document_id", "field"]).where("document_id", "in", docIds).execute();
    expect(ticks.map((r) => r.field).sort()).toEqual(["org_number", "plate"]);
    // The real account erase (accounts/deletion.ts): documents rows are DELETED, so their confirmations go (ON DELETE CASCADE).
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-FR", version: 99, document: JSON.stringify({ country: "FR", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: clock.now, published_by: null })
      .onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet({ document: JSON.stringify({ country: "FR", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }) })).execute();
    await database.db.updateTable("drivers").set({ deletion_requested_at: new Date(clock.now.getTime() - 31 * 86_400_000) }).where("driver_id", "=", fr.ownerId).execute();
    const run = await eraseDueAccounts(database.db, clock.now);
    expect(run.erased, JSON.stringify(run)).toBeGreaterThanOrEqual(1);
    expect(await database.db.selectFrom("documents").select("document_id").where("document_id", "in", docIds).execute()).toEqual([]);
    expect(await database.db.selectFrom("document_confirmations").select("document_id").where("document_id", "in", docIds).execute()).toEqual([]);
    expect((await fleetOf(fr.fleetId)).licence_number).toBeNull();
    const rows = await database.db.selectFrom("fleet_licence_number_history").selectAll().where("fleet_id", "=", fr.fleetId).execute();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.licence_number === null && r.erased && r.reason === null)).toBe(true);
    expect((await fleetOf(fr.fleetId)).licence_number_updated_at).toBeNull();
    // A fleet with members (SE): the real erase of its owner; no tick of his documents survives, the company keeps its number.
    await database.db.updateTable("fleets").set({ licence_number: "TT 1" }).where("fleet_id", "=", se.fleetId).execute();
    const seDocs = (await database.db.selectFrom("documents").select("document_id").where("driver_id", "=", se.ownerId).execute()).map((d) => d.document_id);
    expect(await database.db.selectFrom("document_confirmations").select("document_id").where("document_id", "in", seDocs).execute()).not.toHaveLength(0);
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: clock.now, published_by: null })
      .onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet({ document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }) })).execute();
    await database.db.updateTable("drivers").set({ deletion_requested_at: new Date(clock.now.getTime() - 31 * 86_400_000) }).where("driver_id", "=", se.ownerId).execute();
    expect((await eraseDueAccounts(database.db, clock.now)).erased).toBeGreaterThanOrEqual(1);
    expect(await database.db.selectFrom("document_confirmations").select("document_id").where("document_id", "in", seDocs).execute()).toEqual([]);
    expect((await fleetOf(se.fleetId)).licence_number).toBe("TT 1");
    // The function alone is a no-op for a fleet with members.
    await database.db.transaction().execute((trx) => eraseFleetDocumentNumbers(trx, se.ownerId));
    expect((await fleetOf(se.fleetId)).licence_number).toBe("TT 1");
  });
});
