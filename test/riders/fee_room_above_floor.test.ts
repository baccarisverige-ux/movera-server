import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TripRow } from "../../src/db/tripLog.js";
import { chargeRiderFee } from "../../src/trips/ride/money.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { Sim, type Admin } from "../e2e/harness.js";

/**
 * contract.json#debtModel.dbFloor.feeRoom (v0.18.343): a cancel / no-show fee written to the rider's wallet is capped at
 * the room left above the database floor (SEK -900 kr at the start); the rest is waived, so the cancel or no-show never
 * fails. And a percent cancel rule is saved only with a maximum (400 invalid_request, reason fee_max_required).
 */
let database: TestDatabase;
const NOW = new Date("2026-11-14T10:00:00Z");
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const balance = async (riderId: string) => Number((await database.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", riderId).where("currency", "=", "SEK").executeTakeFirst())?.balance_minor ?? 0);

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

describe("a fee larger than the room above the floor", () => {
  it("a 1 000 kr fee on a pay-in-car ride: 900 kr is owed, the rest is waived, the cancel is saved", async () => {
    const riderId = await insertRider(database.db);
    const tripId = await insertTrip(database.db, riderId, { status: "cancelled_by_rider" });
    const trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as TripRow;
    await database.db.transaction().execute((trx) => chargeRiderFee(trx, trip, "cancel", sek(100_000), NOW));
    expect(await balance(riderId)).toBe(-90_000);
    const fee = await database.db.selectFrom("rider_fees").select(["amount_minor", "status"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect({ amount: Number(fee.amount_minor), status: fee.status }).toEqual({ amount: 90_000, status: "owed" });
  });

  it("no room left at all: the fee is waived, nothing more is owed", async () => {
    const riderId = await insertRider(database.db);
    const first = await insertTrip(database.db, riderId, { status: "cancelled_by_rider" });
    const t1 = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", first).executeTakeFirstOrThrow()) as unknown as TripRow;
    await database.db.transaction().execute((trx) => chargeRiderFee(trx, t1, "cancel", sek(90_000), NOW));
    const second = await insertTrip(database.db, riderId, { status: "no_show" });
    // As the no-show writes it before the fee (cancel.ts): the trip says the fee is owed.
    await database.db.updateTable("trips").set({ cancellation: JSON.stringify({ actor: "driver", reasonCode: "rider_no_show", feeStatus: "owed", feeKind: "no_show" }) }).where("trip_id", "=", second).execute();
    const t2 = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", second).executeTakeFirstOrThrow()) as unknown as TripRow;
    await database.db.transaction().execute((trx) => chargeRiderFee(trx, t2, "no_show", sek(6_500), NOW));
    expect(await balance(riderId)).toBe(-90_000);
    const fee = await database.db.selectFrom("rider_fees").select(["amount_minor", "status"]).where("trip_id", "=", second).executeTakeFirstOrThrow();
    expect(fee.status).toBe("waived");
    // Fable check of 2026-12-29: the trip says so too (the trip view sends the stored feeStatus).
    const trip = await database.db.selectFrom("trips").select("cancellation").where("trip_id", "=", second).executeTakeFirstOrThrow();
    expect((trip.cancellation as { feeStatus?: string }).feeStatus).toBe("waived");
  });
});

describe("a percent cancel rule needs a maximum", () => {
  let sim: Sim;
  let owner: Admin;
  beforeAll(async () => {
    sim = await Sim.start({});
    owner = await sim.owner();
  });
  afterAll(async () => {
    await sim.stop();
  });

  it("without a maximum: refused (fee_max_required); with one: published", async () => {
    const withRule = (max: unknown) => (doc: Record<string, unknown>) => {
      const fees = (doc["cancelFees"] ?? {}) as { live?: Record<string, unknown>; reservation?: Record<string, unknown> };
      return { ...doc, cancelFees: { ...fees, reservation: { ...(fees.reservation ?? {}), economy: { freeMin: 60, type: "percent", value: 50, min: null, max } } } };
    };
    await expect(sim.publish(owner, "rider_app_config", "Z001", withRule(null))).rejects.toThrow(/fee_max_required/);
    await expect(sim.publish(owner, "rider_app_config", "Z001", withRule(sek(30_000)))).resolves.toBeDefined();
  });
});
