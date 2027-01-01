import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Owner decision 122 (row L-REHOLD-SILENT, money): a booked card ride gets ONE new hold about a day before pickup. When the
 * bank refuses it, the rider is told at once (one notice, card_renewal_refused) and may choose another card. If she has not
 * by 2 h before pickup, the ride is paid in the car at the same price (card_renewal_pay_in_car); the ride is never cancelled.
 * A zone with no in-car method keeps the card and says so (card_renewal_refused_no_car + an alert). The bank that wants a
 * check keeps its own notice (card_confirm_needed) and the same 2 h rule. A hold that answers after the move is given back.
 * Names: contract v0.18.252 cardPayments.renewalRefused (D, aed9f430): notices card_renewal_refused { tripId, payInCarAt }
 * and card_renewal_pay_in_car { tripId }; TripProjection.cardRenewal { state, payInCarAt } on the rider and admin reads.
 * A zone with no pay in the car is not decided (noPayInCar): nothing changes, no rider notice, one staff alert.
 */
const HOUR = 3_600_000;
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let driver: Driver;
const words = (c: string) => JSON.parse(readFileSync(new URL("../../contracts/contract.json", import.meta.url), "utf8")).cardPayments.renewalRefused.texts[c];
const driverNotices = async (id: string) => db().selectFrom("notifications").select(["kind", "title", "body", "deep_link", "data"]).where("subject_id", "=", driver.id).where("trip_id", "=", id).where("kind", "=", "driver_trip_update").execute();
const db = () => sim.database.db;
const row = (id: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const notices = async (id: string) => (await db().selectFrom("notifications").select(["kind", "deep_link"]).where("subject_id", "=", rider.id).where("trip_id", "=", id).where("kind", "like", "card_%").orderBy("created_at").execute()).map((n) => n.kind);
const noticeData = async (id: string, kind: string) => { const d = (await db().selectFrom("notifications").select("data").where("trip_id", "=", id).where("kind", "=", kind).executeTakeFirstOrThrow()).data as Json; const { texts: _t, ...rest } = d ?? {}; return rest; };
const adminTrip = async (id: string) => (await sim.request("GET", `/admin/trips/${id}`, owner.token)).body as Json;
const at = (pickup: Date, hoursBefore: number) => new Date(pickup.getTime() - hoursBefore * HOUR);
const sweep = (when: Date) => cardSweep(db(), when);
const methods = (list: string[]) => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: list, cardPayments: { on: true, holdPercent: 20 } }));

/** A ride booked by card `hoursAhead` before pickup; `covers` = false: its booking hold ends before the ride (booked days ago). */
async function booked(hoursAhead: number, covers = false): Promise<{ id: string; pickup: Date; pi: string; fare: number }> {
  const pickup = new Date(sim.clock.now.getTime() + hoursAhead * HOUR);
  const when = { kind: "scheduled", scheduledAt: pickup.toISOString() };
  const quote = (await rider.quote({ categoryIds: ["economy"], ...when })).body["quotes"][0] as Json;
  const res = await rider.post("/trips", { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], ...when, paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body["tripId"] as string;
  if (!covers) await db().updateTable("trips").set({ hold_expires_at: at(pickup, 1) }).where("trip_id", "=", id).execute();
  const r = await row(id);
  expect(r.card_state, "setup: held").toBe("held");
  return { id, pickup, pi: r.payment_intent_id!, fare: Number(r.fare_minor) };
}
function refuse(code = "insufficient_funds") {
  fake.state.declineHold = true;
  fake.state.holdDeclineCode = code;
}
async function expectInCar(id: string, fare: number) {
  const r = await row(id);
  expect({ method: r.payment_method, card: r.payment_method_id, state: r.card_state, pi: r.payment_intent_id, fare: Number(r.fare_minor), ended: r.ended_at, status: r.status }).toEqual({ method: "cash", card: null, state: null, pi: null, fare, ended: null, status: r.status });
  expect(r.status).not.toMatch(/^cancelled|expired/);
}
const choose = async (id: string, pm: string) => rider.send("PATCH", `/trips/${id}`, { expectedVersion: (await rider.trip(id))["version"], paymentMethod: "card", paymentMethodId: pm });

beforeAll(async () => {
  setLaterRideCards(true);
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
  driver = await sim.driver(0, PLACES.nearSergels);
  await methods(["cash", "card"]);
  for (const pm of [`pm_card__${rider.id}`, `pm_card2__${rider.id}`]) expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
  await db().deleteFrom("card_job_failures").execute();
  await db().deleteFrom("card_attempt_failures").execute();
  await db().deleteFrom("card_attempt_blocks").execute();
});
afterAll(async () => {
  setLaterRideCards(false);
  setCardStripe(null);
  await sim.stop();
});

describe("decision 122: a refused new hold before pickup", () => {
  it("the rider is told at once, once; the ride is not cancelled", async () => {
    const { id } = await booked(72);
    const pickup = (await row(id)).scheduled_at!;
    refuse();
    for (const h of [23, 20, 14, 8]) await sweep(at(pickup, h));
    expect(await notices(id)).toEqual(["card_renewal_refused"]);
    const n = await db().selectFrom("notifications").select("deep_link").where("trip_id", "=", id).where("kind", "=", "card_renewal_refused").executeTakeFirstOrThrow();
    expect(n.deep_link).toBe(`movera-rider://trips/${id}`);
    const payInCarAt = new Date(pickup.getTime() - 2 * HOUR).toISOString();
    expect(await noticeData(id, "card_renewal_refused")).toEqual({ tripId: id, payInCarAt });
    expect((await rider.trip(id))["cardRenewal"]).toEqual({ state: "refused", payInCarAt });
    expect((await adminTrip(id))["cardRenewal"]).toEqual({ state: "refused", payInCarAt });
    expect((await row(id)).payment_method).toBe("card");
    expect((await row(id)).ended_at).toBeNull();
  });

  it("no other card by 2 h before pickup: paid in the car at the same price, told once, the old hold given back", async () => {
    const { id, pickup, pi, fare } = await booked(72);
    refuse();
    await sweep(at(pickup, 23));
    await sweep(at(pickup, 3));
    expect((await row(id)).payment_method, "not before 2 h").toBe("card");
    await sweep(at(pickup, 1.9));
    await expectInCar(id, fare);
    await sweep(at(pickup, 1.5));
    expect(await notices(id)).toEqual(["card_renewal_refused", "card_renewal_pay_in_car"]);
    expect(fake.ops("cancel").map((c) => c["id"])).toContain(pi);
    // The rider's own view says pay in the car, and why.
    const mine = await rider.trip(id);
    expect([mine["paymentMethod"], mine["cardRenewal"]]).toEqual(["cash", { state: "moved_to_pay_in_car", payInCarAt: at(pickup, 2).toISOString() }]);
    expect(await noticeData(id, "card_renewal_pay_in_car")).toEqual({ tripId: id });
  });

  it("she chooses another card that is held: the ride stays on card, nothing moves at 2 h", async () => {
    const { id, pickup } = await booked(72);
    refuse();
    await sweep(at(pickup, 23));
    fake.state.declineHold = false;
    const res = await choose(id, `pm_card2__${rider.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await sweep(at(pickup, 1.9));
    const r = await row(id);
    expect([r.payment_method, r.payment_method_id, r.card_state]).toEqual(["card", `pm_card2__${rider.id}`, "held"]);
    expect((await rider.trip(id))["cardRenewal"], "gone once a new hold covers the ride").toBeUndefined();
    expect(await notices(id)).toEqual(["card_renewal_refused"]);
  });

  it("her second card is refused too: 402, no second notice, paid in the car at 2 h", async () => {
    const { id, pickup, fare } = await booked(72);
    refuse();
    await sweep(at(pickup, 23));
    const res = await choose(id, `pm_card2__${rider.id}`);
    expect([res.status, res.body["reason"]]).toEqual([402, "payment_declined"]);
    expect(((await rider.trip(id))["cardRenewal"] as Json)["state"]).toBe("refused");
    await sweep(at(pickup, 10));
    expect(await notices(id)).toEqual(["card_renewal_refused"]);
    await sweep(at(pickup, 1.9));
    await expectInCar(id, fare);
    expect(await notices(id)).toEqual(["card_renewal_refused", "card_renewal_pay_in_car"]);
  });

  it("the bank wants a check: its own notice only (no second one), and paid in the car at 2 h if she does not confirm", async () => {
    const { id, pickup, fare } = await booked(72);
    refuse("authentication_required");
    await sweep(at(pickup, 23));
    await sweep(at(pickup, 12));
    expect(await notices(id)).toEqual(["card_confirm_needed"]);
    expect(((await rider.trip(id))["cardRenewal"] as Json)["state"]).toBe("confirm_needed");
    await sweep(at(pickup, 1.9));
    await expectInCar(id, fare);
    expect(await notices(id)).toEqual(["card_confirm_needed", "card_renewal_pay_in_car"]);
  });

  it("a zone with no pay in the car (not decided): the card stays, no new rider notice, one staff alert; never cancelled", async () => {
    await methods(["card"]);
    try {
      const { id, pickup } = await booked(72);
      refuse();
      await sweep(at(pickup, 23));
      await sweep(at(pickup, 1.9));
      await sweep(at(pickup, 1.5));
      const r = await row(id);
      expect([r.payment_method, r.ended_at]).toEqual(["card", null]);
      expect(await notices(id)).toEqual(["card_renewal_refused"]);
      // The existing payment_failed alert renewal_refused, once (contract noPayInCar); no new alert kind.
      const keys = (await db().selectFrom("card_alerts").select("alert_key").where("trip_id", "=", id).execute()).map((a) => a.alert_key);
      expect(keys.filter((k) => k.startsWith("renewal_refused:"))).toHaveLength(1);
      expect(keys.filter((k) => k.startsWith("rehold_no_car:"))).toEqual([]);
    } finally {
      await methods(["cash", "card"]);
    }
  });

  it("booked under 24 h before with a hold that covers the ride: no new hold, no notice, nothing moves", async () => {
    const { id, pickup } = await booked(5, true);
    fake.calls.length = 0; // the booking hold is not counted
    refuse();
    for (const h of [4, 1.9, 1]) await sweep(at(pickup, h));
    expect(fake.ops("hold")).toHaveLength(0);
    expect(await notices(id)).toEqual([]);
    expect((await row(id)).payment_method).toBe("card");
    expect((await rider.trip(id))["cardRenewal"]).toBeUndefined();
  });

  it("booked under 2 h before, its new hold refused: paid in the car at once, ONE notice (the move)", async () => {
    const { id, pickup, fare } = await booked(1.5);
    refuse();
    await sweep(at(pickup, 1.4));
    await expectInCar(id, fare);
    expect(await notices(id)).toEqual(["card_renewal_pay_in_car"]);
  });

  it("a new hold that answers late (after the move to the car) is given back", async () => {
    const { id, pickup } = await booked(72);
    refuse();
    await sweep(at(pickup, 23));
    await sweep(at(pickup, 1.9));
    expect((await row(id)).payment_method).toBe("cash");
    // Stripe made a hold for the ride's last renewal try whose answer was lost: it is found and cancelled.
    fake.state.declineHold = false;
    const made = await fake.api.card!.hold({ amountMinor: 100, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId: id, riderId: rider.id, renewal: "1", op: `ride_hold:${id}:late` }, idempotencyKey: `ride_hold:${id}:late`, offSession: true });
    await db().insertInto("card_ops").values({ op_key: `ride_hold:${id}:late`, kind: "hold", ref_id: id, status: "pending", stripe_id: null, result: null, payload: null, created_at: at(pickup, 2.5), done_at: null }).execute();
    fake.calls.length = 0;
    await sweep(at(pickup, 1.5));
    await sweep(at(pickup, 1));
    expect(fake.ops("cancel").map((c) => c["id"])).toContain(made.id);
    expect((await row(id)).payment_method).toBe("cash");
  });

  it("the words are the contract's (renewalRefused.texts)", async () => {
    const { id, pickup } = await booked(72);
    refuse();
    await sweep(at(pickup, 23));
    await sweep(at(pickup, 1.9));
    const rows = await db().selectFrom("notifications").select(["kind", "title", "body"]).where("trip_id", "=", id).where("subject_id", "=", rider.id).orderBy("created_at").execute();
    const refused = words("card_renewal_refused");
    const moved = words("card_renewal_pay_in_car");
    // A Stockholm rider with no language of her own reads Swedish (noticeLanguage).
    expect(rows[0]!.title).toBe(refused.title.sv);
    expect(rows[0]!.body).toMatch(new RegExp("^" + refused.body.sv.split("{time}")[0]));
    expect(rows[0]!.body).not.toContain("{time}");
    expect([rows[1]!.title, rows[1]!.body]).toEqual([moved.title.sv, moved.body.sv]);
  });

  it("the driver who holds the booked ride is told at the change only, with the price to take", async () => {
    const { id, pickup, fare } = await booked(72);
    await db().updateTable("trips").set({ driver_id: driver.id }).where("trip_id", "=", id).execute();
    refuse();
    await sweep(at(pickup, 23));
    expect(await driverNotices(id), "never at the refusal").toEqual([]);
    await sweep(at(pickup, 1.9));
    await sweep(at(pickup, 1.5));
    const told = await driverNotices(id);
    expect(told).toHaveLength(1);
    const t = words("driver_rider_pays_in_car");
    const amount = { amountMinor: fare, currency: "SEK" };
    expect({ kind: told[0]!.kind, link: told[0]!.deep_link, title: told[0]!.title }).toEqual({ kind: "driver_trip_update", link: `movera-driver://trips/${id}`, title: t.title.sv });
    expect(told[0]!.body).toMatch(new RegExp("^" + t.body.sv.split("{amount}")[0]));
    expect(told[0]!.body).not.toContain("{amount}");
    const { texts: _x, ...data } = told[0]!.data as Json;
    expect(data).toEqual({ tripId: id, moment: "rider_pays_in_car", amount });
  });

  it("the late-hold job never gives back a hold the ride uses (its own recorded hold, op left pending)", async () => {
    const { id } = await booked(72);
    const key = `ride_hold:${id}:used`;
    const made = await fake.api.card!.hold({ amountMinor: 100, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId: id, riderId: rider.id, renewal: "1", op: key }, idempotencyKey: key, offSession: true });
    await db().insertInto("card_ops").values({ op_key: key, kind: "hold", ref_id: id, status: "pending", stripe_id: null, result: null, payload: null, created_at: sim.clock.now, done_at: null }).execute();
    // The ride ended with that hold recorded as its own (the op row was not closed): the end settles it, never the job.
    await db().updateTable("trips").set({ payment_intent_id: made.id, ended_at: sim.clock.now, status: "completed" }).where("trip_id", "=", id).execute();
    fake.calls.length = 0;
    const { giveBackLateHolds } = await import("../../src/payments/reholdRefused.js");
    await giveBackLateHolds(db(), fake.api.card!, sim.clock.now, 10);
    expect(fake.ops("cancel").map((c) => c["id"])).not.toContain(made.id);
  });

  it("Q39: a ride already under way (rider picked up) keeps today's way: not moved to pay in the car, no move notice", async () => {
    for (const status of ["rider_onboard", "in_trip", "approaching_dropoff"] as const) {
      const { id, pickup } = await booked(72);
      refuse();
      await sweep(at(pickup, 23));
      await db().updateTable("trips").set({ status }).where("trip_id", "=", id).execute();
      await sweep(at(pickup, 1.9));
      const r = await row(id);
      expect([status, r.payment_method, r.card_state]).toEqual([status, "card", "held"]);
      expect(await notices(id)).not.toContain("card_renewal_pay_in_car");
      await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("trip_id", "=", id).execute();
      fake.state.declineHold = false;
    }
  });

  it("decision 122 repair: the driver is told the ride's own cash to take (fare less her wallet part), not the full fare", async () => {
    await booked(80, true); // her country is known from a ride (the credit needs it)
    const riderVersion = Number((await db().selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version);
    const credit = await owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: riderVersion, amount: { amountMinor: 5000, currency: "SEK" }, reason: "test credit" });
    expect(credit.status, JSON.stringify(credit.body)).toBe(200);
    try {
      const { id, pickup, fare } = await booked(72);
      expect(Number((await row(id)).wallet_applied_minor), "setup: 50 kr from her wallet").toBe(5000);
      await db().updateTable("trips").set({ driver_id: driver.id }).where("trip_id", "=", id).execute();
      refuse();
      await sweep(at(pickup, 23));
      await sweep(at(pickup, 1.9));
      const told = await driverNotices(id);
      expect(told).toHaveLength(1);
      const toTake = (await rider.trip(id))["cashToCollect"] as Json;
      expect(toTake, "the ride's own cash to collect").toEqual({ amountMinor: fare - 5000, currency: "SEK" });
      const { texts: _x, ...data } = told[0]!.data as Json;
      expect(data["amount"]).toEqual(toTake);
      expect(told[0]!.body).toContain(((fare - 5000) / 100).toFixed(2).replace(".", ","));
    } finally {
      await db().updateTable("rider_wallets").set({ balance_minor: "0" }).where("rider_id", "=", rider.id).execute();
    }
  });

  it("decision 122 repair: with her wallet AND a Movera discount, the driver is told fare less both", async () => {
    await booked(80, true); // her country is known from a ride (the credit needs it)
    const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
    await sql`
      INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
      ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(db());
    forgetLiveDocuments();
    expect((await owner.get("/admin/promotions/cards")).status).toBe(200);
    const made = await owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Test", en: "Test", fr: "Test" }, texts: { sv: "10 %", en: "10 %", fr: "10 %" }, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 100, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00", cardId: PLACEHOLDER_CARD_ID });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const promotionId = made.body["promotionId"] as string;
    expect((await owner.post(`/admin/promotions/${promotionId}/start`, { expectedVersion: made.body["version"] })).status).toBe(200);
    const riderVersion = Number((await db().selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version);
    expect((await owner.post(`/admin/riders/${rider.id}/wallet-credit`, { expectedVersion: riderVersion, amount: { amountMinor: 5000, currency: "SEK" }, reason: "test credit" })).status).toBe(200);
    try {
      // Booked as an app that knows discounts on card rides (contract 0.18.247), the quote asked for the card.
      const pickup = new Date(sim.clock.now.getTime() + 72 * HOUR);
      const when = { kind: "scheduled", scheduledAt: pickup.toISOString() };
      const v = { headers: { "x-contract-version": "0.18.247" } };
      const quote = ((await sim.request("POST", "/quotes", rider.token, { pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], categoryIds: ["economy"], paymentMethod: "card", ...when }, v)).body["quotes"] as Json[])[0]!;
      const res = await sim.request("POST", "/trips", rider.token, { quoteId: quote["quoteId"], categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], ...when, paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` }, v);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const id = res.body["tripId"] as string;
      await db().updateTable("trips").set({ hold_expires_at: at(pickup, 1) }).where("trip_id", "=", id).execute();
      const fare = Number((await row(id)).fare_minor);
      const lines = (await rider.trip(id))["fareLines"] as Json[];
      const discount = Math.abs(lines.filter((l) => l["code"] === "discount" && l["paidBy"] === "movera").reduce((n, l) => n + Number((l["amount"] as Json)["amountMinor"]), 0));
      expect(discount, "setup: a Movera discount on the ride").toBeGreaterThan(0);
      expect(Number((await row(id)).wallet_applied_minor), "setup: 50 kr from her wallet").toBe(5000);
      await db().updateTable("trips").set({ driver_id: driver.id }).where("trip_id", "=", id).execute();
      refuse();
      await sweep(at(pickup, 23));
      await sweep(at(pickup, 1.9));
      const told = await driverNotices(id);
      expect(told).toHaveLength(1);
      const toTake = (await rider.trip(id))["cashToCollect"] as Json;
      expect(toTake, "the ride's own cash to collect").toEqual({ amountMinor: fare - 5000 - discount, currency: "SEK" });
      const { texts: _x, ...data } = told[0]!.data as Json;
      expect(data["amount"]).toEqual(toTake);
      expect(told[0]!.body).toContain(((fare - 5000 - discount) / 100).toFixed(2).replace(".", ","));
    } finally {
      await db().updateTable("rider_wallets").set({ balance_minor: "0" }).where("rider_id", "=", rider.id).execute();
      const p = await owner.get(`/admin/promotions/${promotionId}`);
      await owner.post(`/admin/promotions/${promotionId}/end`, { expectedVersion: p.body["version"] });
    }
  });

  it("decision 122 repair: cardRenewal is on the booked-ride lists too (rider and admin, kind=scheduled), refused then moved", async () => {
    const { id, pickup } = await booked(72);
    refuse();
    await sweep(at(pickup, 23));
    const inList = async () => {
      const mine = ((await rider.get("/rider/trips?kind=scheduled&limit=50")).body["items"] as Json[]).find((t) => t["tripId"] === id);
      const admin = ((await sim.request("GET", "/admin/trips?kind=scheduled&limit=50", owner.token)).body["items"] as Json[]).find((t) => t["tripId"] === id);
      return [mine?.["cardRenewal"], admin?.["cardRenewal"]];
    };
    const payInCarAt = at(pickup, 2).toISOString();
    expect(await inList(), "refused").toEqual([{ state: "refused", payInCarAt }, { state: "refused", payInCarAt }]);
    await sweep(at(pickup, 1.9));
    expect(await inList(), "moved").toEqual([{ state: "moved_to_pay_in_car", payInCarAt }, { state: "moved_to_pay_in_car", payInCarAt }]);
  });

  it("decision 122 repair: after the move paymentStatus is empty (not authorized) and the live event carries cardRenewal; the driver's does not", async () => {
    const { id, pickup } = await booked(72);
    await db().updateTable("trips").set({ driver_id: driver.id, driver_summary: JSON.stringify({ driverId: driver.id, firstName: "Driver", vehicle: {} }) }).where("trip_id", "=", id).execute();
    expect((await rider.trip(id))["paymentStatus"], "setup: the card hold").toBe("authorized");
    refuse();
    await sweep(at(pickup, 23));
    await sweep(at(pickup, 1.9));
    expect((await rider.trip(id))["paymentStatus"] ?? null, "after the move").toBeNull();
    const payInCarAt = at(pickup, 2).toISOString();
    const lastOf = async (token: string) => {
      const items = (await sim.request("GET", `/trips/${id}/events?after=0&limit=500`, token)).body["items"] as Json[];
      return items.filter((e) => e["projection"]).at(-1)!["projection"] as Json;
    };
    const mine = await lastOf(rider.token);
    expect([mine["paymentMethod"], mine["cardRenewal"]]).toEqual(["cash", { state: "moved_to_pay_in_car", payInCarAt }]);
    expect(mine["paymentStatus"] ?? null).toBeNull();
    expect((await lastOf(driver.token))["cardRenewal"], "never the driver's").toBeUndefined();
  });

  it("decision 122 repair: in a zone without pay in the car the first notice does not say 'Otherwise you pay in the car'", async () => {
    await methods(["card"]);
    try {
      const { id, pickup } = await booked(72);
      refuse();
      await sweep(at(pickup, 23));
      const n = await db().selectFrom("notifications").select(["body"]).where("trip_id", "=", id).where("kind", "=", "card_renewal_refused").executeTakeFirstOrThrow();
      const t = words("card_renewal_refused");
      // Her notice, in her language (sv): only the contract's first sentence, up to the time.
      const car = t.body.sv.split("{time}")[1]!.replace(/^\.\s*/, "");
      expect(car.length, "setup: the second sentence").toBeGreaterThan(5);
      expect(n.body).not.toContain(car);
      expect(n.body).toMatch(new RegExp("^" + t.body.sv.split("{time}")[0] + ".+\\.$"));
    } finally {
      await methods(["cash", "card"]);
    }
  });

  it("decision 122 repair (L): a bank that wants a check shows confirm_needed on the list rows too (rider and admin)", async () => {
    const { id, pickup } = await booked(72);
    refuse("authentication_required");
    await sweep(at(pickup, 23));
    const mine = ((await rider.get("/rider/trips?kind=scheduled&limit=50")).body["items"] as Json[]).find((t) => t["tripId"] === id);
    const admin = ((await sim.request("GET", "/admin/trips?kind=scheduled&limit=50", owner.token)).body["items"] as Json[]).find((t) => t["tripId"] === id);
    const want = { state: "confirm_needed", payInCarAt: at(pickup, 2).toISOString() };
    expect([mine?.["cardRenewal"], admin?.["cardRenewal"]]).toEqual([want, want]);
    expect((await rider.trip(id))["cardRenewal"], "the same as the trip read").toEqual(want);
  });
});

