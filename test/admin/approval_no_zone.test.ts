import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider } from "../support/seed.js";
import { testWorld } from "../support/world.js";

/**
 * contract.json#adminApproval.approve: a waiting money request is decided by another admin whose zones cover it; one
 * without a zone (a weekly run, a driver or rider without a zone) by an admin of every zone.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-20T10:00:00Z") };
type Headers = Record<string, string>;
let asker: Headers;
let allZones: Headers;
let z001: Headers;
const db = () => database.db;
const REFUSED = [403, "forbidden", "zone_out_of_scope"];
const PERIOD_END = new Date("2026-11-16T07:00:00.000Z");
const SEK = (amountMinor: number) => ({ amountMinor, currency: "SEK" });

const post = (url: string, headers: Headers, payload: object) => app.inject({ method: "POST", url: `/api/v1${url}`, headers: { ...headers, "content-type": "application/json", "idempotency-key": randomUUID() }, payload });
const answer = (res: Awaited<ReturnType<typeof post>>) => [res.statusCode, res.json().code, res.json().reason];
const decide = (approvalId: string, verb: "approve" | "reject", headers: Headers) => post(`/admin/approvals/${approvalId}/${verb}`, headers, verb === "reject" ? { note: "not now" } : {});
/** What a refused decision leaves as it was. */
const state = async () => JSON.stringify([
  await db().selectFrom("approvals").selectAll().orderBy("approval_id").execute(),
  await db().selectFrom("payouts").selectAll().orderBy("payout_id").execute(),
  await db().selectFrom("payout_adjustments").selectAll().execute(),
  await db().selectFrom("wallet_entries").selectAll().execute(),
  await db().selectFrom("admin_audit").selectAll().execute(),
]);

let n = 0;
async function driverWithMoney(zones: string[]): Promise<string> {
  const id = await insertDriver(db());
  await db().updateTable("drivers").set({ zone_ids: zones, country: "SE" }).where("driver_id", "=", id).execute();
  await db().insertInto("earnings_entries").values({ entry_id: `ern_aprzone_${++n}`, driver_id: id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: 5000, gross_minor: null, commission_minor: null, cash_minor: 0, at: new Date("2026-11-04T10:00:00Z") } as never).execute();
  return id;
}
/** A weekly run of one payout in each of the zones, waiting for approval. */
async function run(zones: (string | null)[]): Promise<void> {
  await db().deleteFrom("payouts").where("status", "=", "pending_approval").execute();
  for (const zone of zones) {
    const driver_id = await insertDriver(db());
    await db().updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", driver_id).execute();
    await db().insertInto("payouts").values({ payout_id: `pyt_aprzone_${++n}`, driver_id, zone_id: zone, currency: "SEK", amount_minor: 5000, lines: JSON.stringify([]), trip_count: 0, source: "weekly", status: "pending_approval", period_start: new Date("2026-11-09T07:00:00.000Z"), period_end: PERIOD_END, created_at: PERIOD_END } as never).execute();
  }
}
async function riderWithoutPlace(): Promise<{ id: string; version: number }> {
  const id = await insertRider(db());
  const { version } = await db().updateTable("riders").set({ last_seen_zone_id: null }).where("rider_id", "=", id).returning("version").executeTakeFirstOrThrow();
  return { id, version };
}

const createPayout = (driverId: string) => post("/admin/payouts", asker, { driverId, from: "2026-11-02T00:00:00.000Z", to: "2026-11-09T00:00:00.000Z", approvalAware: true });
const adjust = (driverId: string) => post(`/admin/drivers/${driverId}/payout-adjustments`, asker, { type: "bonus", amount: SEK(700), reason: "weekend", approvalAware: true });
const credit = (rider: { id: string; version: number }, headers: Headers, amountMinor = 700) => post(`/admin/riders/${rider.id}/wallet-credit`, headers, { expectedVersion: rider.version, amount: SEK(amountMinor), reason: "goodwill", approvalAware: true });
const approveRun = (count: number) => post("/admin/payouts/runs/approve", asker, { country: "SE", periodEnd: PERIOD_END.toISOString(), reason: "weekly", expectedCount: count, expectedTotal: [SEK(count * 5000)], approvalAware: true });

/** The id of a request that waits, with the zone it was filed under. */
async function waiting(res: Awaited<ReturnType<typeof post>>, zone: string | null): Promise<string> {
  expect(res.statusCode, res.body).toBe(202);
  const id = res.json().approvalId as string;
  expect((await db().selectFrom("approvals").select("zone_id").where("approval_id", "=", id).executeTakeFirstOrThrow()).zone_id).toBe(zone);
  return id;
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  asker = (await adminSession(app, db(), "finance", { now: clock.now })).headers;
  allZones = (await adminSession(app, db(), "finance", { now: clock.now })).headers;
  z001 = (await adminSession(app, db(), "finance", { zoneIds: ["Z001"], now: clock.now })).headers;
  await db().deleteFrom("admin_approval_settings").execute();
  await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: 100 }), updated_at: clock.now }).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("a waiting request without a zone is decided by an admin of every zone", () => {
  const KINDS: Record<string, () => Promise<Awaited<ReturnType<typeof post>>>> = {
    "weekly payout run": async () => {
      await run(["Z001", "Z002", null]);
      return approveRun(3);
    },
    "payout by hand": async () => createPayout(await driverWithMoney([])),
    "payout adjustment": async () => adjust(await driverWithMoney([])),
    "wallet credit": async () => credit(await riderWithoutPlace(), asker),
  };
  for (const [name, file] of Object.entries(KINDS)) {
    it(`${name}: an admin of some zones neither approves nor rejects it; an admin of every zone decides`, async () => {
      const id = await waiting(await file(), null);
      const before = await state();
      expect(answer(await decide(id, "approve", z001))).toEqual(REFUSED);
      expect(answer(await decide(id, "reject", z001))).toEqual(REFUSED);
      expect(await state()).toBe(before);
      const done = await decide(id, "reject", allZones);
      expect([done.statusCode, done.json().status]).toEqual([200, "rejected"]);
    });
  }
  it("an admin of every zone approves the weekly run and the adjustment", async () => {
    await run(["Z001", null]);
    for (const id of [await waiting(await approveRun(2), null), await waiting(await adjust(await driverWithMoney([])), null)]) {
      const done = await decide(id, "approve", allZones);
      expect([done.statusCode, done.json().status]).toEqual([200, "approved"]);
    }
  });
  it("as before: the admin's own zone yes, another zone no", async () => {
    const mine = await decide(await waiting(await adjust(await driverWithMoney(["Z001"])), "Z001"), "approve", z001);
    expect([mine.statusCode, mine.json().status]).toEqual([200, "approved"]);
    expect(answer(await decide(await waiting(await adjust(await driverWithMoney(["Z002"])), "Z002"), "approve", z001))).toEqual(REFUSED);
  });
  it("wallet credit for a rider without a place: an admin of some zones is refused at once, no request is filed, also within the maximum", async () => {
    const rider = await riderWithoutPlace();
    const before = await state();
    expect(answer(await credit(rider, z001))).toEqual(REFUSED);
    expect(answer(await credit(rider, z001, 50))).toEqual(REFUSED);
    expect(answer(await credit({ id: "rdr_none", version: 1 }, z001, 50))).toEqual([404, "not_found", "rider_not_found"]);
    expect(await state()).toBe(before);
  });
});

describe("a payout by hand that waits", () => {
  const payoutsOf = (driverId: string) => db().selectFrom("payouts").select(["amount_minor", "currency", "status"]).where("driver_id", "=", driverId).execute();
  const earn = (driverId: string, currency: "SEK" | "EUR", amount_minor: number) =>
    db().insertInto("earnings_entries").values({ entry_id: `ern_aprzone_${++n}`, driver_id: driverId, trip_id: null, kind: "bonus", currency, amount_minor, gross_minor: null, commission_minor: null, cash_minor: 0, at: new Date("2026-11-04T10:00:00Z") } as never).execute();

  for (const zones of [["Z001"], []]) {
    it(`unchanged since it was asked: approved by a second admin, the payout is made as asked (${zones[0] ?? "driver without a zone"})`, async () => {
      const driver = await driverWithMoney(zones);
      await earn(driver, "EUR", 900);
      const id = await waiting(await createPayout(driver), zones[0] ?? null);
      expect(await payoutsOf(driver)).toEqual([]);
      const done = await decide(id, "approve", allZones);
      expect([done.statusCode, done.json().status, done.json().decisionNote]).toEqual([200, "approved", undefined]);
      expect((await payoutsOf(driver)).map((p) => [p.currency, Number(p.amount_minor), p.status]).sort()).toEqual([["EUR", 900, "pending"], ["SEK", 5000, "pending"]]);
      expect(answer(await decide(id, "approve", allZones))).toEqual([409, "conflict", "approval_approved"]);
      expect(await payoutsOf(driver)).toHaveLength(2);
    });
  }
  it("another amount or one more currency since it was asked: rejected payout_changed, no payout", async () => {
    for (const currency of ["SEK", "EUR"] as const) {
      const driver = await driverWithMoney(["Z001"]);
      const id = await waiting(await createPayout(driver), "Z001");
      await earn(driver, currency, 300);
      const done = await decide(id, "approve", allZones);
      expect([done.statusCode, done.json().status]).toEqual([200, "rejected"]);
      expect(done.json().decisionNote).toMatch(/^payout_changed/);
      expect(await payoutsOf(driver)).toEqual([]);
    }
  });
});
