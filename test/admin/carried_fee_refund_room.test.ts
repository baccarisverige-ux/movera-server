import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * A no-show fee paid by a later pay-in-car ride (rider_fees.carried_by) comes back to the rider once: by the no-show's
 * reversal or by a refund of the ride that carried it, never by both. Either order.
 */
let database: TestDatabase;
let app: FastifyInstance;
let admin: Record<string, string>;
const now = new Date("2026-11-14T10:00:00Z");
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, { now });
  admin = (await adminSession(app, database.db, "super", { now })).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
const version = async (id: string) => (await database.db.selectFrom("trips").select("version").where("trip_id", "=", id).executeTakeFirstOrThrow()).version;
const wallet = async (riderId: string) => (await database.db.selectFrom("wallet_entries").select("amount_minor").where("rider_id", "=", riderId).where("kind", "<>", "fee").execute()).reduce((s, e) => s + Number(e.amount_minor), 0);
const refunded = async (id: string) => (await database.db.selectFrom("refunds").select("amount_minor").where("trip_id", "=", id).where("status", "=", "done").execute()).reduce((s, e) => s + Number(e.amount_minor), 0);

/** No-show A (fee 85 kr, paid by B); ride B pay in car: 200 kr ride + 85 kr old fee = 285 kr counted. */
async function world() {
  const driverId = await insertDriver(database.db);
  const riderId = await insertRider(database.db);
  const a = await insertTrip(database.db, riderId, { status: "no_show", driverId, kind: "live" });
  await database.db.updateTable("trips").set({ zone_id: "Z001", currency: "SEK", payment_method: "cash", fare_minor: 8_500, fare_lines: JSON.stringify([{ code: "no_show_fee", amount: sek(8_500) }]), ended_at: now, cancellation: JSON.stringify({ by: "driver", reason: "no_show", feeStatus: "paid", fee: sek(8_500) }) }).where("trip_id", "=", a).execute();
  const b = await insertTrip(database.db, riderId, { status: "completed", driverId, kind: "live" });
  await database.db.updateTable("trips").set({
    zone_id: "Z001", currency: "SEK", payment_method: "cash", fare_minor: 28_500, booked_fare_minor: 28_500, cash_collected_minor: 28_500, payment_status: "captured", ended_at: now,
    fare_lines: JSON.stringify([{ code: "base", amount: sek(20_000) }, { code: "outstanding_fee", amount: sek(8_500) }]), driver_earnings_minor: 16_000, commission_minor: 4_000,
  }).where("trip_id", "=", b).execute();
  await database.db.insertInto("rider_fees").values({ trip_id: a, rider_id: riderId, kind: "no_show", currency: "SEK", amount_minor: 8_500, status: "paid", carried_by: b, created_at: now, settled_at: now, settled_in_wallet: true } as never).execute();
  return { a, b, riderId };
}
const reverse = async (a: string) => call(app, "POST", `/admin/trips/${a}/reverse-no-show`, admin, { expectedVersion: await version(a), reason: "wrong no-show, test", takeBackDriverShare: false });
const refund = async (b: string, amountMinor: number) => call(app, "POST", `/admin/trips/${b}/refund`, admin, { expectedVersion: await version(b), amount: sek(amountMinor), reason: "test refund" });

describe("an old fee carried by a ride comes back once", () => {
  it("reversed first: the ride's refund room no longer holds the fee", async () => {
    const { a, b, riderId } = await world();
    expect((await reverse(a)).statusCode).toBe(200);
    expect(await wallet(riderId)).toBe(8_500);
    expect((await refund(b, 28_500)).statusCode).toBe(400);
    const ok = await refund(b, 20_000);
    expect(ok.statusCode, ok.body).toBeLessThan(300);
    expect(await refunded(b) + await wallet(riderId)).toBe(28_500);
  });

  it("refunded first: the reversal gives back only what the refund left", async () => {
    const { a, b, riderId } = await world();
    const ok = await refund(b, 25_000);
    expect(ok.statusCode, ok.body).toBeLessThan(300);
    expect((await reverse(a)).statusCode).toBe(200);
    expect(await refunded(b) + await wallet(riderId)).toBe(28_500);
  });
});
