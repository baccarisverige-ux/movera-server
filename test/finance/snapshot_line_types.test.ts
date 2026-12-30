import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contract } from "../../src/contract/contract.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { writeSellerSnapshot } from "../../src/finance/invoices.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * The seller snapshot writes only invoice line types the contract knows (sellerDetails.invoice.lineTypes), so an admin
 * can give every line of a ride a VAT rule. The route-change floor line (fare line code adjustment) is a minimum_adjust.
 */
let database: TestDatabase;
const now = new Date("2026-11-14T10:00:00Z");
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const TYPES = new Set((contract as unknown as { sellerDetails: { invoice: { lineTypes: string[] } } }).sellerDetails.invoice.lineTypes);
beforeAll(async () => { database = await freshDatabase(); });
afterAll(async () => database.drop());

async function snapshotLines(lines: { code: string; amount: { amountMinor: number; currency: string } }[]) {
  const id = await insertTrip(database.db, await insertRider(database.db), { status: "completed", driverId: await insertDriver(database.db) });
  const fare = lines.reduce((s, l) => s + l.amount.amountMinor, 0);
  await database.db.updateTable("trips").set({ zone_id: "Z001", currency: "SEK", payment_method: "cash", fare_minor: fare, fare_lines: JSON.stringify(lines), ended_at: now, payment_status: "captured" }).where("trip_id", "=", id).execute();
  const row = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow()) as TripRow;
  await database.db.transaction().execute((trx) => writeSellerSnapshot(trx, row, now));
  const snap = await database.db.selectFrom("trip_seller_snapshots").select("lines").where("trip_id", "=", id).executeTakeFirstOrThrow();
  return snap.lines as unknown as { lineType: string; amountMinor: number }[];
}

describe("seller snapshot line types", () => {
  it("the route-change floor line is written as minimum_adjust, the sum unchanged", async () => {
    const lines = await snapshotLines([{ code: "base", amount: sek(9_000) }, { code: "adjustment", amount: sek(2_000) }, { code: "app_fee", amount: sek(500) }]);
    expect(lines.every((l) => TYPES.has(l.lineType)), JSON.stringify(lines)).toBe(true);
    expect(lines).toContainEqual({ lineType: "minimum_adjust", amountMinor: 2_000 });
    expect(lines.reduce((s, l) => s + l.amountMinor, 0)).toBe(11_500);
  });

  it("with a minimum_adjust line already there, the two are one line", async () => {
    const lines = await snapshotLines([{ code: "base", amount: sek(9_000) }, { code: "minimum_adjust", amount: sek(1_000) }, { code: "adjustment", amount: sek(2_000) }]);
    expect(lines.filter((l) => l.lineType === "minimum_adjust")).toEqual([{ lineType: "minimum_adjust", amountMinor: 3_000 }]);
    expect(lines.reduce((s, l) => s + l.amountMinor, 0)).toBe(12_000);
  });
});
