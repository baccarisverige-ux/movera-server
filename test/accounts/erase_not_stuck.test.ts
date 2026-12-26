/**
 * M4: the country's setting (on, days) decides inside the question that picks the drivers to erase, so drivers of a country
 * with erasing off, or with a longer wait, never fill the batch. M5: the rider's first name kept on his rides goes with him.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ERASE_BATCH, deletionRequests, eraseDueAccounts } from "../../src/accounts/deletion.js";
import { tripProjection } from "../../src/trips/projection.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

const DAY = 86_400_000;
const now = new Date("2026-11-20T10:00:00Z");
let database: TestDatabase;

beforeEach(async () => { database = await freshDatabase(); });
afterEach(async () => { await database.drop(); });

async function setting(country: string, accountDeletion: Record<string, unknown>) {
  await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: `standard-${country}`, version: 1, document: JSON.stringify({ country, accountDeletion }), published_at: now, published_by: null })
    .onConflict((c) => c.columns(["doc", "zone_id"]).doUpdateSet({ document: JSON.stringify({ country, accountDeletion }) })).execute();
}
async function driver(country: string | null, daysAgo: number) {
  const id = await insertDriver(database.db);
  await database.db.updateTable("drivers").set({ country, deletion_requested_at: new Date(now.getTime() - daysAgo * DAY) }).where("driver_id", "=", id).execute();
  return id;
}
const erased = async () => (await database.db.selectFrom("drivers").select("driver_id").where("erased_at", "is not", null).execute()).map((r) => r.driver_id).sort();

describe("M4: drivers of one country never hold back another country's", () => {
  it("ten older drivers of a country with erasing off: the driver of a country with erasing on is erased", async () => {
    await setting("SE", { eraseEnabled: false, eraseAfterDays: 30 });
    await setting("FR", { eraseEnabled: true, eraseAfterDays: 30 });
    for (let i = 0; i < ERASE_BATCH; i++) await driver("SE", 100 + i);
    const fr = await driver("FR", 40);
    // due keeps its meaning: past the period and not blocked, also while the country's switch is off.
    expect(await eraseDueAccounts(database.db, now)).toEqual({ due: ERASE_BATCH + 1, erased: 1 });
    expect(await erased()).toEqual([fr]);
    expect(await eraseDueAccounts(database.db, now)).toEqual({ due: ERASE_BATCH, erased: 0 });
  });

  it("ten older drivers of a country with a wait of 365 days: the driver of a country with 30 days is erased", async () => {
    await setting("SE", { eraseEnabled: true, eraseAfterDays: 365 });
    await setting("FR", { eraseEnabled: true, eraseAfterDays: 30 });
    for (let i = 0; i < ERASE_BATCH; i++) await driver("SE", 100 + i);
    const fr = await driver("FR", 40);
    expect(await eraseDueAccounts(database.db, now)).toEqual({ due: 1, erased: 1 });
    expect(await erased()).toEqual([fr]);
  });

  it("erases nobody whom the rule of his own country does not erase, and the admin's list shows the same rule", async () => {
    await setting("SE", { eraseEnabled: false, eraseAfterDays: 30 });
    await setting("FR", { eraseEnabled: true, eraseAfterDays: 60 });
    // TN has no setting at all: erasing is off there. A driver without a country follows SE.
    const off = [await driver("SE", 400), await driver(null, 400), await driver("TN", 400)];
    const early = [await driver("FR", 59), await driver("SE", 29)];
    const go = await driver("FR", 60);
    const inRide = await driver("FR", 100);
    await insertTrip(database.db, await insertRider(database.db), { driverId: inRide, status: "accepted" });
    // The admin's list before the run: the driver who goes has no waiting reason, the others say why.
    const list = new Map((await deletionRequests(database.db, now)).items.map((i) => [i.accountId, `${i.status}:${"waitingReason" in i ? i.waitingReason : ""}`]));
    expect(list.get(go)).toBe("waiting:");
    for (const id of off) expect(list.get(id)).toBe("waiting:erase_off");
    for (const id of early) expect(list.get(id)).toBe("requested:");
    expect(list.get(inRide)).toBe("waiting:open_trip");
    // due: the one who goes + the three past their period with erasing off.
    expect(await eraseDueAccounts(database.db, now)).toEqual({ due: 4, erased: 1 });
    expect(await erased()).toEqual([go]);
    for (let i = 0; i < 3; i++) await eraseDueAccounts(database.db, now);
    expect(await erased()).toEqual([go]);
  });

  it.each([
    ["days below 30 read as 30", { eraseEnabled: true, eraseAfterDays: 5 }, 30],
    ["days above 365 read as 365", { eraseEnabled: true, eraseAfterDays: 9999 }, 365],
    ["days that are no whole number read as 30", { eraseEnabled: true, eraseAfterDays: "90" }, 30],
    ["erasing is on only for a real true", { eraseEnabled: "true", eraseAfterDays: 30 }, null],
  ])("a bad setting reads as today: %s", async (_name, value, days) => {
    await setting("FR", value);
    const early = await driver("FR", (days ?? 30) - 1);
    const past = await driver("FR", days ?? 400);
    expect((await eraseDueAccounts(database.db, now)).erased).toBe(days === null ? 0 : 1);
    expect(await erased()).toEqual(days === null ? [] : [past]);
    expect(await erased()).not.toContain(early);
  });

  it("at most ten drivers a run; the next run takes the rest", async () => {
    await setting("FR", { eraseEnabled: true, eraseAfterDays: 30 });
    for (let i = 0; i < ERASE_BATCH + 2; i++) await driver("FR", 40 + i);
    expect((await eraseDueAccounts(database.db, now)).erased).toBe(ERASE_BATCH);
    expect((await eraseDueAccounts(database.db, now)).erased).toBe(2);
  });
});

describe("M5: the first name on the rides goes with the rider", () => {
  it("firstName leaves rider_summary on every ride of his; the rating stays; other riders' rides are untouched", async () => {
    await setting("SE", { eraseEnabled: true, eraseAfterDays: 30 });
    const rider = await insertRider(database.db);
    const other = await insertRider(database.db);
    const ride = async (riderId: string, summary: Record<string, unknown> | null) => {
      const id = await insertTrip(database.db, riderId, { status: "completed" });
      await database.db.updateTable("trips").set({ rider_summary: summary === null ? null : JSON.stringify(summary) }).where("trip_id", "=", id).execute();
      return id;
    };
    const rated = await ride(rider, { firstName: "Sara", rating: 4.8 });
    const booked = await ride(rider, { firstName: "Sara" });
    const none = await ride(rider, null);
    const theirs = await ride(other, { firstName: "Bo", rating: 4.5 });
    await database.db.updateTable("riders").set({ first_name: "Sara", deletion_requested_at: new Date(now.getTime() - 31 * DAY) }).where("rider_id", "=", rider).execute();
    expect((await eraseDueAccounts(database.db, now)).erased).toBe(1);
    const summary = async (id: string) => (await database.db.selectFrom("trips").select("rider_summary").where("trip_id", "=", id).executeTakeFirstOrThrow()).rider_summary;
    expect(await summary(rated)).toEqual({ rating: 4.8 });
    expect(await summary(booked)).toEqual({});
    expect(await summary(none)).toBeNull();
    expect(await summary(theirs)).toEqual({ firstName: "Bo", rating: 4.5 });
  });

  it("a ride whose rider is erased shows no `rider` at all (RiderSummary requires firstName); any other ride shows it as before", async () => {
    const rider = await insertRider(database.db);
    const view = async (summary: Record<string, unknown> | null, viewer: "rider" | "driver" | "admin") => {
      const id = await insertTrip(database.db, rider, { status: "completed" });
      await database.db.updateTable("trips").set({ rider_summary: summary === null ? null : JSON.stringify(summary) }).where("trip_id", "=", id).execute();
      return tripProjection(await database.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow(), viewer);
    };
    for (const viewer of ["driver", "admin"] as const) {
      expect(await view({ rating: 4.8 }, viewer)).not.toHaveProperty("rider");
      expect(await view({}, viewer)).not.toHaveProperty("rider");
      expect(await view(null, viewer)).not.toHaveProperty("rider");
      expect((await view({ firstName: "Sara", rating: 4.8 }, viewer))["rider"]).toEqual({ firstName: "Sara", rating: 4.8 });
    }
    expect(await view({ firstName: "Sara" }, "rider")).not.toHaveProperty("rider");
  });
});
