import { sql } from "kysely";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * v0.18.261 (contract.json#moveraCredit.pairsSamePerson; L-CREDIT-FAKE-RIDE, F's advice: a report and an alert at the
 * first such ride, no ride stopped, no new switch). Voucher credit could leave as real money through a ride with a friendly
 * driver: the rider pays with the wallet, the driver is paid. The pairs report also carries walletPaid, walletTrips and
 * samePerson on each row, and ?samePerson=true lists every pair with a wallet-paid trip and a same-person sign, whatever
 * the threshold, so ONE such ride is seen. It only reads.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-09T10:00:00Z") };
const NOW = clock.now;
let finance: Record<string, string>;

/** A completed trip of the pair in Z001 (SEK), ended an hour ago, with the given wallet part. */
async function done(riderId: string, driverId: string, wallet: number) {
  const id = await insertTrip(database.db, riderId, { status: "completed", driverId });
  await database.db.updateTable("trips").set({ zone_id: "Z001", currency: "SEK", fare_minor: 15_000, wallet_applied_minor: wallet, ended_at: new Date(NOW.getTime() - 3600_000) }).where("trip_id", "=", id).execute();
  return id;
}
const bio = (actor: string, subject: string) =>
  sql`INSERT INTO biometric_devices (id, actor, subject_id, device_id, platform, kind, token_sha256, last_sms_at) VALUES (${`bio_${actor}_${subject}`}, ${actor}, ${subject}, 'dev-shared', 'ios', 'face', ${`h_${subject}`}, now())`.execute(database.db);

type Row = { riderId: string; driverId: string; trips: number; walletPaid?: { amountMinor: number; currency: string }; walletTrips?: number; samePerson?: string };
const pairs = async (q = "") => (await call(app, "GET", `/admin/finance/credit-pairs?country=SE${q}`, finance)).json() as { threshold: number; items: Row[]; nextCursor?: string };

let phone: { rider: string; driver: string };
let account: { rider: string; driver: string };
let device: { rider: string; driver: string };
let friends: { rider: string; driver: string };
let noWallet: { rider: string; driver: string };
let often: { rider: string; driver: string };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  finance = (await adminSession(app, database.db, "finance", { now: clock.now })).headers;
  // ONE wallet-paid trip each, far below the threshold (5).
  const samePhoneDriver = await insertDriver(database.db);
  const driverPhone = (await database.db.selectFrom("drivers").select("phone").where("driver_id", "=", samePhoneDriver).executeTakeFirstOrThrow()).phone;
  phone = { rider: await insertRider(database.db, { phone: driverPhone }), driver: samePhoneDriver };
  await done(phone.rider, phone.driver, 4_000);
  account = { rider: await insertRider(database.db), driver: await insertDriver(database.db) };
  await sql`INSERT INTO auth_provider_links (provider, provider_subject, actor, subject_id, created_at) VALUES ('apple', 'sub-fake', 'rider', ${account.rider}, now()), ('apple', 'sub-fake', 'driver', ${account.driver}, now())`.execute(database.db);
  await done(account.rider, account.driver, 2_500);
  device = { rider: await insertRider(database.db), driver: await insertDriver(database.db) };
  await bio("rider", device.rider);
  await bio("driver", device.driver);
  await done(device.rider, device.driver, 1_000);
  // A wallet-paid trip with no same-person sign: not listed by samePerson=true.
  friends = { rider: await insertRider(database.db), driver: await insertDriver(database.db) };
  await done(friends.rider, friends.driver, 3_000);
  // The same phone but no wallet part: not listed by samePerson=true.
  const noWalletDriver = await insertDriver(database.db);
  const p2 = (await database.db.selectFrom("drivers").select("phone").where("driver_id", "=", noWalletDriver).executeTakeFirstOrThrow()).phone;
  noWallet = { rider: await insertRider(database.db, { phone: p2 }), driver: noWalletDriver };
  await done(noWallet.rider, noWallet.driver, 0);
  // A pair over the threshold (6 trips, 2 with a wallet part), no sign.
  often = { rider: await insertRider(database.db), driver: await insertDriver(database.db) };
  for (const wallet of [500, 700, 0, 0, 0, 0]) await done(often.rider, often.driver, wallet);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("L-CREDIT-FAKE-RIDE: the pairs report shows the wallet part and a same-person sign", () => {
  it("each row carries walletPaid, walletTrips and samePerson (none when no sign)", async () => {
    const page = await pairs();
    expect(page.threshold).toBe(5);
    expect(page.items.map((r) => r.riderId)).toEqual([often.rider]);
    const row = page.items[0]!;
    expect(row.trips).toBe(6);
    expect(row.walletPaid).toEqual({ amountMinor: 1_200, currency: "SEK" });
    expect(row.walletTrips).toBe(2);
    expect(row.samePerson).toBe("none");
  });

  it("samePerson=true: ONE wallet-paid ride of the same person is seen, whatever the threshold; phone, account and device", async () => {
    const page = await pairs("&samePerson=true");
    const byRider = new Map(page.items.map((r) => [r.riderId, r]));
    expect(byRider.get(phone.rider)).toMatchObject({ driverId: phone.driver, trips: 1, walletTrips: 1, walletPaid: { amountMinor: 4_000, currency: "SEK" }, samePerson: "same_phone" });
    expect(byRider.get(account.rider)).toMatchObject({ driverId: account.driver, trips: 1, walletTrips: 1, walletPaid: { amountMinor: 2_500, currency: "SEK" }, samePerson: "same_account" });
    expect(byRider.get(device.rider)).toMatchObject({ driverId: device.driver, trips: 1, walletTrips: 1, walletPaid: { amountMinor: 1_000, currency: "SEK" }, samePerson: "same_device" });
    // No sign (friends, often) or no wallet part (noWallet): not in this list.
    expect([...byRider.keys()].sort()).toEqual([phone.rider, account.rider, device.rider].sort());
  });

  it("samePerson=true pages with the same cursor; samePerson=false is the plain report", async () => {
    const first = await pairs("&samePerson=true&limit=2");
    expect(first.items).toHaveLength(2);
    const next = (await call(app, "GET", `/admin/finance/credit-pairs?country=SE&samePerson=true&limit=2&cursor=${first.nextCursor}`, finance)).json() as { items: Row[]; nextCursor?: string };
    expect(next.items).toHaveLength(1);
    expect(next.nextCursor).toBeUndefined();
    expect(new Set([...first.items, ...next.items].map((r) => r.riderId)).size).toBe(3);
    expect((await pairs("&samePerson=false")).items.map((r) => r.riderId)).toEqual([often.rider]);
  });

  it("it only reads: no trip, credit or wallet changes, and it needs no switch (moveraCredit stays off)", async () => {
    const count = async (t: "trips" | "earnings_entries" | "wallet_entries") => (await database.db.selectFrom(t).select((eb) => eb.fn.countAll().as("n")).executeTakeFirstOrThrow()).n;
    const before = [await count("trips"), await count("earnings_entries"), await count("wallet_entries")];
    await pairs("&samePerson=true");
    expect([await count("trips"), await count("earnings_entries"), await count("wallet_entries")]).toEqual(before);
    const rules = await database.db.selectFrom("config_live").select("document").where("doc", "=", "country_rules").execute();
    expect(rules.some((r) => (r.document as { moveraCredit?: { enabled?: boolean } }).moveraCredit?.enabled === true)).toBe(false);
  });
});
