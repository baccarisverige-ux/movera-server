import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cancelOrphanHolds, cardSweep, ORPHAN_AFTER_MS, setCardStripe } from "../../src/payments/rideCard.js";
import { extraHoldForChange } from "../../src/payments/extraHold.js";
import { stripeFromEnv } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Driver, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Fable security H3 + research M2 / M3 (2026-12-15): the right SCA flags.
 *   - A hold renewal (the rider is not in the app) is sent off_session=true and without setup_future_usage; a booking
 *     hold keeps setup_future_usage. A renewal refused for authentication_required pushes the rider to confirm in the app.
 *   - A route change whose extra hold asks for 3-D Secure is NOT cancelled: 402 payment_action_required names the
 *     PaymentIntent; the app finishes the check and repeats PATCH with paymentIntentId; the server adopts it only when its
 *     metadata trip and route quote match (another trip's or rider's hold = 402 payment_declined).
 *   - A switch's 3-D Secure hold is adopted only for the same trip.
 *   - GET /rider/cards/intents/{id} also serves the rider's own route-change hold (ride_fare_extra).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
const db = () => sim.database.db;
const tripRow = (tripId: string) => db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const endAll = () => db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
const piOf = (body: Record<string, unknown>) => ((body["details"] as string[] | undefined) ?? []).find((d) => d.startsWith("paymentIntentId:"))?.split(":")[1];

const onAll = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
async function savedCard(who: Rider = rider): Promise<string> {
  const pm = `pm_card__${who.id}`;
  const there = await db().selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
  if (!there) expect((await who.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
  return pm;
}
async function cardTrip(who: Rider = rider): Promise<string> {
  const pm = await savedCard(who);
  const quotes = await who.quote({ categoryIds: ["economy"] });
  const booked = await who.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
  expect(booked.status, JSON.stringify(booked.body)).toBe(201);
  return booked.body["tripId"] as string;
}
async function routeQuote(who: Rider, tripId: string) {
  const v = (await who.get(`/trips/${tripId}`)).body["version"] as number;
  const quote = await who.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: FAR, stops: [] });
  expect(quote.status, JSON.stringify(quote.body)).toBe(201);
  return { v, routeQuoteId: quote.body["routeQuoteId"] as string };
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
  owner = await sim.owner();
  await onAll();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await db().updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await db().deleteFrom("card_job_failures").execute();
  // v0.18.226 cardTestingLimits: the declines of one test never block the rider in the next one.
  await db().deleteFrom("card_attempt_failures").execute();
  await db().deleteFrom("card_attempt_blocks").execute();
});

describe("H3 / M2: a hold renewal is off-session; a booking hold is not", () => {
  it("Stripe's form: offSession sends off_session=true and no setup_future_usage; a normal hold keeps setup_future_usage", async () => {
    const forms: URLSearchParams[] = [];
    const fetcher = (async (_url: string, init?: { body?: string }) => {
      forms.push(new URLSearchParams(init?.body ?? ""));
      return new Response(JSON.stringify({ id: "pi_form", status: "requires_capture", amount: 100, client_secret: "pi_form_secret" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const api = stripeFromEnv({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_form", STRIPE_PUBLISHABLE_KEY: "pk_test_form", STRIPE_WEBHOOK_SECRET: "whsec_form" }, fetcher)!;
    const base = { amountMinor: 100, currency: "SEK", customerId: "cus_1", paymentMethodId: "pm_1", metadata: { purpose: "ride_fare" }, idempotencyKey: "k" };
    await api.card!.hold(base);
    await api.card!.hold({ ...base, idempotencyKey: "k2", offSession: true });
    expect([forms[0]!.get("setup_future_usage"), forms[0]!.get("off_session")]).toEqual(["off_session", null]);
    expect([forms[1]!.get("setup_future_usage"), forms[1]!.get("off_session")]).toEqual([null, "true"]);
  });

  it("the renewal of a held ride is sent offSession; the booking hold was not", async () => {
    const tripId = await cardTrip();
    const booking = fake.ops("hold");
    expect(booking).toHaveLength(1);
    expect(booking[0]!["offSession"]).toBeUndefined();
    const ends = new Date(sim.clock.now.getTime() + 3_600_000);
    await db().updateTable("trips").set({ driver_id: driver.id, hold_expires_at: ends }).where("trip_id", "=", tripId).execute();
    fake.reset();
    await cardSweep(db(), sim.clock.now);
    const renewal = fake.ops("hold");
    expect(renewal).toHaveLength(1);
    expect(renewal[0]).toMatchObject({ offSession: true, idempotencyKey: `ride_hold:${tripId}:${ends.getTime()}` });
  });

  it("a renewal refused for authentication_required pushes the rider to confirm in the app (once)", async () => {
    const tripId = await cardTrip();
    const ends = new Date(sim.clock.now.getTime() + 3_600_000);
    await db().updateTable("trips").set({ driver_id: driver.id, hold_expires_at: ends }).where("trip_id", "=", tripId).execute();
    fake.reset();
    fake.state.declineHold = true;
    fake.state.holdDeclineCode = "authentication_required";
    await cardSweep(db(), sim.clock.now);
    await cardSweep(db(), new Date(sim.clock.now.getTime() + 3 * 3_600_000));
    const notices = await db().selectFrom("notifications").select(["kind", "deep_link"]).where("subject_id", "=", rider.id).where("kind", "=", "card_confirm_needed").execute();
    // Fable 3b (d): the rider app's own scheme, as its receipt and Ride Check pushes.
    expect(notices).toEqual([{ kind: "card_confirm_needed", deep_link: `movera-rider://trips/${tripId}` }]);
  });
});

describe("M3: a route change's 3-D Secure check is finished in the app, never cancelled", () => {
  it("402 names the PaymentIntent and the hold stays open; the repeat with paymentIntentId applies the change once", async () => {
    const tripId = await cardTrip();
    const before = await tripRow(tripId);
    fake.reset();
    fake.state.holdStatus = "requires_action";
    const { v, routeQuoteId } = await routeQuote(rider, tripId);
    const first = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId });
    expect([first.status, first.body["reason"]]).toEqual([402, "payment_action_required"]);
    const pi = piOf(first.body)!;
    expect(pi).toMatch(/^pi_/);
    expect(fake.ops("cancel")).toEqual([]);
    expect((await tripRow(tripId)).fare_minor).toBe(before.fare_minor);
    // The app reads the secret of its own route-change hold.
    expect((await rider.get(`/rider/cards/intents/${pi}`)).body).toEqual({ paymentIntentId: pi, clientSecret: `${pi}_secret`, status: "requires_action", publishableKey: "pk_test_fake" }); // v0.18.228 (Fable step-8 G1, updated, not removed): + the PUBLIC key
    fake.confirm3ds(pi);
    fake.state.holdStatus = "requires_capture";
    const second = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId, paymentIntentId: pi });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(fake.ops("hold")).toHaveLength(1);
    expect(await db().selectFrom("trip_card_holds").select(["payment_intent_id", "status"]).where("trip_id", "=", tripId).execute()).toEqual([{ payment_intent_id: pi, status: "held" }]);
    expect((await tripRow(tripId)).fare_minor).not.toBe(before.fare_minor);
  });

  it("another trip's or another rider's hold is 402 payment_declined and the route stays", async () => {
    // The rider's earlier ride left a confirmed route-change hold (its own trip and route quote).
    const other = await cardTrip();
    fake.state.holdStatus = "requires_action";
    const o = await routeQuote(rider, other);
    const otherPi = piOf((await rider.send("PATCH", `/trips/${other}`, { expectedVersion: o.v, routeQuoteId: o.routeQuoteId })).body)!;
    fake.confirm3ds(otherPi);
    fake.state.holdStatus = "requires_capture";
    await endAll();
    const tripId = await cardTrip();
    const foreign = (await fake.card.hold({ amountMinor: 99_999, currency: "SEK", customerId: "cus_x", paymentMethodId: "pm_x", metadata: { purpose: "ride_fare_extra", tripId, riderId: "rdr_someone_else" }, idempotencyKey: `foreign:${tripId}` })).id;
    const before = await tripRow(tripId);
    const { v, routeQuoteId } = await routeQuote(rider, tripId);
    for (const pi of [otherPi, foreign]) {
      const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId, paymentIntentId: pi });
      expect([res.status, res.body["reason"]], pi).toEqual([402, "payment_declined"]);
    }
    expect((await tripRow(tripId)).fare_minor).toBe(before.fare_minor);
    expect(await db().selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", tripId).execute()).toEqual([]);
  });
});

describe("M3: a switch's 3-D Secure hold is bound to its trip", () => {
  it("a switch hold of another trip is 402 payment_declined; the trip's own one is adopted", async () => {
    const sw = async (id: string, body: object) => rider.send("PATCH", `/trips/${id}`, { expectedVersion: (await rider.get(`/trips/${id}`)).body["version"], ...body });
    const other = await cardTrip();
    fake.state.holdStatus = "requires_action";
    const otherPi = piOf((await sw(other, { paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: `pm_gp_${other}` })).body)!;
    fake.confirm3ds(otherPi);
    fake.state.holdStatus = "requires_capture";
    await endAll();
    const tripId = await cardTrip();
    fake.state.holdStatus = "requires_action";
    const ownPi = piOf((await sw(tripId, { paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: `pm_gp_${tripId}` })).body)!;
    fake.confirm3ds(ownPi);
    fake.state.holdStatus = "requires_capture";
    const wrong = await sw(tripId, { paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: otherPi });
    expect([wrong.status, wrong.body["reason"]]).toEqual([402, "payment_declined"]);
    const ok = await sw(tripId, { paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: ownPi });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await tripRow(tripId)).toMatchObject({ payment_method: "google_pay", payment_intent_id: ownPi });
  });
});

describe("Fable 3b: after a refused renewal the rider confirms the SAME card again", () => {
  /** A held card ride whose renewal the bank refused with authentication_required (the rider was not in the app). */
  async function refusedRenewal(): Promise<{ tripId: string; oldPi: string; ends: Date }> {
    const tripId = await cardTrip();
    const ends = new Date(sim.clock.now.getTime() + 3_600_000);
    await db().updateTable("trips").set({ driver_id: driver.id, hold_expires_at: ends }).where("trip_id", "=", tripId).execute();
    fake.reset();
    fake.state.declineHold = true;
    fake.state.holdDeclineCode = "authentication_required";
    await cardSweep(db(), sim.clock.now);
    fake.state.declineHold = false;
    fake.reset();
    return { tripId, oldPi: (await tripRow(tripId)).payment_intent_id!, ends };
  }
  const same = async (tripId: string, extra: object = {}) => {
    const row = await tripRow(tripId);
    return rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.get(`/trips/${tripId}`)).body["version"], paymentMethod: "card", paymentMethodId: row.payment_method_id, ...extra });
  };

  it("(a) after authentication_required the renewal is not retried blindly; the alert is raised as before", async () => {
    const { tripId, ends } = await refusedRenewal();
    await cardSweep(db(), new Date(sim.clock.now.getTime() + 3 * 3_600_000));
    await cardSweep(db(), new Date(sim.clock.now.getTime() + 6 * 3_600_000));
    expect(fake.ops("hold")).toEqual([]);
    expect(await db().selectFrom("card_alerts").select("alert_key").where("alert_key", "=", `renewal_refused:${tripId}:${ends.getTime()}`).executeTakeFirst()).toBeTruthy();
  });

  it("the same card again places ONE new on-session hold; the hold end moves; the old hold is released; not a switch", async () => {
    const { tripId, oldPi, ends } = await refusedRenewal();
    const res = await same(tripId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const holds = fake.ops("hold");
    expect(holds).toHaveLength(1);
    expect(holds[0]!["offSession"]).toBeUndefined();
    const row = await tripRow(tripId);
    expect(row.payment_intent_id).not.toBe(oldPi);
    expect(row.hold_expires_at!.getTime()).toBeGreaterThan(ends.getTime());
    const old = await db().selectFrom("trip_card_holds").select(["status", "change_id"]).where("payment_intent_id", "=", oldPi).executeTakeFirstOrThrow();
    expect(old.status).toBe("to_release");
    expect(old.change_id).not.toMatch(/^switch:/);
    await cardSweep(db(), sim.clock.now);
    expect(fake.ops("cancel").map((c) => c["id"])).toContain(oldPi);
    // A second same-card PATCH on the now healthy hold changes nothing.
    fake.reset();
    const again = await same(tripId);
    expect(again.status).toBe(200);
    expect(fake.ops("hold")).toEqual([]);
    expect((await tripRow(tripId)).payment_intent_id).toBe(row.payment_intent_id);
  });

  it("the new hold asks for 3-D Secure: 402 names it; the repeat with that pi_ is adopted for this trip", async () => {
    const { tripId, oldPi } = await refusedRenewal();
    fake.state.holdStatus = "requires_action";
    const first = await same(tripId);
    expect([first.status, first.body["reason"]]).toEqual([402, "payment_action_required"]);
    const pi = piOf(first.body)!;
    fake.confirm3ds(pi);
    fake.state.holdStatus = "requires_capture";
    const second = await same(tripId, { paymentMethodId: pi });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect((await tripRow(tripId)).payment_intent_id).toBe(pi);
    expect((await db().selectFrom("trip_card_holds").select("status").where("payment_intent_id", "=", oldPi).executeTakeFirstOrThrow()).status).toBe("to_release");
  });

  it("a healthy hold: the same card again is a no-op (no hold placed)", async () => {
    const tripId = await cardTrip();
    const before = await tripRow(tripId);
    fake.reset();
    expect((await same(tripId)).status).toBe(200);
    expect(fake.ops("hold")).toEqual([]);
    expect((await tripRow(tripId)).payment_intent_id).toBe(before.payment_intent_id);
  });
});

describe("Fable 3b small notes", () => {
  it("(b) a hold already recorded on a change (two adopts racing) is 402 payment_declined, never a database error", async () => {
    const tripId = await cardTrip();
    const trip = await tripRow(tripId);
    await db().insertInto("trip_card_holds").values({ payment_intent_id: "pi_raced", trip_id: tripId, change_id: "chg_first", amount_minor: 100, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), status: "held", created_at: sim.clock.now }).execute();
    const prepared = { intentId: "pi_raced", amountMinor: 10_000_000, holdEnd: new Date(sim.clock.now.getTime() + 86_400_000) };
    const run = db().transaction().execute((trx) => extraHoldForChange(trx, trip, { total_minor: 10 * Number(trip.hold_amount_minor), fare_lines: trip.fare_lines }, "chg_second", sim.clock.now, prepared));
    await expect(run).rejects.toMatchObject({ status: 402, options: { reason: "payment_declined" } });
  });

  it("(c) the orphan sweep cancels an unfinished route-change check and closes its pending card_ops row", async () => {
    const tripId = await cardTrip();
    fake.state.holdStatus = "requires_action";
    const { v, routeQuoteId } = await routeQuote(rider, tripId);
    const pi = piOf((await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId })).body)!;
    const key = `ride_hold_extra:${tripId}:${routeQuoteId}`;
    expect((await db().selectFrom("card_ops").select("status").where("op_key", "=", key).executeTakeFirstOrThrow()).status).toBe("pending");
    expect(await cancelOrphanHolds(db(), new Date(sim.clock.now.getTime() + ORPHAN_AFTER_MS + 60_000))).toBeGreaterThanOrEqual(1);
    expect(fake.ops("cancel").map((c) => c["id"])).toContain(pi);
    expect((await db().selectFrom("card_ops").select("status").where("op_key", "=", key).executeTakeFirstOrThrow()).status).toBe("declined");
  });
});

describe("Fable 3b should-fix: a declined re-confirm or switch can be tried again with the same card", () => {
  it("re-confirm declined, then the same card again: a NEW Stripe key (try number), and it holds", async () => {
    const tripId = await cardTrip();
    const ends = new Date(sim.clock.now.getTime() + 3_600_000);
    await db().updateTable("trips").set({ driver_id: driver.id, hold_expires_at: ends }).where("trip_id", "=", tripId).execute();
    fake.reset();
    fake.state.declineHold = true;
    fake.state.holdDeclineCode = "authentication_required";
    await cardSweep(db(), sim.clock.now);
    fake.reset();
    const row = await tripRow(tripId);
    const send = async () => rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: (await rider.get(`/trips/${tripId}`)).body["version"], paymentMethod: "card", paymentMethodId: row.payment_method_id });
    fake.state.declineHold = true;
    const refused = await send();
    expect([refused.status, refused.body["reason"]]).toEqual([402, "payment_declined"]);
    fake.state.declineHold = false;
    const ok = await send();
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const keys = fake.ops("hold").map((c) => c["idempotencyKey"]);
    expect(keys).toEqual([`ride_reconfirm:${tripId}:${ends.getTime()}`, `ride_reconfirm:${tripId}:${ends.getTime()}:1`]);
  });
  it("switch declined, then the same new card again: a new key, and it switches", async () => {
    const tripId = await cardTrip();
    fake.reset();
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const body = { expectedVersion: v, paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: `pm_gp_retry_${tripId}` };
    fake.state.declineHold = true;
    const refused = await rider.send("PATCH", `/trips/${tripId}`, body);
    expect([refused.status, refused.body["reason"]]).toEqual([402, "payment_declined"]);
    fake.state.declineHold = false;
    const ok = await rider.send("PATCH", `/trips/${tripId}`, body);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const keys = fake.ops("hold").map((c) => String(c["idempotencyKey"]));
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(`${keys[0]}:1`);
    expect((await tripRow(tripId)).payment_method).toBe("google_pay");
  });
});
