import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { refuseLiveKeysOutsideProduction, stripeKeyStatus } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * Fable 2 word-by-word payment review (2026-12-14): one proof per finding. Each test fails on the card branch head
 * 88208546 and passes with the fixes.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const sweep = (at?: Date) => cardSweep(sim.database.db, at ?? sim.clock.now);
const tripRow = (tripId: string) => sim.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();

/** A cash booking turned into an ended card ride whose main hold is `hold` (pi in the fake), fare `fare`. */
async function endedCardTrip(fare: number, hold: number, extra?: number): Promise<{ tripId: string; pi: string; extraPi?: string }> {
  const db = sim.database.db;
  const tripId = (await rider.book()).tripId;
  const pi = (await fake.card.hold({ amountMinor: hold, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `t:${tripId}` })).id;
  await db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, wallet_applied_minor: 0, payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: hold, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), card_state: "held" }).where("trip_id", "=", tripId).execute();
  let extraPi: string | undefined;
  if (extra) {
    extraPi = (await fake.card.hold({ amountMinor: extra, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: `pm_card__${rider.id}`, metadata: { purpose: "ride_fare_extra", tripId }, idempotencyKey: `x:${tripId}` })).id;
    await db.insertInto("trip_card_holds").values({ payment_intent_id: extraPi, trip_id: tripId, change_id: "chg_1", amount_minor: extra, hold_expires_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), status: "held", created_at: sim.clock.now }).execute();
  }
  fake.reset();
  return { tripId, pi, ...(extraPi ? { extraPi } : {}) };
}
async function refund(tripId: string, amountMinor: number) {
  const version = (await owner.trip(tripId))["version"];
  const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: version });
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
}
const hook = (body: object) => {
  const { raw, header } = fake.signed(body, sim.clock.now);
  return sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": header }, payload: raw });
};

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.database.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await sim.database.db.deleteFrom("card_job_failures").execute();
});

describe("B1 an added stop is never charged twice when the settle step runs again", () => {
  it("due 2000 (hold 1000 + extra hold 600 + 400 off-session): the off-session charge fails once, the rerun pays 2000, never 2600", async () => {
    const { tripId } = await endedCardTrip(2000, 1000, 600);
    fake.state.chargeOutages = 1;
    await sweep();
    expect((await tripRow(tripId)).card_state).toBe("held"); // the run failed on the off-session charge
    await sweep(new Date(sim.clock.now.getTime() + 10 * 60_000)); // after the back-off
    expect(fake.totalPaid()).toBe(2000);
    expect(await tripRow(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: "2000" });
    // One key per amount; the planned amount is stored with it.
    const charge = await sim.database.db.selectFrom("card_ops").select(["op_key", "payload", "status"]).where("ref_id", "=", tripId).where("kind", "=", "charge").execute();
    expect(charge).toEqual([{ op_key: `ride_extra:${tripId}:400`, payload: expect.objectContaining({ amountMinor: 400 }), status: "done" }]);
  });
});

describe("M1 refunds", () => {
  it("two refunds never give the card back more than it paid (card 1500 of a 2000 fare, wallet 500)", async () => {
    const { tripId } = await endedCardTrip(2000, 3000);
    await sim.database.db.updateTable("trips").set({ wallet_applied_minor: 500 }).where("trip_id", "=", tripId).execute();
    await sweep();
    expect(fake.totalPaid()).toBe(1500);
    await refund(tripId, 1200);
    await refund(tripId, 800);
    await sweep();
    expect(fake.refunds.reduce((a, r) => a + (r.amountMinor ?? 0), 0)).toBe(1500);
  });
  it("a refund is spread over the main capture, the extra hold and the off-session charge", async () => {
    const { tripId, pi, extraPi } = await endedCardTrip(2000, 1000, 600);
    await sweep();
    const chargePi = (await sim.database.db.selectFrom("card_ops").select("stripe_id").where("op_key", "=", `ride_extra:${tripId}:400`).executeTakeFirstOrThrow()).stripe_id;
    await refund(tripId, 2000);
    await sweep();
    const by = Object.fromEntries(fake.refunds.map((r) => [r.paymentIntentId, r.amountMinor]));
    expect(by).toEqual({ [pi]: 1000, [extraPi!]: 600, [chargePi!]: 400 });
  });
  it("a refund while the card is still held: the end captures less (fare 2000, refund 500 → 1500 captured, no Stripe refund)", async () => {
    const { tripId } = await endedCardTrip(2000, 3000);
    await refund(tripId, 500);
    await sweep();
    expect(fake.totalPaid()).toBe(1500);
    expect(fake.refunds).toEqual([]);
    expect((await tripRow(tripId)).card_state).toBe("captured");
  });
  it("a refund stops the card debt: the debt is waived and never charged again", async () => {
    // The first refund test gave 500 back as Movera credit (its credit part): used up here, or it would pay this debt.
    await sim.database.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("rider_id", "=", rider.id).execute();
    const { tripId } = await endedCardTrip(2000, 1500);
    fake.state.declineCharge = true;
    await sweep();
    const debt = await sim.database.db.selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(debt).toMatchObject({ amount_minor: "500", status: "open" });
    await refund(tripId, 500);
    fake.state.declineCharge = false;
    fake.reset();
    await sweep(new Date(sim.clock.now.getTime() + 2 * 3_600_000));
    expect(fake.ops("charge")).toEqual([]);
    expect(fake.refunds).toEqual([]);
    expect((await sim.database.db.selectFrom("rider_card_debts").select("status").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).status).toBe("waived");
  });
  it("Stripe off: the card refund is queued (never recorded as sent) and sent once Stripe is back", async () => {
    const { tripId } = await endedCardTrip(2000, 3000);
    await sweep();
    setCardStripe(null);
    await refund(tripId, 700);
    expect(await sim.database.db.selectFrom("card_ops").select(["status", "payload"]).where("kind", "=", "refund").where("ref_id", "=", tripId).execute()).toEqual([{ status: "pending", payload: expect.objectContaining({ amountMinor: 700 }) }]);
    setCardStripe(fake.api);
    await sweep();
    expect(fake.refunds).toEqual([expect.objectContaining({ amountMinor: 700 })]);
    expect((await sim.database.db.selectFrom("card_ops").select("status").where("kind", "=", "refund").where("ref_id", "=", tripId).executeTakeFirstOrThrow()).status).toBe("done");
  });
});

describe("N1 N2 M6 disputes", () => {
  async function disputedTrip(): Promise<{ tripId: string; pi: string; payoutId: string }> {
    const db = sim.database.db;
    const { tripId, pi } = await endedCardTrip(30000, 36000);
    await db.updateTable("trips").set({ driver_id: driver.id, driver_earnings_minor: 24000, card_state: "captured", card_captured_minor: 30000 }).where("trip_id", "=", tripId).execute();
    const payoutId = `po_${tripId}`;
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 24000, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "paid", period_start: new Date("2026-10-12T00:00:00Z"), period_end: new Date("2026-10-13T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await db.insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 24000, held: true, hold_reason: "dispute", created_at: sim.clock.now }).execute();
    return { tripId, pi, payoutId };
  }
  const item = (payoutId: string, tripId: string) => sim.database.db.selectFrom("card_transfer_items").select(["forfeited_minor", "outcome"]).where("payout_id", "=", payoutId).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  it("N1: a second charge.dispute.closed of the same dispute changes nothing (the 24 kr kept stays kept)", async () => {
    const { tripId, pi, payoutId } = await disputedTrip();
    const d = { id: `dp_n1_${tripId}`, amount: 3000, currency: "sek", reason: "fraudulent", payment_intent: pi, status: "lost" };
    expect((await hook({ id: `evt_n1a_${tripId}`, type: "charge.dispute.closed", data: { object: d } })).statusCode).toBe(200);
    expect(await item(payoutId, tripId)).toEqual({ forfeited_minor: "2400", outcome: null });
    expect((await hook({ id: `evt_n1b_${tripId}`, type: "charge.dispute.closed", data: { object: d } })).statusCode).toBe(200);
    expect(await item(payoutId, tripId)).toEqual({ forfeited_minor: "2400", outcome: null });
  });
  it("N2: two lost disputes of one trip add up (2400 + 2400), and the kept part can never pass the share (CHECK)", async () => {
    const { tripId, pi, payoutId } = await disputedTrip();
    for (const n of [1, 2]) {
      const d = { id: `dp_n2_${n}_${tripId}`, amount: 3000, currency: "sek", reason: "fraudulent", payment_intent: pi, status: "lost" };
      expect((await hook({ id: `evt_n2_${n}_${tripId}`, type: "charge.dispute.closed", data: { object: d } })).statusCode).toBe(200);
    }
    expect((await item(payoutId, tripId)).forfeited_minor).toBe("4800");
    await expect(sim.database.db.updateTable("card_transfer_items").set({ forfeited_minor: 24001 }).where("payout_id", "=", payoutId).where("trip_id", "=", tripId).execute()).rejects.toThrow(/card_transfer_items_forfeit_range/);
  });
  it("M6: a dispute and a failed refund on an EXTRA hold / an off-session charge are matched to the trip", async () => {
    const { tripId, extraPi } = await endedCardTrip(2000, 1000, 600);
    await sweep();
    const chargePi = (await sim.database.db.selectFrom("card_ops").select("stripe_id").where("op_key", "=", `ride_extra:${tripId}:400`).executeTakeFirstOrThrow()).stripe_id!;
    expect((await hook({ id: `evt_m6_${tripId}`, type: "charge.dispute.created", data: { object: { id: `dp_m6_${tripId}`, amount: 600, currency: "sek", reason: "fraudulent", payment_intent: extraPi, status: "needs_response" } } })).statusCode).toBe(200);
    expect((await sim.database.db.selectFrom("card_disputes").select("trip_id").where("dispute_id", "=", `dp_m6_${tripId}`).executeTakeFirstOrThrow()).trip_id).toBe(tripId);
    expect((await hook({ id: `evt_m6r_${tripId}`, type: "refund.failed", data: { object: { id: `re_m6_${tripId}`, payment_intent: chargePi, failure_reason: "expired_or_canceled_card" } } })).statusCode).toBe(200);
    expect((await sim.database.db.selectFrom("card_alerts").select("trip_id").where("alert_key", "=", `refund_failed:re_m6_${tripId}`).executeTakeFirstOrThrow()).trip_id).toBe(tripId);
  });
});

describe("M9 restricted keys and live keys", () => {
  const T = { STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE" };
  const L = { STRIPE_PUBLISHABLE_KEY: "pk_live_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE" };
  it("rk_test_ works on staging, rk_live_ in production; rk_live_ outside production is off", () => {
    expect(stripeKeyStatus({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "rk_test_FAKE", ...T })).toEqual({ mode: "test" });
    expect(stripeKeyStatus({ MOVERA_ENV: "production", STRIPE_SECRET_KEY: "rk_live_FAKE", ...L })).toEqual({ mode: "live" });
    expect(stripeKeyStatus({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "rk_live_FAKE", ...L })).toEqual({ mode: "off", reason: "live_keys_outside_production" });
    // A missing MOVERA_ENV never allows live keys.
    expect(stripeKeyStatus({ STRIPE_SECRET_KEY: "sk_live_FAKE", ...L })).toEqual({ mode: "off", reason: "live_keys_outside_production" });
  });
  it("start-up: rk_live_ / sk_live_ with MOVERA_ENV staging or unset refuses to start; explicit production starts", () => {
    expect(() => refuseLiveKeysOutsideProduction({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "rk_live_FAKE" })).toThrow(/refused to start/);
    expect(() => refuseLiveKeysOutsideProduction({ STRIPE_SECRET_KEY: "sk_live_FAKE" })).toThrow(/refused to start/);
    expect(() => refuseLiveKeysOutsideProduction({ STRIPE_SECRET_KEY: "rk_live_FAKE" })).toThrow(/refused to start/);
    expect(() => refuseLiveKeysOutsideProduction({ MOVERA_ENV: "production", STRIPE_SECRET_KEY: "rk_live_FAKE" })).not.toThrow();
  });
});

describe("SHOULD: a 400 on a capture is a refusal, not an outage", () => {
  it("the capture Stripe refuses (hold gone) is charged off-session in the same run", async () => {
    const { tripId } = await endedCardTrip(2000, 3000);
    fake.state.refuseCapture = true;
    await sweep();
    expect(fake.ops("charge")).toEqual([expect.objectContaining({ amountMinor: 2000 })]);
    expect((await tripRow(tripId)).card_state).toBe("captured");
    expect(await sim.database.db.selectFrom("card_job_failures").selectAll().where("ref_id", "=", tripId).execute()).toEqual([]);
  });
});

describe("M10 no Stripe call while the trip row is locked; M3 no pay-in-car offer; SHOULD switch limit", () => {
  const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
  const onAll = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  async function savedCard(): Promise<string> {
    const pm = `pm_card__${rider.id}`;
    const there = await sim.database.db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
    if (!there) expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    return pm;
  }
  const sw = async (tripId: string, body: object) => {
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    return rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, ...body });
  };
  /** While "Stripe" answers: can another connection lock the trip row at once (NOWAIT)? */
  const lockedDuringStripe = (tripId: () => string) => {
    const seen: boolean[] = [];
    fake.state.probe = async (op) => {
      if (op !== "hold") return;
      try {
        await sim.database.db.transaction().execute(async (trx) => {
          await trx.selectFrom("trips").select("trip_id").where("trip_id", "=", tripId()).forUpdate().noWait().execute();
        });
        seen.push(false);
      } catch {
        seen.push(true);
      }
    };
    return seen;
  };
  it("M10 switch cash → card: the hold is placed with the trip row NOT locked", async () => {
    await onAll();
    const pm = await savedCard();
    const tripId = (await rider.book()).tripId;
    const seen = lockedDuringStripe(() => tripId);
    const res = await sw(tripId, { paymentMethod: "card", paymentMethodId: pm });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(seen).toEqual([false]);
    expect((await tripRow(tripId)).card_state).toBe("held");
  });
  it("M10 route change on a card ride: the extra hold is placed with the trip row NOT locked, and recorded", async () => {
    await onAll();
    const pm = await savedCard();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const tripId = booked.body["tripId"] as string;
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: FAR, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    const seen = lockedDuringStripe(() => tripId);
    const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(seen).toEqual([false]);
    expect((await sim.database.db.selectFrom("trip_card_holds").select("status").where("trip_id", "=", tripId).execute()).map((r) => r.status)).toEqual(["held"]);
  });
  it("M3: a declined card / a locked switch never offers paying in the car", async () => {
    await onAll();
    const pm = await savedCard();
    const tripId = (await rider.book()).tripId;
    fake.state.declineHold = true;
    const res = await sw(tripId, { paymentMethod: "card", paymentMethodId: pm });
    expect([res.status, res.body["reason"]]).toEqual([402, "payment_declined"]);
    expect(String(res.body["message"])).not.toMatch(/in the car/i);
    fake.state.declineHold = false;
    expect((await sw(tripId, { paymentMethod: "card", paymentMethodId: pm })).status).toBe(200);
    const locked = await sw(tripId, { paymentMethod: "cash" });
    expect([locked.status, locked.body["reason"]]).toEqual([400, "payment_method_locked"]);
    expect(String(locked.body["message"])).not.toMatch(/paying in the car/i);
  });
  it("SHOULD: at most 3 card switches per ride (409 payment_switch_limit), nothing held for the 4th", async () => {
    await onAll();
    const pm = await savedCard();
    const tripId = (await rider.book()).tripId;
    expect((await sw(tripId, { paymentMethod: "card", paymentMethodId: pm })).status).toBe(200);
    const methods = ["apple_pay", "google_pay", "apple_pay"] as const;
    for (const m of methods) expect((await sw(tripId, { paymentMethod: m, paymentMethodId: `pm_${m}_${tripId}`, walletAgreement: { version: 1, accepted: true } })).status).toBe(200);
    fake.reset();
    const fourth = await sw(tripId, { paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: `pm_gp2_${tripId}` });
    expect([fourth.status, fourth.body["reason"]]).toEqual([409, "payment_switch_limit"]);
    expect(fake.ops("hold")).toEqual([]);
  });
});

describe("M4 business profile, M5 contract shapes, M7 texts, SHOULD Tunisia onboarding", () => {
  const onAll = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  // v0.18.227 step A BUSINESS-ALL-METHODS (owner 2026-12-15 option A; replaces M4): Business pays with every zone method,
  // pay in car and the wallet included, and follows the personal switch rules.
  const businessBase = async () => {
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    return { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", rideProfile: "business" };
  };
  const businessCard = async () => {
    const pm = `pm_card__${rider.id}`;
    if (!(await sim.database.db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst())) await rider.post("/rider/cards", { paymentMethodId: pm, consent: true });
    return pm;
  };
  const fundWallet = () =>
    sim.database.db.insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 100_000, updated_at: sim.clock.now }).onConflict((oc) => oc.columns(["rider_id", "currency"]).doUpdateSet({ balance_minor: 100_000 })).execute();
  const emptyWallet = () => sim.database.db.deleteFrom("rider_wallets").where("rider_id", "=", rider.id).execute();
  const switchTo = async (tripId: string, body: object) => {
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    return rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, ...body });
  };
  it("A: a business ride with pay in car books (201, ride_profile business, never business_profile_card_only)", async () => {
    await onAll();
    await emptyWallet();
    const cash = await rider.post("/trips", { ...(await businessBase()), paymentMethod: "cash" });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    expect(await tripRow(cash.body["tripId"] as string)).toMatchObject({ ride_profile: "business", payment_method: "cash" });
  });
  it("A: a business ride uses the Movera wallet balance first, as a personal one (walletFirst; paymentMethod wallet stays not bookable for anyone)", async () => {
    await onAll();
    await fundWallet();
    const res = await rider.post("/trips", { ...(await businessBase()), paymentMethod: "cash", walletFirst: true });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await tripRow(res.body["tripId"] as string)).toMatchObject({ ride_profile: "business", payment_method: "cash" });
    expect(res.body["walletFirst"]).toBe(true);
    expect(res.body["walletApplied"]).toEqual(expect.objectContaining({ currency: "SEK" }));
    const asWallet = await rider.post("/trips", { ...(await businessBase()), paymentMethod: "wallet" });
    expect([asWallet.status, asWallet.body["reason"]]).toEqual([400, "payment_method_not_available"]);
    await emptyWallet();
  });
  it("A: a business card ride books and can never switch to pay in car (400 payment_method_locked), as a personal one", async () => {
    await onAll();
    const pm = await businessCard();
    const card = await rider.post("/trips", { ...(await businessBase()), paymentMethod: "card", paymentMethodId: pm });
    expect(card.status, JSON.stringify(card.body)).toBe(201);
    const tripId = card.body["tripId"] as string;
    expect((await tripRow(tripId)).ride_profile).toBe("business");
    for (const change of [{ paymentMethod: "cash" }, { payExtraInCar: true, routeQuoteId: "rq_x" }]) {
      const res = await switchTo(tripId, change);
      expect([res.status, res.body["reason"]], JSON.stringify(change)).toEqual([400, "payment_method_locked"]);
    }
    expect((await tripRow(tripId)).payment_method).toBe("card");
  });
  it("A: a business pay-in-car ride can switch to card (the hold is placed first), as a personal one", async () => {
    await onAll();
    await emptyWallet();
    const pm = await businessCard();
    const cash = await rider.post("/trips", { ...(await businessBase()), paymentMethod: "cash" });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const toCard = await switchTo(cash.body["tripId"] as string, { paymentMethod: "card", paymentMethodId: pm });
    expect(toCard.status, JSON.stringify(toCard.body)).toBe(200);
    expect(await tripRow(cash.body["tripId"] as string)).toMatchObject({ ride_profile: "business", payment_method: "card", payment_method_id: pm, card_state: "held" });
  });
  it("A: a business pay-in-car ride shows the driver and the admin the same cashToCollect as a personal one", async () => {
    await onAll();
    await emptyWallet();
    const collect = async (profile: "business" | "personal") => {
      const res = await rider.post("/trips", { ...(await businessBase()), rideProfile: profile, paymentMethod: "cash" });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const tripId = res.body["tripId"] as string;
      await sim.database.db.updateTable("trips").set({ driver_id: driver.id, accepted_at: sim.clock.now, status: "accepted" }).where("trip_id", "=", tripId).execute();
      const seen = await owner.trip(tripId);
      await sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
      return seen["cashToCollect"] as { amountMinor: number; currency: string } | undefined;
    };
    const business = await collect("business");
    const personal = await collect("personal");
    expect(business?.amountMinor).toBeGreaterThan(0);
    expect(business).toEqual(personal);
  });
  it("M5: the card answers match the contract (SavedCard 201, 204 on remove, CardPaymentIntentSecret.status, CardDebt)", async () => {
    const { schemaProblem } = await import("../../src/contract/schemas.js");
    await onAll();
    const pm = `pm_m5__${rider.id}`;
    const saved = await rider.post("/rider/cards", { paymentMethodId: pm, consent: true });
    expect(saved.status).toBe(201);
    expect(schemaProblem("SavedCard", saved.body)).toBeNull();
    const list = await rider.get("/rider/cards");
    expect(schemaProblem("SavedCardList", list.body)).toBeNull();
    const del = await rider.send("DELETE", `/rider/cards/${pm}`);
    expect(del.status).toBe(204);
    const { tripId } = await endedCardTrip(2000, 1500);
    fake.state.declineCharge = true;
    await sweep();
    const debts = await rider.get("/rider/card-debts");
    expect(debts.body["debts"]).toEqual(expect.arrayContaining([expect.objectContaining({ tripId })]));
    expect(schemaProblem("CardDebtList", debts.body)).toBeNull();
    fake.state.holdStatus = "requires_action";
    const pi = (await fake.card.hold({ amountMinor: 100, currency: "SEK", customerId: "c", paymentMethodId: "pm", metadata: { purpose: "ride_fare", riderId: rider.id }, idempotencyKey: `m5:${tripId}` })).id;
    const secret = await rider.get(`/rider/cards/intents/${pi}`);
    expect(secret.body["status"]).toBe("requires_action");
    expect(schemaProblem("CardPaymentIntentSecret", secret.body)).toBeNull();
  });
  it("M7: the consent text is served in the rider's language (sv), and every payment error reason has en / sv / fr", async () => {
    const { contract } = await import("../../src/contract/contract.js");
    const cp = (contract as unknown as { cardPayments: { consentTexts: Record<string, string>; errors: Record<string, string>; errorTexts: Record<string, Record<string, string>> } }).cardPayments;
    const setup = await rider.post("/rider/cards/setup-intent", {});
    expect(setup.status, JSON.stringify(setup.body)).toBe(200);
    expect(setup.body["consentText"]).toBe(cp.consentTexts["sv"]);
    for (const reason of [...Object.keys(cp.errors), "payment_method_locked", "payment_declined", "payment_action_required"]) {
      for (const lang of ["en", "sv", "fr"]) expect(cp.errorTexts[reason]?.[lang], `${reason} ${lang}`).toEqual(expect.any(String));
    }
  });
  it("SHOULD: a Tunisia driver cannot start Stripe onboarding (409 payout_country_not_supported), nothing made at Stripe", async () => {
    await sim.database.db.updateTable("drivers").set({ country: "TN" } as never).where("driver_id", "=", driver.id).execute();
    try {
      const res = await driver.post("/driver/payout-account/onboarding-link", {});
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "payout_country_not_supported"]);
      expect(fake.ops("account")).toEqual([]);
    } finally {
      await sim.database.db.updateTable("drivers").set({ country: "SE" } as never).where("driver_id", "=", driver.id).execute();
    }
  });
});

describe("M8 admin card views (Rule 0); B2 the lost-dispute text", () => {
  it("M8: GET /admin/payments/card lists debts, disputes, held shares, transfers, accounts and open alerts; an alert can be closed; the trip and the receipt show the card state", async () => {
    const { schemaProblem } = await import("../../src/contract/schemas.js");
    const { tripId } = await endedCardTrip(2000, 1500);
    fake.state.declineCharge = true;
    await sweep();
    await hook({ id: `evt_m8_${tripId}`, type: "refund.failed", data: { object: { id: `re_m8_${tripId}`, payment_intent: (await tripRow(tripId)).payment_intent_id, failure_reason: "x" } } });
    const view = await owner.get("/admin/payments/card");
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(schemaProblem("CardMoneyOverview", view.body)).toBeNull();
    expect(view.body["debts"]).toEqual(expect.arrayContaining([expect.objectContaining({ tripId, amount: sek(500), status: "open" })]));
    const alert = (view.body["alerts"] as Array<Record<string, unknown>>).find((a) => a["alertKey"] === `refund_failed:re_m8_${tripId}`);
    expect(alert).toBeTruthy();
    const closed = await owner.post(`/admin/payments/card-alerts/${encodeURIComponent(`refund_failed:re_m8_${tripId}`)}/close`, { note: "checked with Stripe" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body["closedAt"]).toEqual(expect.any(String));
    expect(((await owner.get("/admin/payments/card")).body["alerts"] as Array<Record<string, unknown>>).some((a) => a["alertKey"] === `refund_failed:re_m8_${tripId}`)).toBe(false);
    const trip = await owner.get(`/admin/trips/${tripId}`);
    expect(trip.body["cardPayment"]).toMatchObject({ state: "debt", captured: sek(1500), debt: { amount: sek(500), status: "open" }, openDisputes: 0 });
    const receipt = await owner.get(`/admin/trips/${tripId}/receipt`);
    expect(receipt.body["cardPayment"]).toMatchObject({ state: "debt" });
    expect(schemaProblem("CardPaymentState", receipt.body["cardPayment"])).toBeNull();
  });
  it("B2: contract.json#cardPayments.disputeHold says the driver loses only his share (24 kr example); the old text is kept as disputeHoldBefore", async () => {
    const { contract } = await import("../../src/contract/contract.js");
    const cp = (contract as unknown as { cardPayments: Record<string, string> }).cardPayments;
    expect(cp["disputeHold"]).not.toMatch(/Movera keeps the held share/);
    expect(cp["disputeHold"]).toMatch(/ONLY his share of the disputed amount/);
    expect(cp["disputeHold"]).toMatch(/24 kr/);
    expect(cp["disputeHoldBefore"]).toMatch(/Movera keeps the held share/);
  });
});

describe("SHOULD: payout.failed and charge.refunded events; the mark-as-paid race", () => {
  it("payout.failed on a driver's Connect account raises an alert naming the driver", async () => {
    const { buildApp } = await import("../../src/app.js");
    const { readEnv } = await import("../../src/env.js");
    const { stripeSignatureHeader } = await import("../../src/payments/stripe.js");
    await sim.database.db.insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: `acct_pf_${driver.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ account_id: `acct_pf_${driver.id}` })).execute();
    const app2 = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: sim.database.url, JWT_SECRET: "a".repeat(64), STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect_pf" }), logger: false, db: sim.database.db, clock: () => sim.clock.now, stripe: fake.api });
    try {
      const raw = JSON.stringify({ id: "evt_po_failed", type: "payout.failed", livemode: false, account: `acct_pf_${driver.id}`, data: { object: { id: "po_bank_1", failure_code: "account_closed" } } });
      const res = await app2.inject({ method: "POST", url: "/api/v1/webhooks/stripe-connect", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, "whsec_connect_pf", sim.clock.now) }, payload: raw });
      expect(res.statusCode).toBe(200);
    } finally {
      await app2.close();
      setCardStripe(fake.api);
    }
    expect(await sim.database.db.selectFrom("card_alerts").select(["driver_id"]).where("alert_key", "=", "payout_failed:po_bank_1").executeTakeFirst()).toEqual({ driver_id: driver.id });
  });
  it("charge.refunded with more refunded at Stripe than Movera sent raises an alert on the trip", async () => {
    const { tripId, pi } = await endedCardTrip(200, 300);
    await sweep();
    expect((await hook({ id: `evt_cr_${tripId}`, type: "charge.refunded", data: { object: { id: `ch_${tripId}`, payment_intent: pi, amount_refunded: 200 } } })).statusCode).toBe(200);
    expect((await sim.database.db.selectFrom("card_alerts").select("trip_id").where("alert_key", "=", `refund_outside:ch_${tripId}:200`).executeTakeFirst())?.trip_id).toBe(tripId);
  });
  it("mark-as-paid race: a payout whose Connect transfer is claimed (in flight) is never marked paid by hand", async () => {
    const db = sim.database.db;
    const payoutId = `po_race_${Date.now()}`;
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 1500, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: new Date("2026-10-12T00:00:00Z"), period_end: new Date("2026-10-13T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await db.updateTable("driver_payout_accounts").set({ status: "pending" }).where("driver_id", "=", driver.id).execute();
    await db.insertInto("card_ops").values({ op_key: `card_payout:${payoutId}`, kind: "transfer", ref_id: payoutId, status: "pending", stripe_id: null, result: null, payload: JSON.stringify({ amount: 1500 }), created_at: sim.clock.now, done_at: null }).execute();
    const res = await owner.post(`/admin/payouts/${payoutId}/paid`, {});
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "paid_by_card_transfer"]);
  });
});
