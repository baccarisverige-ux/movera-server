import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { creditWallet } from "../../src/riders/wallet.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * Wallet pay-in-car (Rules plan/WALLET-STEPS-S2.md; supervisor 2026-12-09, owner-approved): the admin reads a rider's
 * wallet ledger — GET /admin/riders/{riderId}/wallet/entries (?currency, cursor paging, newest first; riders.read; only
 * riders seen in the admin's zones). Fail-before: the route did not exist (404).
 */

let database: TestDatabase;
let app: FastifyInstance;
let admin: Record<string, string>;
const clock = { now: new Date("2026-11-14T10:00:00Z") };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

async function riderWithEntries() {
  const riderId = await insertRider(database.db);
  const tripId = await insertTrip(database.db, riderId, { status: "completed", driverId: await insertDriver(database.db) });
  await database.db.updateTable("trips").set({ zone_id: "Z001", currency: "SEK" }).where("trip_id", "=", tripId).execute();
  for (let i = 0; i < 3; i++) await database.db.transaction().execute((trx) => creditWallet(trx, riderId, { amountMinor: 1_000 + i, currency: "SEK" }, null, new Date(clock.now.getTime() + i * 1000), "adjustment"));
  await database.db.transaction().execute((trx) => creditWallet(trx, riderId, { amountMinor: 500, currency: "EUR" }, null, new Date(clock.now.getTime() + 5000), "adjustment"));
  return riderId;
}

describe("GET /admin/riders/{riderId}/wallet/entries", () => {
  it("lists the rider's wallet entries per currency, newest first, with cursor paging", async () => {
    const riderId = await riderWithEntries();
    const first = await call(app, "GET", `/admin/riders/${riderId}/wallet/entries?currency=SEK&limit=2`, admin);
    expect(first.statusCode, first.body).toBe(200);
    const page1 = first.json();
    expect(page1.items.map((e: { amount: { amountMinor: number } }) => e.amount.amountMinor)).toEqual([1_002, 1_001]);
    expect(page1.items[0]).toMatchObject({ ownerId: riderId, kind: "adjustment", amount: { currency: "SEK" } });
    expect(page1.nextCursor).not.toBeNull();
    const page2 = (await call(app, "GET", `/admin/riders/${riderId}/wallet/entries?currency=SEK&limit=2&cursor=${page1.nextCursor}`, admin)).json();
    expect(page2.items.map((e: { amount: { amountMinor: number } }) => e.amount.amountMinor)).toEqual([1_000]);
    expect(page2.nextCursor).toBeNull();
    // Without a currency: every currency.
    const all = (await call(app, "GET", `/admin/riders/${riderId}/wallet/entries`, admin)).json();
    expect(all.items.map((e: { amount: { currency: string } }) => e.amount.currency)).toEqual(["EUR", "SEK", "SEK", "SEK"]);
  });

  it("404 for an unknown rider; 400 for a bad currency", async () => {
    expect((await call(app, "GET", `/admin/riders/rdr_nope/wallet/entries`, admin)).statusCode).toBe(404);
    const riderId = await insertRider(database.db);
    expect((await call(app, "GET", `/admin/riders/${riderId}/wallet/entries?currency=sek`, admin)).statusCode).toBe(400);
  });

  it("a zone-scoped admin sees only riders seen in their zones (403 otherwise)", async () => {
    const riderId = await riderWithEntries();
    const other = (await adminSession(app, database.db, "super", { now: clock.now, zoneIds: ["TN-TC"] })).headers;
    const res = await call(app, "GET", `/admin/riders/${riderId}/wallet/entries`, other);
    expect(res.statusCode, res.body).toBe(403);
    const own = (await adminSession(app, database.db, "super", { now: clock.now, zoneIds: ["Z001"] })).headers;
    expect((await call(app, "GET", `/admin/riders/${riderId}/wallet/entries`, own)).statusCode).toBe(200);
  });
});
