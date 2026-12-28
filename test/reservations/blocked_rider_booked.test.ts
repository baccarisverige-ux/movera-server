import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, fakeOsrm, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.246 (contract.json#riderModeration.limitedSession.bookedRide.cancelledByBlock): a rider who is still blocked when
 * the search for their booked ride would start. Real server, its own database, a pretend card company.
 */
const fake = cardFake();
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let rider: Rider;
let driver: Driver;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: fake.api, now: new Date("2026-11-05T05:00:00Z") });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await jump(3600);
  owner = await sim.admin("super");
  await sim.db.updateTable("riders").set({ status: "active", moderation_level: "none", moderation_until: null, language: "en" }).where("rider_id", "=", rider.id).execute();
  fake.reset();
});

async function jump(seconds: number): Promise<void> {
  sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000);
  if (driver.position) await driver.heartbeat();
  await sim.tick();
}
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const dispatchAt = async (tripId: string) => Date.parse(((await row(tripId)).reservation as { dispatchAt: string }).dispatchAt);
const toDispatch = async (tripId: string, plusSeconds = 1) => jump(((await dispatchAt(tripId)) - sim.clock.now.getTime()) / 1000 + plusSeconds);
const inHours = (h: number) => new Date(sim.clock.now.getTime() + h * 3_600_000).toISOString();

async function book(extra: Json = {}, scheduledAt = inHours(5)): Promise<string> {
  const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt })).body["quotes"][0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt, paymentMethod: "cash", ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const tripId = res.body["tripId"] as string;
  expect([(await row(tripId)).status, ((await row(tripId)).reservation as { mode: string }).mode], "setup: it waits for its search").toEqual(["requested", "list"]);
  return tripId;
}
async function take(tripId: string): Promise<void> {
  expect((await driver.post(`/driver/reservations/${tripId}/accept`, {})).status).toBe(200);
}
async function moderate(level: "none" | "paused" | "banned", pauseDays?: number): Promise<void> {
  const { version } = await sim.db.selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow();
  const res = await owner.post(`/admin/riders/${rider.id}/moderation`, { expectedVersion: version, level, reason: "Rules", ...(level === "paused" ? { pauseDays: pauseDays ?? 7 } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const notices = async (subjectId: string, tripId: string) =>
  sim.db.selectFrom("notifications").select(["kind", "title", "body", "bell", "data"]).where("subject_id", "=", subjectId).where("trip_id", "=", tripId).orderBy("created_at").execute();
const told = async (tripId: string) => (await notices(rider.id, tripId)).filter((n) => ["reservation_rider_blocked", "trip_update"].includes(n.kind));
const timersOf = async (tripId: string) => (await sim.db.selectFrom("timers").select("kind").where("ref_id", "like", `${tripId}%`).execute()).map((t) => t.kind);

describe("a rider who is still blocked when the search for their booked ride would start", () => {
  it.each([["paused", "paused"], ["banned", "blocked"]] as const)("%s: the ride is cancelled by the system, free, and the rider is told why, once", async (level, word) => {
    const tripId = await book();
    await moderate(level);
    await toDispatch(tripId, -60);
    expect((await row(tripId)).status, "not before its search time").toBe("requested");
    await toDispatch(tripId);
    const after = await row(tripId);
    expect(after).toMatchObject({ status: "cancelled_by_system", ended_by_command: "system_cancel", driver_id: null, search_step: null });
    expect(after.cancellation).toMatchObject({ actor: "system", reasonCode: "system_rider_blocked", fee: null });
    expect([after.driver_earnings_minor, after.driver_bonus_minor, after.commission_minor].map(Number)).toEqual([0, 0, 0]);
    expect(await sim.db.selectFrom("rider_fees").selectAll().where("trip_id", "=", tripId).execute()).toEqual([]);
    expect(await sim.db.selectFrom("offers").selectAll().where("trip_id", "=", tripId).execute(), "nobody is asked").toEqual([]);
    const mine = await told(tripId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "reservation_rider_blocked", title: "Trip cancelled", bell: false });
    const at = after.scheduled_at!;
    const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Stockholm", hour: "2-digit", minute: "2-digit" }).format(at);
    const day = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Stockholm", day: "numeric", month: "long" }).format(at);
    expect(mine[0]!.body).toBe(`Your booked ride on ${day} at ${time} was cancelled because your account is ${word}. You pay nothing for it.`);
    expect(await timersOf(tripId), "nothing is left to run").toEqual([]);
    await jump(6 * 3600);
    expect(await told(tripId)).toHaveLength(1);
    expect((await row(tripId)).status).toBe("cancelled_by_system");
  });

  it("in Swedish and in French", async () => {
    for (const [language, start] of [["sv", "Din bokade resa "], ["fr", "Votre course "]] as const) {
      const tripId = await book();
      await sim.db.updateTable("riders").set({ language }).where("rider_id", "=", rider.id).execute();
      await moderate("paused");
      await toDispatch(tripId);
      const [mine] = await told(tripId);
      expect(mine!.body.startsWith(start), mine!.body).toBe(true);
      expect(mine!.body).toContain(language === "sv" ? " november " : " novembre ");
      expect(mine!.body).not.toContain("{");
      await moderate("none");
    }
  });

  it("a driver who holds the ride is told at once, and has no mark against them", async () => {
    const tripId = await book();
    await take(tripId);
    await moderate("banned");
    await toDispatch(tripId);
    expect((await row(tripId)).status).toBe("cancelled_by_system");
    const his = (await notices(driver.id, tripId)).filter((n) => n.kind === "trip_cancelled" || (n.data as { moment?: string }).moment !== undefined);
    expect(his.map((n) => [(n.data as { moment?: string }).moment, n.body])).toEqual([["admin_cancelled", "Movera avbokade resan."]]);
    expect(await sim.db.selectFrom("driver_cancels").selectAll().where("trip_id", "=", tripId).execute()).toEqual([]);
    expect(((await driver.get("/driver/reservations?scope=accepted")).body["items"] as Json[]).map((i) => i["tripId"])).not.toContain(tripId);
    expect((await sim.db.selectFrom("drivers").select("online_status").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).online_status).toBe("online");
    expect(await timersOf(tripId)).toEqual([]);
  });

  it("a held ride whose time was changed and kept: the same", async () => {
    const tripId = await book();
    await take(tripId);
    const later = inHours(8);
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: later })).body["quotes"][0];
    const moved = await rider.post(`/trips/${tripId}/reschedule`, { quoteId: quote.quoteId, expectedVersion: (await row(tripId)).version });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((await driver.post(`/driver/reservations/${tripId}/keep`, { keep: true })).status).toBe(200);
    await moderate("banned");
    await toDispatch(tripId);
    expect((await row(tripId)).status).toBe("cancelled_by_system");
  });

  it("the card hold is gone before the rider is told that nothing is paid", async () => {
    const saved = await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    // Main closed cards for later rides (cardPayments.laterRides); this set-up needs one already booked with a card, so it
    // opens them for the booking only, as test/reservations/book_max_six_227.test.ts does (K's condition c).
    setLaterRideCards(true);
    let tripId: string;
    try {
      tripId = await book({ paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
    } finally {
      setLaterRideCards(false);
    }
    expect((await row(tripId)).card_state, "setup: money is held").toBe("held");
    await moderate("banned");
    await toDispatch(tripId);
    expect(await row(tripId)).toMatchObject({ status: "cancelled_by_system", card_state: "held" });
    expect(await told(tripId), "not yet true, not yet said").toEqual([]);
    await jump(61);
    expect(await told(tripId), "still held").toEqual([]);
    await cardSweep(sim.db, sim.clock.now);
    expect((await row(tripId)).card_state).toBe("released");
    expect(fake.ops("cancel")).toHaveLength(1);
    expect(fake.totalPaid()).toBe(0);
    await jump(61);
    expect((await told(tripId)).map((n) => n.kind)).toEqual(["reservation_rider_blocked"]);
    await jump(3600);
    expect(await told(tripId)).toHaveLength(1);
  });

  it("a release the card company did not take yet counts as held", async () => {
    const tripId = await book();
    const until = new Date(sim.clock.now.getTime() + 5 * 86_400_000);
    await sim.db.insertInto("trip_card_holds").values({ payment_intent_id: `pi_${tripId}`, trip_id: tripId, change_id: "release", amount_minor: 100, hold_expires_at: until, status: "to_release", created_at: sim.clock.now }).execute();
    await moderate("banned");
    await toDispatch(tripId);
    expect((await row(tripId)).status).toBe("cancelled_by_system");
    expect(await told(tripId)).toEqual([]);
    await sim.db.updateTable("trip_card_holds").set({ status: "released" }).where("trip_id", "=", tripId).execute();
    await jump(61);
    expect(await told(tripId)).toHaveLength(1);
  });
});

describe("what does not change", () => {
  it("a block that was lifted, or a pause that has ended by then: the ride is searched as usual", async () => {
    const lifted = await book();
    await moderate("banned");
    await moderate("none");
    await toDispatch(lifted);
    expect(["searching", "offered"]).toContain((await row(lifted)).status);
    expect(await told(lifted)).toEqual([]);
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "=", lifted).execute();
    const ended = await book({}, inHours(30));
    await moderate("paused", 1);
    await toDispatch(ended);
    expect(["searching", "offered"]).toContain((await row(ended)).status);
    expect(await told(ended)).toEqual([]);
  });

  it("a driver who has set off for the rider finishes the ride", async () => {
    const tripId = await book();
    await take(tripId);
    await sim.db.updateTable("trips").set({ status: "driver_to_pickup" }).where("trip_id", "=", tripId).execute();
    await moderate("banned");
    await toDispatch(tripId);
    expect((await row(tripId)).status).toBe("driver_to_pickup");
  });
});
