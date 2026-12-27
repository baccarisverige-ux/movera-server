import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listPayouts, makePayouts } from "../../src/admin/payouts.js";
import type { Principal } from "../../src/auth/guard.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { seedDriver } from "../../src/drivers/service.js";
import { newId } from "../../src/ids.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * v0.18.291 (contract.json#driverPayoutDetails.breakdown): the part of a pay-in-car fare that Movera pays for the rider was
 * never in the driver's hand and is no extra income: it is in neither breakdown.cashReceived nor breakdown.rides. The
 * payout's amount and lines stay as they are, and the sum rule holds for every payout.
 */

let database: TestDatabase;
let app: FastifyInstance;
let driverId = "";
let riderId = "";
let headers: Record<string, string>;
const clock = { now: new Date("2026-11-04T10:00:00Z") };
const day = (d: number) => new Date(Date.UTC(2026, 10, d));
const SUPER = { actor: "admin", subjectId: "adm_pcb", sessionId: "s_pcb", zones: ["*"], role: "super", perms: [] } as unknown as Principal;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
type Item = { payoutId: string; amount: { amountMinor: number }; lines: { code: string; amount?: unknown; amountMinor?: number }[]; breakdown: Record<string, { amountMinor: number }> };

const ride = async () => insertTrip(database.db, riderId, { status: "completed", driverId });
const entry = (kind: "trip" | "tip" | "movera_credit", tripId: string, amount: number, at: Date, cash: number | null = null, gross: number | null = null) =>
  database.db.insertInto("earnings_entries").values({ entry_id: newId("ern", at.getTime()), driver_id: driverId, trip_id: tripId, kind, currency: "SEK", amount_minor: amount, gross_minor: gross, commission_minor: gross === null ? null : gross - amount, cash_minor: cash, at }).execute();
/** The payout of one week, as the admin and the driver read it. */
async function week(from: number) {
  const [made] = await database.db.transaction().execute((trx) => makePayouts(trx, { driverId, from: day(from), to: day(from + 7), source: "weekly", by: null }, day(from + 7)));
  const admin = (await listPayouts(database.db, SUPER, { limit: 50, driverId })).items.find((p) => p.payoutId === made!.payout_id) as unknown as Item;
  const res = await call(app, "GET", `/driver/payouts/week?periodStart=${encodeURIComponent(day(from).toISOString())}`, headers);
  expect(res.statusCode).toBe(200);
  return { made: made!, admin, driver: res.json() as Item };
}
const sumRule = (p: Item) => {
  const b = p.breakdown;
  expect(p.amount.amountMinor).toBe(b["ridesAndTips"]!.amountMinor + (b["other"]?.amountMinor ?? 0) - b["cashReceived"]!.amountMinor);
};

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  riderId = await insertRider(database.db);
  driverId = (await database.db.transaction().execute((trx) => seedDriver(trx, { phone: TEST_PHONES[1]!, firstName: "Pay", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "PCB001", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now))).driverId;
  await database.db.updateTable("drivers").set({ country: "SE" }).execute();
  headers = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("a payout with a ride whose discount Movera paid", () => {
  it("fare 200, Movera pays 60, 140 taken in the car, earnings 160: rides 160 and cash received 140", async () => {
    const t = await ride();
    await entry("trip", t, 16000, clock.now, 20000, 20000);
    await entry("movera_credit", t, 6000, clock.now);
    const { made, admin, driver } = await week(2);
    for (const p of [admin, driver]) {
      expect(p.breakdown).toMatchObject({ rides: sek(16000), tips: sek(0), ridesAndTips: sek(16000), cashReceived: sek(14000) });
      sumRule(p);
    }
    // The payout itself does not change: 160 + 60 − 200.
    expect(Number(made.amount_minor)).toBe(2000);
    expect((made.lines as { code: string; amountMinor: number }[]).filter((l) => l.amountMinor !== 0).map((l) => [l.code, l.amountMinor])).toEqual([["trips", 16000], ["cash_collected", -20000], ["movera_credit", 6000]]);
  });

  it("next to other rides and a cash tip only the credited part is left out", async () => {
    const at = new Date("2026-11-11T10:00:00Z");
    const [credited, plain, card] = [await ride(), await ride(), await ride()];
    await entry("trip", credited, 16000, at, 20000, 20000);
    await entry("movera_credit", credited, 4000, at);
    await entry("trip", plain, 8000, at, 10000, 10000);
    await entry("tip", plain, 1000, at, 1000);
    await entry("trip", card, 12000, at, null, 15000);
    const { made, admin, driver } = await week(9);
    for (const p of [admin, driver]) {
      expect(p.breakdown).toMatchObject({ rides: sek(36000), tips: sek(1000), ridesAndTips: sek(37000), cashReceived: sek(27000) });
      sumRule(p);
    }
    expect(Number(made.amount_minor)).toBe(10000);
  });
});

describe("what stays as it was", () => {
  it("a payout without a credit is the same", async () => {
    const at = new Date("2026-11-18T10:00:00Z");
    await entry("trip", await ride(), 8000, at, 10000, 10000);
    const { admin } = await week(16);
    expect(admin.breakdown).toMatchObject({ rides: sek(8000), ridesAndTips: sek(8000), cashReceived: sek(10000) });
    sumRule(admin);
  });

  it("a credit that an older server took back in a later week still lowers that week's rides, never his cash", async () => {
    const at = new Date("2026-11-25T10:00:00Z");
    const first = await database.db.selectFrom("earnings_entries").select("trip_id").where("kind", "=", "movera_credit").orderBy("at").executeTakeFirstOrThrow();
    await entry("movera_credit", first.trip_id!, -6000, at);
    await entry("trip", await ride(), 12000, at, null, 15000);
    const { made, admin } = await week(23);
    expect(Number(made.amount_minor)).toBe(6000);
    expect(admin.breakdown).toMatchObject({ rides: sek(6000), cashReceived: sek(0) });
    sumRule(admin);
  });
});
