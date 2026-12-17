import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { signup } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.226 P1b step 2F (contract.json#sellerDetails.vatReminder): the fleet OWNER whose company has an address
 * but no VAT answer gets the orange line fleet_vat_unknown (fix fleet_seller_details) on 0.18.226+ apps only; never
 * together with fleet_address_missing (address first); never for a member; no approval change. Fleet.vatUnknown and
 * GET /admin/fleets?vatUnknown=true show the same.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-17T10:00:00Z") };
let sup: { headers: Record<string, string>; adminId: string };
const H: Record<string, Record<string, string>> = {};
const ID: Record<string, string> = {};
const FLEET: Record<string, string> = {};
const db = () => database.db;
const NEW = "0.18.226";
const OLD = "0.18.225";
type Line = { kind: string; level: string; fix?: { target: string } };

const fleetOf = async (who: string) => (await call(app, "GET", `/admin/fleets/${FLEET[who]}`, sup.headers)).json().fleet;
const lines = async (who: string, version?: string) =>
  (await call(app, "GET", "/driver/reminders", { ...H[who]!, ...(version ? { "x-contract-version": version } : {}) })).json() as { items: Line[]; blocksOnline: number };
const kindsOf = async (who: string, version?: string) => (await lines(who, version)).items.map((i) => i.kind);
const setFleet = (who: string, set: { address?: string; vat_registered?: boolean | null; vat_number?: string | null }) =>
  db().updateTable("fleets").set(set).where("fleet_id", "=", FLEET[who]!).execute();

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = await adminSession(app, database.db, "super", { now: clock.now });
  const people = [
    ["owner", 0, "fleet", "556036-0793"],
    ["member", 1, "driver", null],
  ] as const;
  for (const [who, phone, accountType, orgNumber] of people) {
    H[who] = (await signIn(app, TEST_PHONES[phone]!, "driver")).headers;
    const res = await call(app, "POST", "/driver/onboarding", H[who]!, signup({
      firstName: who, lastName: "Test", dateOfBirth: "1988-04-01", email: `${who}@example.se`, country: "SE", cityId: "stockholm_lan", language: "sv", accountType, termsAccepted: true,
      ...(orgNumber ? { company: { name: `${who} Trafik`, orgNumber, address: "Gatan 1, 111 22 Stockholm" } } : {}),
    }));
    expect(res.statusCode, res.body).toBe(200);
    ID[who] = res.json().driverId;
    if (accountType === "fleet") FLEET[who] = res.json().fleet.fleetId;
  }
  FLEET["member"] = FLEET["owner"]!;
  await db().updateTable("drivers").set({ fleet_id: FLEET["owner"]! }).where("driver_id", "=", ID["member"]!).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("v0.18.226 step 2F: the VAT-answer reminder", () => {
  it("orange for the owner with an address and no VAT answer; only on 0.18.226+ apps; never blocks", async () => {
    await setFleet("owner", { address: "Gatan 1, 111 22 Stockholm", vat_registered: null, vat_number: null });
    const now = await lines("owner", NEW);
    expect(now.items.find((i) => i.kind === "fleet_vat_unknown")).toEqual({ kind: "fleet_vat_unknown", level: "due_soon", fix: { target: "fleet_seller_details" } });
    for (const v of [undefined, OLD]) expect(await kindsOf("owner", v)).not.toContain("fleet_vat_unknown");
    // It never blocks going online: the red count is the same as without it.
    expect(now.blocksOnline).toBe((await lines("owner", OLD)).blocksOnline);
  });

  it("address first: an empty address gives only fleet_address_missing", async () => {
    await setFleet("owner", { address: "", vat_registered: null });
    const kinds = await kindsOf("owner", NEW);
    expect(kinds).toContain("fleet_address_missing");
    expect(kinds).not.toContain("fleet_vat_unknown");
  });

  it("gone once answered (yes or no); never for a member", async () => {
    await setFleet("owner", { address: "Gatan 1, 111 22 Stockholm", vat_registered: false, vat_number: null });
    expect(await kindsOf("owner", NEW)).not.toContain("fleet_vat_unknown");
    await setFleet("owner", { vat_registered: true, vat_number: "SE556036079301" });
    expect(await kindsOf("owner", NEW)).not.toContain("fleet_vat_unknown");
    await setFleet("owner", { vat_registered: null, vat_number: null });
    expect(await kindsOf("owner", NEW)).toContain("fleet_vat_unknown");
    expect(await kindsOf("member", NEW)).not.toContain("fleet_vat_unknown");
  });

  it("Fleet.vatUnknown for admin and owner; the list filter; absent once answered", async () => {
    await setFleet("owner", { address: "Gatan 1, 111 22 Stockholm", vat_registered: null, vat_number: null });
    expect((await fleetOf("owner")).vatUnknown).toBe(true);
    expect((await call(app, "GET", "/driver/fleet", H["owner"]!)).json().fleet?.vatUnknown ?? (await call(app, "GET", "/driver/fleet", H["owner"]!)).json().vatUnknown).toBe(true);
    const ids = async () => (await call(app, "GET", "/admin/fleets?vatUnknown=true", sup.headers)).json().items.map((f: { fleetId: string; vatUnknown?: boolean }) => f.fleetId);
    expect(await ids()).toContain(FLEET["owner"]);
    const listed = (await call(app, "GET", "/admin/fleets", sup.headers)).json().items.find((f: { fleetId: string }) => f.fleetId === FLEET["owner"]);
    expect(listed.vatUnknown).toBe(true);
    await setFleet("owner", { vat_registered: false });
    expect((await fleetOf("owner")).vatUnknown).toBeUndefined();
    expect(await ids()).not.toContain(FLEET["owner"]);
  });
});
