import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { contract } from "../../src/contract/contract.js";
import { normaliseOrgNumber, normaliseVatNumber } from "../../src/drivers/sellerDetails.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { signup } from "../support/seed.js";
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
const ownerPut = async (who: string, body: Record<string, unknown>, as = who) =>
  call(app, "PUT", "/driver/fleet/seller-details", H[as]!, { expectedVersion: (await fleetOf(who)).version, ...body });
const adminPut = async (who: string, body: Record<string, unknown>, headers = sup.headers) =>
  call(app, "PUT", `/admin/fleets/${FLEET[who]}/seller-details`, headers, { expectedVersion: (await fleetOf(who)).version, ...body });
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
  expect((await call(app, "POST", `/admin/fleets/${FLEET["approved"]}/review`, sup.headers, { expectedVersion: (await fleetOf("approved")).version, decision: "approved", note: "ok" })).statusCode).toBe(200);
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

describe("v0.18.226 seller details: the fleet owner", () => {
  it("sets the VAT answer and number, canonical, with the version and a history row; a member reads only", async () => {
    const before = await fleetOf("se");
    expect(before.vatNumber).toBeUndefined();
    expect(before.vatRegistered).toBeUndefined();
    const set = await ownerPut("se", { vatNumber: "se 5560 3607 9301" });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toMatchObject({ fleetId: FLEET["se"], vatNumber: "SE556036079301", vatRegistered: true, vatRegisteredFrom: "2026-12-16", version: before.version + 1 });
    const member = (await call(app, "GET", "/driver/fleet", H["member"]!)).json().fleet;
    expect(member).toMatchObject({ name: "se Trafik", orgNumber: "556036-0793", address: "Gatan 1, 111 22 Stockholm", vatNumber: "SE556036079301", vatRegistered: true });
    const stale = await call(app, "PUT", "/driver/fleet/seller-details", H["se"]!, { expectedVersion: before.version, vatRegistered: false });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "version_mismatch", projection: { vatNumber: "SE556036079301" } });
    // The same again changes nothing: no new version, no new history row.
    expect((await ownerPut("se", { vatNumber: "SE556036079301" })).json().version).toBe(before.version + 1);
    const no = await ownerPut("se", { vatRegistered: false });
    expect(no.json()).toMatchObject({ vatRegistered: false, version: before.version + 2 });
    expect(no.json().vatNumber).toBeUndefined();
    const rows = await db().selectFrom("seller_details_history").selectAll().where("subject_id", "=", FLEET["se"]!).orderBy("at").orderBy("change_id").execute();
    expect(rows.map((r) => [r.changed_by, r.before, r.after])).toEqual([
      ["driver", { address: "Gatan 1, 111 22 Stockholm", vatRegistered: null, vatRegisteredFrom: null, vatNumber: null }, { address: "Gatan 1, 111 22 Stockholm", vatRegistered: true, vatRegisteredFrom: "2026-12-16", vatNumber: "SE556036079301" }],
      ["driver", { address: "Gatan 1, 111 22 Stockholm", vatRegistered: true, vatRegisteredFrom: "2026-12-16", vatNumber: "SE556036079301" }, { address: "Gatan 1, 111 22 Stockholm", vatRegistered: false, vatRegisteredFrom: "2026-12-16", vatNumber: null }],
    ]);
  });

  it("refuses with the contract reasons, never echoing the number", async () => {
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ vatNumber: "SE556036079302" }, 400, "invalid_vat_number"],
      [{ vatNumber: "SE556677889901" }, 400, "vat_org_mismatch"],
      [{ vatRegistered: true }, 400, "vat_number_required"],
      [{ vatRegistered: true, vatNumber: "" }, 400, "vat_number_required"],
      [{ vatRegistered: false, vatNumber: "SE556036079301" }, 400, "vat_number_without_registration"],
      [{ address: "   " }, 400, "fleet_address_required"],
      [{ address: "Another street 2" }, 409, "fleet_address_set"],
    ];
    for (const [body, status, reason] of cases) {
      const res = await ownerPut("se", body);
      expect(res.statusCode, reason).toBe(status);
      expect(res.json().reason).toBe(reason);
      expect(res.body).not.toContain("556036");
      expect(res.body).not.toContain("556677");
    }
    expect((await ownerPut("se", {})).json().reason).toBe("invalid_body");
    expect((await ownerPut("se", { orgNumber: "556036-0793" })).json().reason).toBe("invalid_body");
    expect((await ownerPut("se", { name: "New name" })).json().reason).toBe("invalid_body");
    // The owner cannot back-date: the field is not his.
    expect((await ownerPut("se", { vatRegistered: true, vatNumber: "SE556036079301", vatRegisteredFrom: "2026-01-01" })).json().reason).toBe("invalid_body");
  });

  it("a member is not the owner, for the VAT and for the address", async () => {
    for (const body of [{ vatRegistered: false }, { address: "Member street 1" }]) {
      const member = await ownerPut("se", body, "member");
      expect(member.statusCode).toBe(403);
      expect(member.json().reason).toBe("not_fleet_owner");
    }
  });

  it("a French fleet: the French VAT key against the SIREN of its SIRET", async () => {
    expect((await ownerPut("fr", { vatNumber: "FR45732829320" })).json().reason).toBe("invalid_vat_number");
    expect((await ownerPut("fr", { vatNumber: "FR40303265045" })).json().reason).toBe("vat_org_mismatch");
    const ok = await ownerPut("fr", { vatNumber: "fr 44 732 829 320" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().vatNumber).toBe("FR44732829320");
  });

  it("fills an empty address (the only address change he may make)", async () => {
    await emptyAddress("fr");
    expect((await fleetOf("fr")).addressMissing).toBe(true);
    const filled = await ownerPut("fr", { address: "  1 rue de  Rivoli, 75001 Paris " });
    expect(filled.statusCode, filled.body).toBe(200);
    expect(filled.json().address).toBe("1 rue de Rivoli, 75001 Paris");
    expect(filled.json().addressMissing).toBeUndefined();
    expect((await ownerPut("fr", { address: "2 rue de Rivoli" })).json().reason).toBe("fleet_address_set");
  });

  it("sign-up and Start my own company may carry a VAT number; a bad one is refused", async () => {
    const h = (await signIn(app, TEST_PHONES[4]!, "driver")).headers;
    const body = (vatNumber: string) => signup({
      firstName: "Vat", lastName: "Test", dateOfBirth: "1988-04-01", email: "vat@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "fleet", termsAccepted: true,
      company: { name: "Vat AB", orgNumber: "556677-8899", address: "Gatan 2", vatNumber },
    });
    const bad = await call(app, "POST", "/driver/onboarding", h, body("SE556036079301"));
    expect(bad.statusCode).toBe(400);
    expect(bad.json().reason).toBe("vat_org_mismatch");
    expect((await call(app, "POST", "/driver/onboarding", h, body("SE 5566 7788 9901"))).statusCode).toBe(200);
    expect((await call(app, "GET", "/driver/fleet", h)).json().fleet).toMatchObject({ vatNumber: "SE556677889901", vatRegistered: true });

    const d = (await signIn(app, TEST_PHONES[5]!, "driver")).headers;
    const signed = await call(app, "POST", "/driver/onboarding", d, signup({ firstName: "Own", lastName: "Car", dateOfBirth: "1988-04-01", email: "own@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "driver", termsAccepted: true }));
    expect(signed.statusCode, signed.body).toBe(200);
    const start = (vatNumber: string, version: number) => call(app, "POST", "/driver/fleet/start-company", d, { expectedVersion: version, company: { name: "Own Car AB", orgNumber: "556036-0793", address: "Vägen 3", vatNumber } });
    expect((await start("SE556677889901", signed.json().version)).json().reason).toBe("vat_org_mismatch");
    const ok = await start("SE556036079301", signed.json().version);
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await call(app, "GET", "/driver/fleet", d)).json().fleet).toMatchObject({ vatNumber: "SE556036079301", vatRegistered: true });
    // A start-company fleet whose address is empty is not approved either (the same admin approve action).
    const startId = (await call(app, "GET", "/driver/fleet", d)).json().fleet.fleetId as string;
    await db().updateTable("fleets").set({ address: "" }).where("fleet_id", "=", startId).execute();
    expect((await call(app, "POST", "/driver/vehicles", d, { make: "Volvo", model: "V60", color: "Black", seats: 4, year: 2022, plate: "SD 902", fuel: "hybrid" })).statusCode).toBe(201);
    const version = (await call(app, "GET", `/admin/fleets/${startId}`, sup.headers)).json().fleet.version;
    const refused = await call(app, "POST", `/admin/fleets/${startId}/review`, sup.headers, { expectedVersion: version, decision: "approved", note: "ok" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().reason).toBe("fleet_address_missing");
  });
});

describe("v0.18.226 seller details: the admin", () => {
  it("changes the address and VAT with a reason; audits only the last 4; history only with drivers.viewSensitive", async () => {
    expect((await adminPut("se", { vatNumber: "SE556036079301" })).statusCode).toBe(400);
    const noReason = await adminPut("se", { vatNumber: "SE556036079301", reason: "  " });
    expect(noReason.json().reason).toBe("reason_required");
    expect((await adminPut("se", { vatNumber: "SE556036079301", reason: "Phone call" }, viewer.headers)).statusCode).toBe(403);
    const ok = await adminPut("se", { address: "Kungsgatan 5, 111 43 Stockholm", vatNumber: "SE556036079301", reason: "Owner called, moved office" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ address: "Kungsgatan 5, 111 43 Stockholm", vatNumber: "SE556036079301", vatRegistered: true });
    const audit = await db().selectFrom("admin_audit").selectAll().where("action", "=", "fleet.seller_details").where("target_id", "=", FLEET["se"]!).execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toEqual({ reason: "Owner called, moved office", fields: ["address", "vatRegistered", "vatNumber"], vatNumberEnd: "9301" });
    for (const secret of ["556036", "Kungsgatan", "Gatan 1"]) expect(JSON.stringify(audit[0]!.detail)).not.toContain(secret);
    expect((await call(app, "GET", `/admin/fleets/${FLEET["se"]}/seller-details/history`, viewer.headers)).statusCode).toBe(403);
    const history = await call(app, "GET", `/admin/fleets/${FLEET["se"]}/seller-details/history`, compliance.headers);
    expect(history.statusCode, history.body).toBe(200);
    const items = history.json().items;
    expect(items.map((i: { by: string }) => i.by)).toEqual(["admin", "driver", "driver"]);
    expect(items[0]).toMatchObject({ by: "admin", adminId: sup.adminId, reason: "Owner called, moved office", before: { address: "Gatan 1, 111 22 Stockholm", vatNumber: null }, after: { address: "Kungsgatan 5, 111 43 Stockholm", vatNumber: "SE556036079301" } });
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
    // Never un-approved by it: blocking and approving again an already approved fleet are not refused for the address.
    expect((await call(app, "POST", `/admin/fleets/${FLEET["approved"]}/review`, sup.headers, { expectedVersion: (await fleetOf("approved")).version, decision: "approved", note: "again" })).statusCode).toBe(200);
    expect((await fleetOf("approved")).status).toBe("approved");
    // Filled by the owner, the approval goes through.
    expect((await ownerPut("se", { address: "Kungsgatan 5, 111 43 Stockholm" })).statusCode).toBe(200);
    const ok = await call(app, "POST", `/admin/fleets/${FLEET["se"]}/review`, sup.headers, { expectedVersion: (await fleetOf("se")).version, decision: "approved", note: "ok" });
    expect(ok.statusCode, ok.body).toBe(200);
  });
});

describe("v0.18.226 seller details: the VAT from-date", () => {
  it("is the day of each change of the answer; the admin may back-date with a reason, never into the future", async () => {
    const day1 = (await ownerPut("fr", { vatRegistered: false })).json();
    expect(day1).toMatchObject({ vatRegistered: false, vatRegisteredFrom: "2026-12-16" });
    const saved = { now: clock.now, sup, fr: H["fr"]! };
    clock.now = new Date("2026-12-20T23:30:00Z"); // 2026-12-21 in Paris
    // Four days later: fresh sessions (tokens are short-lived).
    sup = await adminSession(app, database.db, "super", { now: clock.now });
    H["fr"] = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    try {
      // No change of the answer: the date stays.
      expect((await ownerPut("fr", { vatRegistered: false })).json().vatRegisteredFrom).toBe("2026-12-16");
      const yes = (await ownerPut("fr", { vatRegistered: true, vatNumber: "FR44732829320" })).json();
      expect(yes).toMatchObject({ vatRegistered: true, vatRegisteredFrom: "2026-12-21" });
      const future = await adminPut("fr", { vatRegisteredFrom: "2026-12-22", reason: "Back-date check" });
      expect(future.statusCode).toBe(400);
      expect(future.json().reason).toBe("invalid_vat_from_date");
      const back = await adminPut("fr", { vatRegisteredFrom: "2026-11-01", reason: "Registered since 1 November (certificate)" });
      expect(back.statusCode, back.body).toBe(200);
      expect(back.json()).toMatchObject({ vatRegistered: true, vatRegisteredFrom: "2026-11-01" });
      const audit = await db().selectFrom("admin_audit").selectAll().where("action", "=", "fleet.seller_details").where("target_id", "=", FLEET["fr"]!).orderBy("at", "desc").executeTakeFirstOrThrow();
      expect(audit.detail).toEqual({ reason: "Registered since 1 November (certificate)", fields: ["vatRegisteredFrom"], vatRegisteredFrom: "2026-11-01" });
      // Yes -> no keeps the date of the change, not the back-dated one.
      expect((await ownerPut("fr", { vatRegistered: false })).json()).toMatchObject({ vatRegistered: false, vatRegisteredFrom: "2026-12-21" });
      // Back to unanswered (number removed without an answer from "yes"): the date goes.
      await ownerPut("fr", { vatRegistered: true, vatNumber: "FR44732829320" });
      const none = (await ownerPut("fr", { vatNumber: null })).json();
      expect(none.vatRegistered).toBeUndefined();
      expect(none.vatRegisteredFrom).toBeUndefined();
    } finally {
      clock.now = saved.now;
      sup = saved.sup;
      H["fr"] = saved.fr;
    }
  });
});

describe("v0.18.226 seller details: a legacy org number at sign-up", () => {
  it("a 12-digit or spaced SE org number gives a clear VAT answer, never a 500", async () => {
    const h = (await signIn(app, TEST_PHONES[4]!, "driver")).headers;
    const body = (orgNumber: string, vatNumber: string) => signup({
      firstName: "Vat", lastName: "Test", dateOfBirth: "1988-04-01", email: "vat@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "fleet", termsAccepted: true,
      company: { name: "Vat AB", orgNumber, address: "Gatan 2", vatNumber },
    });
    const spaced = await call(app, "POST", "/driver/onboarding", h, body("5566 7788 99", "SE556036079301"));
    expect(spaced.statusCode).toBe(400);
    expect(spaced.json().reason).toBe("vat_org_mismatch");
    const twelve = await call(app, "POST", "/driver/onboarding", h, body("165566778899", "SE556036079301"));
    expect(twelve.statusCode).toBe(400);
    expect(twelve.json().reason).toBe("vat_org_mismatch");
    const ok = await call(app, "POST", "/driver/onboarding", h, body("165566778899", "SE556677889901"));
    expect(ok.statusCode, ok.body).toBe(200);
  });
});

describe("v0.18.226 seller details: the reminder", () => {
  it("red for the owner of a fleet not yet approved, orange once approved, never for old apps or members", async () => {
    await emptyAddress("fr");
    const red = await kinds("fr", NEW);
    expect(red.items.find((i) => i.kind === "fleet_address_missing")).toEqual({ kind: "fleet_address_missing", level: "blocks_online", fix: { target: "fleet_seller_details" } });
    // It waits on him: no account_not_active line with it.
    expect(red.items.map((i) => i.kind)).not.toContain("account_not_active");
    for (const v of [undefined, OLD]) expect((await kinds("fr", v)).items.map((i) => i.kind)).not.toContain("fleet_address_missing");
    const orange = await kinds("approved", NEW);
    expect(orange.items.find((i) => i.kind === "fleet_address_missing")).toEqual({ kind: "fleet_address_missing", level: "due_soon", fix: { target: "fleet_seller_details" } });
    expect(orange.blocksOnline).toBe((await kinds("approved", OLD)).blocksOnline);
    await emptyAddress("se");
    expect((await kinds("member", NEW)).items.map((i) => i.kind)).not.toContain("fleet_address_missing");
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
