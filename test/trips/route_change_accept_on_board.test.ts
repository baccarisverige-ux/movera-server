import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * contract.json#onTrip.routeChange.acceptAfterFareMoved (v0.18.343): a route change asked while the driver waits at the
 * pickup and accepted after boarding keeps the paid waiting charged at boarding: the same fare, driver pay and waiting
 * line as when the driver says yes before boarding.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const BOOKED = { distance: 8000, duration: 1080 };
const BROMMA = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const version = async (id: string) => (await owner.trip(id))["version"] as number;

beforeEach(async () => {
  osrm = await fakeOsrm(BOOKED);
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterEach(async () => {
  await sim.stop();
  await osrm.close();
});

type Road = { distance: number; duration: number };
type Options = { booked?: Road; change?: Road; stops?: unknown[]; raiseMinor?: number };
async function ride(acceptAfterStart: boolean, adminWaitingSeconds?: number, options: Options = {}) {
  const booked0 = options.booked ?? BOOKED;
  osrm.set(booked0);
  await driver.moveTo(PLACES.nearSergels);
  const quote = (await rider.post("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash" });
  expect(booked.status, JSON.stringify(booked.body)).toBe(201);
  const id = booked.body["tripId"] as string;
  if (options.raiseMinor) {
    const raised = await rider.post(`/trips/${id}/raise-price`, { expectedVersion: (await rider.trip(id))["version"], increase: { amountMinor: options.raiseMinor, currency: "SEK" } });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
  }
  await sim.tick();
  const offer = await driver.offerFor(id);
  expect((await driver.accept(offer!)).status).toBe(200);
  // The driver waits 9 minutes at the pickup: paid waiting after the free minutes.
  await drive(driver, id, "arrived");
  await sim.advance(9 * 60);
  // The rider asks for a longer route while the driver is still waiting.
  osrm.set(options.change ?? { distance: 16000, duration: 1800 });
  const rq = await rider.post(`/trips/${id}/route-quote`, { expectedVersion: await version(id), dropoff: PLACES.medborgar, stops: options.stops ?? [BROMMA] });
  expect(rq.status, JSON.stringify(rq.body)).toBe(201);
  const asked = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: await version(id), routeQuoteId: rq.body["routeQuoteId"] });
  expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  const change = (await driver.trip(id))["routeChange"] as Json;
  expect(change["status"], "setup: the change waits for the driver").toBe("pending");
  const accept = async () => expect((await driver.command(id, "route-change/accept", { changeId: change["changeId"] })).status).toBe(200);
  if (!acceptAfterStart) await accept();
  await drive(driver, id, "in_trip");
  const boarded = await row(id);
  if (adminWaitingSeconds !== undefined) {
    const adj = await owner.post(`/admin/trips/${id}/adjust`, { expectedVersion: await version(id), waitingSeconds: adminWaitingSeconds, reason: "the clock was wrong" });
    expect(adj.status, JSON.stringify(adj.body)).toBe(200);
  }
  if (acceptAfterStart) await accept();
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
  const done = await driver.command(id, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  const t = await row(id);
  const lines = t.fare_lines as Array<{ code: string; amount: { amountMinor: number } }>;
  const waiting = lines.filter((l) => l.code === "waiting").reduce((s, l) => s + Number(l.amount.amountMinor), 0);
  const byCode = (code: string) => lines.filter((l) => l.code === code).reduce((s, l) => s + Number(l.amount.amountMinor), 0);
  return {
    fare: Number(t.fare_minor), driver: Number(t.driver_earnings_minor), cash: Number(t.cash_collected_minor), waiting, chargedSeconds: Number((t.waiting as Json)["chargedSeconds"]), fareAtBoard: Number(boarded.fare_minor),
    adjustment: byCode("adjustment"), raise: byCode("rider_raise"), discount: byCode("discount"), lines: lines.map((l) => [l.code, Number(l.amount.amountMinor)]),
  };
}

describe("a route change accepted after boarding", () => {
  it("keeps the paid waiting (same price as when the driver says yes before boarding)", async () => {
    const control = await ride(false);
    const late = await ride(true);
    console.log(JSON.stringify({ control, late }));
    expect(control.waiting, "setup: waiting is charged in the control").toBeGreaterThan(0);
    expect(late.chargedSeconds, "setup: the same waiting was charged").toBe(control.chargedSeconds);
    expect(late).toMatchObject({ fare: control.fare, driver: control.driver, waiting: control.waiting });
  });

  it("an admin's new waiting while the change waits: the new waiting is charged on the new route", async () => {
    const control = await ride(false);
    const late = await ride(true, 480);
    console.log(JSON.stringify({ control, late }));
    expect(late.chargedSeconds).toBe(480);
    expect(late.waiting).toBeGreaterThan(control.waiting);
    expect(late.fare - late.waiting).toBeGreaterThan(control.fare - control.waiting - 100);
    expect(late.fare).toBeGreaterThan(control.fare);
  });
});

/**
 * The same rule on a much shorter route (Fable check of 2026-12-29): the "never below half" line the route change set is
 * kept when the change is accepted after boarding, with the rider's raise and a discount too: every line as in the control.
 */
describe("a much shorter route accepted after boarding", () => {
  const LONG: Road = { distance: 30000, duration: 2400 };
  const SHORT = { booked: LONG, change: { distance: 2000, duration: 300 }, stops: [] };

  async function promotion() {
    const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
    await sql`
      INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
      ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
    forgetLiveDocuments();
    expect((await owner.get("/admin/promotions/cards")).status).toBe(200);
    const made = await owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "10 %", en: "10 %", fr: "10 %" }, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 100, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00", cardId: PLACEHOLDER_CARD_ID });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await owner.post(`/admin/promotions/${made.body["promotionId"]}/start`, { expectedVersion: made.body["version"] })).status).toBe(200);
  }
  const same = (control: Awaited<ReturnType<typeof ride>>, late: Awaited<ReturnType<typeof ride>>) => {
    expect(control.adjustment, "setup: the half line is set in the control").toBeGreaterThan(0);
    expect(control.waiting, "setup: waiting is charged in the control").toBeGreaterThan(0);
    expect(late.chargedSeconds, "setup: the same waiting was charged").toBe(control.chargedSeconds);
    expect(late).toMatchObject({ fare: control.fare, driver: control.driver, waiting: control.waiting, adjustment: control.adjustment, raise: control.raise, discount: control.discount, cash: control.cash });
    expect(late.lines).toEqual(control.lines);
  };

  it("the half line, the fare, the driver's pay and the waiting are as when the driver says yes before boarding", async () => {
    same(await ride(false, undefined, SHORT), await ride(true, undefined, SHORT));
  });

  it("with the rider's raise: the raise line too", async () => {
    const control = await ride(false, undefined, { ...SHORT, raiseMinor: 3000 });
    expect(control.raise, "setup: the raise is on the ride").toBe(3000);
    same(control, await ride(true, undefined, { ...SHORT, raiseMinor: 3000 }));
  });

  it("with a discount: the discount line too", async () => {
    await promotion();
    const control = await ride(false, undefined, SHORT);
    expect(control.discount, "setup: the discount is on the ride").toBeLessThan(0);
    same(control, await ride(true, undefined, SHORT));
  });
});
