import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { holdAmountOf } from "../../src/payments/cardZone.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable research M1 (2026-12-15, plan step 5; PSD2 art. 75): the rider sees the amount held on her card BEFORE she
 * confirms. A quote in a zone with card payments on carries cardHold { amount } = price + the zone's hold % (rounded
 * up); a zone with card off has none. POST /trips may send back cardHoldShown (the amount she saw): a real hold higher
 * than that is refused (409 card_hold_changed, nothing held, nothing booked). A route-change quote on a card ride
 * names the extra amount it would hold; the rider's trip names what is held.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
const db = () => sim.database.db;
const cardOn = (on: boolean) => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on, holdPercent: 20 } }));
async function savedCard(): Promise<string> {
  const pm = `pm_card__${rider.id}`;
  const there = await db().selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
  if (!there) expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
  return pm;
}
const endAll = () => db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await endAll();
});

describe("M1: the hold amount is shown before the rider confirms", () => {
  it("a quote in a card zone carries cardHold = price + 20 % rounded up; card off: none", async () => {
    await cardOn(true);
    const q = await rider.quote({ categoryIds: ["economy"] });
    expect(q.status).toBe(201);
    for (const quote of q.body["quotes"] as Array<{ total: { amountMinor: number; currency: string }; cardHold?: { amount: { amountMinor: number; currency: string } } }>) {
      expect(quote.cardHold).toEqual({ amount: { amountMinor: holdAmountOf(quote.total.amountMinor, 20), currency: quote.total.currency } });
    }
    await cardOn(false);
    const off = await rider.quote({ categoryIds: ["economy"] });
    for (const quote of off.body["quotes"] as Array<Record<string, unknown>>) expect(quote).not.toHaveProperty("cardHold");
  });

  it("a booking that saw a LOWER hold than the real one is refused (409 card_hold_changed), nothing held; the shown amount books", async () => {
    await cardOn(true);
    const pm = await savedCard();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const quote = quotes.body["quotes"][0] as { quoteId: string; cardHold: { amount: { amountMinor: number; currency: string } } };
    const book = (shown: number) => rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm, cardHoldShown: { amountMinor: shown, currency: quote.cardHold.amount.currency } });
    const stale = await book(quote.cardHold.amount.amountMinor - 1);
    expect([stale.status, stale.body["reason"]]).toEqual([409, "card_hold_changed"]);
    // contract.json#cardPayments.holdShown: details is exactly cardHold:<amountMinor> (the real hold, no currency).
    expect(stale.body["details"]).toEqual([`cardHold:${quote.cardHold.amount.amountMinor}`]);
    expect(fake.ops("hold")).toEqual([]);
    const ok = await book(quote.cardHold.amount.amountMinor);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(fake.ops("hold")).toEqual([expect.objectContaining({ amountMinor: quote.cardHold.amount.amountMinor })]);
    // The rider's trip names what is held.
    expect((await rider.get(`/trips/${ok.body["tripId"]}`)).body["cardHold"]).toEqual({ amount: quote.cardHold.amount });
  });

  it("L-HOLD-SUM (v0.18.252): after a dearer route, every rider answer with a cardHold carries the SUM of the holds", async () => {
    await cardOn(true);
    const pm = await savedCard();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const tripId = booked.body["tripId"] as string;
    const held = Number((await db().selectFrom("trips").select("hold_amount_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).hold_amount_minor);
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const rq = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: FAR, stops: [] });
    expect(rq.status, JSON.stringify(rq.body)).toBe(201);
    const extra = (rq.body["cardHold"] as { amount: { amountMinor: number } }).amount.amountMinor;
    const changed = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: rq.body["routeQuoteId"] });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const extras = await db().selectFrom("trip_card_holds").select("amount_minor").where("trip_id", "=", tripId).where("status", "=", "held").execute();
    expect(extras.map((x) => Number(x.amount_minor)), "setup: one extra hold").toEqual([extra]);
    const sum = { amount: { amountMinor: held + extra, currency: "SEK" } };
    expect(changed.body["cardHold"], "PATCH /trips/{id}").toEqual(sum);
    expect((await rider.get(`/trips/${tripId}`)).body["cardHold"], "GET /trips/{id}").toEqual(sum);
    expect((await rider.get("/rider/trips/active")).body["cardHold"], "GET /rider/trips/active").toEqual(sum);
    const listed = ((await rider.get("/rider/trips")).body["items"] as Array<Record<string, unknown>>).find((t) => t["tripId"] === tripId);
    expect(listed?.["cardHold"], "GET /rider/trips").toEqual(sum);
    const last = await db().selectFrom("trip_events").select("projection").where("trip_id", "=", tripId).orderBy("sequence", "desc").executeTakeFirstOrThrow();
    expect((last.projection as Record<string, unknown>)["cardHold"], "the stream event").toEqual(sum);
    expect(Number((await db().selectFrom("trips").select("hold_amount_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).hold_amount_minor), "no money read changes").toBe(held);
    // Small find 21:55 (L on 3257478f): also a refusal that carries the trip, and the admin's own trip answers.
    const stale = await rider.post(`/trips/${tripId}/cancel`, { expectedVersion: 1, reasonCode: "plans_changed" });
    expect([stale.status, (stale.body["projection"] as Record<string, unknown> | undefined)?.["cardHold"]], "a refusal with the trip").toEqual([409, sum]);
    const adminView = await owner.get(`/admin/trips/${tripId}`);
    expect(adminView.body["cardHold"], "GET /admin/trips/{id}").toEqual(sum);
    // Never counted twice: a stored answer replayed, or the same projection summed again, keeps the same sum.
    const { withHoldSum } = await import("../../src/payments/holdSum.js");
    const again = await withHoldSum(db(), await withHoldSum(db(), { tripId, cardHold: { amount: { amountMinor: held + extra, currency: "SEK" } } }));
    expect(again.cardHold, "summed twice: the same").toEqual(sum);
    expect(Number((await db().selectFrom("trips").select("hold_amount_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).hold_amount_minor), "still no money read changes").toBe(held);
  });

  it("a dearer route change on a card ride names the extra amount it would hold", async () => {
    await cardOn(true);
    const pm = await savedCard();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const tripId = booked.body["tripId"] as string;
    const held = Number((await db().selectFrom("trips").select("hold_amount_minor").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).hold_amount_minor);
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const rq = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: FAR, stops: [] });
    expect(rq.status, JSON.stringify(rq.body)).toBe(201);
    const total = rq.body["total"] as { amountMinor: number; currency: string };
    expect(total.amountMinor).toBeGreaterThan(held);
    expect(rq.body["cardHold"]).toEqual({ amount: { amountMinor: holdAmountOf(total.amountMinor, 20) - held, currency: total.currency } });
  });
});
