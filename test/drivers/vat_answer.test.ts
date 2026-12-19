import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { signup } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.226 P1b steps 2F/2G (contract.json#sellerDetails.approval / vatUnknown; owner 2026-12-17 "Already company
 * send document prove vat and adress"): the admin records the VAT answer from the company's documents; a NEW approval is
 * refused without it (409 fleet_vat_missing, after the address check); an approved company is never un-approved; no
 * reminder to the fleet owner. Fleet.vatUnknown and GET /admin/fleets?vatUnknown=true show companies without an answer.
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

const adminPut = async (who: string, body: Record<string, unknown>) =>
  call(app, "PUT", `/admin/fleets/${FLEET[who]}/seller-details`, sup.headers, { expectedVersion: (await fleetOf(who)).version, ...body });
const approve = async (who: string) =>
  call(app, "POST", `/admin/fleets/${FLEET[who]}/review`, sup.headers, { expectedVersion: (await fleetOf(who)).version, decision: "approved", note: "ok" });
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
    ["second", 2, "fleet", "556677-8899"],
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
  for (const [who, plate] of [["owner", "VA 100"], ["second", "VA 200"]] as const) {
    expect((await call(app, "POST", "/driver/vehicles", H[who]!, { make: "Volvo", model: "V60", color: "Black", seats: 4, year: 2022, plate, fuel: "hybrid" })).statusCode).toBe(201);
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("v0.18.226 step 2G: the VAT answer is recorded by the admin and needed for a new approval", () => {
  it("no reminder to the fleet owner (any app version)", async () => {
    await setFleet("owner", { address: "Gatan 1, 111 22 Stockholm", vat_registered: null, vat_number: null });
    for (const v of [undefined, OLD, NEW]) expect(await kindsOf("owner", v)).not.toContain("fleet_vat_unknown");
    expect((await lines("owner", NEW)).items.map((i) => i.kind)).not.toContain("fleet_vat_unknown");
  });

  it("a NEW approval without a VAT answer is refused (fleet_vat_missing); the address is checked first", async () => {
    await setFleet("owner", { address: "", vat_registered: null, vat_number: null });
    expect((await approve("owner")).json().reason).toBe("fleet_address_missing");
    await setFleet("owner", { address: "Gatan 1, 111 22 Stockholm" });
    const refused = await approve("owner");
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "invalid_transition", reason: "fleet_vat_missing", projection: { vatUnknown: true } });
    expect((await fleetOf("owner")).status).not.toBe("approved");
  });

  it("approved once the admin records the answer (No, or Yes with the number) from the documents", async () => {
    const no = await adminPut("owner", { vatRegistered: false, reason: "From the company registration document" });
    expect(no.statusCode, no.body).toBe(200);
    expect(no.json().vatUnknown).toBeUndefined();
    const ok = await approve("owner");
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await fleetOf("owner")).status).toBe("approved");
    expect((await adminPut("second", { vatRegistered: true, reason: "From the VAT certificate" })).json().reason).toBe("vat_number_required");
    expect((await adminPut("second", { vatRegistered: true, vatNumber: "SE556677889901", reason: "From the VAT certificate" })).statusCode).toBe(200);
    expect((await approve("second")).statusCode).toBe(200);
  });

  it("an approved company without an answer is never un-approved; Fleet.vatUnknown and the list find it", async () => {
    await setFleet("owner", { vat_registered: null, vat_number: null });
    expect((await fleetOf("owner")).status).toBe("approved");
    expect((await fleetOf("owner")).vatUnknown).toBe(true);
    const owner = (await call(app, "GET", "/driver/fleet", H["owner"]!)).json();
    expect(owner.fleet?.vatUnknown ?? owner.vatUnknown).toBe(true);
    // Approving an already approved company again is not refused for the VAT answer.
    expect((await approve("owner")).statusCode).toBe(200);
    const ids = async () => (await call(app, "GET", "/admin/fleets?vatUnknown=true", sup.headers)).json().items.map((f: { fleetId: string }) => f.fleetId);
    expect(await ids()).toContain(FLEET["owner"]);
    expect(await ids()).not.toContain(FLEET["second"]);
    const listed = (await call(app, "GET", "/admin/fleets", sup.headers)).json().items.find((f: { fleetId: string }) => f.fleetId === FLEET["owner"]);
    expect(listed.vatUnknown).toBe(true);
    expect(await kindsOf("owner", NEW)).not.toContain("fleet_vat_unknown");
  });
});
