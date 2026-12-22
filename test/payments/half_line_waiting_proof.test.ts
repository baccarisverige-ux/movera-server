import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * L-HALF-LINE-WAITING, PROOF ONLY (no repair in this branch). Two money questions, each asked as the rule says it should be:
 * 1. Owner decision 5 (src/trips/routeChange.ts:257): a much cheaper route is never below half of (booked fare + raises).
 *    Does that "never below half" line stay when paid waiting at the pickup prices the ride again?
 * 2. contract.json#dispatch.raisePrice: the whole raise is the driver's. Does a booked ride moved to a new time keep it?
 * A red test here is the proof of the fault; the numbers go in REPORT-F.md (job F13).
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const BOOKED = { distance: 8000, duration: 1080 };
const NEAR = { address: "Near the pickup", lat: 59.3335, lng: 18.0655 };
type Line = { code: string; amount: { amountMinor: number } };
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const version = async (id: string) => (await owner.trip(id))["version"] as number;
const linesOf = (t: { fare_lines: unknown }) => (t.fare_lines as Line[]).map((l) => `${l.code}=${Number(l.amount.amountMinor)}`);
const lineOf = (t: { fare_lines: unknown }, code: string) => (t.fare_lines as Line[]).filter((l) => l.code === code).reduce((s, l) => s + Number(l.amount.amountMinor), 0);

beforeEach(async () => {
  osrm = await fakeOsrm(BOOKED);
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T09:00:00Z") });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterEach(async () => {
  await sim.stop();
  await osrm.close();
});

describe("L-HALF-LINE-WAITING (proof)", () => {
  it("a much cheaper route keeps its 'never below half' line when paid waiting at the pickup prices the ride again", async () => {
    const quote = (await rider.post("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] })).body["quotes"][0] as Json;
    const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const id = booked.body["tripId"] as string;
    await sim.tick();
    const offer = await driver.offerFor(id);
    expect((await driver.accept(offer!)).status).toBe(200);
    // While the driver comes: a drop-off a few hundred metres away, far cheaper than half the booked fare.
    osrm.set({ distance: 400, duration: 60 });
    const asked = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: await version(id), dropoff: NEAR, stops: [] });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const patched = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: await version(id), routeQuoteId: asked.body["routeQuoteId"] });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const change = (await driver.trip(id))["routeChange"] as Json | undefined;
    if (change?.["status"] === "pending") expect((await driver.command(id, "route-change/accept", { changeId: change["changeId"] })).status).toBe(200);
    const moved = await row(id);
    const floor = Math.ceil(Number(moved.booked_fare_minor) / 2);
    console.log("F13 half line, after the cheaper route:", { booked: Number(moved.booked_fare_minor), floor, fare: Number(moved.fare_minor), lines: linesOf(moved) });
    expect(Number(moved.fare_minor), "setup: the floor holds after the route change").toBe(floor);
    expect(lineOf(moved, "adjustment"), "setup: the floor is a line").toBeGreaterThan(0);

    // Paid waiting at the pickup: arrive, wait past the free minutes, the rider boards.
    await drive(driver, id, "arrived");
    await sim.advance(9 * 60);
    await drive(driver, id, "in_trip");
    const boarded = await row(id);
    const waiting = lineOf(boarded, "waiting");
    console.log("F13 half line, after paid waiting:", { fare: Number(boarded.fare_minor), waiting, lines: linesOf(boarded) });
    expect(waiting, "setup: waiting was charged").toBeGreaterThan(0);
    // The rule: the waiting comes ON TOP of the price the rider had; the half line is not dropped.
    expect(Number(boarded.fare_minor)).toBeGreaterThanOrEqual(floor + waiting);
  });

  // L-HALF-LINE-WAITING (2), leading session 2026-12-22 17:53: stays as today for now (choice D, the owner is asked
  // later; it cannot happen with the standard settings, dispatchBeforeMin 30 < freeChangeBeforeMin 60). An EXPECTED
  // failure: the day the raise is kept, this test fails and must become a normal test.
  it.fails("L-HALF-LINE-WAITING: a booked ride with a raise, moved to a new time, keeps the raise (expected to fail: choice D)", async () => {
    const at = (min: number) => new Date(sim.clock.now.getTime() + min * 60_000).toISOString();
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc as Json).reservations as Json ?? {}), dispatchBeforeMin: 120 } }));
    const first = at(180);
    const q = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: first })).body.quotes[0];
    const booked = await rider.post("/trips", { quoteId: q.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: first, paymentMethod: "cash" });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const id = booked.body.tripId as string;
    // The search of a booked ride starts dispatchBeforeMin before the pickup (default 30, admin range 5-240). Only above
    // freeChangeBeforeMin (60) can a raised booked ride still be moved: this zone searches 120 minutes before.
    await sim.advance(61 * 60);
    await sim.tick();
    const before = await row(id);
    const raised = await rider.post(`/trips/${id}/raise-price`, { expectedVersion: (await rider.trip(id)).version, increase: { amountMinor: 1000, currency: "SEK" } });
    console.log("F13 reschedule, raise answer:", { status: before.status, code: raised.status, reason: (raised.body as Json)["reason"] });
    expect(raised.status, `setup: a raise on the booked ride (status ${before.status}): ${JSON.stringify(raised.body)}`).toBe(200);
    const withRaise = await row(id);
    expect(lineOf(withRaise, "rider_raise")).toBe(1000);
    await sim.tick();
    const offer = await driver.offerFor(id);
    expect(offer, "setup: an offer for the raised booked ride").toBeDefined();
    expect((await driver.accept(offer!)).status).toBe(200);

    // The rider moves it to a later time (still more than 60 minutes ahead), with the new time's price.
    const later = at(240);
    const nq = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: later })).body.quotes[0];
    const moved = await rider.post(`/trips/${id}/reschedule`, { quoteId: nq.quoteId, expectedVersion: (await rider.trip(id)).version, priceAccepted: true });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const after = await row(id);
    console.log("F13 reschedule:", { before: { fare: Number(withRaise.fare_minor), driver: Number(withRaise.driver_earnings_minor), lines: linesOf(withRaise) }, newQuote: Number(nq.total?.amountMinor ?? nq.fare?.amountMinor), after: { fare: Number(after.fare_minor), driver: Number(after.driver_earnings_minor), lines: linesOf(after) } });
    // The rule: the raise is the driver's and stays on the new time's price.
    expect(lineOf(after, "rider_raise")).toBe(1000);
  });
});
