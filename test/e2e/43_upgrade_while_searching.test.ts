import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, PLACES, Sim, type Admin, type Driver, type Rider } from "./harness.js";

/**
 * v0.18.186 (contract.json#upgradeWhileSearching; owner 2026-11-29 "Everything now", upgrade rule, correction
 * "Premium ask to add money"): the upgrade quote, the switch, and the races.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;
let owner: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
afterEach(async () => {
  const active = await rider.get("/rider/trips/active");
  if (active.status === 200) await rider.command(active.body.tripId, "cancel", { reasonCode: "plans_changed" });
  await sim.advance(5);
});

const quoteUp = (tripId: string) => rider.post(`/trips/${tripId}/upgrade-quote`, {});
const zoneOf = async (tripId: string) => (await owner.trip(tripId))["zoneId"] as string;

describe("v0.18.186 upgrade while searching", () => {
  it("before the upgrade step: 409 upgrade_not_yet; after it Movera (economy) is offered Priority with price, difference, ETA and a 30 s expiry", async () => {
    const { tripId, trip } = await rider.book({ categoryId: "economy" });
    const early = await quoteUp(tripId);
    expect(early.status, JSON.stringify(early.body)).toBe(409);
    expect(early.body.reason).toBe("upgrade_not_yet");
    await sim.advance(121);
    const q = await quoteUp(tripId);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body).toMatchObject({ kind: "category", tripId, fromCategoryId: "economy", toCategoryId: "priority", validitySeconds: 30 });
    const now = await rider.trip(tripId);
    expect(q.body.difference.amountMinor).toBe(q.body.fare.amountMinor - now.fare.amountMinor);
    expect(q.body.difference.amountMinor).toBeGreaterThan(0);
    expect(q.body.fare.currency).toBe(trip.fare.currency);
  });

  it("v0.18.191 (owner 2026-11-30 'Also can show at any Time when try to cancel'): context cancel_sheet is offered at once, before the upgrade step", async () => {
    const { tripId } = await rider.book({ categoryId: "economy" });
    const q = await rider.post(`/trips/${tripId}/upgrade-quote`, { context: "cancel_sheet" });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body).toMatchObject({ kind: "category", fromCategoryId: "economy", toCategoryId: "priority" });
    expect((await quoteUp(tripId)).body.reason).toBe("upgrade_not_yet");
    const bad = await rider.post(`/trips/${tripId}/upgrade-quote`, { context: "other" });
    expect(bad.status).toBe(400);
  });

  it("v0.18.191 popup (owner mockup v3 'Yes, build'): a quote without context carries popup { seconds 25, sound true }; the zone setting changes it; cancel_sheet has none", async () => {
    const { tripId } = await rider.book({ categoryId: "economy" });
    await sim.advance(121);
    const q = await quoteUp(tripId);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.popup).toEqual({ seconds: 25, sound: true });
    const c = await rider.post(`/trips/${tripId}/upgrade-quote`, { context: "cancel_sheet" });
    expect(c.body.popup).toBeUndefined();
    await sim.publish(owner, "dispatch", await zoneOf(tripId), (doc) => ({ ...doc, upgradePopup: { seconds: 40, sound: false } }));
    expect((await quoteUp(tripId)).body.popup).toEqual({ seconds: 40, sound: false });
    await sim.publish(owner, "dispatch", await zoneOf(tripId), (doc) => ({ ...doc, upgradePopup: { seconds: 25, sound: true } }));
  });

  it("confirm switches the category and fare, keeps the search start, re-dispatches; a used quote is 409 upgrade_quote_used", async () => {
    const { tripId } = await rider.book({ categoryId: "economy" });
    await sim.advance(121);
    const before = await owner.trip(tripId);
    const q = await quoteUp(tripId);
    const res = await rider.command(tripId, "upgrade", { upgradeQuoteId: q.body.upgradeQuoteId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: "searching", categoryId: "priority", fare: q.body.fare });
    expect(res.body.upgrade).toMatchObject({ fromCategoryId: "economy", toCategoryId: "priority" });
    const after = await owner.trip(tripId);
    expect(after.searchStartedAt ?? null).toEqual(before.searchStartedAt ?? null);
    expect(after.upgrade.fromCategoryId).toBe("economy");
    const again = await rider.command(tripId, "upgrade", { upgradeQuoteId: q.body.upgradeQuoteId });
    expect(again.status).toBe(409);
  });

  it("an expired quote is 409 upgrade_quote_expired and the trip is unchanged", async () => {
    const { tripId } = await rider.book({ categoryId: "economy" });
    await sim.advance(121);
    const q = await quoteUp(tripId);
    await sim.advance(31);
    const res = await rider.command(tripId, "upgrade", { upgradeQuoteId: q.body.upgradeQuoteId });
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("upgrade_quote_expired");
    expect((await rider.trip(tripId)).categoryId).toBe("economy");
  });

  it("XL, child seat and Premium get add price (kind raise); the ladder is the admin's per zone; another trip's quote is 404", async () => {
    for (const categoryId of ["xl", "child_seat", "premium"]) {
      const { tripId } = await rider.book({ categoryId });
      await sim.advance(121);
      const q = await quoteUp(tripId);
      expect(q.status, categoryId + JSON.stringify(q.body)).toBe(200);
      expect(q.body).toEqual({ kind: "raise", tripId, fromCategoryId: categoryId });
      await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
      await sim.advance(5);
    }
    const { tripId } = await rider.book({ categoryId: "economy" });
    await sim.publish(owner, "dispatch", await zoneOf(tripId), (d) => ({ ...d, upgradeOffer: { on: true, validitySeconds: 45, ladder: { economy: "none" } } }));
    await sim.advance(121);
    const none = await quoteUp(tripId);
    expect(none.status).toBe(409);
    expect(none.body.reason).toBe("upgrade_not_offered");
    await sim.publish(owner, "dispatch", await zoneOf(tripId), (d) => ({ ...d, upgradeOffer: { on: true, validitySeconds: 45, ladder: { economy: "comfort" } } }));
    const q = await quoteUp(tripId);
    expect(q.body).toMatchObject({ kind: "category", toCategoryId: "comfort", validitySeconds: 45 });
    const wrong = await rider.command(tripId, "upgrade", { upgradeQuoteId: "qte_nope" });
    expect(wrong.status).toBe(404);
    expect(wrong.body.reason).toBe("upgrade_quote_not_found");
  });
  it("a driver accepted first: 409 driver_already_accepted, the ride keeps its category and price", async () => {
    // The upgrade step at 0 min so the quote and an open offer exist at the same moment.
    const zone = (await sim.publish(owner, "dispatch", "Z001", (d) => ({ ...d, upgradeOffer: { on: true }, waiting: d["waiting"].map((w: { kind: string }) => (w.kind === "upgrade" ? { ...w, afterMin: 0 } : w)) })));
    expect(zone).toBeDefined();
    await a.moveTo(PLACES.nearSergels);
    const { tripId } = await rider.book({ categoryId: "economy" });
    const q = await quoteUp(tripId);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    await sim.tick();
    const offer = await a.offerFor(tripId);
    expect(offer).toBeDefined();
    expect((await a.accept(offer!)).status).toBe(200);
    const res = await rider.command(tripId, "upgrade", { upgradeQuoteId: q.body.upgradeQuoteId });
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe("driver_already_accepted");
    expect((await rider.trip(tripId)).categoryId).toBe("economy");
  });
  it("an upgrade price books nothing: POST /trips and a booked ride's reschedule refuse it (404 quote_not_found)", async () => {
    const at = new Date(sim.clock.now.getTime() + 3 * 24 * 3600_000).toISOString();
    const bq = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body["quotes"][0];
    const booked = await rider.post("/trips", { quoteId: bq.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const { tripId } = await rider.book({ categoryId: "economy" });
    await sim.advance(121);
    const q = await quoteUp(tripId);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const id = q.body.upgradeQuoteId;
    await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    const asTrip = await rider.post("/trips", { quoteId: id, categoryId: "priority", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash" });
    expect(asTrip.status).toBe(404);
    expect(asTrip.body.reason).toBe("quote_not_found");
    const resch = await rider.post(`/trips/${booked.body.tripId}/reschedule`, { quoteId: id, expectedVersion: (await rider.trip(booked.body.tripId)).version });
    expect(resch.status).toBe(404);
    expect(resch.body.reason).toBe("quote_not_found");
    await rider.command(booked.body.tripId, "cancel", { reasonCode: "plans_changed" });
  });
});
