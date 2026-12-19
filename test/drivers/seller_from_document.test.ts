import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import type { Principal } from "../../src/auth/guard.js";
import { loadFleet } from "../../src/drivers/fleets.js";
import { recordSellerDetailsFromDocument, validateSellerDetailsFromDocument } from "../../src/drivers/sellerDetails.js";
import { ApiError } from "../../src/http/errors.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { approveFleetDocuments, signup } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.226 P1b step 2G (contract.json#sellerDetails.adminWrite; Fable / 4th Fable 2026-12-17): the thin wrapper
 * P1d's document review calls — recordSellerDetailsFromDocument records address / VAT answer / VAT number from a document
 * through the ONE writer (saveFleetSellerDetails): the caller's transaction, refusals before any write, a no-op when
 * nothing changes (no version bump, no history row), the reason "Document review: <type> <documentId>". And the pure
 * validateSellerDetailsFromDocument P1d's hook can call first.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-17T10:00:00Z") };
let admin: Principal;
let fleetId = "";
let documentId = "";
const db = () => database.db;
const history = () => db().selectFrom("seller_details_history").selectAll().where("subject_id", "=", fleetId).orderBy("at").orderBy("change_id").execute();

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const sup = await adminSession(app, database.db, "super", { now: clock.now });
  admin = { actor: "admin", subjectId: sup.adminId, sessionId: "s", zones: ["*"], role: "super", perms: ["drivers.activate", "drivers.viewSensitive"] } as Principal;
  const h = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  const res = await call(app, "POST", "/driver/onboarding", h, signup({
    firstName: "Doc", lastName: "Test", dateOfBirth: "1988-04-01", email: "doc@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "fleet", termsAccepted: true,
    company: { name: "Doc AB", orgNumber: "556036-0793", address: "Gatan 1, 111 22 Stockholm" },
  }));
  expect(res.statusCode, res.body).toBe(200);
  fleetId = res.json().fleet.fleetId;
  await approveFleetDocuments(db(), res.json().driverId);
  documentId = (await db().selectFrom("documents").select("document_id").where("driver_id", "=", res.json().driverId).where("type", "=", "tax_settings").executeTakeFirstOrThrow()).document_id;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("v0.18.226 step 2G: seller details from a document (for P1d)", () => {
  it("validate (pure): ok with the fields that change; the refusals with their reason", async () => {
    const fleet = await loadFleet(db(), fleetId);
    expect(validateSellerDetailsFromDocument(fleet, { vatRegistered: true, vatNumber: "se 5560 3607 9301" }, "2026-12-17")).toEqual({ ok: true, changed: ["vatRegistered", "vatRegisteredFrom", "vatNumber"] });
    expect(validateSellerDetailsFromDocument(fleet, { address: "Gatan 1, 111 22 Stockholm" }, "2026-12-17")).toEqual({ ok: true, changed: [] });
    for (const [values, reason] of [
      [{ vatNumber: "SE556036079302" }, "invalid_vat_number"],
      [{ vatNumber: "SE556677889901" }, "vat_org_mismatch"],
      [{ vatRegistered: true }, "vat_number_required"],
      [{ vatRegistered: false, vatNumber: "SE556036079301" }, "vat_number_without_registration"],
      [{ address: "  " }, "fleet_address_required"],
    ] as const) {
      expect(validateSellerDetailsFromDocument(fleet, values, "2026-12-17"), reason).toEqual({ ok: false, reason, status: 400, code: "invalid_request" });
    }
  });

  it("in the caller's transaction: a rollback leaves nothing written", async () => {
    const before = await loadFleet(db(), fleetId);
    await expect(db().transaction().execute(async (trx) => {
      await recordSellerDetailsFromDocument(trx, fleetId, { vatRegistered: false }, admin, documentId, clock.now);
      throw new Error("outer rollback");
    })).rejects.toThrow("outer rollback");
    const after = await loadFleet(db(), fleetId);
    expect({ v: after.version, r: after.vat_registered }).toEqual({ v: before.version, r: before.vat_registered });
    expect(await history()).toHaveLength(0);
  });

  it("refuses before any write (yes without a number), with the 400 reason", async () => {
    const before = await loadFleet(db(), fleetId);
    const refused = await db().transaction().execute((trx) => recordSellerDetailsFromDocument(trx, fleetId, { vatRegistered: true }, admin, documentId, clock.now)).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 400, code: "invalid_request", options: { reason: "vat_number_required" } });
    expect((await loadFleet(db(), fleetId)).version).toBe(before.version);
    expect(await history()).toHaveLength(0);
  });

  it("records through the one writer: version, history reason with the document, audit; the same again is a no-op", async () => {
    const before = await loadFleet(db(), fleetId);
    const view = await db().transaction().execute((trx) => recordSellerDetailsFromDocument(trx, fleetId, { vatRegistered: true, vatNumber: "SE556036079301" }, admin, documentId, clock.now));
    expect(view).toMatchObject({ vatRegistered: true, vatNumber: "SE556036079301", version: before.version + 1 });
    const rows = await history();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ changed_by: "admin", admin_id: admin.subjectId, reason: `Document review: tax_settings ${documentId}` });
    const audits = await db().selectFrom("admin_audit").selectAll().where("action", "=", "fleet.seller_details").where("target_id", "=", fleetId).execute();
    expect(audits).toHaveLength(1);
    // A renewal approval with the same values: no version bump, no history row, no audit.
    await db().transaction().execute((trx) => recordSellerDetailsFromDocument(trx, fleetId, { vatRegistered: true, vatNumber: "se556036079301" }, admin, documentId, clock.now));
    await db().transaction().execute((trx) => recordSellerDetailsFromDocument(trx, fleetId, {}, admin, documentId, clock.now));
    expect((await loadFleet(db(), fleetId)).version).toBe(before.version + 1);
    expect(await history()).toHaveLength(1);
    expect(await db().selectFrom("admin_audit").selectAll().where("action", "=", "fleet.seller_details").where("target_id", "=", fleetId).execute()).toHaveLength(1);
  });
});
