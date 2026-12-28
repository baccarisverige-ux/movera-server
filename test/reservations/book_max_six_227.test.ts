import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { RESERVATION_DEFAULTS } from "../../src/reservations/plan.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * v0.18.227 step B BOOK-MAX-6-DAYS (owner 2026-12-15 "max 6 days ahead"; 2026-12-16 answers: no database step, live zones
 * keep their stored value until the owner changes it in admin, range 1-365 kept; contract.json#bookLater.maxAheadSix):
 * a zone with no stored maxAheadDays books at most 6 days ahead (quote, booking and reschedule), and a ride already
 * booked further ahead is untouched: readable, not cancelled, and the card hold renewal still runs for it.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const DAY = 1440;

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api, now: new Date("2026-12-16T08:00:00Z") });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: "released" }).where("ended_at", "is", null).execute();
  owner = await sim.admin("super");
});

const at = (minutes: number) => new Date(sim.clock.now.getTime() + minutes * 60_000).toISOString();
/** The zone's stored maxAheadDays: a number, or none at all (the contract default applies). */
async function storedMaxAhead(value: number | null) {
  const row = await sim.db.selectFrom("config_live").select("document").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").executeTakeFirst();
  if (!row) {
    if (value === null) return;
    await sim.publish(owner, "driver_app_config", "Z001", (doc) => ({ ...doc, reservations: { ...((doc.reservations as Json | undefined) ?? {}), maxAheadDays: value } }));
    return;
  }
  const change = value === null ? sql`document #- '{reservations,maxAheadDays}'` : sql`jsonb_set(document, '{reservations,maxAheadDays}', ${JSON.stringify(value)}::jsonb, true)`;
  await sim.db.updateTable("config_live").set({ document: change }).where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
}
async function quoteAt(minutes: number) {
  return rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at(minutes) });
}
async function bookAt(minutes: number, extra: Json = {}) {
  const quotes = await quoteAt(minutes);
  expect(quotes.status, JSON.stringify(quotes.body)).toBe(201);
  const quote = quotes.body["quotes"][0];
  return rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: quote.scheduledAt ?? at(minutes), paymentMethod: "cash", ...extra });
}

describe("v0.18.227 book at most 6 days ahead (a zone with no stored value)", () => {
  it("the contract default the server reads is 6", () => {
    expect(RESERVATION_DEFAULTS.maxAheadDays).toBe(6);
  });

  it("quote: 6 days minus 1 minute is priced; 6 days plus 1 minute is 400 booking_too_far 'Book at most 6 days ahead.'", async () => {
    await storedMaxAhead(null);
    expect((await quoteAt(6 * DAY - 1)).status).toBe(201);
    const far = await quoteAt(6 * DAY + 1);
    expect([far.status, far.body["reason"], far.body["message"]]).toEqual([400, "booking_too_far", "Book at most 6 days ahead."]);
  });

  it("POST /trips at 6 days minus 1 minute books; the rider config serves 6", async () => {
    await storedMaxAhead(null);
    const booked = await bookAt(6 * DAY - 1);
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const config = (await rider.get("/rider/config?zoneId=Z001")).body;
    expect(config["booking"]).toMatchObject({ maxAheadDays: 6, bookingHorizonDays: 6 });
  });

  it("POST /trips re-checks the window: a quote made under a longer window is refused once the zone is at 6", async () => {
    await storedMaxAhead(10);
    const quotes = await quoteAt(8 * DAY);
    expect(quotes.status).toBe(201);
    await storedMaxAhead(null);
    const quote = quotes.body["quotes"][0];
    const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: quote.scheduledAt, paymentMethod: "cash" });
    expect([res.status, res.body["reason"]]).toEqual([400, "booking_too_far"]);
  });

  it("reschedule obeys the same window", async () => {
    await storedMaxAhead(null);
    const booked = await bookAt(2 * DAY);
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    await storedMaxAhead(10);
    const later = (await quoteAt(8 * DAY)).body["quotes"][0];
    await storedMaxAhead(null);
    const tripId = booked.body["tripId"] as string;
    const res = await rider.post(`/trips/${tripId}/reschedule`, { quoteId: later.quoteId, expectedVersion: (await rider.trip(tripId))["version"] });
    expect([res.status, res.body["reason"]]).toEqual([400, "booking_too_far"]);
  });

  it("a zone that stores 90 (every zone the admin published) still books 30 days ahead", async () => {
    await storedMaxAhead(90);
    expect((await bookAt(30 * DAY)).status).toBe(201);
    await storedMaxAhead(null);
  });
});

describe("v0.18.227 a ride booked further ahead before the change is untouched", () => {
  // Cards are closed for later rides (cardZone.ts laterRideRefuses); the rules of one booked before stay tested.
  beforeAll(() => setLaterRideCards(true));
  afterAll(() => setLaterRideCards(false));
  it("readable, not cancelled, and its card hold is renewed about 1 day before pickup", async () => {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
    const pm = `pm_card__${rider.id}`;
    if (!(await sim.db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst())) {
      expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    }
    await storedMaxAhead(90);
    const booked = await bookAt(30 * DAY, { paymentMethod: "card", paymentMethodId: pm });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const tripId = booked.body["tripId"] as string;
    await storedMaxAhead(null);
    // 29 days later, about 20 h before pickup: still there and the renewal runs.
    sim.clock.now = new Date(Date.parse(booked.body["scheduledAt"] as string) - 20 * 3600_000);
    const read = await rider.get(`/trips/${tripId}`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body["status"]).not.toMatch(/^cancelled/);
    fake.reset();
    const out = await cardSweep(sim.db, sim.clock.now);
    expect(out.renewed).toBe(1);
    const row = await sim.db.selectFrom("trips").select(["card_state", "status", "hold_expires_at", "scheduled_at"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(row.card_state).toBe("held");
    expect(row.hold_expires_at!.getTime()).toBeGreaterThanOrEqual(row.scheduled_at!.getTime());
  });
});

describe("v0.18.227 what 6 days means for the card hold (Fable B review; rideCard.ts holdEndOf / REHOLD_BEFORE_PICKUP_MS, unchanged)", () => {
  // Cards are closed for later rides (cardZone.ts laterRideRefuses); the rules of one booked before stay tested.
  beforeAll(() => setLaterRideCards(true));
  afterAll(() => setLaterRideCards(false));
  /** A card ride booked 6 days − 1 min ahead; the hold's end is the network's capture_before when Stripe says it. */
  async function bookedSixDays(captureBeforeDays: number | null) {
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
    const pm = `pm_card__${rider.id}`;
    if (!(await sim.db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst())) {
      expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    }
    await storedMaxAhead(null);
    const bookedAt = sim.clock.now;
    const original = fake.card.hold;
    if (captureBeforeDays !== null) {
      fake.card.hold = async (i) => ({ ...(await original(i)), captureBefore: new Date(bookedAt.getTime() + captureBeforeDays * DAY * 60_000) });
    }
    try {
      const booked = await bookAt(6 * DAY - 1, { paymentMethod: "card", paymentMethodId: pm });
      expect(booked.status, JSON.stringify(booked.body)).toBe(201);
      return booked.body["tripId"] as string;
    } finally {
      fake.card.hold = original;
    }
  }
  const row = (tripId: string) => sim.db.selectFrom("trips").select(["card_state", "hold_expires_at", "scheduled_at", "payment_intent_id"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();

  it("(a) the card network gives 7 days (capture_before = booking + 7 d): no new hold, the booking hold covers pickup", async () => {
    const tripId = await bookedSixDays(7);
    const before = await row(tripId);
    expect(before.hold_expires_at!.getTime()).toBeGreaterThan(before.scheduled_at!.getTime());
    const saved = sim.clock.now;
    sim.clock.now = new Date(before.scheduled_at!.getTime() - 20 * 3600_000);
    try {
      fake.reset();
      const out = await cardSweep(sim.db, sim.clock.now);
      expect(out.renewed).toBe(0);
      const after = await row(tripId);
      expect([after.card_state, after.payment_intent_id]).toEqual(["held", before.payment_intent_id]);
      expect(after.hold_expires_at!.getTime()).toBeGreaterThanOrEqual(after.scheduled_at!.getTime());
    } finally {
      sim.clock.now = saved;
    }
  });

  it("(b) Stripe does not say (the server assumes 5 days): ONE new hold about a day before pickup, and it covers pickup", async () => {
    const tripId = await bookedSixDays(null);
    const before = await row(tripId);
    expect(before.hold_expires_at!.getTime()).toBeLessThan(before.scheduled_at!.getTime());
    const saved = sim.clock.now;
    sim.clock.now = new Date(before.scheduled_at!.getTime() - 20 * 3600_000);
    try {
      fake.reset();
      const out = await cardSweep(sim.db, sim.clock.now);
      expect(out.renewed).toBe(1);
      const after = await row(tripId);
      expect(after.card_state).toBe("held");
      expect(after.payment_intent_id).not.toBe(before.payment_intent_id);
      expect(after.hold_expires_at!.getTime()).toBeGreaterThanOrEqual(after.scheduled_at!.getTime());
    } finally {
      sim.clock.now = saved;
    }
  });
});
