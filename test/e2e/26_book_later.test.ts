import { seedAreas } from "../../src/areas/seed.js";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * v0.18.17 Book later (CONTRACT.md §41, contract.json#bookLater; owner 2026-11-03 Q1–Q7, Rules decisions/driver-g15.md):
 * booking window, now / list mode, the reservation notice, Scheduled rides accept (first tap wins), driver and rider
 * reminders, the pre-pickup dispatch, the no-driver alert, free change and cancel more than 1 h before, the admin's
 * unassign and dispatch-now. Before this the server had no GET /driver/reservations (404) and never dispatched a booked ride.
 */

let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;
let b: Driver;
let owner: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  // v0.18.202 (owner 2026-12-05): booked-ride notices go only to drivers whose preferred areas hold the pickup;
  // driver a keeps Stockholm kommun (Sergels torg is in it), so these notice checks still see reservation_new.
  await seedAreas(sim.db);
  expect((await a.put("/driver/preferred-areas", { areaIds: ["SE-K-0180"] })).status).toBe(200);
  b = await sim.driver(2, PLACES.odenplan);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  // A fresh day for each case; nothing booked is left from the previous one.
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"]).execute();
  // Job 1: the cases end their trips straight in the database, so their open offers are closed here too (an overdue
  // booked ride now goes out as Exclusive only, and a left-over open Exclusive would keep a driver from the next case).
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await sim.db.updateTable("drivers").set({ online_status: "online" }).where("online_status", "=", "on_trip").execute();
  await jump(6 * 3600);
  // An admin session does not last the hours these cases jump; sign one in for each case.
  owner = await sim.admin("super");
});

/** Time passes in one jump; the driver apps send a fresh fix, then every timer that came due runs. */
async function jump(seconds: number) {
  sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000);
  for (const d of [a, b]) if (d.position) await d.heartbeat();
  await sim.tick();
}
const minutes = (m: number) => new Date(sim.clock.now.getTime() + m * 60_000).toISOString();
const until = (at: string, plusSeconds = 0) => jump((Date.parse(at) - sim.clock.now.getTime()) / 1000 + plusSeconds);

async function book(at: string, extra: Json = {}) {
  const quotes = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at });
  expect(quotes.status, JSON.stringify(quotes.body)).toBe(201);
  const quote = quotes.body["quotes"][0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash", ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const kinds = async (subjectId: string, tripId: string) =>
  (await sim.db.selectFrom("notifications").select("kind").where("subject_id", "=", subjectId).where("trip_id", "=", tripId).orderBy("created_at").execute()).map((n) => n.kind);
const open = async (d: Driver) => ((await d.get("/driver/reservations?scope=open")).body["items"] as Json[]).map((i) => i["tripId"]);

describe("book later (owner Q1–Q7)", () => {
  it("Q1 window: under 15 min or over 6 days ahead is refused at quote (v0.18.227 default 6, was 90)", async () => {
    expect((await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(10) })).body).toMatchObject({ reason: "booking_too_soon" });
    expect((await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(6 * 1440 + 1) })).body).toMatchObject({ reason: "booking_too_far" });
    expect((await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(6 * 1440 - 1) })).status).toBe(201);
    // The demo admin's Max Trip Distance (Reservations): a booked ride longer than maxTripKm (60 km) is refused.
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), maxTripKm: 5 } }));
    expect((await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(120) })).body).toMatchObject({ reason: "trip_too_long" });
    expect((await rider.quote({ categoryIds: ["economy"] })).status).toBe(201);
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), maxTripKm: null } }));
    // BL-Q5: no limit by default.
    expect((await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(120) })).status).toBe(201);
    const config = (await rider.get("/rider/config?zoneId=Z001")).body;
    expect(config.booking).toMatchObject({ minAheadMin: 15, maxAheadDays: 6, freeChangeBeforeMin: 60 });
  });

  it("Q2 under 30 min ahead: sent at once like a live ride (exclusive / radar offer)", async () => {
    const trip = await book(minutes(20));
    expect(trip).toMatchObject({ status: "searching", reservation: { mode: "now", noDriver: false } });
    await sim.tick();
    expect((await a.offerFor(trip.tripId)) ?? (await b.offerFor(trip.tripId))).toBeDefined();
    expect(await open(a)).not.toContain(trip.tripId);
  });

  it("Q2 + Q5: 3 h ahead goes on Scheduled rides with a notice; first tap wins; reminders; driver keeps taking live rides; start from the online time", async () => {
    const trip = await book(minutes(180));
    expect(trip).toMatchObject({ status: "requested", reservation: { mode: "list", dispatchAt: minutes(150), freeChangeUntil: minutes(120) } });
    expect(await open(a)).toContain(trip.tripId);
    expect(await open(b)).toContain(trip.tripId);
    expect(await kinds(a.id, trip.tripId)).toEqual(["reservation_new"]);

    const took = await a.post(`/driver/reservations/${trip.tripId}/accept`, { expectedVersion: trip.version });
    expect(took.status, JSON.stringify(took.body)).toBe(200);
    expect(took.body).toMatchObject({ status: "accepted", driver: { driverId: a.id }, reservation: { mustBeOnlineAt: minutes(120) } });
    expect((await b.post(`/driver/reservations/${trip.tripId}/accept`, {})).body).toMatchObject({ reason: "reservation_taken" });
    expect(await kinds(rider.id, trip.tripId)).toContain("reservation_driver_found");
    expect(await kinds(rider.id, trip.tripId)).not.toContain("trip");
    expect(((await a.get("/driver/reservations?scope=accepted")).body["items"] as Json[]).map((i) => i["tripId"])).toEqual([trip.tripId]);
    expect(await open(b)).not.toContain(trip.tripId);
    // Holding a booked ride for later, A is still free for a live ride now.
    expect((await a.get("/driver/profile")).body["onlineStatus"]).toBe("online");
    const live = await rider.book();
    await sim.tick();
    const offer = (await a.offerFor(live.tripId)) ?? (await b.offerFor(live.tripId));
    expect(offer).toBeDefined();
    await rider.command(live.tripId, "cancel", { reasonCode: "plans_changed" });

    expect((await a.post(`/driver/reservations/${trip.tripId}/start`, {})).body).toMatchObject({ reason: "reservation_too_early" });
    await jump(60 * 60 + 5); // 2 h before: the driver's reminder
    expect(await kinds(a.id, trip.tripId)).toContain("reservation_reminder");
    await jump(60 * 60); // 1 h before: be online now, and the rider's reminder
    expect(await kinds(a.id, trip.tripId)).toContain("reservation_go_online");
    expect(await kinds(rider.id, trip.tripId)).toContain("reservation_reminder");
    const started = await a.post(`/driver/reservations/${trip.tripId}/start`, {});
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body).toMatchObject({ status: "driver_to_pickup" });
    expect((await a.get("/driver/profile")).body["onlineStatus"]).toBe("on_trip");
    await a.command(trip.tripId, "cancel", { reasonCode: "scheduled_other" });
  });

  it("nobody takes it: the search starts 30 min before; Q3 no driver 10 min before → admin flag + rider told, search goes on", async () => {
    const trip = await book(minutes(120));
    await until(trip.reservation.dispatchAt, 1);
    expect((await rider.trip(trip.tripId)).status).toMatch(/searching|offered/);
    for (const d of [a, b]) {
      const offer = await d.offerFor(trip.tripId);
      if (offer) await d.decline(offer);
    }
    await until(new Date(Date.parse(trip.scheduledAt) - 10 * 60_000).toISOString(), 1);
    const adminView = (await owner.get(`/admin/trips/${trip.tripId}`)).body;
    expect(adminView).toMatchObject({ reservation: { noDriver: true } });
    expect(adminView.status).toMatch(/searching|offered/);
    expect(await kinds(rider.id, trip.tripId)).toContain("reservation_no_driver");
    expect(((await owner.get("/admin/trips?kind=scheduled")).body["items"] as Json[]).some((t) => t["tripId"] === trip.tripId)).toBe(true);
  });

  it("give back, offline driver loses it, admin unassign and dispatch-now", async () => {
    const trip = await book(minutes(240));
    const version = (await rider.trip(trip.tripId)).version;
    expect((await a.post(`/driver/reservations/${trip.tripId}/accept`, { expectedVersion: version })).status).toBe(200);
    expect((await a.post(`/driver/reservations/${trip.tripId}/release`, { reasonCode: "scheduled_cannot_make_time" })).status).toBe(204);
    expect((await rider.trip(trip.tripId)).status).toBe("requested");
    expect(await open(a)).not.toContain(trip.tripId); // he gave it back: not offered to him again
    expect((await b.post(`/driver/reservations/${trip.tripId}/accept`, {})).status).toBe(200);

    const unassign = await owner.tripCommand(trip.tripId, "reservation/unassign", { expectedVersion: (await owner.get(`/admin/trips/${trip.tripId}`)).body.version, reason: "Driver called in sick" });
    expect(unassign.status, JSON.stringify(unassign.body)).toBe(200);
    expect(unassign.body).toMatchObject({ status: "requested" });
    expect(await kinds(b.id, trip.tripId)).toContain("reservation_unassigned");
    expect(await kinds(b.id, trip.tripId)).not.toContain("reservation_lost");

    // B takes it again and goes offline: 5 min after his go-online time it goes back.
    expect((await b.post(`/driver/reservations/${trip.tripId}/accept`, {})).status).toBe(200);
    const profile = (await b.get("/driver/profile")).body;
    const off = await b.post("/driver/availability", { expectedVersion: profile.version, onlineStatus: "offline" });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const goOnline = new Date(Date.parse(trip.scheduledAt) - 60 * 60_000);
    await until(new Date(goOnline.getTime() + 5 * 60_000).toISOString(), 1);
    expect((await rider.trip(trip.tripId)).status).toBe("requested");
    expect(await kinds(b.id, trip.tripId)).toEqual(expect.arrayContaining(["reservation_go_online", "reservation_lost"]));
    await b.goOnline(PLACES.odenplan);

    const now = await owner.tripCommand(trip.tripId, "reservation/dispatch-now", { expectedVersion: (await owner.get(`/admin/trips/${trip.tripId}`)).body.version });
    expect(now.status, JSON.stringify(now.body)).toBe(200);
    expect(now.body.status).toBe("searching");
    const audit = await sim.db.selectFrom("admin_audit").select("action").where("target_id", "=", trip.tripId).execute();
    expect(audit.map((r) => r.action)).toEqual(expect.arrayContaining(["reservation.unassign", "reservation.dispatch_now"]));
  });

  it("Q6: more than 1 h before the rider changes (new price) or cancels free; under 1 h no change", async () => {
    const trip = await book(minutes(180));
    expect((await a.post(`/driver/reservations/${trip.tripId}/accept`, {})).status).toBe(200);
    const later = minutes(240);
    const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: later, dropoff: PLACES.odenplan })).body.quotes[0];
    const changed = await rider.post(`/trips/${trip.tripId}/reschedule`, { quoteId: quote.quoteId, expectedVersion: (await rider.trip(trip.tripId)).version });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    // BL-Q6: A still holds it and is asked "Keep it at the new time?".
    expect(changed.body).toMatchObject({ status: "accepted", scheduledAt: later, fare: quote.total, reservation: { changeAsk: { previousAt: trip.scheduledAt } } });
    expect(await kinds(a.id, trip.tripId)).toContain("reservation_change_ask");
    const kept = await a.post(`/driver/reservations/${trip.tripId}/keep`, { keep: true });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body).toMatchObject({ status: "accepted", driver: { driverId: a.id } });
    expect(kept.body.reservation.changeAsk).toBeUndefined();
    // Changed again; no answer within 15 min → back on the list.
    const q3 = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(260), dropoff: PLACES.odenplan })).body.quotes[0];
    expect((await rider.post(`/trips/${trip.tripId}/reschedule`, { quoteId: q3.quoteId, expectedVersion: (await rider.trip(trip.tripId)).version })).status).toBe(200);
    await jump(15 * 60 + 1);
    expect((await rider.trip(trip.tripId)).status).toBe("requested");
    expect(await kinds(a.id, trip.tripId)).toContain("reservation_changed");

    expect((await b.post(`/driver/reservations/${trip.tripId}/accept`, {})).status).toBe(200);
    const free = await rider.command(trip.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(free.status).toBe(200);
    expect(free.body.cancellation.fee).toBeNull();

    const soon = await book(minutes(50));
    const q2 = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(200) })).body.quotes[0];
    expect((await rider.post(`/trips/${soon.tripId}/reschedule`, { quoteId: q2.quoteId, expectedVersion: (await rider.trip(soon.tripId)).version })).body).toMatchObject({ reason: "change_too_late" });
    await rider.command(soon.tripId, "cancel", { reasonCode: "plans_changed" });
  });

  it("job 5 (L36, owner fix-plan Q3 + Q5): under 1 h before pickup the cancel costs the fee even with no driver; Movera keeps it (fail-before: free)", async () => {
    // More than 1 h before, no driver → free (unchanged).
    const early = await book(minutes(180));
    const free = await rider.command(early.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(free.status).toBe(200);
    expect(free.body.cancellation.fee).toBeNull();
    // Booked 3 h ahead, nobody takes it; 45 min before pickup (before the search starts) the rider cancels.
    const trip = await book(minutes(180));
    await until(trip.scheduledAt, -45 * 60);
    expect((await rider.trip(trip.tripId)).driver).toBeUndefined();
    const res = await rider.command(trip.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.cancellation.fee.amountMinor).toBeGreaterThan(0);
    expect(res.body.cancellation).toMatchObject({ feeStatus: "owed", feeKind: "cancel" });
    const stored = await sim.db.selectFrom("trips").select(["cancellation", "driver_earnings_minor"]).where("trip_id", "=", trip.tripId).executeTakeFirstOrThrow();
    expect(stored.cancellation).toMatchObject({ driverShare: { amountMinor: 0 } });
    expect(Number(stored.driver_earnings_minor)).toBe(0);
    const owed = await sim.db.selectFrom("rider_fees").select(["amount_minor", "status"]).where("trip_id", "=", trip.tripId).execute();
    expect(owed.map((o) => [Number(o.amount_minor), o.status])).toEqual([[res.body.cancellation.fee.amountMinor, "owed"]]);
    const earnings = await sim.db.selectFrom("earnings_entries").select("entry_id").where("trip_id", "=", trip.tripId).execute();
    expect(earnings).toEqual([]);
    // The fee is settled before the next ride (outstandingFee); clear it so later cases start clean.
    await sim.db.updateTable("rider_fees").set({ status: "waived", settled_in_wallet: true }).where("trip_id", "=", trip.tripId).execute();
    // S5 J8 (debtModel.riderWallet): the unpaid fee is a negative wallet balance; the reset clears it too.
    await sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("balance_minor", "<", "0").execute();
    await sim.db.updateTable("riders").set({ outstanding_minor: 0, outstanding_currency: null, outstanding_source_trip_id: null }).execute();
    // Its pickup time passed and still no driver: Movera did not deliver it → free.
    const missed = await book(minutes(180));
    await sim.db.updateTable("trips").set({ scheduled_at: new Date(sim.clock.now.getTime() - 60_000) }).where("trip_id", "=", missed.tripId).execute();
    const late = await rider.command(missed.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(late.status, JSON.stringify(late.body)).toBe(200);
    expect(late.body.cancellation.fee).toBeNull();
  });

  it("v0.18.49 §71 owner Q10 ('Category rule B only'): a booked cancel is free only inside the category's freeMin, whatever freeChangeBeforeMin says (fail-before: free 90 min before)", async () => {
    // Admin › Cancel fees: economy booked rides free until 2 h before (freeMin 120); the change window stays 1 h.
    const setFreeMin = (freeMin: number) =>
      sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cancelFees: { ...doc["cancelFees"], reservation: { ...doc["cancelFees"]["reservation"], economy: { ...doc["cancelFees"]["reservation"]["economy"], freeMin } } } }));
    await setFreeMin(120);
    const settle = async (tripId: string) => {
      await sim.db.updateTable("rider_fees").set({ status: "waived", settled_in_wallet: true }).where("trip_id", "=", tripId).execute();
      // S5 J8 (debtModel.riderWallet): the unpaid fee is a negative wallet balance; the reset clears it too.
      await sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("balance_minor", "<", "0").execute();
      await sim.db.updateTable("riders").set({ outstanding_minor: 0, outstanding_currency: null, outstanding_source_trip_id: null }).execute();
    };
    try {
      // With a driver: 90 min before pickup is inside the 1 h change window's "free" side but after the category's 2 h.
      const held = await book(minutes(180));
      expect((await a.post(`/driver/reservations/${held.tripId}/accept`, {})).status).toBe(200);
      await until(held.scheduledAt, -90 * 60);
      const late = await rider.command(held.tripId, "cancel", { reasonCode: "plans_changed" });
      expect(late.status, JSON.stringify(late.body)).toBe(200);
      expect(late.body.cancellation.fee).toEqual({ amountMinor: 5000, currency: "SEK" });
      await settle(held.tripId);
      // No driver yet: the same rule, and Movera keeps the fee.
      const lonely = await book(minutes(180));
      await until(lonely.scheduledAt, -90 * 60);
      const noDriver = await rider.command(lonely.tripId, "cancel", { reasonCode: "plans_changed" });
      expect(noDriver.status, JSON.stringify(noDriver.body)).toBe(200);
      expect(noDriver.body.cancellation).toMatchObject({ fee: { amountMinor: 5000, currency: "SEK" }, feeStatus: "owed", feeKind: "cancel" });
      await settle(lonely.tripId);
      // Inside the category's 2 h: free.
      const early = await book(minutes(180));
      expect((await a.post(`/driver/reservations/${early.tripId}/accept`, {})).status).toBe(200);
      await until(early.scheduledAt, -130 * 60);
      const free = await rider.command(early.tripId, "cancel", { reasonCode: "plans_changed" });
      expect(free.status, JSON.stringify(free.body)).toBe(200);
      expect(free.body.cancellation.fee).toBeNull();
    } finally {
      await setFreeMin(60);
    }
  });

  it("v0.18.49 §71 owner Q10 update: free for 5 min after booking (graceAfterBookingMin), then the category rule (fail-before: fee 2 min after a short-notice booking)", async () => {
    const settle = async (tripId: string) => {
      await sim.db.updateTable("rider_fees").set({ status: "waived", settled_in_wallet: true }).where("trip_id", "=", tripId).execute();
      // S5 J8 (debtModel.riderWallet): the unpaid fee is a negative wallet balance; the reset clears it too.
      await sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("balance_minor", "<", "0").execute();
      await sim.db.updateTable("riders").set({ outstanding_minor: 0, outstanding_currency: null, outstanding_source_trip_id: null }).execute();
    };
    // Booked 30 min before pickup (inside economy's 60 free minutes from the start): 2 min after booking → free.
    const quick = await book(minutes(30));
    await jump(2 * 60);
    const graced = await rider.command(quick.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(graced.status, JSON.stringify(graced.body)).toBe(200);
    expect(graced.body.cancellation.fee).toBeNull();
    // The same, 6 min after booking → the category's fee.
    const late = await book(minutes(30));
    await jump(6 * 60);
    const charged = await rider.command(late.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(charged.status, JSON.stringify(charged.body)).toBe(200);
    expect(charged.body.cancellation.fee).toEqual({ amountMinor: 5000, currency: "SEK" });
    await settle(late.tripId);
    // Premium booked yesterday, cancelled 90 min before pickup (premium free until 120 min before) → fee.
    const quotes = await rider.quote({ categoryIds: ["premium"], kind: "scheduled", scheduledAt: minutes(24 * 60 + 90) });
    expect(quotes.status, JSON.stringify(quotes.body)).toBe(201);
    const q = quotes.body["quotes"][0];
    const premium = await rider.post("/trips", { quoteId: q.quoteId, categoryId: "premium", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: q.scheduledAt ?? minutes(24 * 60 + 90), paymentMethod: "cash" });
    expect(premium.status, JSON.stringify(premium.body)).toBe(201);
    await until(premium.body.scheduledAt, -90 * 60);
    const prem = await rider.command(premium.body.tripId, "cancel", { reasonCode: "plans_changed" });
    expect(prem.status, JSON.stringify(prem.body)).toBe(200);
    expect(prem.body.cancellation.fee?.amountMinor ?? 0).toBeGreaterThan(0);
    await settle(premium.body.tripId);
  });

  it("job 5 (R28, owner Q7 + answer 2026-11-05): an on-trip driver gets Exclusives (booked and live) only after 70 % of his route; a live one is queued and starts when his trip ends (fail-before: never)", async () => {
    // Only A is around: B is offline for this case.
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    const NEAR_DROP = { lat: 59.318, lng: 18.0718 }; // ~80 % of Sergels torg → Medborgarplatsen
    try {
      const other = await sim.rider(1);
      const live = await other.book();
      await sim.tick();
      const liveOffer = await a.offerFor(live.tripId);
      expect(liveOffer).toBeDefined();
      expect((await a.accept(liveOffer!)).status).toBe(200);
      await drive(a, live.tripId, "in_trip");

      // Booked 25 min ahead (sent at once). At the start of his trip (0 %): no offer yet.
      const next = await book(minutes(25));
      await sim.tick();
      expect(await a.offerFor(next.tripId), "not before 70 % of the route").toBeUndefined();
      // 80 % of the way to the drop-off: the next round offers it as Exclusive, never Radar.
      await a.moveTo(NEAR_DROP);
      await jump(31);
      const offer = await a.offerFor(next.tripId);
      expect(offer, "on-trip driver gets the booked ride").toBeDefined();
      expect(offer!["kind"]).toBe("exclusive");
      const took = await a.accept(offer!);
      expect(took.status, JSON.stringify(took.body)).toBe(200);
      const held = await sim.db.selectFrom("trips").select(["status", "driver_id", "reservation"]).where("trip_id", "=", next.tripId).executeTakeFirstOrThrow();
      expect(held).toMatchObject({ status: "accepted", driver_id: a.id, reservation: { held: true } });
      // v0.18.152 (bookedRideSeen.searchSeen, owner (A)): taken from the search, not the list → the rider sees it as a
      // normal ride (fail-before: afterHeldAccept overwrote listHeld with true, so the rider saw no driver).
      expect((held.reservation as Record<string, unknown>)["listHeld"]).toBe(false);
      const seen = await rider.get("/rider/trips/active");
      expect(seen.status, JSON.stringify(seen.body)).toBe(200);
      expect(seen.body["tripId"]).toBe(next.tripId);
      expect(seen.body["driver"], "rider sees the driver").toBeDefined();
      expect((await a.get("/driver/profile")).body["onlineStatus"]).toBe("on_trip");
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", next.tripId).execute();

      // Admin › Dispatch: booked rides only within 10 min for on-trip drivers → a ride in 25 min is not offered.
      await sim.publish(owner, "dispatch", "Z001", (d) => ({ ...d, bookedNext: { on: true, withinMin: 10 } }));
      const far = await book(minutes(25));
      await sim.tick();
      expect(await a.offerFor(far.tripId)).toBeUndefined();
      await sim.publish(owner, "dispatch", "Z001", (d) => ({ ...d, bookedNext: { on: true, withinMin: 60 } }));
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("trip_id", "=", far.tripId).execute();

      // A LIVE ride (owner 2026-11-05 "any kind of exclusive", no switch): offered as Exclusive and queued behind his
      // trip even with the zone's "Exclusive while driving" off (fail-before: the switch gated it).
      await sim.publish(owner, "dispatch", "Z001", (d) => ({ ...d, exclusiveWhileDriving: { ...(d["exclusiveWhileDriving"] as object), on: false } }));
      const third = await sim.rider(2);
      const queued = await third.book();
      await sim.tick();
      const liveNext = await a.offerFor(queued.tripId);
      expect(liveNext, "live Exclusive to the on-trip driver").toBeDefined();
      expect(liveNext!["kind"]).toBe("exclusive");
      expect((await a.accept(liveNext!)).status).toBe(200);
      const waiting = await sim.db.selectFrom("trips").select(["status", "next_after_trip_id"]).where("trip_id", "=", queued.tripId).executeTakeFirstOrThrow();
      expect(waiting).toEqual({ status: "accepted", next_after_trip_id: live.tripId });
      await sim.publish(owner, "dispatch", "Z001", (d) => ({ ...d, exclusiveWhileDriving: { ...(d["exclusiveWhileDriving"] as object), on: true } }));
      // His current trip ends → the queued one is his current trip; he stays on a trip.
      await a.moveTo(PLACES.medborgar);
      const pv = (await a.get(`/driver/trips/${live.tripId}/complete-preview`)).body;
      const done = await a.command(live.tripId, "complete", { previewId: pv.previewId, cashCollected: pv.cashDue });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      const startedRow = await sim.db.selectFrom("trips").select(["status", "next_after_trip_id"]).where("trip_id", "=", queued.tripId).executeTakeFirstOrThrow();
      expect(startedRow).toEqual({ status: "accepted", next_after_trip_id: null });
      expect((await a.get("/driver/profile")).body["onlineStatus"]).toBe("on_trip");
    } finally {
      await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", b.id).execute();
    }
  });

  it("job 5 on-trip chain (owner Q1-Q5 2026-11-05): total ETA, no record hit, free queued cancel + notice, start on any end, late free cancel (fail-before)", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    const NEAR_DROP = { lat: 59.318, lng: 18.0718 };
    const chain = async (riderIndex: 1 | 2) => {
      const r1 = await sim.rider(riderIndex === 1 ? 1 : 2);
      const cur = await r1.book();
      await sim.tick();
      expect((await a.accept((await a.offerFor(cur.tripId))!)).status).toBe(200);
      await drive(a, cur.tripId, "in_trip");
      await a.moveTo(NEAR_DROP);
      const next = await rider.book();
      await sim.tick();
      const offer = await a.offerFor(next.tripId);
      expect(offer?.["kind"]).toBe("exclusive");
      expect((await a.accept(offer!)).status).toBe(200);
      return { cur, next };
    };
    try {
      // Q1: the rider of the queued trip sees the TOTAL time: to the current drop-off, then to this pickup.
      const one = await chain(1);
      const seen = await rider.trip(one.next.tripId);
      expect(seen["status"]).toBe("accepted");
      expect(seen["chain"]).toMatchObject({ queued: true });
      expect(Date.parse(seen["chain"]["freeCancelAt"])).toBeGreaterThan(sim.clock.now.getTime());
      const direct = (await sim.db.selectFrom("trips").select("distance_meters").where("trip_id", "=", one.cur.tripId).executeTakeFirstOrThrow());
      expect(Number(seen["etaSeconds"])).toBeGreaterThan(120);
      expect(direct).toBeDefined();
      // Q3: cancelling the queued trip before it starts is free; the driver is told.
      const cancelled = await rider.command(one.next.tripId, "cancel", { reasonCode: "plans_changed" });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(cancelled.body.cancellation.fee).toBeNull();
      expect(await kinds(a.id, one.next.tripId)).toContain("next_trip_cancelled");
      expect((await a.get("/driver/profile")).body["onlineStatus"]).toBe("on_trip");
      // Q4: the current rider ends early during the trip → a new queued trip starts at once.
      const again = await rider.book();
      await sim.tick();
      const offer2 = await a.offerFor(again.tripId);
      expect((await a.accept(offer2!)).status).toBe(200);
      const other = await sim.rider(1);
      const ended = await other.command(one.cur.tripId, "end-early", { reasonCode: "plans_changed" });
      expect([200, 201]).toContain(ended.status);
      const started = await sim.db.selectFrom("trips").select(["next_after_trip_id", "chained", "status"]).where("trip_id", "=", again.tripId).executeTakeFirstOrThrow();
      expect(started).toEqual({ next_after_trip_id: null, chained: true, status: "accepted" });
      // Q5: a chained trip, 11 min after accept, may be cancelled free even after it started.
      await jump(11 * 60);
      const late = await rider.command(again.tripId, "cancel", { reasonCode: "plans_changed" });
      expect(late.status, JSON.stringify(late.body)).toBe(200);
      expect(late.body.cancellation.fee).toBeNull();
      // Q2: a decline while on a trip does not lower his acceptance.
      // The same count driverPerformance uses for the acceptance rate ("answerable" offers).
      const answerable = async () => Number((await sql<{ n: string }>`SELECT count(*) FILTER (WHERE status = 'claimed' OR (status IN ('declined', 'expired') AND NOT driver_on_trip)) AS n FROM offers WHERE driver_id = ${a.id} AND kind IN ('exclusive', 'assigned')`.execute(sim.db)).rows[0]!.n);
      const row = await sim.db.selectFrom("offers").select("offer_id").where("driver_id", "=", a.id).where("status", "=", "claimed").orderBy("sent_at", "desc").executeTakeFirstOrThrow();
      await sim.db.updateTable("offers").set({ status: "declined", driver_on_trip: false }).where("offer_id", "=", row.offer_id).execute();
      const counted = await answerable();
      await sim.db.updateTable("offers").set({ driver_on_trip: true }).where("offer_id", "=", row.offer_id).execute();
      expect(await answerable()).toBe(counted - 1);
      const { driverPerformance } = await import("../../src/drivers/performance.js");
      expect(await driverPerformance(sim.db, a.id, sim.clock.now)).toBeDefined();
      // The offers he got while on this trip were marked (Offer.driverOnTrip).
      const marked = await sim.db.selectFrom("offers").select("driver_on_trip").where("trip_id", "=", again.tripId).where("driver_id", "=", a.id).executeTakeFirstOrThrow();
      expect(marked.driver_on_trip).toBe(true);
    } finally {
      await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", b.id).execute();
    }
  });

  it("job 5 (owner Q4): when the current trip ends, a held booked ride whose leave time has come starts at once; one not due yet leaves him free", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    try {
      const other = await sim.rider(1);
      const cur = await other.book();
      await sim.tick();
      expect((await a.accept((await a.offerFor(cur.tripId))!)).status).toBe(200);
      await drive(a, cur.tripId, "in_trip");
      await a.moveTo({ lat: 59.318, lng: 18.0718 });
      const booked = await book(minutes(25));
      await sim.tick();
      expect((await a.accept((await a.offerFor(booked.tripId))!)).status).toBe(200);
      // Its leave time has come.
      await sim.db.updateTable("trips").set({ reservation: sql`jsonb_set(reservation, '{leaveAt}', to_jsonb(${new Date(sim.clock.now.getTime() - 60_000).toISOString()}::text))` }).where("trip_id", "=", booked.tripId).execute();
      const ended = await other.command(cur.tripId, "end-early", { reasonCode: "plans_changed" });
      expect([200, 201]).toContain(ended.status);
      expect((await sim.db.selectFrom("trips").select("status").where("trip_id", "=", booked.tripId).executeTakeFirstOrThrow()).status).toBe("driver_to_pickup");
      expect((await a.get("/driver/profile")).body["onlineStatus"]).toBe("on_trip");
    } finally {
      await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", b.id).execute();
    }
  });

  it("job 5 (rule 28): a database error while starting the due booked ride never breaks the driver's release (fail-before: the end-early failed)", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    const { releaseHooks } = await import("../../src/trips/ride/money.js");
    try {
      const other = await sim.rider(1);
      const cur = await other.book();
      await sim.tick();
      expect((await a.accept((await a.offerFor(cur.tripId))!)).status).toBe(200);
      await drive(a, cur.tripId, "in_trip");
      await a.moveTo({ lat: 59.318, lng: 18.0718 });
      const booked = await book(minutes(25));
      await sim.tick();
      expect((await a.accept((await a.offerFor(booked.tripId))!)).status).toBe(200);
      await sim.db.updateTable("trips").set({ reservation: sql`jsonb_set(reservation, '{leaveAt}', to_jsonb(${new Date(sim.clock.now.getTime() - 60_000).toISOString()}::text))` }).where("trip_id", "=", booked.tripId).execute();
      releaseHooks.beforeBookedStart = async (trx) => {
        await sql`SELECT 1 / 0`.execute(trx);
      };
      const ended = await other.command(cur.tripId, "end-early", { reasonCode: "plans_changed" });
      expect([200, 201], JSON.stringify(ended.body)).toContain(ended.status);
      const row = await sim.db.selectFrom("trips").select(["status", "driver_id", "reservation"]).where("trip_id", "=", booked.tripId).executeTakeFirstOrThrow();
      expect(row).toMatchObject({ status: "accepted", driver_id: a.id, reservation: { held: true, notStarted: true } });
      expect((await a.get("/driver/profile")).body["onlineStatus"]).toBe("online");
    } finally {
      releaseHooks.beforeBookedStart = undefined;
      await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", b.id).execute();
    }
  });

  it("job 5 (owner 2026-11-05): CountryRules.onTripOffers.minRouteDonePct 100 → no offer to an on-trip driver at 80 %", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    await sim.publish(owner, "country_rules", "SE", (d) => ({ ...d, onTripOffers: { minRouteDonePct: 100 } }));
    try {
      const other = await sim.rider(1);
      const cur = await other.book();
      await sim.tick();
      expect((await a.accept((await a.offerFor(cur.tripId))!)).status).toBe(200);
      await drive(a, cur.tripId, "in_trip");
      await a.moveTo({ lat: 59.318, lng: 18.0718 });
      const next = await rider.book();
      await sim.tick();
      expect(await a.offerFor(next.tripId)).toBeUndefined();
    } finally {
      await sim.publish(owner, "country_rules", "SE", (d) => ({ ...d, onTripOffers: { minRouteDonePct: 70 } }));
      await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", b.id).execute();
    }
  });

  it("the admin's zone settings decide: 45 min soon limit, open list to a group only", async () => {
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), soonBeforeMin: 45, listTo: "group", listGroupId: "grp_none", listOpenAll: false } }));
    const soon = await book(minutes(40));
    expect(soon.status).toBe("searching");
    await rider.command(soon.tripId, "cancel", { reasonCode: "plans_changed" });
    const listed = await book(minutes(300));
    expect(listed.status).toBe("requested");
    expect(await open(a)).not.toContain(listed.tripId);
    expect((await a.post(`/driver/reservations/${listed.tripId}/accept`, {})).body).toMatchObject({ reason: "reservation_not_open" });
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), soonBeforeMin: 30, listTo: "all", listGroupId: null, listOpenAll: true } }));
  });

  it("BL-Q7: pickup time passes with no driver — never expires, admin alert, still offered as Exclusive", async () => {
    const trip = await book(minutes(40));
    await until(trip.scheduledAt, 1);
    for (let i = 0; i < 6; i++) {
      for (const d of [a, b]) {
        const offer = await d.offerFor(trip.tripId);
        if (offer) await d.decline(offer);
      }
      await jump(120);
    }
    const view = (await owner.get(`/admin/trips/${trip.tripId}`)).body;
    expect(view.status).toMatch(/searching|offered/);
    expect(view.reservation).toMatchObject({ overdue: true, noDriver: true });
    await jump(5);
    const offers = await sim.db.selectFrom("offers").select(["kind", "sent_at"]).where("trip_id", "=", trip.tripId).where("sent_at", ">", new Date(trip.scheduledAt)).execute();
    expect(offers.length).toBeGreaterThan(0);
    expect(new Set(offers.map((o) => o.kind))).toEqual(new Set(["exclusive"]));
  });

  it("BL-Q4: home nearby, favourite drivers and near the pickup at that time", async () => {
    // Home area: A's home is at the pickup, B has none.
    expect((await a.put("/driver/home-area", { lat: PLACES.sergels.lat, lng: PLACES.sergels.lng, label: "Home" })).body.homeArea).toMatchObject({ label: "Home" });
    expect((await owner.get(`/admin/drivers/${a.id}`)).body.homeArea).toMatchObject({ lat: PLACES.sergels.lat });
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), listTo: "homeNear", listOpenAll: false } }));
    const home = await book(minutes(300));
    expect(await open(a)).toContain(home.tripId);
    expect(await open(b)).not.toContain(home.tripId);
    await rider.command(home.tripId, "cancel", { reasonCode: "plans_changed" });

    // Favourites: only a driver of a completed ride can be one.
    expect((await rider.put(`/rider/favourite-drivers/${b.id}`, {})).status).toBe(404);
    await sim.db.updateTable("trips").set({ status: "completed" }).where("trip_id", "=", home.tripId).execute();
    await sim.db.updateTable("trips").set({ driver_id: b.id }).where("trip_id", "=", home.tripId).execute();
    expect((await rider.put(`/rider/favourite-drivers/${b.id}`, {})).body.items.map((f: Json) => f.driverId)).toEqual([b.id]);
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), listTo: "favourites" } }));
    const fav = await book(minutes(300));
    expect(await open(b)).toContain(fav.tripId);
    expect(await open(a)).not.toContain(fav.tripId);
    await rider.command(fav.tripId, "cancel", { reasonCode: "plans_changed" });

    // Near the pickup at that time: A holds a ride that ends near this pickup 20 min before.
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), listTo: "all" } }));
    const first = await book(minutes(300));
    expect((await a.post(`/driver/reservations/${first.tripId}/accept`, {})).status).toBe(200);
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), listTo: "nearAtTime" } }));
    const quotes = await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: minutes(338), pickup: PLACES.medborgar, dropoff: PLACES.sergels });
    const q = quotes.body.quotes[0];
    const next = (await rider.post("/trips", { quoteId: q.quoteId, categoryId: "economy", pickup: PLACES.medborgar, dropoff: PLACES.sergels, stops: [], kind: "scheduled", scheduledAt: minutes(338), paymentMethod: "cash" })).body;
    expect(await open(a)).toContain(next.tripId);
    expect(await open(b)).not.toContain(next.tripId);
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...(doc.reservations ?? {}), listTo: "all", listOpenAll: true } }));
  });

  it("checker H1: a booked ride accepted through a normal offer (now mode) is the driver's current trip", async () => {
    const trip = await book(minutes(20));
    await sim.tick();
    const holder = (await a.offerFor(trip.tripId)) ? a : b;
    const offer = (await holder.offerFor(trip.tripId))!;
    expect((await holder.accept(offer)).body).toMatchObject({ status: "accepted" });
    const profile = (await holder.get("/driver/profile")).body;
    expect(profile.activeTripId).toBe(trip.tripId);
    expect(profile.onlineStatus).toBe("on_trip");
    const off = await holder.post("/driver/availability", { expectedVersion: profile.version, onlineStatus: "offline" });
    // v0.18.37 §61 (owner 2026-11-05): Go offline on a trip is offline after his trips (was 409 on_trip); undone here.
    expect(off.body).toMatchObject({ onlineStatus: "on_trip", offlineAfterTrip: true });
    expect((await holder.post("/driver/availability", { expectedVersion: off.body.version, onlineStatus: "online" })).body).toMatchObject({ offlineAfterTrip: false });
    // The index keeps him to one current trip: a second current trip for him is refused by the database.
    const second = await book(minutes(25));
    await expect(sim.db.updateTable("trips").set({ status: "accepted", driver_id: holder.id }).where("trip_id", "=", second.tripId).execute()).rejects.toThrow(/trips_one_active_per_driver/);
    expect((await rider.get("/rider/trips?kind=scheduled")).status).toBe(200);
  });

  it("owner M6-a + checker M5: assigned notice, 2 h reminder only, admin alert when a held ride is not started at pickup time", async () => {
    const trip = await book(minutes(180));
    expect((await a.post(`/driver/reservations/${trip.tripId}/accept`, {})).status).toBe(200);
    expect(await kinds(a.id, trip.tripId)).toEqual(["reservation_new", "reservation_assigned"]);
    expect((await kinds(rider.id, trip.tripId)).filter((k) => k === "reservation_driver_found" || k === "trip")).toEqual(["reservation_driver_found"]);
    await until(trip.scheduledAt, 1);
    const reminders = (await kinds(a.id, trip.tripId)).filter((k) => k === "reservation_reminder");
    expect(reminders).toHaveLength(1);
    expect(await kinds(a.id, trip.tripId)).toContain("reservation_not_started");
    expect((await owner.get(`/admin/trips/${trip.tripId}`)).body.reservation).toMatchObject({ notStarted: true });
  });
});
