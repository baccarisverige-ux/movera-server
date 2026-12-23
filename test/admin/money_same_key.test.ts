import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The app first (approvals.ts, imported first, meets an older import cycle through guard.ts).
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";

/**
 * L-ADMIN-MONEY-SENT-TWICE, server half: the admin app sends a money call again with the SAME Idempotency-Key (a lost
 * answer, a retry). Every money call answers the first answer again and moves the money once: part refund, driver pay,
 * wallet credit, driver bonus, and an over-the-limit amount the admin approves himself with a two-step code.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let rider: Rider;
let driver: Driver;
const PASSWORD = "a long e2e test password";
const db = () => sim.database.db;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
let n = 0;
const key = () => `same-key-money-${String(++n).padStart(6, "0")}`;

async function completedTrip(): Promise<string> {
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await drive(driver, tripId, "in_trip");
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  expect((await driver.command(tripId, "complete", {})).body.status).toBe("completed");
  return tripId;
}
/** Sent twice with one key: the same status and body both times. */
async function twice(by: Admin, path: string, body: Json): Promise<Json> {
  const k = key();
  const first = await by.post(path, body, k);
  expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
  const again = await by.post(path, body, k);
  expect([again.status, again.body], `${path}: the repeat answers the first answer`).toEqual([first.status, first.body]);
  return first.body;
}
const sumOf = async (table: "refunds" | "earnings_entries", tripId: string, kind?: string) => {
  let q = db().selectFrom(table as "refunds").select("amount_minor").where("trip_id", "=", tripId);
  if (kind) q = (q as never as { where: (...a: unknown[]) => typeof q }).where("kind", "=", kind);
  return (await q.execute()).map((r) => Number(r.amount_minor));
};

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("L-ADMIN-MONEY-SENT-TWICE: one Idempotency-Key sent twice = the first answer, the money once", () => {
  it("part refund", async () => {
    const tripId = await completedTrip();
    await twice(owner, `/admin/trips/${tripId}/refund`, { expectedVersion: (await owner.trip(tripId)).version, amount: sek(1_000), reason: "detour" });
    expect(await sumOf("refunds", tripId)).toEqual([1_000]);
  });

  it("driver pay", async () => {
    const tripId = await completedTrip();
    await twice(owner, `/admin/trips/${tripId}/driver-pay`, { expectedVersion: (await owner.trip(tripId)).version, change: sek(2_000), reason: "Long wait" });
    expect(await sumOf("earnings_entries", tripId, "adjustment")).toEqual([2_000]);
  });

  it("wallet credit", async () => {
    const version = (await db().selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version;
    const before = await db().selectFrom("wallet_entries").select("entry_id").where("rider_id", "=", rider.id).execute();
    await twice(owner, `/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: version, amount: sek(3_000), reason: "Once" });
    const after = await db().selectFrom("wallet_entries").select(["entry_id", "amount_minor"]).where("rider_id", "=", rider.id).execute();
    expect(after.filter((e) => !before.some((b) => b.entry_id === e.entry_id)).map((e) => Number(e.amount_minor))).toEqual([3_000]);
  });

  it("driver bonus", async () => {
    const tripId = await completedTrip();
    const before = Number((await db().selectFrom("trips").select("driver_bonus_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).driver_bonus_minor ?? 0);
    await twice(owner, `/admin/trips/${tripId}/driver-bonus`, { expectedVersion: (await owner.trip(tripId)).version, amount: sek(1_500), note: "Thanks" });
    const row = await db().selectFrom("trips").select("driver_bonus_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(Number(row.driver_bonus_minor) - before).toBe(1_500);
  });

  it("self-approve over the limit with a two-step code", async () => {
    await db().deleteFrom("admin_approval_settings").execute();
    await db().insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: 100 }), updated_at: sim.clock.now }).execute();
    const solo = await sim.admin("super");
    const start = await solo.post("/admin/auth/totp/enrol", { password: PASSWORD });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const secret = base32Decode(String(start.body["secret"]));
    expect((await solo.post("/admin/auth/totp/enrol/confirm", { code: totpCode(secret, totpStep(sim.clock.now)) })).status).toBe(200);
    sim.clock.now = new Date(sim.clock.now.getTime() + 31_000);
    const tripId = await completedTrip();
    await db().updateTable("admins").set({ active: false }).where("admin_id", "not in", [solo.id]).execute();
    try {
      const body = { expectedVersion: (await solo.trip(tripId)).version, amount: sek(5_000), reason: "detour", approvalAware: true, secondFactor: { totpCode: totpCode(secret, totpStep(sim.clock.now)) } };
      const made = await twice(solo, `/admin/trips/${tripId}/refund`, body);
      expect(made).toMatchObject({ amount: sek(5_000) });
      expect(await sumOf("refunds", tripId)).toEqual([5_000]);
    } finally {
      await db().updateTable("admins").set({ active: true }).execute();
      await db().deleteFrom("admin_approval_settings").execute();
    }
  });
});
