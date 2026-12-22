import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { creditWallet } from "../../src/riders/wallet.js";
import { promotionsEnabled } from "../../src/promotions/switch.js";
import { handleCardEvent } from "../../src/payments/cardEvents.js";
import { weekCreditUsed } from "../../src/finance/moveraCredit.js";
import contract from "../../contracts/contract.json" with { type: "json" };
import { drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Res, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";

/**
 * Plan job 3 (contract 0.18.247, Fable 1's rules R1 to R16): the promotion's discount works with every payment method, from
 * the first price to the end of the ride. Whole rides over the HTTP API with the Stripe fake.
 */
const F = cardFake();
const NEW = "0.18.247";
const OLD = "0.18.246";
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let promotionId: string;

const minor = (m: unknown) => (m as { amountMinor: number } | undefined)?.amountMinor;
const hold = (cardPart: number) => Math.ceil((cardPart * 120) / 100);
const lineOf = (lines: unknown) => -((lines as Json[]).filter((l) => l["code"] === "discount").reduce((s, l) => s + Number(l["amount"]["amountMinor"]), 0));
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const promoHold = async (tripId: string) => (await sql<{ state: string; amount_minor: string }>`SELECT state, amount_minor FROM promotion_holds WHERE trip_id = ${tripId}`.execute(sim.db)).rows[0]!;
const credits = async (tripId: string) => (await sim.db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "movera_credit").execute()).map((e) => Number(e.amount_minor));
const sweep = () => cardSweep(sim.db, sim.clock.now);
const send = async (path: string, body: Json, version: string) => {
  await rider.get("/rider/refunds"); // the clock runs far in these rides: a token that ended is renewed first, as the app does
  return sim.request("POST", path, rider.token, body, { headers: { "x-contract-version": version } });
};
const pay = (method: string): Json =>
  method === "card" ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` }
  : method === "apple_pay" ? { paymentMethod: "apple_pay", paymentMethodId: "pm_apple_pay_1", walletAgreement: { version: 1, accepted: true } }
  : method === "google_pay" ? { paymentMethod: "google_pay", paymentMethodId: "pm_google_pay_1", walletAgreement: { version: 1, accepted: true } }
  : { paymentMethod: "cash" };
async function price(method: string | null, version = NEW): Promise<Json> {
  const res = await send("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"], ...(method ? { paymentMethod: method } : {}) }, version);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["quotes"][0];
}
const book = (quote: Json, method: string, version = NEW, more: Json = {}): Promise<Res> =>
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
beforeEach(() => F.reset());
afterEach(async () => {
  for (const t of await sim.db.selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute()) await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
  await budget(500_000);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});

describe("booked with a card method", () => {
  it.each(["card", "apple_pay"])("%s: the price, the hold, the ride, the charge, the receipt and the budget are one number", async (method) => {
    const inCar = await price("cash");
    const quote = await price(method);
    expect(quote["appliedDiscount"]).toEqual(inCar["appliedDiscount"]);
    const { tripId, full, discount } = await ride(method);
    const part = full - discount;
    expect(minor(quote["cardHold"]["amount"])).toBe(hold(part));
    expect(F.ops("hold").map((h) => h["amountMinor"])).toEqual([hold(part)]);
    const trip = await rider.trip(tripId);
    expect([minor(trip["fare"]), minor(trip["cardPart"]), minor((await owner.trip(tripId))["cardPart"]), (await driver.trip(tripId))["cardPart"]]).toEqual([full, part, part, undefined]);
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    await sweep();
    expect(F.totalPaid()).toBe(part);
    const r = await receipt(tripId);
    expect([minor(r["total"]), lineOf(r["fareLines"]), minor(r["cardPart"]), minor(r["cardPaid"])]).toEqual([full, discount, part, part]);
    expect(await credits(tripId), "Movera pays by receiving less from the card").toEqual([]);
    expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: String(discount) });
  });

  it("the hold she saw: the lower price's hold is accepted, a lower one is refused before the bank is asked", async () => {
    const quote = await price("card");
    const shown = minor(quote["cardHold"]["amount"])!;
    const no = await book(quote, "card", NEW, { cardHoldShown: { amountMinor: shown - 1, currency: "SEK" } });
    expect([no.status, no.body["reason"], no.body["details"]]).toEqual([409, "card_hold_changed", [`cardHold:${shown}`]]);
    expect(F.ops("hold")).toEqual([]);
    expect((await book(quote, "card", NEW, { cardHoldShown: { amountMinor: shown, currency: "SEK" } })).status).toBe(201);
  });

  it("an older app: no discount on a card price; a price with one is not booked by card, and nothing is held", async () => {
    expect(await price("card", OLD)).not.toHaveProperty("appliedDiscount");
    const quote = await price("cash", OLD);
    expect(minor(quote["appliedDiscount"]["amount"])).toBeGreaterThan(0);
    const no = await book(quote, "card", OLD);
    expect([no.status, no.body["reason"]]).toEqual([409, "discount_not_available"]);
    expect(F.ops("hold")).toEqual([]);
    expect((await book(quote, "cash", OLD)).status).toBe(201);
  });
});

describe("the end of the ride (R16)", () => {
  it.each(["cash", "card"])("%s, ended early: the booked percent of the ride as driven, on the receipt, in the budget", async (method) => {
    const { tripId, discount } = await ride(method);
    await drive(driver, tripId, "in_trip");
    await sim.advance(120);
    const res = await rider.command(tripId, "end-early", { reasonCode: "plans_changed" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await sweep();
    const r = await receipt(tripId);
    const ridePart = (r["fareLines"] as Json[]).filter((l) => ["base", "distance", "time", "waiting", "surge", "minimum_adjust"].includes(l["code"])).reduce((s, l) => s + Number(l["amount"]["amountMinor"]), 0);
    const given = lineOf(r["fareLines"]);
    expect(given).toBeGreaterThan(0);
    expect(given).toBeLessThan(discount);
    expect(given).toBe(Math.min(Math.floor((ridePart * 10 + 50) / 100), Number((await row(tripId)).commission_minor)));
    const total = minor(r["total"])!;
    expect(method === "cash" ? minor(r["cashPaid"]) : F.totalPaid()).toBe(total - given);
    expect(await credits(tripId)).toEqual(method === "cash" ? [given] : []);
    expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: String(given) });
  });

  it.each(["cash", "card"])("%s, Movera's fee is smaller at the end: the discount is the fee; the driver's amount to collect is the final one", async (method) => {
    const { tripId, full } = await ride(method);
    await drive(driver, tripId, "in_trip");
    await sim.db.updateTable("trips").set({ commission_minor: 500 }).where("trip_id", "=", tripId).execute();
    await arrive();
    const preview = (await driver.get(`/driver/trips/${tripId}/complete-preview`)).body;
    expect([minor(preview["cashDue"]), lineOf(preview["fareLines"])]).toEqual([method === "cash" ? full - 500 : 0, 500]);
    await finish(tripId, true);
    await sweep();
    const r = await receipt(tripId);
    expect([minor(r["total"]), lineOf(r["fareLines"])]).toEqual([full, 500]);
    expect(method === "cash" ? minor(r["cashPaid"]) : F.totalPaid()).toBe(full - 500);
    expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: "500" });
  });

  it("the budget is lowered after the booking: the held discount stays", async () => {
    const { tripId, full, discount } = await ride("cash");
    await budget(-1_000);
    await drive(driver, tripId, "in_trip");
    expect(minor((await driver.trip(tripId))["cashToCollect"])).toBe(full - discount);
    await finish(tripId);
    expect(lineOf((await receipt(tripId))["fareLines"])).toBe(discount);
  });
});

describe("what is shown before", () => {
  it("less budget left than the discount: the price shows what is left and books; nothing left: the full price, and it books", async () => {
    await budget(500);
    const some = await price("cash");
    expect(minor(some["appliedDiscount"]["amount"])).toBe(500);
    const res = await book(some, "cash");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await rider.command(res.body["tripId"], "cancel", { reasonCode: "plans_changed" });
    await budget(0);
    const none = await price("cash");
    expect(none).not.toHaveProperty("appliedDiscount");
    expect((await book(none, "cash")).status).toBe(201);
  });

  it("pay in the car: the offer, the driver's ride and the rider's ride name the amount with the discount, before boarding too", async () => {
    const { tripId, full, discount, offer } = await ride("cash");
    const due = full - discount;
    expect(minor(offer["cashToCollect"])).toBe(due);
    for (const who of [driver, rider, owner]) expect(minor((await who.trip(tripId))["cashToCollect"])).toBe(due);
    await drive(driver, tripId, "in_trip");
    for (const who of [driver, rider, owner]) expect(minor((await who.trip(tripId))["cashToCollect"])).toBe(due);
  });
});

it("a ride booked for later that a driver holds is moved to another time: the amount to collect keeps the discount", async () => {
  const later = async (hours: number) => {
    const scheduledAt = new Date(sim.clock.now.getTime() + hours * 3_600_000).toISOString();
    const res = await send("/quotes", { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"], kind: "scheduled", scheduledAt, paymentMethod: "cash" }, NEW);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { scheduledAt, quote: res.body["quotes"][0] as Json };
  };
  const first = await later(48);
  const res = await send("/trips", { quoteId: first.quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: first.scheduledAt, paymentMethod: "cash" }, NEW);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const tripId = res.body["tripId"] as string;
  await sim.db.updateTable("trips").set({ status: "accepted", driver_id: driver.id, accepted_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
  const next = await later(50);
  const moved = await rider.post(`/trips/${tripId}/reschedule`, { quoteId: next.quote["quoteId"], expectedVersion: (await rider.trip(tripId))["version"], agreedQuoteId: first.quote["quoteId"], priceAccepted: true });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  const t = await row(tripId);
  expect(lineOf(t.fare_lines)).toBe(minor(next.quote["appliedDiscount"]["amount"]));
  expect(minor((await rider.trip(tripId))["cashToCollect"])).toBe(minor(next.quote["total"])! - lineOf(t.fare_lines));
});

it("pay in the car: the driver's ride page and his list say the cash he really took; a ride without a discount as before", async () => {
  const pageOf = async (tripId: string) => (await driver.get(`/driver/trips/${tripId}/details`)).body;
  const listed = async (tripId: string) => minor(((await driver.get("/driver/trips?limit=5")).body["items"] as Json[]).find((t) => t["tripId"] === tripId)?.["cashCollected"]);
  const { tripId, full, discount } = await ride("cash");
  await drive(driver, tripId, "in_trip");
  await finish(tripId);
  const page = await pageOf(tripId);
  const amounts = JSON.stringify(page);
  expect(minor(page["summary"]["cashCollected"]), amounts).toBe(full - discount);
  expect(amounts).toContain(`"passengerPaid":{"amountMinor":${full - discount},`);
  expect(await listed(tripId)).toBe(full - discount);
  await budget(0);
  const plain = (await book(await price("cash"), "cash")).body["tripId"] as string;
  await driver.moveTo(PLACES.nearSergels);
  await sim.tick();
  expect((await driver.accept((await driver.offerFor(plain))!)).status).toBe(200);
  await drive(driver, plain, "in_trip");
  await finish(plain);
  const other = await pageOf(plain);
  expect([minor(other["summary"]["cashCollected"]), await listed(plain)]).toEqual([full, full]);
});

describe("switchCardHold: what a move to a card would hold", () => {
  const shown = async (tripId: string, who: Rider | Driver | Admin = rider) => minor((await who.trip(tripId))["switchCardHold"]?.["amount"]);
  const move = async (tripId: string, amountMinor: number, currency = "SEK") =>
    rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], ...pay("card"), cardHoldShown: { amountMinor, currency } });

  it("on her own read of a going ride, less the discount; not for the driver or the admin, not after the end", async () => {
    const { tripId, full, discount } = await ride("cash");
    expect([await shown(tripId), await shown(tripId, driver), await shown(tripId, owner)]).toEqual([hold(full - discount), undefined, undefined]);
    expect((await move(tripId, hold(full - discount))).status).toBe(200);
    expect(F.ops("hold").map((h) => h["amountMinor"])).toEqual([hold(full - discount)]);
    expect(await shown(tripId), "also on a ride already paid by card").toBe(hold(full - discount));
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    expect(await shown(tripId)).toBeUndefined();
  });

  it("the hold is higher than she saw: 409 before the bank is asked, the ride keeps its method; shown higher: accepted", async () => {
    const { tripId, full, discount } = await ride("cash");
    const real = hold(full - discount);
    const no = await move(tripId, real - 1);
    expect([no.status, no.body["reason"], no.body["details"]]).toEqual([409, "card_hold_changed", [`cardHold:${real}`]]);
    expect((await move(tripId, real, "EUR")).status).toBe(409);
    expect(F.ops("hold")).toEqual([]);
    expect((await row(tripId)).payment_method).toBe("cash");
    expect((await move(tripId, real + 1)).status).toBe(200);
  });

  it("absent: card is off in the zone, or her credit pays it all", async () => {
    const { tripId, full } = await ride("cash");
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardPayments: { on: false, holdPercent: 20 } }));
    try {
      expect(await shown(tripId)).toBeUndefined();
    } finally {
      await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardPayments: { on: true, holdPercent: 20 } }));
    }
    expect(await shown(tripId)).toBeGreaterThan(0);
    await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: full, currency: "SEK" }, null, sim.clock.now, "adjustment"));
    await drive(driver, tripId, "in_trip");
    expect(await shown(tripId)).toBeUndefined();
    await finish(tripId);
    await sql`UPDATE rider_wallets SET balance_minor = 0 WHERE rider_id = ${rider.id}`.execute(sim.db);
  });

  it("how many changes a ride may make: the first one from pay in the car is not counted, then three more; after that the number is gone", async () => {
    const { tripId } = await ride("cash");
    const to = async (method: string) => {
      const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], ...pay(method) });
      return res.status === 200 ? 200 : res.body["reason"];
    };
    const answers = [];
    for (const method of ["card", "apple_pay", "card", "apple_pay", "card"]) answers.push([(await shown(tripId)) !== undefined, await to(method)]);
    expect(answers).toEqual([[true, 200], [true, 200], [true, 200], [true, 200], [false, "payment_switch_limit"]]);
    expect(F.ops("hold")).toHaveLength(4);
  });
});

/** Builder 2 (second account): rules R1, R3, R6 and R8 that had no test of their own. Test file only. */
describe("rules without a test before", () => {
  it("R1: Google Pay gets the same discount as pay in the car, and the card pays the lower price", async () => {
    const inCar = await price("cash");
    const quote = await price("google_pay");
    expect(quote["appliedDiscount"]).toEqual(inCar["appliedDiscount"]);
    const { tripId, full, discount } = await ride("google_pay");
    expect(minor((await rider.trip(tripId))["cardPart"])).toBe(full - discount);
    expect(F.ops("hold").map((h) => h["amountMinor"])).toEqual([hold(full - discount)]);
  });

  it("R3: a new app books by card, the promotion was paused after the price: 409 discount_not_available, nothing held", async () => {
    await driver.moveTo(PLACES.nearSergels);
    const quote = await price("card");
    expect(minor(quote["appliedDiscount"]["amount"])).toBeGreaterThan(0);
    await sql`UPDATE promotions SET status = 'paused' WHERE promotion_id = ${promotionId}`.execute(sim.db);
    const no = await book(quote, "card");
    expect([no.status, no.body["reason"]]).toEqual([409, "discount_not_available"]);
    expect(F.ops("hold")).toEqual([]);
  });

  it("R6: credit first, then the discount, then the card pays the rest", async () => {
    const wallet = 3000;
    await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: wallet, currency: "SEK" }, null, sim.clock.now, "adjustment"));
    await sweep(); // earlier tests' rides are settled first, so the fake counts only this ride
    F.reset();
    try {
      const { tripId, full, discount } = await ride("card");
      const part = full - wallet - discount;
      expect(minor((await rider.trip(tripId))["cardPart"])).toBe(part);
      await drive(driver, tripId, "in_trip");
      await finish(tripId);
      await sweep();
      expect(F.totalPaid()).toBe(part);
      const r = await receipt(tripId);
      expect([minor(r["walletPaid"]), lineOf(r["fareLines"]), minor(r["cardPart"])]).toEqual([wallet, discount, part]);
    } finally {
      await sql`UPDATE rider_wallets SET balance_minor = 0 WHERE rider_id = ${rider.id}`.execute(sim.db);
    }
  });

  it("R5 with credit: the hold is (fare less wallet part less discount) + the zone's percent", async () => {
    const wallet = 3000;
    await sim.db.transaction().execute((trx) => creditWallet(trx, rider.id, { amountMinor: wallet, currency: "SEK" }, null, sim.clock.now, "adjustment"));
    try {
      const { full, discount } = await ride("card");
      expect(F.ops("hold").map((h) => h["amountMinor"])).toEqual([hold(full - wallet - discount)]);
    } finally {
      await sql`UPDATE rider_wallets SET balance_minor = 0 WHERE rider_id = ${rider.id}`.execute(sim.db);
    }
  });

  it.each(["cash", "card"])("R8, %s: a ride cancelled before boarding gives the held discount back to the budget", async (method) => {
    const { tripId } = await ride(method);
    expect((await promoHold(tripId)).state).toBe("held");
    const res = await owner.post(`/admin/trips/${tripId}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(tripId))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await promoHold(tripId)).state).toBe("released");
    expect(await credits(tripId)).toEqual([]);
  });

  it("R13: a ride booked with pay in the car and moved to a card keeps its discount; the card pays the lower price, no credit to the driver", async () => {
    const { tripId, full, discount } = await ride("cash");
    const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.trip(tripId))["version"], ...pay("card") });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(minor((await rider.trip(tripId))["cardPart"])).toBe(full - discount);
    await sweep();
    F.reset();
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    await sweep();
    expect(F.totalPaid()).toBe(full - discount);
    expect(lineOf((await receipt(tripId))["fareLines"])).toBe(discount);
    expect(await credits(tripId)).toEqual([]);
  });

  it("R17: promotions and Movera credit are off by default; a country without its own switch has them off", async () => {
    const d = (contract as unknown as { configDefaults: { promotions: { enabled: boolean }; moveraCredit: { enabled: boolean } } }).configDefaults;
    expect([d.promotions.enabled, d.moveraCredit.enabled]).toEqual([false, false]);
    expect(await promotionsEnabled(sim.db, "FR")).toBe(false);
    expect(await promotionsEnabled(sim.db, "SE"), "setup: this test file switched SE on").toBe(true);
  });

  it("R9: card, a dearer route change before boarding: the booked percent and cap on the new ride part; the end charges that", async () => {
    const { tripId, discount } = await ride("card");
    osrm.set({ distance: 16000, duration: 1800 });
    try {
      const v = (await rider.trip(tripId))["version"];
      const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: PLACES.medborgar, stops: [{ address: "Bromma", lat: 59.3544, lng: 17.9415 }] });
      expect(quote.status, JSON.stringify(quote.body)).toBeLessThan(300);
      const dearer = minor(quote.body["total"])!;
      const changed = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      const asked = await driver.trip(tripId);
      if (asked["routeChange"]?.["status"] === "pending") expect((await driver.command(tripId, "route-change/accept", { changeId: asked["routeChange"]["changeId"] })).status).toBe(200);
      await sweep();
      F.reset();
      await drive(driver, tripId, "in_trip");
      await finish(tripId);
      await sweep();
      const r = await receipt(tripId);
      expect(minor(r["total"]), "the end is priced on the new route").toBe(dearer);
      const end = lineOf(r["fareLines"]);
      expect(end, "a longer ride part gives a larger discount").toBeGreaterThan(discount);
      const ridePart = (r["fareLines"] as Json[]).filter((l) => ["base", "distance", "time", "stops", "waiting", "surge", "minimum_adjust"].includes(l["code"])).reduce((sum, l) => sum + Number(l["amount"]["amountMinor"]), 0);
      expect(end).toBe(Math.min(Math.floor((ridePart * 10 + 50) / 100), 5000, Number((await row(tripId)).commission_minor)));
      expect(F.totalPaid()).toBe(minor(r["total"])! - end);
      expect(minor(r["cardPart"])).toBe(minor(r["total"])! - end);
    } finally {
      osrm.set({ distance: 8000, duration: 1080 });
    }
  });

  it("R11: a ride booked by card: the refund room is what she paid; the discount is never refunded; the promotion's paid stays", async () => {
    const { tripId, full, discount } = await ride("card");
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    await sweep();
    const paid = full - discount;
    const back = async (amountMinor: number) => owner.post(`/admin/trips/${tripId}/refund`, { amount: { amountMinor, currency: "SEK" }, reason: "test refund", reasonCode: "movera_fault", expectedVersion: (await owner.trip(tripId))["version"] });
    const tooMuch = await back(paid + 1);
    expect([tooMuch.status, tooMuch.body["reason"]], "the discount is not refund room").toEqual([400, "refund_too_large"]);
    const all = await back(paid);
    expect(all.status, JSON.stringify(all.body)).toBe(201);
    expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: String(discount) });
    expect(await credits(tripId)).toEqual([]);
  });

  it("R15: a card ride whose rider and driver share a device: no discount at boarding, the card pays the full price", async () => {
    const { tripId, full } = await ride("card");
    const bio = (actor: string, subject: string) => sql`INSERT INTO biometric_devices (id, actor, subject_id, device_id, platform, kind, token_sha256, last_sms_at) VALUES (${`bio_r15_${actor}`}, ${actor}, ${subject}, 'dev-r15', 'ios', 'face', ${`h_r15_${actor}`}, now())`.execute(sim.db);
    await bio("rider", rider.id);
    await bio("driver", driver.id);
    try {
      await sweep();
      F.reset();
      await drive(driver, tripId, "in_trip");
      await finish(tripId);
      await sweep();
      const r = await receipt(tripId);
      expect([minor(r["total"]), lineOf(r["fareLines"]) + 0, minor(r["cardPart"])]).toEqual([full, 0, full]);
      expect(F.totalPaid()).toBe(full);
      expect((await promoHold(tripId)).state).toBe("released");
      expect(await credits(tripId)).toEqual([]);
    } finally {
      await sql`DELETE FROM biometric_devices WHERE device_id = 'dev-r15'`.execute(sim.db);
    }
  });

  it("R16 f: the driver's weekly credit cap cuts the discount of a cash ride, she pays the difference; a card ride is not touched", async () => {
    const cap = async (amountMinor: number) => {
      const doc = JSON.stringify({ moveraCredit: { enabled: true, weeklyCapPerDriver: { amountMinor, currency: "SEK" } } });
      await sql`UPDATE config_live SET document = document || ${doc}::jsonb WHERE doc = 'country_rules' AND zone_id = 'standard-SE'`.execute(sim.db);
      forgetLiveDocuments();
    };
    const left = 1000;
    await cap((await weekCreditUsed(sim.db, driver.id, null, sim.clock.now)) + left);
    try {
      const cash = await ride("cash");
      expect(cash.discount, "setup: the discount is above what is left of the cap").toBeGreaterThan(left);
      await drive(driver, cash.tripId, "in_trip");
      await finish(cash.tripId);
      const r = await receipt(cash.tripId);
      expect([lineOf(r["fareLines"]), minor(r["cashPaid"])]).toEqual([left, cash.full - left]);
      expect(await credits(cash.tripId)).toEqual([left]);
      const card = await ride("card");
      await drive(driver, card.tripId, "in_trip");
      await finish(card.tripId);
      expect(lineOf((await receipt(card.tripId))["fareLines"]), "no credit entry on a card ride, so the cap never touches it").toBe(card.discount);
    } finally {
      await sql`UPDATE config_live SET document = document #- '{moveraCredit,weeklyCapPerDriver}' WHERE doc = 'country_rules' AND zone_id = 'standard-SE'`.execute(sim.db);
      forgetLiveDocuments();
    }
  });

  it("R16 e: the discount is cut at the end and the holds do not cover the rest: it is charged on the same card at once, no new hold", async () => {
    await sweep(); // earlier tests' rides are settled first, so the fake counts only this ride
    F.reset();
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardPayments: { on: true, holdPercent: 0 } }));
    try {
      const { tripId, full, discount } = await ride("card");
      expect(F.ops("hold").map((h) => h["amountMinor"])).toEqual([full - discount]);
      await drive(driver, tripId, "in_trip");
      await sim.db.updateTable("trips").set({ commission_minor: 500 }).where("trip_id", "=", tripId).execute();
      await finish(tripId);
      await sweep();
      expect(F.ops("hold"), "no new hold for the difference").toHaveLength(1);
      expect(F.totalPaid()).toBe(full - 500);
      expect(lineOf((await receipt(tripId))["fareLines"])).toBe(500);
    } finally {
      await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardPayments: { on: true, holdPercent: 20 } }));
    }
  });

  it("R10: a ride booked by card: the receipt line, the invoice's paid by promotion and the promotion's paid are one number", async () => {
    const { tripId, full, discount } = await ride("card");
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    await sweep();
    const snap = await sim.db.selectFrom("trip_seller_snapshots").select("payment").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const payment = snap.payment as { paidByPromotionMinor: number; method: string };
    expect([payment.paidByPromotionMinor, payment.method]).toEqual([discount, "card"]);
    const r = await receipt(tripId);
    expect([lineOf(r["fareLines"]), minor(r["cardPaid"])]).toEqual([discount, full - discount]);
    expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: String(discount) });
  });

  it("R12: a ride booked by card, a lost dispute of half what the card paid: the driver loses his share of that half once; the discount is not part of it", async () => {
    const { tripId, full, discount } = await ride("card");
    await drive(driver, tripId, "in_trip");
    await finish(tripId);
    await sweep();
    const t = await row(tripId);
    const paid = full - discount;
    expect(Number(t.card_captured_minor ?? paid)).toBe(paid);
    const earned = Number(t.driver_earnings_minor);
    const half = Math.floor(paid / 2);
    const dispute = { id: `dp_r12_${tripId}`, amount: half, currency: "sek", payment_intent: t.payment_intent_id };
    await sim.db.transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.created", data: { object: { ...dispute, status: "needs_response" } } }, sim.clock.now));
    await sim.db.transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.closed", data: { object: { ...dispute, status: "lost" } } }, sim.clock.now));
    const taken = -(await sim.db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "adjustment").execute()).reduce((sum, e) => sum + Number(e.amount_minor), 0);
    expect(Math.abs(taken - (earned * half) / paid), "his share × what went back ÷ what she paid").toBeLessThanOrEqual(1);
    expect(await promoHold(tripId)).toMatchObject({ state: "counted", amount_minor: String(discount) });
  });
});

