import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Res, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Release check for #466 (ANSWERS-F 20:13): a booked discount AND an old half line AND paid waiting on one ride: long to
 * short, 9 min waiting, short again (in the car), long again (in the car); cash and card. Setup as discount_route_change.test.ts.
 */
const F = cardFake();
const NEW = "0.18.247";
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let promotionId: string;

const minor = (m: unknown) => (m as { amountMinor: number } | undefined)?.amountMinor;
const _credits = async (tripId: string) => (await sim.db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "movera_credit").execute()).map((e) => Number(e.amount_minor));
const _totals = async () => {
  const p = (await sql<{ paid_minor: string; held_minor: string }>`SELECT paid_minor, held_minor FROM promotions WHERE promotion_id = ${promotionId}`.execute(sim.db)).rows[0]!;
  return { paid: Number(p.paid_minor), held: Number(p.held_minor) };
};
const sweep = () => cardSweep(sim.db, sim.clock.now);
const send = async (path: string, body: Json, version: string | null) => {
  await rider.get("/rider/refunds"); // the clock runs far in these rides: a token that ended is renewed first, as the app does
  return sim.request("POST", path, rider.token, body, version === null ? {} : { headers: { "x-contract-version": version } });
};
const pay = (method: string): Json =>
  method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` }
  : method === "apple_pay" ? { paymentMethod: "apple_pay", paymentMethodId: "pm_apple_pay_1", walletAgreement: { version: 1, accepted: true } }
  : method === "google_pay" ? { paymentMethod: "google_pay", paymentMethodId: "pm_google_pay_1", walletAgreement: { version: 1, accepted: true } }
  : { paymentMethod: "cash" };
async function price(method: string | null, version: string | null = NEW): Promise<Json> {
  const res = await send("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"], ...(method ? { paymentMethod: method } : {}) }, version);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["quotes"][0];
}
const book = (quote: Json, method: string, version: string | null = NEW, more: Json = {}): Promise<Res> =>
  send("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...pay(method), ...more }, version);

/** Booked with the method and taken by the driver. */
async function ride(method: string): Promise<{ tripId: string; full: number; discount: number; offer: Json }> {
  await driver.moveTo(PLACES.nearSergels);
  const quote = await price(method);
  const discount = minor(quote["appliedDiscount"]?.["amount"]) ?? 0;
  expect(discount, "setup: the discount is shown").toBeGreaterThan(0);
  const res = await book(quote, method);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const tripId = res.body["tripId"] as string;
  await sim.tick();
  const offer = (await driver.offerFor(tripId))!;
  expect((await driver.accept(offer)).status).toBe(200);
  return { tripId, full: minor(quote["total"])!, discount, offer };
}
async function arrive() {
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  await sim.advance(17 * 60);
  await driver.moveTo(PLACES.medborgar);
}
async function finish(tripId: string, there = false) {
  if (!there) await arrive();
  const done = await driver.command(tripId, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
}
const receipt = async (tripId: string) => (await rider.get(`/trips/${tripId}/receipt`)).body;
const budget = (minorLeft: number) => sql`UPDATE promotions SET budget_minor = paid_minor + held_minor + ${minorLeft}, status = 'running', paused_reason = NULL WHERE promotion_id = ${promotionId}`.execute(sim.db);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
  await sql`
    INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
    ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
  forgetLiveDocuments();
  expect((await owner.get("/admin/promotions/cards")).status).toBe(200);
  const made = await owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "10 %", en: "10 %", fr: "10 %" }, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 100, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00", cardId: PLACEHOLDER_CARD_ID });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  promotionId = made.body["promotionId"] as string;
  expect((await owner.post(`/admin/promotions/${promotionId}/start`, { expectedVersion: made.body["version"] })).status).toBe(200);
});
beforeEach(async () => {
  await sweep(); // earlier rides are settled first, so the fake counts only this test
  F.reset();
});
afterEach(async () => {
  for (const t of await sim.db.selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute()) await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
  await sql`UPDATE rider_wallets SET balance_minor = 0 WHERE rider_id = ${rider.id}`.execute(sim.db);
  await budget(500_000);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});

type Road = { distance: number; duration: number };
const BOOKED: Road = { distance: 8000, duration: 1080 };
const SHORT: Road = { distance: 400, duration: 60 };
const RIDE = ["base", "distance", "time", "stops", "surge", "minimum_adjust", "maximum_adjust"];
const sum = (lines: Json[], f: (c: string) => boolean) => lines.filter((l) => f(String(l["code"]))).reduce((s, l) => s + Number(l["amount"]["amountMinor"]), 0);
async function changeTo(tripId: string, road: Road) {
  osrm.set(road);
  const q = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: (await rider.trip(tripId))["version"], dropoff: PLACES.medborgar, stops: [] });
  expect(q.status, JSON.stringify(q.body)).toBe(201);
  const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], routeQuoteId: q.body["routeQuoteId"] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const c = (await rider.trip(tripId))["routeChange"] as Json | undefined;
  if (c?.["status"] === "pending") expect((await driver.command(tripId, "route-change/accept", { changeId: c["changeId"] })).status).toBe(200);
  osrm.set(BOOKED);
}
async function step(name: string, tripId: string) {
  const t = await sim.db.selectFrom("trips").select(["fare_minor", "fare_lines", "driver_earnings_minor", "booked_fare_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  const lines = t.fare_lines as Json[];
  return {
    name, total: Number(t.fare_minor), notDiscount: sum(lines, (c) => c !== "discount"), discount: -sum(lines, (c) => c === "discount"),
    ride: sum(lines, (c) => RIDE.includes(c)), half: sum(lines, (c) => c === "adjustment"), waiting: sum(lines, (c) => c === "waiting"), driver: Number(t.driver_earnings_minor),
    codes: lines.map((l) => `${String(l["code"])}=${Number(l["amount"]["amountMinor"])}`).join(" "),
  };
}

describe("#466 three together: a discount, an old half line and paid waiting", () => {
  afterEach(() => osrm.set(BOOKED));
  it.each(["cash", "card"])("%s: long, short, 9 min waiting, short again, long again", async (method) => {
    const { tripId } = await ride(method);
    const steps = [await step("booked long", tripId)];
    await changeTo(tripId, SHORT);
    steps.push(await step("short (before pickup)", tripId));
    await drive(driver, tripId, "arrived");
    await sim.advance(9 * 60);
    await drive(driver, tripId, "in_trip");
    steps.push(await step("after 9 min waiting", tripId));
    await changeTo(tripId, SHORT);
    steps.push(await step("short again (in the car)", tripId));
    await changeTo(tripId, BOOKED);
    steps.push(await step("long again (in the car)", tripId));
    await finish(tripId);
    if (method === "card") await sweep();
    const end = await step("end", tripId);
    const r = await receipt(tripId);
    const paidByRider = method === "card" ? F.totalPaid() : Number((await sim.db.selectFrom("trips").select("cash_collected_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).cash_collected_minor);
    console.log(`THREE ${method}:`, JSON.stringify({ steps, end, receiptTotal: r["total"], receiptLines: r["fareLines"], paidByRider }));
    for (const s of [...steps, end]) expect(s.notDiscount, `${s.name}: the lines add up to the total`).toBe(s.total);
    // Before boarding the discount follows the route: 10 % of the ride part only (never of the half line or the waiting).
    for (const s of steps.slice(0, 2)) expect(s.discount, `${s.name}: 10 % of the ride part only`).toBe(Math.floor((s.ride * 10 + 50) / 100));
    // From boarding on: the discount fixed at boarding (the existing rule "dearer after boarding: the discount fixed at
    // boarding", discount_route_change.test.ts), never above 10 % of the ride part.
    for (const s of [...steps.slice(2), end]) {
      expect(s.discount, `${s.name}: the discount fixed at boarding`).toBe(steps[2]!.discount);
      expect(s.discount, `${s.name}: never above 10 % of the ride part`).toBeLessThanOrEqual(Math.floor((s.ride * 10 + 50) / 100));
    }
    expect(steps.map((s) => s.driver), "the driver's pay as without a discount (F18/F21 numbers)").toEqual([15_760, 3_920, 8_824, 8_824, 20_664]);
    const half = Math.ceil(steps[0]!.total / 2);
    expect(steps[1]!.total, "short: the half").toBe(half);
    expect(steps[2]!.waiting, "the waiting is whole").toBeGreaterThan(0);
    expect(steps[3]!.total, "short again: the same as before it (waiting on top of the half)").toBe(steps[2]!.total);
    expect(steps[4]!.half, "long again: no half line").toBe(0);
    // The long ride booked plainly with the same 9 min waiting (waiting line + its app fee and rounding): 271.00 (F18).
    expect(steps[4]!.total, "long again: the long ride + the waiting, as booked plainly").toBe(27_100);
    expect(end.total, "the end keeps the last price").toBe(steps[4]!.total);
    expect(paidByRider, "the rider pays the end price less the discount").toBe(end.total - end.discount);
    expect(minor(r["total"]), "the receipt's total is the end price").toBe(end.total);
    expect(-sum(r["fareLines"] as Json[], (c) => c === "discount"), "the receipt's discount line is the end's").toBe(end.discount);
  });
});

/** Row L-WAIT-EDIT-DROPS-DISCOUNT (ANSWERS-F 20:13): an admin who changes the waiting keeps the rider's discount. */
describe("an admin changes the waiting: the discount stays", () => {
  it.each(["cash", "card"])("%s: arrived, 9 min waiting, on board; the admin sets the waiting to 2 min; the discount line and what she pays keep it", async (method) => {
    const { tripId } = await ride(method);
    await drive(driver, tripId, "arrived");
    await sim.advance(9 * 60);
    await drive(driver, tripId, "in_trip");
    const before = await step("on board", tripId);
    expect(before.discount, "setup: the discount is on the ride").toBeGreaterThan(0);
    const adj = await owner.post(`/admin/trips/${tripId}/adjust`, { expectedVersion: (await owner.trip(tripId))["version"], waitingSeconds: 120, reason: "Rider was late" });
    expect(adj.status, JSON.stringify(adj.body)).toBe(200);
    const after = await step("after the admin's change", tripId);
    console.log(`WAITEDIT ${method}:`, JSON.stringify({ before, after }));
    expect(after.total, "setup: the waiting changed the price").toBeLessThan(before.total);
    expect(after.discount, "the discount line stays").toBe(before.discount);
    expect(after.notDiscount, "the lines add up").toBe(after.total);
    await finish(tripId);
    if (method === "card") await sweep();
    const end = await step("end", tripId);
    const paid = method === "card" ? F.totalPaid() : Number((await sim.db.selectFrom("trips").select("cash_collected_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).cash_collected_minor);
    expect(paid, "she pays the price less her discount").toBe(end.total - before.discount);
  });
});
