import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Res, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";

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

  it("confirmed before boarding, the driver says yes after it: the ride shows the discount fixed at boarding, and ends with it", async () => {
    const before = await totals();
    const { tripId, discount } = await ride("cash");
    await drive(driver, tripId, "arrived");
    const quote = await routePrice(tripId, LONG, [BROMMA]);
    expect((await confirm(tripId, quote)).status).toBe(200);
    await drive(driver, tripId, "rider_onboard");
    await driverSaysYes(tripId);
    const trip = await rider.trip(tripId);
    expect([minor(trip["fare"]), lineOf(trip["fareLines"])]).toEqual([minor(quote["total"]), discount]);
    await drive(driver, tripId, "in_trip");
    await endsAs(tripId, "cash", { total: trip["fare"], fareLines: trip["fareLines"] }, before);
  });

  // Server #466 joins the discount (R9, R16) with the half line (F18) and the paid waiting on top of it (F21): all three on one ride.
  it.each(["cash", "card"])("%s: a discount, an old half line and paid waiting together", async (method) => {
    const TINY: Road = { distance: 400, duration: 60 };
    type Step = { fare: number; half: number; waiting: number; driver: number; movera: number; discount: number; ridePart: number };
    const only = (lines: unknown, code: string) => (lines as Json[]).filter((l) => l["code"] === code).reduce((n, l) => n + Number(l["amount"]["amountMinor"]), 0);
    const look = async (tripId: string): Promise<Step> => {
      const t = await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      const lines = t.fare_lines as unknown as Json[];
      const rest = lines.filter((l) => l["code"] !== "discount").reduce((n, l) => n + Number(l["amount"]["amountMinor"]), 0);
      expect(rest, "the lines without the discount add up to the price").toBe(Number(t.fare_minor));
      for (const code of ["adjustment", "waiting", "discount"]) expect(lines.filter((l) => l["code"] === code).length, `at most one ${code} line`).toBeLessThanOrEqual(1);
      return { fare: Number(t.fare_minor), half: only(lines, "adjustment"), waiting: only(lines, "waiting"), driver: Number(t.driver_earnings_minor), movera: Number(t.commission_minor), discount: lineOf(lines), ridePart: ridePart(lines) };
    };
    /** The same ride, with or without the promotion: every step, then its end. */
    const whole = async (promoted: boolean) => {
      F.reset();
      const before = await totals();
      await sql`UPDATE promotions SET status = ${promoted ? "running" : "paused"} WHERE promotion_id = ${promotionId}`.execute(sim.db);
      await driver.moveTo(PLACES.nearSergels);
      osrm.set(BOOKED);
      const quote = await price(method);
      expect((minor(quote["appliedDiscount"]?.["amount"]) ?? 0) > 0, "setup: the discount").toBe(promoted);
      const res = await book(quote, method);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const tripId = res.body["tripId"] as string;
      await sim.tick();
      expect((await driver.accept((await driver.offerFor(tripId))!)).status).toBe(200);
      const steps: Record<string, Step> = { booked: await look(tripId) };
      const go = async (name: string, road: Road) => {
        const shown = await change(tripId, road);
        steps[name] = await look(tripId);
        expect([minor(shown["total"]), lineOf(shown["fareLines"])], `${name}: the price shown is the price of the ride`).toEqual([steps[name].fare, steps[name].discount]);
      };
      await go("short", TINY);
      await drive(driver, tripId, "arrived");
      await sim.advance(9 * 60);
      await drive(driver, tripId, "in_trip");
      steps["waited"] = await look(tripId);
      await go("shortAgain", TINY);
      await go("longAgain", BOOKED);
      await go("shortLast", TINY);
      await sim.advance(60);
      await driver.moveTo(PLACES.medborgar);
      await finish(tripId, true);
      await sweep();
      steps["end"] = await look(tripId);
      const r = await receipt(tripId);
      expect([minor(r["total"]), lineOf(r["fareLines"])], "the receipt says the ride's price and discount").toEqual([steps["end"].fare, steps["end"].discount]);
      expect(method === "cash" ? minor(r["cashPaid"]) : F.totalPaid(), "she pays the price less the discount, once").toBe(steps["end"].fare - steps["end"].discount);
      expect(await credits(tripId), "the driver gets the discount back on a ride paid in the car").toEqual(method === "cash" && promoted ? [steps["end"].discount] : []);
      expect(await totals(), "the budget").toEqual({ paid: before.paid + steps["end"].discount, held: before.held });
      return steps;
    };
    const plain = await whole(false);
    const promo = await whole(true);
    console.log(`three together ${method}:`, JSON.stringify({ plain, promo }));
    // The price rules, with no discount in sight: 21700 booked, the half 10850, 9 minutes of waiting 5400 on top.
    expect([plain["booked"]!, plain["short"]!, plain["waited"]!, plain["shortAgain"]!, plain["longAgain"]!, plain["shortLast"]!, plain["end"]!].map((s) => s.fare)).toEqual([21_700, 10_850, 16_250, 16_250, 27_100, 16_250, 16_250]);
    for (const [name, p] of Object.entries(promo)) {
      const q = plain[name]!;
      expect([p.fare, p.half, p.waiting, p.driver, p.ridePart], `${name}: price, half line, waiting and the driver's pay as without a discount`).toEqual([q.fare, q.half, q.waiting, q.driver, q.ridePart]);
      expect(p.discount, `${name}: there is a discount`).toBeGreaterThan(0);
      expect(p.discount, `${name}: at most 10 % of the ride part, nothing of the half line or the waiting`).toBeLessThanOrEqual(Math.floor((p.ridePart * 10 + 50) / 100));
    }
    expect(promo["longAgain"]!.half, "long again: no half line").toBe(0);
    expect(promo["shortLast"], "short again after long: the same as before it").toEqual(promo["shortAgain"]);
  });
});
