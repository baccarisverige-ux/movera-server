import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { startSession } from "../../src/auth/service.js";
import { postLocations, seedDriver } from "../../src/drivers/service.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { approveDriverDocuments, approveVehicleDocuments } from "../support/seed.js";
import { call, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * contract.json#driverOnlineTime (0.18.309): GET /driver/earnings says how long the driver was online in the asked time. The
 * running quarter hour is added up in the row every position already writes; a finished one is one row, in the same
 * transaction. Never too high; absent when the asked time began before the counting.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2027-01-12T08:00:00Z") };
const START = new Date("2027-01-12T08:00:00Z");
const phone = TEST_PHONES[3]!;
const HERE = { lat: 59.3335, lng: 18.0655 };
let driverId = "";
let headers: Record<string, string> = {};

/** An access token lives 15 minutes; the test clock runs for hours. */
const freshToken = async () => {
  const made = await database.db.transaction().execute((trx) => startSession(trx, { jwtSecret: WORLD_JWT_SECRET }, { actor: "driver", subjectId: driverId, zones: ["Z001"] }, {}, clock.now));
  headers = { authorization: `Bearer ${made.accessToken}` };
  tokenAt = clock.now;
};
let tokenAt = new Date(0);
const signedIn = async () => {
  if (Math.abs(clock.now.getTime() - tokenAt.getTime()) <= 10 * 60_000) return;
  // A new sign-in sets him offline (one phone at a time): his status is put back as it was.
  const was = await database.db.selectFrom("drivers").select(["online_status", "online_since"]).where("driver_id", "=", driverId).executeTakeFirstOrThrow();
  await freshToken();
  await online(was.online_since, was.online_status);
};

const later = (seconds: number) => void (clock.now = new Date(clock.now.getTime() + seconds * 1000));
const at = (minutes: number) => new Date(START.getTime() + minutes * 60_000);
const send = async (extra: { accuracy?: number } = {}) => {
  await signedIn();
  const res = await call(app, "POST", "/driver/location", headers, { fixes: [{ ...HERE, accuracy: extra.accuracy ?? 5, moving: false, measuredAt: clock.now.toISOString(), ageAtSendMs: 0 }] });
  expect(res.statusCode, res.body).toBe(200);
};
/** Positions every `every` seconds until `minutes` after START. */
const driveUntil = async (minutes: number, every = 30, extra: { accuracy?: number } = {}) => {
  while (clock.now < at(minutes)) {
    later(every);
    await send(extra);
  }
};
const report = async (query = "") => {
  await signedIn();
  const res = await call(app, "GET", `/driver/earnings?period=day${query}`, headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { onlineSeconds?: number; periods: unknown[] };
};
const between = (from: Date, to?: Date) => report(`&from=${from.toISOString()}${to ? `&to=${to.toISOString()}` : ""}`);
const online = (since: Date | null, status = "online") => database.db.updateTable("drivers").set({ online_status: status as never, online_since: since }).where("driver_id", "=", driverId).execute();
const quarters = async () => (await sql<{ quarter: Date; ms: number }>`SELECT quarter, online_ms AS ms FROM driver_online_quarters WHERE driver_id = ${driverId} ORDER BY quarter`.execute(database.db)).rows.map((r) => [r.quarter.toISOString().slice(11, 16), Number(r.ms) / 1000]);

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const made = await database.db.transaction().execute((trx) => seedDriver(trx, { phone, firstName: "Driver SE", make: "Volvo", model: "V60", year: 2021, color: "Black", plate: "ONL001", categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now));
  driverId = made.driverId;
  await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", driverId).execute();
  await approveDriverDocuments(database.db, driverId);
  await approveVehicleDocuments(database.db, made.vehicleId, driverId, "SE");
});
afterAll(async () => {
  await app?.close();
  await database?.drop();
});
beforeEach(async () => {
  clock.now = new Date(START);
  await freshToken();
  await database.db.deleteFrom("driver_locations").where("driver_id", "=", driverId).execute();
  await sql`DELETE FROM driver_online_quarters`.execute(database.db);
  await sql`UPDATE schema_migrations SET applied_at = ${at(-60 * 24 * 30)}`.execute(database.db);
  await online(clock.now);
});

it("40 minutes of positions: 40 minutes online, and no day is added to the report", async () => {
  await send();
  await driveUntil(40);
  const r = await between(at(-60));
  expect(r.onlineSeconds).toBe(40 * 60);
  expect(r.periods).toEqual([]);
  // Two finished quarter hours are two rows; the running one is in the driver's own row.
  expect(await quarters()).toEqual([["08:00", 900], ["08:15", 900]]);
});

it("a silence of more than 120 seconds, a wide position and the time offline add nothing", async () => {
  await send();
  await driveUntil(5);
  later(121);
  await send();
  expect((await between(at(-60))).onlineSeconds).toBe(300);
  // In a garage: heard, but no good place.
  await driveUntil(11, 30, { accuracy: 400 });
  expect((await between(at(-60))).onlineSeconds).toBe(300);
  await online(null, "offline");
  later(30);
  await call(app, "POST", "/driver/location", headers, { fixes: [{ ...HERE, accuracy: 5, moving: false, measuredAt: clock.now.toISOString(), ageAtSendMs: 0 }] });
  await online(clock.now);
  await send();
  later(60);
  await send();
  expect((await between(at(-60))).onlineSeconds).toBe(360);
});

it("a time that starts or ends inside a quarter hour is never too high; a gap over its end is shared", async () => {
  await send();
  later(14 * 60 + 20);
  await send(); // 08:14:20, a long silence: 0
  later(60);
  await send(); // 08:15:20: 40 s before the quarter, 20 s after it
  await driveUntil(45, 20);
  expect(await quarters()).toEqual([["08:00", 40], ["08:15", 900], ["08:30", 900]]);
  expect((await between(at(15), at(45))).onlineSeconds).toBe(1800);
  expect((await between(at(16), at(45))).onlineSeconds).toBe(900);
  expect((await between(at(15), at(44))).onlineSeconds).toBe(900);
  expect((await between(at(0), at(15))).onlineSeconds).toBe(40);
});

it("the same position sent again, a crash and a retry: no quarter hour is lost or counted twice", async () => {
  await send();
  await driveUntil(14.5);
  const body = { fixes: [{ ...HERE, accuracy: 5, moving: false, measuredAt: at(15.5).toISOString(), ageAtSendMs: 0 }] };
  clock.now = at(15.5);
  // The copy dies after the position and its quarter hour were written, before the commit.
  await expect(database.db.transaction().execute(async (trx) => {
    await postLocations(trx, driverId, body, clock.now);
    throw new Error("copy died");
  })).rejects.toThrow("copy died");
  expect(await quarters()).toEqual([]);
  expect((await between(at(-60))).onlineSeconds).toBe(870);
  // The phone sends it again, twice at the same moment.
  await signedIn();
  const both = await Promise.all([1, 2].map(() => call(app, "POST", "/driver/location", headers, body)));
  expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
  expect(await quarters()).toEqual([["08:00", 900]]);
  expect((await between(at(-60))).onlineSeconds).toBe(930);
});

it("asked from before the counting started: absent, never a number that is too low", async () => {
  await sql`UPDATE schema_migrations SET applied_at = ${at(-10)}`.execute(database.db);
  await send();
  await driveUntil(5);
  expect(await between(at(-60))).not.toHaveProperty("onlineSeconds");
  expect((await between(at(-10))).onlineSeconds).toBe(300);
  expect((await between(at(-9))).onlineSeconds).toBe(300);
});

it("never online in the asked time: 0", async () => {
  expect((await between(at(-60))).onlineSeconds).toBe(0);
});

it("the writes stay bounded: 3 hours of a position every 5 seconds are 12 rows", async () => {
  const writes = async () => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM driver_online_quarters`.execute(database.db)).rows[0]!.n);
  await database.db.transaction().execute((trx) => postLocations(trx, driverId, { fixes: [{ ...HERE, accuracy: 5, moving: false, measuredAt: clock.now.toISOString(), ageAtSendMs: 0 }] }, clock.now));
  while (clock.now < at(180)) {
    later(5);
    await database.db.transaction().execute((trx) => postLocations(trx, driverId, { fixes: [{ ...HERE, accuracy: 5, moving: false, measuredAt: clock.now.toISOString(), ageAtSendMs: 0 }] }, clock.now));
  }
  expect(await writes()).toBe(12);
  expect(await quarters()).toEqual(Array.from({ length: 12 }, (_, i) => [at(i * 15).toISOString().slice(11, 16), 900]));
}, 60_000);
