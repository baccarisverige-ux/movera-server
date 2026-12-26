import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { schemaProblem } from "../../src/contract/schemas.js";
import { seedDriver } from "../../src/drivers/service.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { adminSession } from "../support/admin.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { signIn, testWorld } from "../support/world.js";

/**
 * v0.18.287 (contract.json#driverIncomeYear.payee; EU DAC7): a driver who joined or left a company in the year. Each
 * ride stands under the company of THAT ride (the stamp of database step 0230), never under the company of today. What the
 * database cannot prove stays under today's payee and is marked (unstampedCheck). Fake values only.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-03-01T10:00:00Z") };
let finance: Record<string, string>;
let n = 0;
const JOIN = "2025-07-01T00:00:00Z";

type Money = { amountMinor: number };
type Row = Record<string, unknown> & { kind: string; payeeId: string; currency: string; rides: number; grossFares: Money; moveraCommission: Money; netEarnings: Money; cashCollectedByDriver: Money; paidOutByMovera: Money; driverIds: string[]; unstampedCheck?: { entries: number; payouts: number; driverIds: string[] } };
const db = () => database.db;
const get = (url: string, headers: Record<string, string>) => app.inject({ method: "GET", url: `/api/v1${url}`, headers });

/** A company; one owner has one company, so each has its own. */
async function company(ownedBy?: string): Promise<string> {
  const id = `flt_pay_${++n}`;
  const ownerId = ownedBy ?? (await insertDriver(db()));
  await db().insertInto("fleets").values({ fleet_id: id, owner_driver_id: ownerId, name: `Test Company ${id}`, org_number: "000000-0000", address: "Testgatan 1", country: "SE", city_id: "stockholm", zone_id: "Z001", status: "approved", created_at: clock.now, updated_at: clock.now }).execute();
  return id;
}
const inCompany = (driverId: string, fleetId: string | null, linkedAt: string | null) =>
  db().updateTable("drivers").set({ fleet_id: fleetId, fleet_linked_at: linkedAt ? new Date(linkedAt) : null }).where("driver_id", "=", driverId).execute();
const joinedOnce = (driverId: string, fleetId: string, at: string) =>
  db().insertInto("fleet_invitations").values({ invitation_id: `inv_pay_${++n}`, fleet_id: fleetId, direction: "driver_request", driver_id: driverId, phone: null, status: "accepted", decided_at: new Date(at), decided_by: "test", expires_at: new Date(at), created_at: new Date(at), updated_at: new Date(at) }).execute();

/** A paid ride of 100,00 (commission 20,00), written as the finish writes it: the database stamps it (0230). */
async function ride(driverId: string, at: string, opt: { cash?: boolean; stamped?: boolean; payoutId?: string } = {}): Promise<string> {
  const trip = await insertTrip(db(), await insertRider(db()), { status: "completed", driverId });
  await db().updateTable("trips").set({ zone_id: "Z001", currency: "SEK", payment_method: opt.cash ? "cash" : "card", ended_at: new Date(at) }).where("trip_id", "=", trip).execute();
  const entry = `ern_pay_${++n}`;
  await db().insertInto("earnings_entries").values({ entry_id: entry, driver_id: driverId, trip_id: trip, kind: "trip", currency: "SEK", amount_minor: 8_000, gross_minor: 10_000, commission_minor: 2_000, cash_minor: opt.cash ? 10_000 : 0, at: new Date(at), payout_id: opt.payoutId ?? null }).execute();
  // An entry from before step 0230.
  if (opt.stamped === false) await db().updateTable("earnings_entries").set({ payee_stamped: false, earned_fleet_id: null, payee_fleet_id: null, own_net_minor: null }).where("entry_id", "=", entry).execute();
  return trip;
}
async function payout(driverId: string, paidAt: string, amount: number, extra: { payee_split?: boolean; payee_fleet_id?: string | null } = {}): Promise<string> {
  const id = `pay_pay_${++n}`;
  const at = new Date(paidAt);
  await db().insertInto("payouts").values({ payout_id: id, driver_id: driverId, zone_id: "Z001", currency: "SEK", amount_minor: amount, lines: "[]", trip_count: 1, source: "manual", status: "paid", period_start: new Date(at.getTime() - 7 * 86_400_000), period_end: at, note: null, created_by: null, created_at: at, paid_at: at, ...extra }).execute();
  return id;
}
async function rows(...payees: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (const id of payees) {
    const res = await get(`/admin/finance/driver-income?year=2025&payeeId=${id}`, finance);
    expect(res.statusCode, res.body).toBe(200);
    expect(schemaProblem("DriverIncomePage", res.json())).toBeNull();
    out.push(...(res.json().items as Row[]));
  }
  return out;
}
const brief = (list: Row[]) => list.map((r) => [r.payeeId, r.kind, r.rides]);

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  finance = (await adminSession(app, database.db, "finance", { now: clock.now })).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("v0.18.287 the year file: the company of the ride, not of today", () => {
  for (const cash of [false, true]) {
    const how = cash ? "pay in the car" : "card";
    it(`(a) a driver alone who joins a company: one ride under himself, one under the company (${how})`, async () => {
      const d = await insertDriver(db());
      const c = await company();
      await ride(d, "2025-03-10T10:00:00Z", { cash });
      await inCompany(d, c, JOIN);
      await ride(d, "2025-09-10T10:00:00Z", { cash });
      const got = await rows(d, c);
      expect(brief(got)).toEqual([[d, "driver", 1], [c, "company", 1]]);
      for (const r of got) {
        expect([r.grossFares.amountMinor, r.moveraCommission.amountMinor, r.netEarnings.amountMinor, r.cashCollectedByDriver.amountMinor]).toEqual([10_000, 2_000, 8_000, cash ? 10_000 : 0]);
        expect(r.unstampedCheck).toBeUndefined();
      }
    });

    it(`(b) a member who leaves: the company keeps its ride, the later one is his own (${how})`, async () => {
      const d = await insertDriver(db());
      const c = await company();
      await inCompany(d, c, "2024-12-01T00:00:00Z");
      await ride(d, "2025-03-10T10:00:00Z", { cash });
      await inCompany(d, null, null);
      await ride(d, "2025-09-10T10:00:00Z", { cash });
      expect(brief(await rows(d, c))).toEqual([[d, "driver", 1], [c, "company", 1]]);
    });
  }

  it("a driver alone who starts his own company: the rides before it are his own, the later ones the company's", async () => {
    const d = await insertDriver(db());
    await ride(d, "2025-03-10T10:00:00Z");
    const c = await company(d);
    await inCompany(d, c, JOIN);
    await ride(d, "2025-09-10T10:00:00Z");
    expect(brief(await rows(d, c))).toEqual([[d, "driver", 1], [c, "company", 1]]);
  });

  it("(c) a ride from before the stamp and a company today: it stays under the company, marked to check by hand (JSON and CSV)", async () => {
    const d = await insertDriver(db());
    const c = await company();
    await ride(d, "2025-03-10T10:00:00Z", { stamped: false });
    await inCompany(d, c, JOIN);
    await ride(d, "2025-09-10T10:00:00Z");
    const got = await rows(d, c);
    expect(brief(got)).toEqual([[c, "company", 2]]);
    expect(got[0]!.unstampedCheck).toEqual({ entries: 1, payouts: 0, driverIds: [d] });
    const csv = await get(`/admin/finance/driver-income.csv?year=2025&payeeId=${c}`, finance);
    const lines = csv.body.replace(/^\uFEFF/, "").split("\r\n").filter(Boolean).map((l) => l.split(","));
    expect(lines[0]!.at(-1)).toBe("unstampedCheck");
    expect(lines[1]![0]).toBe("year");
    expect(lines[1]!.at(-1)).toBe(`1 entries 0 payouts: ${d}`);
  });

  it("a ride from before the stamp that the database can prove carries no mark; a driver alone who once joined a company does", async () => {
    const c = await company();
    const since = await insertDriver(db());
    await inCompany(since, c, "2025-01-01T00:00:00Z");
    await ride(since, "2025-03-10T10:00:00Z", { stamped: false });
    const never = await insertDriver(db());
    await ride(never, "2025-03-10T10:00:00Z", { stamped: false });
    const once = await insertDriver(db());
    await joinedOnce(once, c, "2024-05-01T00:00:00Z");
    await ride(once, "2025-03-10T10:00:00Z", { stamped: false });
    const got = await rows(c, never, once);
    expect(brief(got)).toEqual([[c, "company", 1], [never, "driver", 1], [once, "driver", 1]]);
    expect(got.map((r) => r.unstampedCheck?.entries)).toEqual([undefined, undefined, 1]);
  });

  it("a paid payout goes to the payee of its own entries; a mixed one stays with today's payee, marked", async () => {
    const d = await insertDriver(db());
    const c = await company();
    const own = await payout(d, "2025-03-17T08:00:00Z", 1_000);
    const mixed = await payout(d, "2025-07-07T08:00:00Z", 200);
    await ride(d, "2025-03-10T10:00:00Z", { payoutId: own });
    await ride(d, "2025-06-30T10:00:00Z", { payoutId: mixed });
    await inCompany(d, c, JOIN);
    await ride(d, "2025-07-02T10:00:00Z", { payoutId: mixed });
    const got = await rows(d, c);
    expect(got.map((r) => [r.payeeId, r.paidOutByMovera.amountMinor])).toEqual([[d, 1_000], [c, 200]]);
    expect(got[0]!.unstampedCheck).toBeUndefined();
    expect(got[1]!.unstampedCheck).toEqual({ entries: 0, payouts: 1, driverIds: [d] });
  });

  it("a split payout goes to its own payee (0230), also after the driver left", async () => {
    const d = await insertDriver(db());
    const c = await company();
    await joinedOnce(d, c, "2024-12-01T00:00:00Z");
    await payout(d, "2025-03-17T08:00:00Z", 700, { payee_split: true, payee_fleet_id: c });
    await payout(d, "2025-03-18T08:00:00Z", 300, { payee_split: true, payee_fleet_id: null });
    const got = await rows(d, c);
    expect(got.map((r) => [r.payeeId, r.paidOutByMovera.amountMinor, r.unstampedCheck])).toEqual([[d, 300, undefined], [c, 700, undefined]]);
  });
});

describe("v0.18.287 the driver's own year statement", () => {
  const signedDriver = async (i: number) => (await db().transaction().execute((trx) =>
    seedDriver(trx, { phone: TEST_PHONES[i]!, firstName: `Pay${i}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `PAY00${i}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now))).driverId;
  const statement = async (i: number): Promise<Row[]> => {
    const res = await get("/driver/income-statement?year=2025", (await signIn(app, TEST_PHONES[i]!, "driver")).headers);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().items as Row[];
  };

  it("(d) joined in the year: two rows, his own and his part of the company's; never another member's money", async () => {
    const d = await signedDriver(1);
    const c = await company();
    await ride(d, "2025-03-10T10:00:00Z");
    await inCompany(d, c, JOIN);
    await ride(d, "2025-09-10T10:00:00Z");
    const other = await insertDriver(db());
    await inCompany(other, c, JOIN);
    await ride(other, "2025-09-11T10:00:00Z");
    const got = (await statement(1)).sort((a, b) => a.kind.localeCompare(b.kind));
    expect(brief(got)).toEqual([[c, "company", 1], [d, "driver", 1]]);
    expect(got[0]).toMatchObject({ ownPartOnly: true, driverIds: [d] });
    expect(got[1]!["ownPartOnly"]).toBeUndefined();
  });

  it("an owner who drove alone before his company: his own row and the company's whole row", async () => {
    const d = await signedDriver(2);
    await ride(d, "2025-03-10T10:00:00Z");
    const c = await company(d);
    await inCompany(d, c, JOIN);
    const member = await insertDriver(db());
    await inCompany(member, c, JOIN);
    await ride(member, "2025-09-10T10:00:00Z");
    const got = (await statement(2)).sort((a, b) => a.kind.localeCompare(b.kind));
    expect(brief(got)).toEqual([[c, "company", 1], [d, "driver", 1]]);
    expect(got[0]!["ownPartOnly"]).toBeUndefined();
  });

  it("every row is sent, also more than ten", async () => {
    const d = await signedDriver(3);
    for (let i = 1; i <= 11; i += 1) {
      await inCompany(d, await company(), `2025-${String(i).padStart(2, "0")}-01T00:00:00Z`);
      await ride(d, `2025-${String(i).padStart(2, "0")}-10T10:00:00Z`);
    }
    expect(await statement(3)).toHaveLength(11);
  });
});
