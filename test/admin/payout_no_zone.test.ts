import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";
import { testWorld } from "../support/world.js";

/** Payout actions follow the zones of the payout list (GET /admin/payouts): a row without a zone belongs to a Super admin of all zones. */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-20T10:00:00Z") };
let superAdmin: Record<string, string>;
let z001Admin: Record<string, string>;
const db = () => database.db;
const REFUSED = [403, "forbidden", "zone_out_of_scope"];
const FROM = "2026-11-02T00:00:00.000Z";
const TO = "2026-11-09T00:00:00.000Z";

const post = (url: string, headers: Record<string, string>, payload: object) => app.inject({ method: "POST", url: `/api/v1${url}`, headers: { ...headers, "content-type": "application/json", "idempotency-key": randomUUID() }, payload });
const answer = (res: Awaited<ReturnType<typeof post>>) => [res.statusCode, res.json().code, res.json().reason];
const create = (driverId: string, headers: Record<string, string>) => post("/admin/payouts", headers, { driverId, from: FROM, to: TO, approvalAware: true });
/** What a refused action leaves as it was. */
const state = async () => JSON.stringify([
  await db().selectFrom("payouts").selectAll().orderBy("payout_id").execute(),
  await db().selectFrom("earnings_entries").selectAll().orderBy("entry_id").execute(),
  await db().selectFrom("approvals").selectAll().orderBy("approval_id").execute(),
  await db().selectFrom("notifications").selectAll().execute(),
  await db().selectFrom("admin_audit").selectAll().execute(),
]);

let n = 0;
async function driverWithMoney(zones: string[]): Promise<string> {
  const id = await insertDriver(db());
  await db().updateTable("drivers").set({ zone_ids: zones, country: "SE" }).where("driver_id", "=", id).execute();
  await db().insertInto("earnings_entries").values({ entry_id: `ern_nozone_${++n}`, driver_id: id, trip_id: null, kind: "bonus", currency: "SEK", amount_minor: 5000, gross_minor: null, commission_minor: null, cash_minor: 0, at: new Date("2026-11-04T10:00:00Z") } as never).execute();
  return id;
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  superAdmin = (await adminSession(app, db(), "super", { now: clock.now })).headers;
  z001Admin = (await adminSession(app, db(), "super", { zoneIds: ["Z001"], now: clock.now })).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

async function payout(zone: string | null): Promise<string> {
  const id = `pyt_nozone_${++n}`;
  const driver_id = await insertDriver(db());
  await db().insertInto("payouts").values({ payout_id: id, driver_id, zone_id: zone, currency: "SEK", amount_minor: 5000, lines: JSON.stringify([]), trip_count: 0, source: "weekly", status: "pending", period_start: new Date(FROM), period_end: new Date(TO), created_at: new Date(TO) } as never).execute();
  return id;
}

describe("POST /admin/payouts/{payoutId}/paid", () => {
  const paid = (id: string, headers: Record<string, string>) => post(`/admin/payouts/${id}/paid`, headers, { note: "Bank" });

  it("a payout without a zone: refused for an admin of some zones and nothing is written; paid by a Super admin of all zones", async () => {
    const id = await payout(null);
    const before = await state();
    expect(answer(await paid(id, z001Admin))).toEqual(REFUSED);
    expect(await state()).toBe(before);
    const done = await paid(id, superAdmin);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ payoutId: id, status: "paid" });
  });

  it("as before: a payout of the admin's zone is paid, one of another zone is refused, an unknown one is not found", async () => {
    expect((await paid(await payout("Z001"), z001Admin)).statusCode).toBe(200);
    expect(answer(await paid(await payout("Z002"), z001Admin))).toEqual(REFUSED);
    expect(answer(await paid("pyt_none", z001Admin))).toEqual([404, "not_found", "payout_not_found"]);
  });
});

describe("POST /admin/payouts", () => {
  it("a driver without a zone: refused for an admin of some zones and nothing is written; made for a Super admin of all zones", async () => {
    const driverId = await driverWithMoney([]);
    const before = await state();
    expect(answer(await create(driverId, z001Admin))).toEqual(REFUSED);
    expect(await state()).toBe(before);
    const made = await create(driverId, superAdmin);
    expect(made.statusCode, made.body).toBe(201);
    expect(made.json()).toMatchObject({ driverId, amount: { amountMinor: 5000, currency: "SEK" }, status: "pending" });
  });

  it("as before: a driver of the admin's zone gets his payout, one of another zone is refused", async () => {
    expect((await create(await driverWithMoney(["Z001"]), z001Admin)).statusCode).toBe(201);
    expect(answer(await create(await driverWithMoney(["Z002"]), z001Admin))).toEqual(REFUSED);
  });
});
