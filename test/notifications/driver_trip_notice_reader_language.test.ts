import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TripRow } from "../../src/db/tripLog.js";
import { amountText, DRIVER_TRIP_PUSH, pushDriverTripMoment } from "../../src/notifications/driverTripPush.js";
import { listNotifications, markNotificationRead } from "../../src/notifications/service.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * Audit apps-every-control 2026-11-20 N4: a French row "Course annulée" in the Swedish driver app. The bell kept only
 * the language of the moment the notice was written. Now it reads in the driver's own language of today.
 */
let database: TestDatabase;
const now = new Date("2026-12-22T12:00:00Z");
const T = DRIVER_TRIP_PUSH;

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

async function driverWithTrip(language: string | null) {
  const riderId = await insertRider(database.db);
  const driverId = await insertDriver(database.db);
  await setLanguage(driverId, language);
  const tripId = await insertTrip(database.db, riderId, { driverId, status: "accepted" });
  const trip = (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as TripRow;
  return { driverId, trip };
}
const setLanguage = (driverId: string, language: string | null) => database.db.updateTable("drivers").set({ language }).where("driver_id", "=", driverId).execute();
const bell = async (driverId: string) => (await listNotifications(database.db, { audience: "driver", subjectId: driverId }, { limit: 10 })).items[0]!;

describe("N4: a driver trip notice reads in the driver's language of today", () => {
  it("written in French, the driver now uses Swedish: the bell shows Swedish and never sends the other languages", async () => {
    const { driverId, trip } = await driverWithTrip("fr");
    await pushDriverTripMoment(database.db, driverId, trip, "rider_cancelled", now);
    expect(await bell(driverId)).toMatchObject({ title: T.title.fr, body: T.texts.rider_cancelled.fr });
    await setLanguage(driverId, "sv");
    const row = await bell(driverId);
    expect(row).toMatchObject({ title: T.title.sv, body: T.texts.rider_cancelled.sv });
    expect((row as { data?: unknown }).data).toEqual({ tripId: trip.trip_id, moment: "rider_cancelled" });
  });

  it("the late-cancel fee line follows the language too", async () => {
    const { driverId, trip } = await driverWithTrip("fr");
    await pushDriverTripMoment(database.db, driverId, { ...trip, cancellation: { driverShare: { amountMinor: 3500, currency: "SEK" } } } as TripRow, "rider_cancelled", now);
    await setLanguage(driverId, "en");
    const english = await bell(driverId);
    expect(english.body).toBe(`${T.texts.rider_cancelled.en} ${T.texts.fee.en.replace("{amount}", amountText(3500, "SEK", "en"))}`);
  });

  it("a longer language tag (sv-SE) counts as Swedish", async () => {
    const { driverId, trip } = await driverWithTrip("fr");
    await pushDriverTripMoment(database.db, driverId, trip, "admin_cancelled", now);
    await setLanguage(driverId, "sv-SE");
    expect(await bell(driverId)).toMatchObject({ title: T.title.sv, body: T.texts.admin_cancelled.sv });
  });

  it("marking it read answers in the same language as the list", async () => {
    const { driverId, trip } = await driverWithTrip("fr");
    await pushDriverTripMoment(database.db, driverId, trip, "rider_cancelled", now);
    await setLanguage(driverId, "sv");
    const { notificationId } = await bell(driverId);
    const read = await markNotificationRead(database.db, { audience: "driver", subjectId: driverId }, notificationId, now);
    expect(read).toMatchObject({ read: true, title: T.title.sv, body: T.texts.rider_cancelled.sv });
  });

  it("no language of the driver's own: the row stays as the rule wrote it (the trip country's language)", async () => {
    const { driverId, trip } = await driverWithTrip(null);
    await pushDriverTripMoment(database.db, driverId, trip, "rider_cancelled", now);
    const stored = await database.db.selectFrom("notifications").select(["title", "body"]).where("subject_id", "=", driverId).executeTakeFirstOrThrow();
    expect(await bell(driverId)).toMatchObject(stored);
  });
});
