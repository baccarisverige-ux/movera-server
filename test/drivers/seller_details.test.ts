import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { contract } from "../../src/contract/contract.js";
import { normaliseOrgNumber, normaliseVatNumber } from "../../src/drivers/sellerDetails.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { recordVatAnswer, signup } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.226 P1b (contract.json#sellerDetails; fix-plan step 10, owner 2026-12-16: the seller of a ride is the
 * driver's fleet (company); seller details are required for a new fleet approval; VAT stays optional): the per-country
 * checks with the contract's examples, the owner's and admin's company-details writes (fill an empty address only,
 * VAT answer and number, optimistic version, reason, audit with the last 4 only, full history for drivers.viewSensitive),
 * a member reads only, the VAT number at sign-up and Start my own company, the address needed for a NEW approval
 * (approved fleets never blocked), Fleet.addressMissing, the list filter, and the reminder for apps on 0.18.226+.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-16T10:00:00Z") };
let sup: { headers: Record<string, string>; adminId: string };
let viewer: { headers: Record<string, string> };
let compliance: { headers: Record<string, string> };
const H: Record<string, Record<string, string>> = {};
const ID: Record<string, string> = {};
const FLEET: Record<string, string> = {};
const db = () => database.db;
const NEW = "0.18.226";
const OLD = "0.18.225";
type Example = { country: string; input: string; canonical?: string | null; orgNumber?: string; result?: string };
const SD = (contract as unknown as { sellerDetails: { examples: { orgNumber: Example[]; vatNumber: Example[] } } }).sellerDetails;

const fleetOf = async (who: string, headers = sup.headers) => (await call(app, "GET", `/admin/fleets/${FLEET[who]}`, headers)).json().fleet;
const adminPut = async (who: string, body: Record<string, unknown>, headers = sup.headers) =>
  call(app, "PUT", `/admin/fleets/${FLEET[who]}/seller-details`, headers, { expectedVersion: (await fleetOf(who)).version, ...body });
/** Step 2G: what the admin records from the company's documents (the only write). */
const RECORD = "From the company's documents";
const record = async (who: string, body: Record<string, unknown>) => adminPut(who, { ...body, reason: RECORD });
const kinds = async (who: string, version?: string) =>
  (await call(app, "GET", "/driver/reminders", { ...H[who]!, ...(version ? { "x-contract-version": version } : {}) })).json() as { items: Array<{ kind: string; level: string; fix?: { target: string } }>; blocksOnline: number };
const emptyAddress = (who: string) => db().updateTable("fleets").set({ address: "" }).where("fleet_id", "=", FLEET[who]!).execute();
const addCar = (who: string, plate: string) => call(app, "POST", "/driver/vehicles", H[who]!, { make: "Volvo", model: "V60", color: "Black", seats: 4, year: 2022, plate, fuel: "hybrid" });

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = await adminSession(app, database.db, "super", { now: clock.now });
  viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
  compliance = await adminSession(app, database.db, "compliance", { now: clock.now });
  const people = [
    ["se", 0, "SE", "stockholm_lan", "fleet", "556036-0793"],
    ["fr", 1, "FR", "paris", "fleet", "73282932000074"],
    ["member", 2, "SE", "stockholm_lan", "driver", null],
    ["approved", 3, "SE", "stockholm_lan", "fleet", "556677-8899"],
  ] as const;
  for (const [who, phone, country, cityId, accountType, orgNumber] of people) {
    H[who] = (await signIn(app, TEST_PHONES[phone]!, "driver")).headers;
    const res = await call(app, "POST", "/driver/onboarding", H[who]!, signup({
      firstName: who, lastName: "Test", dateOfBirth: "1988-04-01", email: `${who}@example.se`, country, cityId, language: country === "FR" ? "fr" : "sv", accountType, termsAccepted: true,
      ...(orgNumber ? { company: { name: `${who} Trafik`, orgNumber, address: "Gatan 1, 111 22 Stockholm" } } : {}),
    }));
    expect(res.statusCode, res.body).toBe(200);
    ID[who] = res.json().driverId;
    if (accountType === "fleet") FLEET[who] = res.json().fleet.fleetId;
  }
  // The member is in the Swedish fleet (the invitation flow is tested elsewhere).
  FLEET["member"] = FLEET["se"]!;
  await db().updateTable("drivers").set({ fleet_id: FLEET["se"]! }).where("driver_id", "=", ID["member"]!).execute();
  // "approved": a fleet approved before v0.18.226 whose address is empty (the column defaults to '').
  expect((await addCar("approved", "SD 900")).statusCode).toBe(201);
  // Approved before the VAT answer existed: answered for the approval, then unanswered again like an old company.
  await recordVatAnswer(db(), FLEET["approved"]!);
  expect((await call(app, "POST", `/admin/fleets/${FLEET["approved"]}/review`, sup.headers, { expectedVersion: (await fleetOf("approved")).version, decision: "approved", note: "ok" })).statusCode).toBe(200);
  await db().updateTable("fleets").set({ vat_registered: null }).where("fleet_id", "=", FLEET["approved"]!).execute();
  await emptyAddress("approved");
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("v0.18.226 seller details: the per-country rules", () => {
  it("every org-number example of the contract normalises as written", () => {
    for (const e of SD.examples.orgNumber) expect(normaliseOrgNumber(e.input, e.country), JSON.stringify(e)).toBe(e.canonical);
  });
  it("every VAT-number example of the contract gives its result", () => {
    for (const e of SD.examples.vatNumber) {
      expect(normaliseVatNumber(e.input, e.country, e.orgNumber ?? null), JSON.stringify(e)).toEqual(e.result === "ok" ? { ok: true, value: e.canonical } : { ok: false, reason: e.result });
    }
    expect(normaliseVatNumber("  ", "SE", null)).toEqual({ ok: true, value: null });
    // A stored org number is compared by its digits only, never re-checked (a 12-digit SE form too).
    expect(normaliseVatNumber("SE556036079301", "SE", "16 556036-0793")).toEqual({ ok: true, value: "SE556036079301" });
  });
});

describe("v0.18.226 seller details: the fleet owner reads only (step 2G)", () => {
  it("owner and member read the details; there is no owner write", async () => {
    const owner = (await call(app, "GET", "/driver/fleet", H["se"]!)).json().fleet;
    expect(owner).toMatchObject({ name: "se Trafik", orgNumber: "556036-0793", address: "Gatan 1, 111 22 Stockholm", vatUnknown: true });
    const member = (await call(app, "GET", "/driver/fleet", H["member"]!)).json().fleet;
    expect(member).toMatchObject({ name: "se Trafik", orgNumber: "556036-0793", address: "Gatan 1, 111 22 Stockholm" });
    for (const as of ["se", "member"]) {
      const put = await call(app, "PUT", "/driver/fleet/seller-details", H[as]!, { expectedVersion: (await fleetOf("se")).version, vatRegistered: false });
      expect(put.statusCode, as).toBe(404);
    }
    expect((await fleetOf("se")).vatUnknown).toBe(true);
  });

  it("sign-up and Start my own company no longer take a VAT number: the answer stays for the admin", async () => {
    const h = (await signIn(app, TEST_PHONES[4]!, "driver")).headers;
    const signed = await call(app, "POST", "/driver/onboarding", h, signup({
      firstName: "Vat", lastName: "Test", dateOfBirth: "1988-04-01", email: "vat@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "fleet", termsAccepted: true,
      company: { name: "Vat AB", orgNumber: "556677-8899", address: "Gatan 2", vatNumber: "SE556677889901" },
    }));
    expect(signed.statusCode, signed.body).toBe(200);
    const fleet = (await call(app, "GET", "/driver/fleet", h)).json().fleet;
    expect(fleet.vatNumber).toBeUndefined();
    expect(fleet.vatUnknown).toBe(true);
    // A start-company fleet whose address is empty is not approved either (the same admin approve action).
    const d = (await signIn(app, TEST_PHONES[5]!, "driver")).headers;
    const own = await call(app, "POST", "/driver/onboarding", d, signup({ firstName: "Own", lastName: "Car", dateOfBirth: "1988-04-01", email: "own@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "driver", termsAccepted: true }));
    expect(own.statusCode, own.body).toBe(200);
    const ok = await call(app, "POST", "/driver/fleet/start-company", d, { expectedVersion: own.json().version, company: { name: "Own Car AB", orgNumber: "556036-0793", address: "Vägen 3", vatNumber: "SE556036079301" } });
    expect(ok.statusCode, ok.body).toBe(200);
    const started = (await call(app, "GET", "/driver/fleet", d)).json().fleet;
    expect(started.vatNumber).toBeUndefined();
    expect(started.vatUnknown).toBe(true);
    await db().updateTable("fleets").set({ address: "" }).where("fleet_id", "=", started.fleetId).execute();
    expect((await call(app, "POST", "/driver/vehicles", d, { make: "Volvo", model: "V60", color: "Black", seats: 4, year: 2022, plate: "SD 902", fuel: "hybrid" })).statusCode).toBe(201);
    const version = (await call(app, "GET", `/admin/fleets/${started.fleetId}`, sup.headers)).json().fleet.version;
    const refused = await call(app, "POST", `/admin/fleets/${started.fleetId}/review`, sup.headers, { expectedVersion: version, decision: "approved", note: "ok" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().reason).toBe("fleet_address_missing");
  });

  it("no company-details reminder to the owner (address or VAT), whatever the app version", async () => {
    await emptyAddress("fr");
    for (const who of ["fr", "approved", "member"]) {
      for (const v of [undefined, OLD, NEW]) {
        const kindsNow = (await kinds(who, v)).items.map((i) => i.kind);
        expect(kindsNow, `${who} ${v}`).not.toContain("fleet_address_missing");
        expect(kindsNow, `${who} ${v}`).not.toContain("fleet_vat_unknown");
      }
    }
    await db().updateTable("fleets").set({ address: "1 rue de Rivoli, 75001 Paris" }).where("fleet_id", "=", FLEET["fr"]!).execute();
  });
});

describe("v0.18.226 seller details: the admin records them from the documents", () => {
  it("sets the VAT answer and number, canonical, with the version, a history row and the audit (last 4 only)", async () => {
    const before = await fleetOf("se");
    expect(before.vatNumber).toBeUndefined();
    expect(before.vatRegistered).toBeUndefined();
    const set = await record("se", { vatNumber: "se 5560 3607 9301" });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toMatchObject({ fleetId: FLEET["se"], vatNumber: "SE556036079301", vatRegistered: true, vatRegisteredFrom: "2026-12-16", version: before.version + 1 });
    expect(set.json().vatUnknown).toBeUndefined();
    const member = (await call(app, "GET", "/driver/fleet", H["member"]!)).json().fleet;
    expect(member).toMatchObject({ vatNumber: "SE556036079301", vatRegistered: true });
    const stale = await call(app, "PUT", `/admin/fleets/${FLEET["se"]}/seller-details`, sup.headers, { expectedVersion: before.version, vatRegistered: false, reason: RECORD });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "version_mismatch", projection: { vatNumber: "SE556036079301" } });
    // The same again changes nothing: no new version, no new history row.
    expect((await record("se", { vatNumber: "SE556036079301" })).json().version).toBe(before.version + 1);
    const no = await record("se", { vatRegistered: false });
    expect(no.json()).toMatchObject({ vatRegistered: false, version: before.version + 2 });
    expect(no.json().vatNumber).toBeUndefined();
    const rows = await db().selectFrom("seller_details_history").selectAll().where("subject_id", "=", FLEET["se"]!).orderBy("at").orderBy("change_id").execute();
    expect(rows.map((r) => [r.changed_by, r.admin_id, r.reason, r.before, r.after])).toEqual([
      ["admin", sup.adminId, RECORD, { address: "Gatan 1, 111 22 Stockholm", vatRegistered: null, vatRegisteredFrom: null, vatNumber: null }, { address: "Gatan 1, 111 22 Stockholm", vatRegistered: true, vatRegisteredFrom: "2026-12-16", vatNumber: "SE556036079301" }],
      ["admin", sup.adminId, RECORD, { address: "Gatan 1, 111 22 Stockholm", vatRegistered: true, vatRegisteredFrom: "2026-12-16", vatNumber: "SE556036079301" }, { address: "Gatan 1, 111 22 Stockholm", vatRegistered: false, vatRegisteredFrom: "2026-12-16", vatNumber: null }],
    ]);
    const audit = await db().selectFrom("admin_audit").selectAll().where("action", "=", "fleet.seller_details").where("target_id", "=", FLEET["se"]!).orderBy("at").execute();
    expect(audit[0]!.detail).toEqual({ reason: RECORD, fields: ["vatRegistered", "vatRegisteredFrom", "vatNumber"], vatNumberEnd: "9301" });
    for (const secret of ["556036", "Gatan 1"]) expect(JSON.stringify(audit.map((a) => a.detail))).not.toContain(secret);
  });

  it("refuses with the contract reasons, never echoing the number; reason and permissions", async () => {
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ vatNumber: "SE556036079302" }, 400, "invalid_vat_number"],
      [{ vatNumber: "SE556677889901" }, 400, "vat_org_mismatch"],
      [{ vatRegistered: true }, 400, "vat_number_required"],
      [{ vatRegistered: true, vatNumber: "" }, 400, "vat_number_required"],
      [{ vatRegistered: false, vatNumber: "SE556036079301" }, 400, "vat_number_without_registration"],
      [{ address: "   " }, 400, "fleet_address_required"],
    ];
    for (const [body, status, reason] of cases) {
      const res = await record("se", body);
      expect(res.statusCode, reason).toBe(status);
      expect(res.json().reason).toBe(reason);
      expect(res.body).not.toContain("556036");
      expect(res.body).not.toContain("556677");
    }
    expect((await record("se", {})).json().reason).toBe("invalid_body");
    expect((await record("se", { orgNumber: "556036-0793" })).json().reason).toBe("invalid_body");
    expect((await record("se", { name: "New name" })).json().reason).toBe("invalid_body");
    expect((await adminPut("se", { vatNumber: "SE556036079301" })).statusCode).toBe(400);
    expect((await adminPut("se", { vatNumber: "SE556036079301", reason: "  " })).json().reason).toBe("reason_required");
    expect((await adminPut("se", { vatNumber: "SE556036079301", reason: RECORD }, viewer.headers)).statusCode).toBe(403);
    expect((await call(app, "GET", `/admin/fleets/${FLEET["se"]}/seller-details/history`, viewer.headers)).statusCode).toBe(403);
    const history = await call(app, "GET", `/admin/fleets/${FLEET["se"]}/seller-details/history`, compliance.headers);
    expect(history.statusCode, history.body).toBe(200);
    expect(history.json().items.every((i: { by: string; adminId: string }) => i.by === "admin" && i.adminId === sup.adminId)).toBe(true);
  });

  it("a French fleet: the French VAT key against the SIREN of its SIRET", async () => {
    expect((await record("fr", { vatNumber: "FR45732829320" })).json().reason).toBe("invalid_vat_number");
    expect((await record("fr", { vatNumber: "FR40303265045" })).json().reason).toBe("vat_org_mismatch");
    const ok = await record("fr", { vatNumber: "fr 44 732 829 320" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().vatNumber).toBe("FR44732829320");
  });

  it("fills or changes the address (normalised)", async () => {
    await emptyAddress("fr");
    expect((await fleetOf("fr")).addressMissing).toBe(true);
    const filled = await record("fr", { address: "  1 rue de  Rivoli, 75001 Paris " });
    expect(filled.statusCode, filled.body).toBe(200);
    expect(filled.json().address).toBe("1 rue de Rivoli, 75001 Paris");
    expect(filled.json().addressMissing).toBeUndefined();
    expect((await record("fr", { address: "2 rue de Rivoli, 75001 Paris" })).json().address).toBe("2 rue de Rivoli, 75001 Paris");
  });

  it("a NEW approval needs the address; an approved fleet is never blocked; the list filter finds both", async () => {
    await emptyAddress("se");
    expect(await fleetOf("se")).toMatchObject({ addressMissing: true, status: "pending" });
    expect((await addCar("se", "SD 901")).statusCode).toBe(201);
    const refused = await call(app, "POST", `/admin/fleets/${FLEET["se"]}/review`, sup.headers, { expectedVersion: (await fleetOf("se")).version, decision: "approved", note: "ok" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "invalid_transition", reason: "fleet_address_missing", projection: { addressMissing: true } });
    const missing = (await call(app, "GET", "/admin/fleets?addressMissing=true", sup.headers)).json().items.map((f: { fleetId: string }) => f.fleetId);
    expect(missing).toEqual(expect.arrayContaining([FLEET["se"], FLEET["approved"]]));
    expect(missing).not.toContain(FLEET["fr"]);
    const approvedOnly = (await call(app, "GET", "/admin/fleets?addressMissing=true&status=approved", sup.headers)).json().items.map((f: { fleetId: string }) => f.fleetId);
    expect(approvedOnly).toEqual([FLEET["approved"]]);
    expect((await fleetOf("approved")).status).toBe("approved");
    // Never un-approved by it: approving again an already approved fleet is not refused for the address.
    expect((await call(app, "POST", `/admin/fleets/${FLEET["approved"]}/review`, sup.headers, { expectedVersion: (await fleetOf("approved")).version, decision: "approved", note: "again" })).statusCode).toBe(200);
    expect((await fleetOf("approved")).status).toBe("approved");
    // Recorded by the admin (address; the VAT answer "no" is already recorded), the approval goes through.
    expect((await record("se", { address: "Kungsgatan 5, 111 43 Stockholm" })).statusCode).toBe(200);
    const ok = await call(app, "POST", `/admin/fleets/${FLEET["se"]}/review`, sup.headers, { expectedVersion: (await fleetOf("se")).version, decision: "approved", note: "ok" });
    expect(ok.statusCode, ok.body).toBe(200);
  });
});

describe("v0.18.226 seller details: the VAT from-date", () => {
  it("is the day of each change of the answer; the admin may back-date with a reason, never into the future", async () => {
    const day1 = (await record("fr", { vatRegistered: false })).json();
    expect(day1).toMatchObject({ vatRegistered: false, vatRegisteredFrom: "2026-12-16" });
    const saved = { now: clock.now, sup };
    clock.now = new Date("2026-12-20T23:30:00Z"); // 2026-12-21 in Paris
    // Four days later: a fresh session (tokens are short-lived).
    sup = await adminSession(app, database.db, "super", { now: clock.now });
    try {
      // No change of the answer: the date stays.
      expect((await record("fr", { vatRegistered: false })).json().vatRegisteredFrom).toBe("2026-12-16");
      const yes = (await record("fr", { vatRegistered: true, vatNumber: "FR44732829320" })).json();
      expect(yes).toMatchObject({ vatRegistered: true, vatRegisteredFrom: "2026-12-21" });
      const future = await adminPut("fr", { vatRegisteredFrom: "2026-12-22", reason: "Back-date check" });
      expect(future.statusCode).toBe(400);
      expect(future.json().reason).toBe("invalid_vat_from_date");
      const back = await adminPut("fr", { vatRegisteredFrom: "2026-11-01", reason: "Registered since 1 November (certificate)" });
      expect(back.statusCode, back.body).toBe(200);
      expect(back.json()).toMatchObject({ vatRegistered: true, vatRegisteredFrom: "2026-11-01" });
      const audits = await db().selectFrom("admin_audit").selectAll().where("action", "=", "fleet.seller_details").where("target_id", "=", FLEET["fr"]!).execute();
      const audit = audits.find((a) => (a.detail as { reason?: string }).reason === "Registered since 1 November (certificate)")!;
      expect(audit.detail).toEqual({ reason: "Registered since 1 November (certificate)", fields: ["vatRegisteredFrom"], vatRegisteredFrom: "2026-11-01" });
      // Yes -> no keeps the date of the change, not the back-dated one.
      expect((await record("fr", { vatRegistered: false })).json()).toMatchObject({ vatRegistered: false, vatRegisteredFrom: "2026-12-21" });
      // Back to unanswered (number removed without an answer from "yes"): the date goes.
      await record("fr", { vatRegistered: true, vatNumber: "FR44732829320" });
      const none = (await record("fr", { vatNumber: null })).json();
      expect(none.vatRegistered).toBeUndefined();
      expect(none.vatRegisteredFrom).toBeUndefined();
      expect(none.vatUnknown).toBe(true);
    } finally {
      clock.now = saved.now;
      sup = saved.sup;
    }
  });
});

describe("v0.18.226 seller details: a legacy org number", () => {
  it("a 12-digit SE org number stored before gives a clear VAT answer, never a 500", async () => {
    const saved = (await db().selectFrom("fleets").select("org_number").where("fleet_id", "=", FLEET["approved"]!).executeTakeFirstOrThrow()).org_number;
    await db().updateTable("fleets").set({ org_number: "165566778899" }).where("fleet_id", "=", FLEET["approved"]!).execute();
    try {
      expect((await record("approved", { vatNumber: "SE556036079301" })).json().reason).toBe("vat_org_mismatch");
      const ok = await record("approved", { vatNumber: "SE556677889901" });
      expect(ok.statusCode, ok.body).toBe(200);
    } finally {
      await db().updateTable("fleets").set({ org_number: saved }).where("fleet_id", "=", FLEET["approved"]!).execute();
    }
  });
});

describe("v0.18.226 seller details: erasure of a fleet owner", () => {
  it("a one-person fleet loses its VAT data and the address / VAT number of its history; a fleet with members is untouched", async () => {
    const seBefore = await fleetOf("se");
    const frHistory = await db().selectFrom("seller_details_history").select("change_id").where("subject_id", "=", FLEET["fr"]!).execute();
    // One owner never has two fleets: the database refuses a second one (unique fleets.owner_driver_id).
    await expect(db().insertInto("fleets").values({ fleet_id: "flt_old_fr", owner_driver_id: ID["fr"]!, name: "Old FR", org_number: "732829320", address: "x", country: "FR", city_id: "paris", zone_id: "FR-PC", status: "rejected", created_at: clock.now, updated_at: clock.now }).execute()).rejects.toThrow(/fleets_owner_driver_id_key/);
    expect(frHistory.length).toBeGreaterThan(0);
    for (const who of ["fr", "se"]) expect((await call(app, "POST", "/driver/account/deletion", H[who]!)).statusCode).toBe(202);
    for (const country of ["SE", "FR"]) {
      await db().deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", `standard-${country}`).execute();
      await db().insertInto("config_live").values({ doc: "country_rules", zone_id: `standard-${country}`, version: 3, document: JSON.stringify({ country, accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: clock.now, published_by: null }).execute();
    }
    clock.now = new Date(clock.now.getTime() + 31 * 86_400_000);
    expect((await eraseDueAccounts(db(), clock.now)).erased).toBeGreaterThanOrEqual(2);
    const fr = await db().selectFrom("fleets").selectAll().where("fleet_id", "=", FLEET["fr"]!).executeTakeFirstOrThrow();
    expect(fr).toMatchObject({ vat_number: null, vat_registered: null, vat_registered_from: null });
    // Today's behaviour kept (reported, not changed here): the row, its status, name, org number and address stay.
    expect(fr).toMatchObject({ name: "fr Trafik", org_number: "73282932000074" });
    const rows = await db().selectFrom("seller_details_history").selectAll().where("subject_id", "=", FLEET["fr"]!).execute();
    expect(rows).toHaveLength(frHistory.length);
    for (const r of rows) {
      expect(r.erased).toBe(true);
      for (const side of [r.before, r.after] as Array<Record<string, unknown>>) expect(side).toMatchObject({ address: "", vatNumber: null });
    }
    expect(JSON.stringify(rows)).not.toContain("FR44732829320");
    // "se" has a member: a company that lives on.
    const se = await db().selectFrom("fleets").selectAll().where("fleet_id", "=", FLEET["se"]!).executeTakeFirstOrThrow();
    expect({ vat: se.vat_number, registered: se.vat_registered }).toEqual({ vat: seBefore.vatNumber ?? null, registered: seBefore.vatRegistered ?? null });
    expect((await db().selectFrom("seller_details_history").select("erased").where("subject_id", "=", FLEET["se"]!).execute()).every((r) => r.erased === false)).toBe(true);
  });
});
