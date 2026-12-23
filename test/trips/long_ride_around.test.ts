import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { LINE_TYPES } from "../../src/finance/invoices.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { setWalletAgreementRequired, WALLET_AGREEMENT } from "../../src/payments/walletAgreement.js";
import { priceFare } from "../../src/rules/fare.js";
import { pricingOf } from "../../src/trips/ride/settings.js";
import * as longRide from "../../src/trips/longRide.js";
import { cardFake } from "../payments/cardFake.js";
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract.json#longRide, the cases around long_ride.test.ts: the highest raise after a cheaper route, a lost answer, a
 * payment method changed after the Accept, Apple Pay, a real promotion, an app that knows nothing of it, the driver told
 * at "End the ride". Whole rides over the HTTP API with the Stripe fake.
 */
const F = cardFake();
const PLAN = 18; // minutes
const MID = 30; // minutes on board at the end that cost more than agreed and less than the limit
let sheet = 0;
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;

const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const publish = (longRideDoc: Json | undefined) => sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, drivingLimits: { maxHoursPerDay: 0 }, ...(longRideDoc ? { longRide: longRideDoc } : {}) }));
const on = { mode: "on" };
type Pay = "cash" | "card" | "apple_pay";
async function start(pay: Pay = "cash"): Promise<{ tripId: string; agreed: number }> {
  await sim.db.deleteFrom("earnings_entries").where("driver_id", "=", driver.id).execute(); // he never owes too much for a cash ride
  await driver.goOnline(PLACES.nearSergels);
  await driver.moveTo(PLACES.nearSergels);
  const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0] as Json;
  const booked = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", ...(pay === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : pay === "apple_pay" ? { paymentMethod: "apple_pay", paymentMethodId: `pm_apple_pay_${++sheet}`, walletAgreement: { version: WALLET_AGREEMENT.version, accepted: true } } : { paymentMethod: "cash" }) });
  expect(booked.status, JSON.stringify(booked.body)).toBe(201);
  const tripId = booked.body["tripId"] as string;
  await sim.tick();
  const offer = await driver.offerFor(tripId);
  expect(offer, "setup: the driver gets the offer").toBeTruthy();
  expect((await driver.accept(offer!)).status).toBe(200);
  await drive(driver, tripId, "in_trip");
  // The booked route came from the map (a straight-line estimate is no plan).
  await sim.db.updateTable("trips").set({ route_polyline: "_p~iF~ps|U_ulLnnqC" }).where("trip_id", "=", tripId).execute();
  return { tripId, agreed: Number((await row(tripId)).fare_minor) };
}
/** One check `minutes` after boarding with `left` minutes to go. */
async function check(tripId: string, minutes: number, left: number, over: Partial<longRide.RouteLeft> = {}) {
  const t = await row(tripId);
  sim.clock.now = new Date(Math.max(sim.clock.now.getTime(), t.boarded_at!.getTime() + minutes * 60_000));
  await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute(); // no trace: only the time decides
  await sim.db.transaction().execute((trx) => longRide.longRideTick(trx, tripId, { distanceMeters: 4000, durationSeconds: left * 60, source: "google", offRoute: false, ...over }, sim.clock.now));
}
const answer = (tripId: string, askId: string, a: "accept" | "continue", key?: string) => rider.post(`/trips/${tripId}/long-ride/answer`, { askId, answer: a }, key);
async function asked(pay: Pay = "cash") {
  const t = await start(pay);
  await check(t.tripId, 45, 20);
  const q = (await rider.trip(t.tripId))["longRide"] as Json;
  expect(q, "setup: she is asked").toBeTruthy();
  return { ...t, q, askId: q["askId"] as string, max: q["maxPrice"]["amountMinor"] as number };
}
/** The ride has now lasted exactly `minutes` on board. */
async function onBoard(tripId: string, minutes: number) {
  const t = await row(tripId);
  const end = t.boarded_at!.getTime() + minutes * 60_000;
  if (end > sim.clock.now.getTime()) sim.clock.now = new Date(end);
  else await sim.db.updateTable("trips").set({ boarded_at: new Date(sim.clock.now.getTime() - minutes * 60_000) }).where("trip_id", "=", tripId).execute();
}
async function finish(tripId: string, minutes: number, body: Json = {}) {
  await onBoard(tripId, minutes);
  await driver.moveTo((await row(tripId)).dropoff as never);
  await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
  return driver.command(tripId, "complete", body);
}
/** The ride's own price at the planned km and `minutes`, less the planned price. */
async function more(tripId: string, minutes: number) {
  const t = await row(tripId);
  const doc = await pricingOf(sim.db, t);
  const at = (m: number) => priceFare(doc, { categoryId: t.category_id, km: t.distance_meters! / 1000, minutes: m, kind: t.kind, surgeMultiplier: Number(t.surge_multiplier) });
  const [a, b] = [at(PLAN), at(minutes)];
  return { total: b.total.amountMinor - a.total.amountMinor, driver: b.driverEarnings.amountMinor - a.driverEarnings.amountMinor };
}
const delayOf = (lines: unknown) => (lines as Json[]).filter((l) => l["code"] === "delay").map((l) => Number(l["amount"]["amountMinor"]));
const pushes = async (tripId: string) => (await sim.db.selectFrom("notifications").select(["data", "kind"]).where("trip_id", "=", tripId).where("audience", "=", "rider").execute()).filter((n) => (n.data as Json | null)?.["moment"] === "long_ride");

/** Mode on needs the country's VAT rule for the line (config/longRideGuard.ts). */
const vatRules = async (types: readonly string[] = LINE_TYPES) => {
  const { country: _c, version, updatedAt: _u, ...values } = (await owner.get("/admin/invoice-settings/SE")).body as Json;
  void _c; void _u;
  return owner.send("PUT", "/admin/invoice-settings/SE", { ...values, lineRules: Object.fromEntries(types.map((t) => [t, { rule: "country_rate" }])), vatRatePct: 6, invoiceRetentionYears: 7, platformRetentionYears: 10, expectedVersion: version, reason: "Accountant's answer" });
};


const PROMO = (card: string) => ({ country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "10 %", en: "10 %", fr: "10 %" }, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 20, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00", cardId: card });

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: PLAN * 60 });
  sim = await Sim.start({ osrmUrl: osrm.url, stripe: F.api });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  expect((await vatRules()).status).toBe(200);
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
  setWalletAgreementRequired(true);
});
beforeEach(async () => {
  F.reset();
  await publish(on);
});
afterEach(async () => {
  for (const t of await sim.db.selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute())
    await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
  await cardSweep(sim.db, sim.clock.now);
  osrm.set({ distance: 8000, duration: PLAN * 60 });
});
afterAll(async () => {
  setWalletAgreementRequired(null);
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});

const heldNow = async (tripId: string) => Number((await row(tripId)).hold_amount_minor ?? 0) + (await sim.db.selectFrom("trip_card_holds").select("amount_minor").where("trip_id", "=", tripId).where("status", "=", "held").execute()).reduce((s, h) => s + Number(h.amount_minor), 0);
const sweep = () => cardSweep(sim.db, sim.clock.now);

describe("the highest raise", () => {
  it("a cheaper destination after an Accept: the limit is again at most 50 percent above the new agreed price, and so is what she pays", async () => {
    const { tripId, askId } = await asked();
    expect((await answer(tripId, askId, "accept")).status).toBe(200);
    osrm.set({ distance: 2_000, duration: 4 * 60 });
    const v = (await rider.trip(tripId))["version"];
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: PLACES.odenplan, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBeLessThan(300);
    expect((await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] })).status).toBe(200);
    const pending = (await driver.trip(tripId))["routeChange"];
    if (pending["status"] === "pending") expect((await driver.command(tripId, "route-change/accept", { changeId: pending["changeId"] })).status).toBe(200);
    const t = await row(tripId);
    const now = Number(t.fare_minor);
    const s = (await rider.trip(tripId))["longRide"] as Json;
    expect(s["agreedPrice"]["amountMinor"]).toBe(now);
    expect(s["maxPrice"]["amountMinor"]).toBeLessThanOrEqual(Math.floor(now * 1.5));
    await check(tripId, 46, 4); // the start line after the change
    expect((await finish(tripId, 200)).status).toBe(200);
    expect(Number((await row(tripId)).fare_minor)).toBeLessThanOrEqual(Math.floor(now * 1.5));
  });

  it("the zone's own lower raise (20 percent) holds the same way", async () => {
    await publish({ mode: "on", maxRaisePercent: 20 });
    const { tripId, askId, agreed, max } = await asked();
    expect(max).toBeLessThanOrEqual(Math.floor(agreed * 1.2));
    await answer(tripId, askId, "accept");
    expect((await finish(tripId, 200)).status).toBe(200);
    expect(Number((await row(tripId)).fare_minor)).toBe(max);
  });
});

describe("the limits, to the metre", () => {
  it("exactly 10 km longer: no; one metre more: yes", async () => {
    const { tripId } = await start();
    const t = await row(tripId);
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    for (let i = 0; i <= 60; i++) await sim.db.insertInto("trip_locations").values({ trip_id: tripId, driver_id: driver.id, lat: 59.33 + i / 1111.95, lng: 18.06, accuracy: 5, speed_mps: 20, heading: 0, measured_at: new Date(t.boarded_at!.getTime() + i * 5000) } as never).execute();
    sim.clock.now = new Date(t.boarded_at!.getTime() + 6 * 60_000);
    const { onBoardKm } = await import("../../src/trips/ride/settings.js");
    const done = (await onBoardKm(sim.db, t, t.boarded_at!))! * 1000;
    const left = Math.floor(t.distance_meters! + 10_000 - done);
    const tick = (meters: number) => sim.db.transaction().execute((trx) => longRide.longRideTick(trx, tripId, { distanceMeters: meters, durationSeconds: 300, source: "google", offRoute: false }, sim.clock.now));
    await tick(left);
    expect((await row(tripId)).long_ride).toBeNull();
    await tick(left + 1);
    expect((await row(tripId)).long_ride).toMatchObject({ state: "open", reasons: ["km"] });
  });
});

describe("a lost connection, an old app", () => {
  it("the same Accept sent again with its key: the same answer, one hold; nothing changes the version", async () => {
    const { tripId, askId } = await asked("card");
    const v = (await row(tripId)).version;
    const [a, b] = [await answer(tripId, askId, "accept", "long-ride-again-1"), await answer(tripId, askId, "accept", "long-ride-again-1")];
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.body["longRide"]).toEqual(a.body["longRide"]);
    expect((await row(tripId)).version, "an open command of either app stays good").toBe(v);
    expect(F.holds.filter((h) => h.metadata["tripId"] === tripId && h.metadata["purpose"] === "ride_fare_extra")).toHaveLength(1);
  });

  it("the server fails after the bank held: the hold is given back, and the next tap is a new try, not a refusal", async () => {
    const { tripId, askId } = await asked("card");
    await sql`CREATE FUNCTION test_no_hold_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test: the write fails'; END $$`.execute(sim.db);
    await sql`CREATE TRIGGER test_no_hold_row BEFORE INSERT ON trip_card_holds FOR EACH ROW EXECUTE FUNCTION test_no_hold_row()`.execute(sim.db);
    try {
      expect((await answer(tripId, askId, "accept", "long-ride-fail-1")).status).toBe(500);
    } finally {
      await sql`DROP TRIGGER test_no_hold_row ON trip_card_holds`.execute(sim.db);
      await sql`DROP FUNCTION test_no_hold_row()`.execute(sim.db);
    }
    expect(F.holds.filter((h) => h.metadata["tripId"] === tripId && h.metadata["purpose"] === "ride_fare_extra").map((h) => h.status)).toEqual(["canceled"]);
    expect((await rider.trip(tripId))["longRide"]).toMatchObject({ state: "open" });
    const again = await answer(tripId, askId, "accept", "long-ride-fail-1");
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(F.holds.filter((h) => h.metadata["tripId"] === tripId && h.metadata["purpose"] === "ride_fare_extra" && h.status === "requires_capture")).toHaveLength(1);
  });

  it("an app that knows nothing of the question: the ride goes on and ends at the agreed price, also by card; no answer after it", async () => {
    const { tripId, askId, agreed } = await asked("card");
    expect((await finish(tripId, 90)).status).toBe(200);
    await sweep();
    expect(F.totalPaid()).toBe(agreed);
    const late = await answer(tripId, askId, "accept");
    expect([late.status, late.body["reason"]]).toEqual([409, "long_ride_not_open"]);
    expect(F.totalPaid()).toBe(agreed);
  });
});

describe("End the ride", () => {
  it("the driver is told, the price is at most the agreed one, no fee, and she is not asked again", async () => {
    const { tripId, agreed } = await asked("card");
    expect((await rider.command(tripId, "end-early", {})).status).toBe(200);
    const t = await row(tripId);
    const told = (await sim.db.selectFrom("notifications").select("data").where("trip_id", "=", tripId).where("audience", "=", "driver").execute()).map((n) => (n.data as Json)["moment"]);
    expect(told).toContain("rider_ended_early");
    expect(Number(t.fare_minor)).toBeLessThanOrEqual(agreed);
    expect((t.fare_lines as Json[]).map((l) => l["code"]).filter((c) => ["delay", "cancel_fee", "cancellation_fee"].includes(c))).toEqual([]);
    await sweep();
    expect(F.totalPaid()).toBe(Number(t.fare_minor));
    expect((await rider.trip(tripId))["longRide"]).toMatchObject({ state: "ended" });
  });
});

describe("another payment method", () => {
  it("Accept in the car, then moved to card: the hold shown and placed covers the accepted limit; the end takes the real price", async () => {
    const { tripId, askId, agreed, max } = await asked();
    expect((await answer(tripId, askId, "accept")).status).toBe(200);
    const trip = await rider.trip(tripId);
    expect(trip["switchCardHold"]).toMatchObject({ amount: { amountMinor: Math.ceil(max * 1.2), currency: "SEK" } });
    const moved = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: trip["version"], paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}`, cardHoldShown: trip["switchCardHold"]["amount"] });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await heldNow(tripId)).toBe(Math.ceil(max * 1.2));
    const real = await more(tripId, MID);
    expect((await finish(tripId, MID)).status).toBe(200);
    await sweep();
    expect(F.totalPaid()).toBe(agreed + real.total);
  });

  it("Apple Pay with her agreement: the extra hold is placed and the real price taken", async () => {
    const { tripId, askId, agreed, max } = await asked("apple_pay");
    expect((await answer(tripId, askId, "accept")).status).toBe(200);
    expect(await heldNow(tripId)).toBeGreaterThanOrEqual(max);
    const real = await more(tripId, MID);
    await finish(tripId, MID);
    await sweep();
    expect(F.totalPaid()).toBe(agreed + real.total);
  });

  it("Apple Pay without an agreement: 402, the bank is not asked, the agreed price stays and the ride goes on", async () => {
    const { tripId, askId, agreed } = await asked("apple_pay");
    await sim.db.deleteFrom("wallet_agreements").where("rider_id", "=", rider.id).execute();
    const asks = F.ops("hold").length;
    const no = await answer(tripId, askId, "accept");
    expect([no.status, no.body["reason"]]).toEqual([402, "payment_declined"]);
    expect(F.ops("hold")).toHaveLength(asks);
    await finish(tripId, 90);
    await sweep();
    expect(F.totalPaid()).toBe(agreed);
  });
});

describe("a real promotion", () => {
  it("in the car and by card: the discount is the same amount as without the longer ride, and the budget counts it once", async () => {
    const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
    await sql`INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
      ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
    forgetLiveDocuments();
    expect((await owner.get("/admin/promotions/cards")).status).toBe(200);
    const { PLACEHOLDER_CARD_ID } = await import("../../src/promotions/cards.js");
    const made = await owner.post("/admin/promotions", PROMO(PLACEHOLDER_CARD_ID));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body["promotionId"] as string;
    expect((await owner.post(`/admin/promotions/${id}/start`, { expectedVersion: made.body["version"] })).status).toBe(200);
    const off = (lines: unknown) => (lines as Json[]).filter((l) => l["code"] === "discount").reduce((s, l) => s - Number(l["amount"]["amountMinor"]), 0);
    let paid = 0;
    for (const pay of ["cash", "card"] as const) {
      F.reset();
      const { tripId, askId, agreed } = await asked();
      if (pay === "card") {
        const moved = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
        expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      }
      const discount = off((await row(tripId)).fare_lines);
      expect(discount, "setup: a discount").toBeGreaterThan(0);
      expect((await answer(tripId, askId, "accept")).status).toBe(200);
      const real = await more(tripId, MID);
      await finish(tripId, MID);
      await sweep();
      const t = await row(tripId);
      expect([Number(t.fare_minor), off(t.fare_lines), delayOf(t.fare_lines)], pay).toEqual([agreed + real.total, discount, [real.total]]);
      expect(pay === "cash" ? Number(t.cash_collected_minor) : F.totalPaid(), pay).toBe(agreed + real.total - discount);
      paid += discount;
      expect(Number((await sql<{ paid_minor: string }>`SELECT paid_minor FROM promotions WHERE promotion_id = ${id}`.execute(sim.db)).rows[0]!.paid_minor), pay).toBe(paid);
    }
  });
});
