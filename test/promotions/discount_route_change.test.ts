import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Res, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/** A ride with a promotion whose route is changed: whole rides over the HTTP API with the Stripe fake (setup as discount_every_method.test.ts). */
const F = cardFake();
const NEW = "0.18.247";
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let promotionId: string;

const minor = (m: unknown) => (m as { amountMinor: number } | undefined)?.amountMinor;
const hold = (cardPart: number) => Math.ceil((cardPart * 120) / 100);
const lineOf = (lines: unknown) => -((lines as Json[]).filter((l) => l["code"] === "discount").reduce((s, l) => s + Number(l["amount"]["amountMinor"]), 0));
const credits = async (tripId: string) => (await sim.db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "movera_credit").execute()).map((e) => Number(e.amount_minor));
const totals = async () => {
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

/** R2, R9 and R16 c: the price of a changed route shows the discount the ride ends with (row L-ROUTE-QUOTE-DISCOUNT). */
describe("a route change: the discount on the price is the one she gets", () => {
  const BROMMA = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
  const TO = PLACES.medborgar;
  type Road = { distance: number; duration: number };
  const LONG: Road = { distance: 16000, duration: 1800 };
  const SHORT: Road = { distance: 4000, duration: 600 };
  const BOOKED: Road = { distance: 8000, duration: 1080 };
  afterEach(() => osrm.set(BOOKED));
  const ridePart = (lines: unknown) => (lines as Json[]).filter((l) => ["base", "distance", "time", "stops", "surge", "minimum_adjust", "maximum_adjust"].includes(l["code"])).reduce((s, l) => s + Number(l["amount"]["amountMinor"]), 0);
  const tenPercent = (lines: unknown) => Math.floor((ridePart(lines) * 10 + 50) / 100);
  async function routePrice(tripId: string, road: Road, stops: Json[] = []): Promise<Json> {
    osrm.set(road);
    const res = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: (await rider.trip(tripId))["version"], dropoff: TO, stops });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  }
  const confirm = async (tripId: string, quote: Json) => rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], routeQuoteId: quote["routeQuoteId"] });
  async function driverSaysYes(tripId: string) {
    const change = (await rider.trip(tripId))["routeChange"] as Json;
    if (change["status"] !== "pending") return;
    const yes = await driver.command(tripId, "route-change/accept", { changeId: change["changeId"] });
    expect(yes.status, JSON.stringify(yes.body)).toBe(200);
  }
  async function change(tripId: string, road: Road, stops: Json[] = []): Promise<Json> {
    const quote = await routePrice(tripId, road, stops);
    const res = await confirm(tripId, quote);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await driverSaysYes(tripId);
    return quote;
  }
  /** The ride shows, and ends with, the price of the quote: its total less its discount line. */
  async function endsAs(tripId: string, method: string, quote: Json, before: { paid: number; held: number }) {
    const shown = lineOf(quote["fareLines"]);
    await finish(tripId);
    await sweep();
    const r = await receipt(tripId);
    expect([minor(r["total"]), lineOf(r["fareLines"])], "the end").toEqual([minor(quote["total"]), shown]);
    expect(method === "cash" ? minor(r["cashPaid"]) : F.totalPaid(), "she pays").toBe(minor(quote["total"])! - shown);
    expect(await credits(tripId)).toEqual(method === "cash" ? [shown] : []);
    expect(await totals(), "the budget").toEqual({ paid: before.paid + shown, held: before.held });
  }

  it.each([["cash", "dearer"], ["card", "dearer"], ["cash", "cheaper"], ["card", "cheaper"]])("%s, %s, before boarding", async (method, how) => {
    const before = await totals();
    const { tripId, full, discount } = await ride(method);
    const [road, stops] = how === "dearer" ? [LONG, [BROMMA]] : [SHORT, []];
    const quote = await change(tripId, road, stops);
    const shown = lineOf(quote["fareLines"]);
    expect(shown).toBe(tenPercent(quote["fareLines"]));
    expect(shown > discount, "setup").toBe(how === "dearer");
    if (method === "card" && how === "dearer") expect(minor(quote["cardHold"]["amount"])).toBe(hold(minor(quote["total"])! - shown) - hold(full - discount));
    const trip = await rider.trip(tripId);
    expect(lineOf(trip["fareLines"]), "the ride").toBe(shown);
    expect(await totals(), "held").toEqual({ paid: before.paid, held: before.held + shown });
    await drive(driver, tripId, "in_trip");
    await endsAs(tripId, method, quote, before);
  });

  it("while a driver is searched", async () => {
    const before = await totals();
    await driver.moveTo(PLACES.nearSergels);
    const tripId = (await book(await price("card"), "card")).body["tripId"] as string;
    const quote = await change(tripId, LONG, [BROMMA]);
    expect(lineOf(quote["fareLines"])).toBe(tenPercent(quote["fareLines"]));
    await sim.tick();
    expect((await driver.accept((await driver.offerFor(tripId))!)).status).toBe(200);
    await drive(driver, tripId, "in_trip");
    await endsAs(tripId, "card", quote, before);
  });

  it.each(["cash", "card"])("%s, cheaper after boarding: the ride and what is to pay in the car show it too; back to the first route, the booked discount is back", async (method) => {
    const before = await totals();
    const { tripId, discount } = await ride(method);
    await drive(driver, tripId, "in_trip");
    const quote = await change(tripId, SHORT);
    const shown = lineOf(quote["fareLines"]);
    expect(shown).toBe(tenPercent(quote["fareLines"]));
    expect(shown).toBeLessThan(discount);
    for (const view of [await rider.trip(tripId), await driver.trip(tripId)]) {
      expect(lineOf(view["fareLines"])).toBe(shown);
      if (method === "cash") expect([minor(view["moveraCredit"]), minor(view["cashToCollect"])]).toEqual([shown, minor(quote["total"])! - shown]);
    }
    const back = await change(tripId, BOOKED);
    expect(lineOf(back["fareLines"])).toBe(discount);
    const again = await change(tripId, SHORT);
    await endsAs(tripId, method, again, before);
  });

  it.each(["cash", "card"])("%s, dearer after boarding: the discount fixed at boarding, on the price and at the end (as before)", async (method) => {
    const before = await totals();
    const { tripId, discount } = await ride(method);
    await drive(driver, tripId, "in_trip");
    const quote = await change(tripId, LONG);
    expect(lineOf(quote["fareLines"])).toBe(discount);
    await endsAs(tripId, method, quote, before);
  });

  it("the budget has no room left for the rise when she confirms: a new price is asked, nothing is changed or held", async () => {
    const { tripId, discount } = await ride("card");
    const quote = await routePrice(tripId, LONG, [BROMMA]);
    expect(lineOf(quote["fareLines"])).toBeGreaterThan(discount);
    await budget(0);
    const holds = async () => (await sim.db.selectFrom("trip_card_holds").select("status").where("trip_id", "=", tripId).where("status", "=", "held").execute()).length;
    const was = [(await rider.trip(tripId))["version"], await holds()];
    const res = await confirm(tripId, quote);
    expect([res.status, res.body["code"]]).toEqual([409, "version_mismatch"]);
    expect([(await rider.trip(tripId))["version"], await holds()]).toEqual(was);
    const next = await routePrice(tripId, LONG, [BROMMA]);
    expect(lineOf(next["fareLines"]), "the booked discount stays").toBe(discount);
    expect((await confirm(tripId, next)).status).toBe(200);
  });

  it("priced before boarding, confirmed after it: a new price is asked", async () => {
    const { tripId, discount } = await ride("cash");
    const quote = await routePrice(tripId, LONG, [BROMMA]);
    await drive(driver, tripId, "rider_onboard");
    expect((await confirm(tripId, quote)).body["code"]).toBe("version_mismatch");
    expect(lineOf((await routePrice(tripId, LONG, [BROMMA]))["fareLines"])).toBe(discount);
  });

  it("confirmed before boarding, the driver says yes after it: the discount would be smaller than she was shown, so the change is not made and she takes a new price (K)", async () => {
    const before = await totals();
    const { tripId, full, discount } = await ride("cash");
    await drive(driver, tripId, "arrived");
    const quote = await routePrice(tripId, LONG, [BROMMA]);
    expect(lineOf(quote["fareLines"])).toBeGreaterThan(discount);
    expect((await confirm(tripId, quote)).status).toBe(200);
    await drive(driver, tripId, "rider_onboard");
    await driverSaysYes(tripId);
    const trip = await rider.trip(tripId);
    expect(trip["routeChange"]["status"], "not made: it ends as run out").toBe("expired");
    expect(trip["routeChange"]["answeredBy"], "the driver's yes ended it (the rider app's words key on it)").toBe("driver");
    expect([minor(trip["fare"]), lineOf(trip["fareLines"])], "the route and price she had").toEqual([full, discount]);
    expect(await totals(), "the rise is back").toEqual({ paid: before.paid, held: before.held + discount });
    // She asks again: the new price shows the discount fixed at boarding, and that is what she pays.
    const again = await change(tripId, LONG, [BROMMA]);
    expect(lineOf(again["fareLines"])).toBe(discount);
    await drive(driver, tripId, "in_trip");
    await endsAs(tripId, "cash", again, before);
  });
  /** ANSWERS-F 22:10 (2): the promotion's budget runs out in the middle of a route change. Nothing below zero. */
  const room = async () => Number((await sql<{ room: string }>`SELECT budget_minor - paid_minor - held_minor AS room FROM promotions WHERE promotion_id = ${promotionId}`.execute(sim.db)).rows[0]!.room);

  // K's order (REPORT-K 1e209651, choice A): the rise is held at her confirm and the driver's yes uses it. A rider never
  // pays more than the price she confirmed.
  it.each(["cash", "card"])("%s: confirmed, then the budget runs out before the driver says yes: she gets what she was shown, the budget never below zero", async (method) => {
    const before = await totals();
    const { tripId, discount } = await ride(method);
    const quote = await routePrice(tripId, LONG, [BROMMA]);
    const shown = lineOf(quote["fareLines"]);
    expect(shown).toBeGreaterThan(discount);
    expect((await confirm(tripId, quote)).status).toBe(200);
    const afterConfirm = { ...(await totals()), shownOnRide: lineOf((await rider.trip(tripId))["fareLines"]), change: (await rider.trip(tripId))["routeChange"]?.["status"] };
    await budget(0);
    await driverSaysYes(tripId);
    expect(await room(), "after yes").toBeGreaterThanOrEqual(0);
    const trip = await rider.trip(tripId);
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    await sweep();
    const r = await receipt(tripId);
    const paid = method === "cash" ? minor(r["cashPaid"]) : F.totalPaid();
    expect(await room(), "at the end").toBeGreaterThanOrEqual(0);
    expect(afterConfirm.held, "the rise is held at her confirm").toBe(before.held + shown);
    expect(lineOf(trip["fareLines"]), "the ride shows what she was shown").toBe(shown);
    expect([minor(r["total"]), lineOf(r["fareLines"]), paid], "she pays what she confirmed").toEqual([minor(quote["total"]), shown, minor(quote["total"])! - shown]);
    expect(await totals(), "nothing left held").toEqual({ paid: before.paid + shown, held: before.held });
  });

  it.each(["cash", "card"])("%s: the budget has less room than the rise when she asks the price: what she is shown, what she pays", async (method) => {
    const before = await totals();
    const { tripId, discount } = await ride(method);
    await budget(100);
    const quote = await routePrice(tripId, LONG, [BROMMA]);
    const shown = lineOf(quote["fareLines"]);
    console.log("BUDGET small room", method, JSON.stringify({ discount, shown, total: minor(quote["total"]), tenPercent: tenPercent(quote["fareLines"]), room: await room() }));
    expect(shown, "never more than the booked discount and the room left").toBeLessThanOrEqual(discount + 100);
    expect(shown).toBeGreaterThanOrEqual(0);
    expect((await confirm(tripId, quote)).status).toBe(200);
    await driverSaysYes(tripId);
    expect(await room()).toBeGreaterThanOrEqual(0);
    await drive(driver, tripId, "in_trip");
    await endsAs(tripId, method, quote, before);
    expect(await room()).toBeGreaterThanOrEqual(0);
  });

  /** K's must-stay tests for choice A: the rise held at her confirm goes back to the budget when it is not used. */
  async function confirmedRise(method: string): Promise<{ tripId: string; full: number; discount: number; shown: number; before: { paid: number; held: number } }> {
    const before = await totals();
    const { tripId, full, discount } = await ride(method);
    const quote = await routePrice(tripId, LONG, [BROMMA]);
    const shown = lineOf(quote["fareLines"]);
    expect((await confirm(tripId, quote)).status).toBe(200);
    expect(await totals(), "held at her confirm").toEqual({ paid: before.paid, held: before.held + shown });
    return { tripId, full, discount, shown, before };
  }
  const pending = async (tripId: string) => (await rider.trip(tripId))["routeChange"] as Json;

  it("the driver says no: the rise goes back to the budget; the booked discount stays held", async () => {
    const { tripId, discount, before } = await confirmedRise("card");
    const no = await driver.command(tripId, "route-change/refuse", { changeId: (await pending(tripId))["changeId"] });
    expect(no.status, JSON.stringify(no.body)).toBe(200);
    expect(await totals()).toEqual({ paid: before.paid, held: before.held + discount });
    expect(lineOf((await rider.trip(tripId))["fareLines"])).toBe(discount);
  });

  it("she withdraws the change: the rise goes back", async () => {
    const { tripId, discount, before } = await confirmedRise("cash");
    const back = await rider.post(`/trips/${tripId}/route-change/withdraw`, { expectedVersion: (await rider.trip(tripId))["version"], changeId: (await pending(tripId))["changeId"] });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await totals()).toEqual({ paid: before.paid, held: before.held + discount });
  });

  it("the change runs out (no answer): the rise goes back", async () => {
    const { tripId, discount, before } = await confirmedRise("card");
    await sim.advance(10 * 60);
    expect((await pending(tripId))["status"]).toBe("expired");
    expect(await totals()).toEqual({ paid: before.paid, held: before.held + discount });
  });

  it("the ride is cancelled while the change waits: all goes back", async () => {
    const { tripId, before } = await confirmedRise("cash");
    const res = await owner.post(`/admin/trips/${tripId}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(tripId))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await totals()).toEqual(before);
  });

  it("she boards before the driver says yes (card): the change is not made, the rise goes back, nothing left held at the end", async () => {
    const { tripId, full, discount, before } = await confirmedRise("card");
    await drive(driver, tripId, "rider_onboard");
    await driverSaysYes(tripId);
    const trip = await rider.trip(tripId);
    expect([trip["routeChange"]["status"], minor(trip["fare"]), lineOf(trip["fareLines"])]).toEqual(["expired", full, discount]);
    expect(await totals()).toEqual({ paid: before.paid, held: before.held + discount });
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    await sweep();
    expect(lineOf((await receipt(tripId))["fareLines"])).toBe(discount);
    expect(await totals()).toEqual({ paid: before.paid + discount, held: before.held });
  });

  it("two riders want the last room for a rise: the first to confirm gets it, the other is asked to take a new price", async () => {
    const [r1, d1] = [rider, driver];
    const r2 = await sim.rider(1);
    const d2 = await sim.driver(2, PLACES.nearSergels);
    try {
      const a = await ride("cash");
      rider = r2;
      driver = d2;
      const b = await ride("cash");
      const quoteB = await routePrice(b.tripId, LONG, [BROMMA]);
      rider = r1;
      driver = d1;
      const quoteA = await routePrice(a.tripId, LONG, [BROMMA]);
      const rise = lineOf(quoteA["fareLines"]) - a.discount;
      expect(lineOf(quoteB["fareLines"]) - b.discount, "setup: the same rise").toBe(rise);
      await budget(rise);
      expect((await confirm(a.tripId, quoteA)).status, "the first gets it").toBe(200);
      rider = r2;
      driver = d2;
      const late = await confirm(b.tripId, quoteB);
      expect([late.status, late.body["code"]], "the other: a new price").toEqual([409, "version_mismatch"]);
      expect(await room(), "never below zero").toBe(0);
    } finally {
      rider = r1;
      driver = d1;
      await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", d2.id).execute(); // the other tests have one driver
    }
  });

  /** ANSWERS-F 22:10 (1): a ride with a FIXED price and a 10 % discount: booking, route change, end. */
  describe("a fixed-price route with the discount", () => {
    const FIXED = { amountMinor: 39900, currency: "SEK" };
    beforeAll(async () => {
      await sim.publish(owner, "pricing", "Z001", (doc) => ({ ...doc, fixedRoutes: [{ id: "R1", from: "Sergels torg", to: "Medborgarplatsen", categoryId: "economy", price: FIXED, fromPlace: { lat: PLACES.sergels.lat, lng: PLACES.sergels.lng, radiusMeters: 300 }, toPlace: { lat: PLACES.medborgar.lat, lng: PLACES.medborgar.lng, radiusMeters: 300 } }] }));
      await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, routeChange: { ...(doc["routeChange"] ?? {}), fixedPriceTrips: "switch_to_normal" } }));
    });
    async function fixedRide(method: string): Promise<{ tripId: string; quote: Json; discount: number }> {
      await driver.moveTo(PLACES.nearSergels);
      const q = await send("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"], paymentMethod: method, fixedRouteId: "R1" }, NEW);
      expect(q.status, JSON.stringify(q.body)).toBe(201);
      const quote = q.body["quotes"][0] as Json;
      const res = await book(quote, method, NEW, { fixedRouteId: "R1" });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const tripId = res.body["tripId"] as string;
      await sim.tick();
      expect((await driver.accept((await driver.offerFor(tripId))!)).status).toBe(200);
      return { tripId, quote, discount: minor(quote["appliedDiscount"]?.["amount"]) ?? 0 };
    }

    it.each(["cash", "card"])("%s: booked at the fixed price with the discount, no change: she pays the fixed total less 10 percent of the fixed price", async (method) => {
      const before = await totals();
      const { tripId, quote, discount } = await fixedRide(method);
      const codes = (quote["fareLines"] as Json[]).map((l) => l["code"]);
      console.log("FIXED booked", method, JSON.stringify({ total: minor(quote["total"]), discount, lines: quote["fareLines"] }));
      expect(codes).toContain("fixed_route");
      // 10 % of the fixed ride part (39,900), not of the app fee; the total is the fixed price + the app fee + rounding.
      expect([minor(quote["total"]), discount]).toEqual([43900, 3990]);
      const trip = await rider.trip(tripId);
      expect([minor(trip["fare"]), lineOf(trip["fareLines"])], "the ride").toEqual([43900, 3990]);
      await drive(driver, tripId, "in_trip");
      await endsAs(tripId, method, { total: trip["fare"], fareLines: trip["fareLines"] }, before);
    });

    it.each(["cash", "card"])("%s: a route change before boarding leaves the fixed price: the normal price, 10 percent of its ride part", async (method) => {
      const before = await totals();
      const { tripId, discount } = await fixedRide(method);
      const quote = await change(tripId, LONG, [BROMMA]);
      console.log("FIXED change before boarding", method, JSON.stringify({ booked: discount, shown: lineOf(quote["fareLines"]), total: minor(quote["total"]), leaves: quote["leavesFixedPrice"], tenPercent: tenPercent(quote["fareLines"]) }));
      expect(quote["leavesFixedPrice"]).toBe(true);
      expect((quote["fareLines"] as Json[]).map((l) => l["code"])).not.toContain("fixed_route");
      expect(lineOf(quote["fareLines"])).toBe(tenPercent(quote["fareLines"]));
      await drive(driver, tripId, "in_trip");
      await endsAs(tripId, method, quote, before);
    });

    it.each(["cash", "card"])("%s: a route change after boarding to a CHEAPER normal price leaves the fixed price: 10 percent of the new ride part (the cheaper rule)", async (method) => {
      const before = await totals();
      const { tripId, discount } = await fixedRide(method);
      await drive(driver, tripId, "in_trip");
      const quote = await change(tripId, LONG, [BROMMA]);
      console.log("FIXED change after boarding", method, JSON.stringify({ booked: discount, shown: lineOf(quote["fareLines"]), total: minor(quote["total"]), leaves: quote["leavesFixedPrice"] }));
      expect(quote["leavesFixedPrice"]).toBe(true);
      expect(minor(quote["total"])).toBeLessThan(43900);
      expect(lineOf(quote["fareLines"])).toBe(tenPercent(quote["fareLines"]));
      expect(lineOf(quote["fareLines"])).toBeLessThan(discount);
      await endsAs(tripId, method, quote, before);
    });
  });
});

/**
 * Ledger row 807 (L-CASH-SUM-PROMO; leading 2026-12-24 07:29, 3B's note 07:28): the admin's trip list and trip
 * (GET /admin/trips, GET /admin/trips/{id}) carry the promotion's credit as moveraCredit on a cash ride
 * (src/trips/projection.ts creditOf, from trips.movera_credit_minor fixed from the promotion's Movera discount line,
 * src/finance/moveraCredit.ts fixCreditAtStart / creditEndSet), the same number as the driver's movera_credit entry;
 * and finish.owedToMovera + finish.driverTotal is the cash the server booked (trips.cash_collected_minor), which the
 * admin ledger reads.
 */
describe("row 807: the admin's trip views hold the promotion's credit", () => {
  it("cash ride with the promotion: moveraCredit = the credit entry, owedToMovera + driverTotal = the booked cash", async () => {
    const { tripId, discount } = await ride("cash");
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    const row = await sim.db.selectFrom("trips").select(["movera_credit_minor", "cash_collected_minor"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const credit = Number(row.movera_credit_minor);
    expect(credit, "setup: the promotion gave a credit").toBeGreaterThan(0);
    expect(credit).toBeLessThanOrEqual(discount);
    expect(await credits(tripId)).toEqual([credit]);
    const one = (await owner.get(`/admin/trips/${tripId}`)).body;
    const listed = ((await owner.get(`/admin/trips?driverId=${encodeURIComponent(driver.id)}&limit=100`)).body["items"] as Json[]).find((t) => t["tripId"] === tripId)!;
    for (const view of [one, listed]) {
      expect(minor(view["moveraCredit"])).toBe(credit);
      expect(view["moveraCreditReversed"]).toBeUndefined();
      expect(minor(view["finish"]["owedToMovera"])! + minor(view["finish"]["driverTotal"])!).toBe(Number(row.cash_collected_minor));
    }
  });
});
