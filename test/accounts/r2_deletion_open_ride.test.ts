import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { deletionRequests } from "../../src/accounts/deletion.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

// R2 (owner 2026-12-24, PROOF-ORDER.md R2; red test by account 2 Fable 2, zz_audit_f4): POST /account/deletion looks only at the rider's 50 newest trips for an open one.
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-20T10:00:00Z") };
beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

it("a booked ride that is still open is seen even after 50 newer finished rides", async () => {
  const phone = TEST_PHONES[4]!;
  const h = (await signIn(app, phone, "rider")).headers;
  const rider = (await database.db.selectFrom("riders").select("rider_id").where("phone", "=", phone).executeTakeFirstOrThrow()).rider_id;
  const booked = await insertTrip(database.db, rider, { status: "requested", kind: "scheduled" });
  await database.db.updateTable("trips").set({ created_at: new Date("2026-10-01T10:00:00Z") }).where("trip_id", "=", booked).execute();
  for (let i = 0; i < 50; i += 1) {
    const t = await insertTrip(database.db, rider, { status: "completed" });
    await database.db.updateTable("trips").set({ created_at: new Date(Date.parse("2026-11-01T10:00:00Z") + i * 3_600_000) }).where("trip_id", "=", t).execute();
  }
  const res = await call(app, "POST", "/account/deletion", h);
  expect(res.statusCode).toBe(409);
  expect(res.json().reason).toBe("deletion_open_trip");
});

const fiftyFinished = async (riderId: string, driverId: string | null = null) => {
  for (let i = 0; i < 50; i += 1) {
    const t = await insertTrip(database.db, riderId, { status: "completed", driverId });
    await database.db.updateTable("trips").set({ created_at: new Date(Date.parse("2026-11-01T10:00:00Z") + i * 3_600_000) }).where("trip_id", "=", t).execute();
  }
};

it("route 50: a driver holding an old booked ride behind 50 newer finished rides is refused too", async () => {
  const riderPhone = TEST_PHONES[3]!;
  await signIn(app, riderPhone, "rider");
  const riderId = (await database.db.selectFrom("riders").select("rider_id").where("phone", "=", riderPhone).executeTakeFirstOrThrow()).rider_id;
  const driverPhone = TEST_PHONES[2]!;
  const d = (await signIn(app, driverPhone, "driver")).headers;
  const driverId = (await database.db.selectFrom("drivers").select("driver_id").where("phone", "=", driverPhone).executeTakeFirstOrThrow()).driver_id;
  const booked = await insertTrip(database.db, riderId, { status: "accepted", kind: "scheduled", driverId });
  await database.db.updateTable("trips").set({ created_at: new Date("2026-10-01T10:00:00Z") }).where("trip_id", "=", booked).execute();
  await fiftyFinished(riderId, driverId);
  const res = await call(app, "POST", "/driver/account/deletion", d);
  expect(res.statusCode).toBe(409);
  expect(res.json().reason).toBe("deletion_open_trip");
  expect((await database.db.selectFrom("drivers").select("deletion_requested_at").where("driver_id", "=", driverId).executeTakeFirstOrThrow()).deletion_requested_at).toBeNull();
});

it("the staff deletion list names the old open ride as the reason the account waits (never due)", async () => {
  const phone = TEST_PHONES[5]!;
  await signIn(app, phone, "rider");
  const riderId = (await database.db.selectFrom("riders").select("rider_id").where("phone", "=", phone).executeTakeFirstOrThrow()).rider_id;
  // A request made before the ride was booked (e.g. an older server), long past its 30 days.
  await database.db.updateTable("riders").set({ deletion_requested_at: new Date("2026-09-01T10:00:00Z") }).where("rider_id", "=", riderId).execute();
  const booked = await insertTrip(database.db, riderId, { status: "requested", kind: "scheduled" });
  await database.db.updateTable("trips").set({ created_at: new Date("2026-10-01T10:00:00Z") }).where("trip_id", "=", booked).execute();
  await fiftyFinished(riderId);
  const list = await deletionRequests(database.db, clock.now);
  const item = list.items.find((i) => i.accountId === riderId);
  expect(item).toMatchObject({ status: "waiting", waitingReason: "open_trip" });
});
