import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * Release review 04:16 (c), small: samePerson=true must not ask the same-person sign once per pair before the page is cut.
 * The sign is read in the report's one query (the same rules as promotions/fraud.ts sharedIdentity, checked below), so the
 * per-pair lookup is never called and the page is cut in SQL.
 */
const calls = vi.hoisted(() => ({ n: 0 }));
vi.mock("../../src/promotions/fraud.js", async (orig) => {
  const real = await orig<typeof import("../../src/promotions/fraud.js")>();
  return { ...real, sharedIdentity: (...a: Parameters<typeof real.sharedIdentity>) => { calls.n += 1; return real.sharedIdentity(...a); } };
});
const { creditPairs } = await import("../../src/finance/creditPairs.js");
const { sharedIdentity } = await import("../../src/promotions/fraud.js");

let database: TestDatabase;
const NOW = new Date("2026-12-09T10:00:00Z");
const who = { subjectId: "adm_x", actor: "admin", zones: ["*"], perms: ["finance.read"] } as never;
const pairs: Array<{ rider: string; driver: string }> = [];

async function done(riderId: string, driverId: string, wallet: number) {
  const id = await insertTrip(database.db, riderId, { status: "completed", driverId });
  await database.db.updateTable("trips").set({ zone_id: "Z001", currency: "SEK", fare_minor: 15_000, wallet_applied_minor: wallet, ended_at: new Date(NOW.getTime() - 3600_000) }).where("trip_id", "=", id).execute();
}

beforeAll(async () => {
  database = await freshDatabase();
  for (let i = 0; i < 12; i++) {
    const driver = await insertDriver(database.db);
    const phone = (await database.db.selectFrom("drivers").select("phone").where("driver_id", "=", driver).executeTakeFirstOrThrow()).phone;
    const rider = await insertRider(database.db, i % 4 === 0 ? { phone } : {});
    if (i % 4 === 1) await sql`INSERT INTO auth_provider_links (provider, provider_subject, actor, subject_id, created_at) VALUES ('google', ${`s${i}`}, 'rider', ${rider}, now()), ('google', ${`s${i}`}, 'driver', ${driver}, now())`.execute(database.db);
    if (i % 4 === 2) for (const [a, s] of [["rider", rider], ["driver", driver]] as const) await sql`INSERT INTO biometric_devices (id, actor, subject_id, device_id, platform, kind, token_sha256, last_sms_at) VALUES (${`b_${s}`}, ${a}, ${s}, ${`d${i}`}, 'ios', 'face', ${`h_${s}`}, now())`.execute(database.db);
    await done(rider, driver, 1_000 + i);
    pairs.push({ rider, driver });
  }
});
afterAll(async () => database.drop());

describe("samePerson=true reads the sign in one query", () => {
  it("never asks per pair, and pages in SQL: 9 signed pairs of 12, limit 4", async () => {
    calls.n = 0;
    const first = await creditPairs(database.db, who, { country: "SE", limit: 4, samePerson: true }, NOW);
    const second = await creditPairs(database.db, who, { country: "SE", limit: 4, samePerson: true, cursor: first.nextCursor }, NOW);
    const third = await creditPairs(database.db, who, { country: "SE", limit: 4, samePerson: true, cursor: second.nextCursor }, NOW);
    expect(calls.n).toBe(0);
    expect([first.items.length, second.items.length, third.items.length]).toEqual([4, 4, 1]);
    expect(third.nextCursor).toBeUndefined();
  });

  it("the sign is the same as promotions/fraud.ts sharedIdentity for every pair", async () => {
    const page = await creditPairs(database.db, who, { country: "SE", limit: 50, minTrips: 2 }, NOW);
    const all = await creditPairs(database.db, who, { country: "SE", limit: 50, samePerson: true }, NOW);
    const map = { shared_phone: "same_phone", shared_account: "same_account", shared_device: "same_device" } as const;
    for (const p of pairs) {
      const r = await sharedIdentity(database.db, p.rider, p.driver);
      const row = all.items.find((x) => x.riderId === p.rider);
      expect(row?.samePerson ?? "none").toBe(r === null ? "none" : map[r]);
    }
    expect(page.items).toEqual([]);
  });
});
