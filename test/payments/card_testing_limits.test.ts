import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { cardHoldAtBooking, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable security H2 / fix plan step 4, owner Q1 2026-12-16 (contract.json#cardPayments.cardTestingLimits, walletBinding,
 * v0.18.226): every refused card attempt of a rider is counted in the DATABASE (one count for all server copies);
 * 3 in an hour or 10 in a day block card methods for 24 h (admin setting); pay in car keeps working. An apple_pay /
 * google_pay pm_ must be that wallet type and not another customer's; an adopted pi_ must fit the ride's method.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let other: Rider;
let owner: Admin;
const db = () => sim.database.db;
const HOUR = 3_600_000;
type Json = Record<string, unknown>;

const onAll = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
const tick = (ms: number) => { sim.clock.now = new Date(sim.clock.now.getTime() + ms); };
const failures = async (who: Rider = rider) => (await db().selectFrom("card_attempt_failures" as never).select(["source" as never]).where("rider_id" as never, "=", who.id as never).where("state" as never, "=", "refused" as never).orderBy("failure_id" as never).execute()) as Array<{ source: string }>;
const runningBlocks = async (who: Rider = rider) => (await db().selectFrom("card_attempt_blocks" as never).selectAll().where("rider_id" as never, "=", who.id as never).where("cleared_at" as never, "is", null).where("until" as never, ">", sim.clock.now as never).execute()).length;
async function savedCard(who: Rider = rider): Promise<string> {
  const pm = `pm_card__${who.id}`;
  const there = await db().selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
  if (!there) expect((await who.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
  return pm;
}
async function book(method: string, paymentMethodId?: string, who: Rider = rider) {
  const quotes = await who.quote({ categoryIds: ["economy"] });
  return who.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, ...(paymentMethodId ? { paymentMethodId } : {}), ...(method === "apple_pay" || method === "google_pay" ? { walletAgreement: { version: 1, accepted: true } } : {}) });
}
const endAll = () => db().updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now, card_state: null }).where("ended_at", "is", null).execute();
async function declineBookings(n: number, who: Rider = rider) {
  const pm = await savedCard(who);
  fake.state.declineHold = true;
  for (let k = 0; k < n; k++) {
    const res = await book("card", pm, who);
    expect([res.status, res.body["reason"]]).toEqual([402, "payment_declined"]);
  }
  fake.state.declineHold = false;
}
const holdsMade = () => fake.ops("hold").length;
const setupFailed = (id: string, riderId: string) => {
  const { raw, header } = fake.signed({ id, type: "setup_intent.setup_failed", data: { object: { id: `seti_${id}`, object: "setup_intent", metadata: { riderId }, last_setup_error: { code: "card_declined", message: "Your card was declined. 4000 0000 0000 0002" } } } }, sim.clock.now);
  return sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": header }, payload: raw });
};

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  await sim.driver(0, PLACES.nearSergels);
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
  await endAll();
  await db().deleteFrom("card_attempt_failures" as never).execute();
  await db().deleteFrom("card_attempt_blocks" as never).execute();
  await db().deleteFrom("card_limit_settings" as never).execute();
});

describe("H2: refused card attempts block card methods for the rider (database count)", () => {
  it("3 refused holds in 1 h: the 4th card booking is 429 card_attempts_blocked and Stripe is NOT called", async () => {
    await declineBookings(3);
    expect((await failures()).map((f) => f.source)).toEqual(["hold", "hold", "hold"]);
    const before = holdsMade();
    const res = await book("card", await savedCard());
    expect([res.status, res.body["reason"]]).toEqual([429, "card_attempts_blocked"]);
    expect(res.headers.get("retry-after")).toBe(String(24 * 3600));
    expect(holdsMade()).toBe(before);
    // apple_pay / google_pay are card methods too.
    for (const m of ["apple_pay", "google_pay"]) expect((await book(m, `pm_${m}_x`)).body["reason"]).toBe("card_attempts_blocked");
    expect(holdsMade()).toBe(before);
  });

  it("while blocked: setup-intent, save card and switch to a card method are 429 before Stripe; pay in car books", async () => {
    await declineBookings(3);
    fake.calls.length = 0;
    const setup = await rider.post("/rider/cards/setup-intent", {});
    expect([setup.status, setup.body["reason"]]).toEqual([429, "card_attempts_blocked"]);
    const save = await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true });
    expect([save.status, save.body["reason"]]).toEqual([429, "card_attempts_blocked"]);
    expect(fake.calls).toEqual([]);
    const cash = await book("cash");
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const tripId = cash.body["tripId"] as string;
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const sw = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
    expect([sw.status, sw.body["reason"]]).toEqual([429, "card_attempts_blocked"]);
    expect(holdsMade()).toBe(0);
    expect((await rider.get(`/trips/${tripId}`)).body["paymentMethod"]).toBe("cash");
  });

  it("10 refused in a day (never 3 in an hour) block; the block ends after 24 h", async () => {
    for (let k = 0; k < 5; k++) {
      await declineBookings(2);
      tick(HOUR + 60_000);
    }
    expect(await failures()).toHaveLength(10);
    expect((await book("card", await savedCard())).body["reason"]).toBe("card_attempts_blocked");
    tick(24 * HOUR);
    const res = await book("card", await savedCard());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it("2 refused then 1 hour later 2 more: not blocked (perHour counts the last hour only)", async () => {
    await declineBookings(2);
    tick(HOUR + 1000);
    await declineBookings(2);
    expect((await book("card", await savedCard())).status).toBe(201);
  });

  it("a success does not clear the count", async () => {
    await declineBookings(2);
    expect((await book("card", await savedCard())).status).toBe(201);
    await endAll();
    await declineBookings(1);
    expect((await book("card", await savedCard())).body["reason"]).toBe("card_attempts_blocked");
  });

  it("3-D Secure asked and a Stripe outage are NOT counted", async () => {
    const pm = await savedCard();
    fake.state.holdStatus = "requires_action";
    for (let k = 0; k < 3; k++) expect((await book("card", pm)).body["reason"]).toBe("payment_action_required");
    fake.state.holdStatus = "requires_capture";
    fake.state.probe = async (op) => { if (op === "hold") throw new Error("stripe outage"); };
    for (let k = 0; k < 3; k++) expect((await book("card", pm)).body["reason"]).toBe("payments_unavailable");
    fake.state.probe = null;
    expect(await failures()).toEqual([]);
    expect((await book("card", pm)).status).toBe(201);
  });

  it("the count is in the database: a second server copy sees the first copy's refusals and its own block", async () => {
    await declineBookings(2);
    const app2 = await buildApp({ env: sim.env, logger: false, db: db(), clock: () => sim.clock.now, stripe: fake.api });
    try {
      const pm = await savedCard();
      fake.state.declineHold = true;
      const quotes = await rider.quote({ categoryIds: ["economy"] });
      const body = { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm };
      const headers = { authorization: `Bearer ${rider.token}`, "content-type": "application/json", "idempotency-key": `p1-copy2-${Date.now()}-000000000001`, "x-api-version": "0.5" };
      const third = await app2.inject({ method: "POST", url: "/api/v1/trips", headers, payload: JSON.stringify(body) });
      expect(third.json()["reason"]).toBe("payment_declined");
      fake.state.declineHold = false;
      // Copy 1 now refuses too: one count for every copy.
      expect((await book("card", pm)).body["reason"]).toBe("card_attempts_blocked");
      const setup = await app2.inject({ method: "POST", url: "/api/v1/rider/cards/setup-intent", headers: { ...headers, "idempotency-key": `p1-copy2-${Date.now()}-000000000002` }, payload: "{}" });
      expect([setup.statusCode, setup.json()["reason"]]).toEqual([429, "card_attempts_blocked"]);
    } finally {
      await app2.close();
    }
  });

  it("setup_intent.setup_failed counts once per Stripe event id; no card number or Stripe message is stored", async () => {
    expect((await setupFailed("evt_sf_1", rider.id)).statusCode).toBe(200);
    expect((await setupFailed("evt_sf_1", rider.id)).statusCode).toBe(200);
    expect(await failures()).toEqual([{ source: "setup_failed" }]);
    await setupFailed("evt_sf_2", rider.id);
    await setupFailed("evt_sf_3", rider.id);
    expect((await rider.post("/rider/cards/setup-intent", {})).body["reason"]).toBe("card_attempts_blocked");
    const rows = JSON.stringify(await db().selectFrom("card_attempt_failures" as never).selectAll().execute());
    expect(rows).not.toContain("4000");
    expect(rows).not.toContain("declined");
    // Another rider is not touched.
    expect((await other.post("/rider/cards/setup-intent", {})).status).toBe(200);
  });

  it("a foreign pm_ at POST /rider/cards is refused (card_not_found) and counted", async () => {
    const res = await rider.post("/rider/cards", { paymentMethodId: `pm_card__${other.id}`, consent: true });
    expect([res.status, res.body["reason"]]).toEqual([400, "card_not_found"]);
    expect(await failures()).toEqual([{ source: "card_save" }]);
  });

  it("a refused switch hold is counted; a refused extra hold of a ride whose card is held is not", async () => {
    const pm = await savedCard();
    const booked = await book("card", pm);
    const tripId = booked.body["tripId"] as string;
    fake.state.declineHold = true;
    const v = (await rider.get(`/trips/${tripId}`)).body["version"] as number;
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] });
    const change = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] });
    expect(change.body["reason"]).toBe("payment_declined");
    const sw = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: `pm_gpay_${tripId}` });
    expect(sw.body["reason"]).toBe("payment_declined");
    expect((await failures()).map((f) => f.source).sort()).toEqual(["switch"]);
  });
});

describe("H2: the wallet binding (apple_pay / google_pay pm_ and adopted pi_)", () => {
  it("apple_pay with a plain card pm_, google_pay with an Apple Pay pm_, or another customer's wallet pm_: 400 payment_method_not_available, no hold, counted", async () => {
    for (const [m, pm] of [["apple_pay", "pm_plain_card_1"], ["google_pay", "pm_apple_pay_2"], ["apple_pay", `pm_apple__${other.id}`]] as const) {
      const res = await book(m, pm);
      expect([res.status, res.body["reason"]], `${m} ${pm}`).toEqual([400, "payment_method_not_available"]);
    }
    expect(holdsMade()).toBe(0);
    expect((await failures()).map((f) => f.source)).toEqual(["wallet_check", "wallet_check", "wallet_check"]);
    // The right wallet type books.
    await db().deleteFrom("card_attempt_failures" as never).execute();
    await db().deleteFrom("card_attempt_blocks" as never).execute();
    expect((await book("apple_pay", "pm_apple_pay_ok")).status).toBe(201);
    await endAll();
    expect((await book("google_pay", "pm_google_pay_ok")).status).toBe(201);
  });

  it("a switch to apple_pay with a plain card pm_ is refused the same way", async () => {
    const booked = await book("cash");
    const tripId = booked.body["tripId"] as string;
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const sw = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, paymentMethod: "apple_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: "pm_plain_card_3" });
    expect([sw.status, sw.body["reason"]]).toEqual([400, "payment_method_not_available"]);
    expect(holdsMade()).toBe(0);
  });

  it("an adopted pi_ whose payment method does not fit the ride's method is 402 payment_declined and counted", async () => {
    // A held ride_fare of this rider, but on a plain card pm (not a wallet) / a card not in her rider_cards.
    const plain = (await fake.card.hold({ amountMinor: 99_999, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: "pm_plain_card_9", metadata: { purpose: "ride_fare", riderId: rider.id }, idempotencyKey: `p1-adopt-${rider.id}` })).id;
    const apple = await book("apple_pay", plain);
    expect([apple.status, apple.body["reason"]]).toEqual([402, "payment_declined"]);
    const card = await book("card", plain);
    expect([card.status, card.body["reason"]]).toEqual([402, "payment_declined"]);
    // A switch adopting it (the trip's own switch hold, but on the wrong pm) is refused too.
    const booked = await book("cash");
    const tripId = booked.body["tripId"] as string;
    const swPi = (await fake.card.hold({ amountMinor: 99_999, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: "pm_plain_card_10", metadata: { purpose: "ride_fare", riderId: rider.id, tripId }, idempotencyKey: `p1-adopt-sw-${tripId}` })).id;
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const sw = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: swPi });
    expect([sw.status, sw.body["reason"]]).toEqual([402, "payment_declined"]);
    expect((await failures()).map((f) => f.source)).toEqual(["adopt", "adopt", "adopt"]);
  });

  it("a route change's adopted extra hold must be on the ride's own payment method", async () => {
    const pm = await savedCard();
    const tripId = (await book("card", pm)).body["tripId"] as string;
    const v = (await rider.get(`/trips/${tripId}`)).body["version"] as number;
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] });
    const routeQuoteId = quote.body["routeQuoteId"] as string;
    const wrongPm = (await fake.card.hold({ amountMinor: 99_999, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: "pm_plain_card_11", metadata: { purpose: "ride_fare_extra", tripId, riderId: rider.id, routeQuoteId }, idempotencyKey: `p1-extra-${tripId}` })).id;
    const res = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId, paymentIntentId: wrongPm });
    expect([res.status, res.body["reason"]]).toEqual([402, "payment_declined"]);
    expect((await failures()).map((f) => f.source)).toEqual(["adopt"]);
  });
});

describe("H2: admin setting and Unblock", () => {
  // The clock moved a day in the tests above: a fresh admin sign-in.
  beforeEach(async () => {
    owner = await sim.admin("super");
  });
  it("the defaults are 3 / 10 / 24; a change applies to the next attempt; bounds and reason are checked; audited", async () => {
    expect((await owner.get("/admin/payments/card-limits")).body).toMatchObject({ perHour: 3, perDay: 10, blockHours: 24 });
    expect((await owner.put("/admin/payments/card-limits", { perHour: 0, perDay: 10, blockHours: 24, reason: "too low" })).status).toBe(400);
    expect((await owner.put("/admin/payments/card-limits", { perHour: 1, perDay: 10, blockHours: 2 })).status).toBe(400);
    const put = await owner.put("/admin/payments/card-limits", { perHour: 1, perDay: 10, blockHours: 2, reason: "test card testing" });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toMatchObject({ perHour: 1, perDay: 10, blockHours: 2 });
    await declineBookings(1);
    const res = await book("card", await savedCard());
    expect([res.body["reason"], res.headers.get("retry-after")]).toEqual(["card_attempts_blocked", String(2 * 3600)]);
    const audit = await db().selectFrom("admin_audit").select(["action", "detail"]).where("action", "=", "card_limits.update").execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toMatchObject({ before: { perHour: 3 }, after: { perHour: 1 }, reason: "test card testing" });
  });

  it("the rider page shows the block; Unblock with a reason ends it at once, is audited, and the count starts again", async () => {
    await declineBookings(3);
    const seen = await owner.get(`/admin/riders/${rider.id}/card-block`);
    expect(seen.body).toMatchObject({ blocked: true, failuresLastHour: 3, failuresLastDay: 3, lastSources: ["hold", "hold", "hold"] });
    expect(typeof seen.body["until"]).toBe("string");
    expect((await owner.post(`/admin/riders/${rider.id}/card-block/clear`, {})).status).toBe(400);
    const cleared = await owner.post(`/admin/riders/${rider.id}/card-block/clear`, { reason: "rider called support, own card" });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body).toMatchObject({ blocked: false, failuresLastHour: 0, failuresLastDay: 0 });
    expect((await owner.post(`/admin/riders/${rider.id}/card-block/clear`, { reason: "again please" })).body["reason"]).toBe("card_block_not_found");
    const audit = await db().selectFrom("admin_audit").select(["action", "target_id", "detail"]).where("action", "=", "rider.card_unblock").execute();
    expect(audit).toEqual([{ action: "rider.card_unblock", target_id: rider.id, detail: expect.objectContaining({ reason: "rider called support, own card" }) as Json }]);
    // One more refusal after the unblock does not block again at once.
    await declineBookings(1);
    expect((await book("card", await savedCard())).status).toBe(201);
    expect((await owner.get(`/admin/riders/does_not_exist/card-block`)).status).toBe(404);
  });
});

describe("H2 fix round (Fable step 1): parallel attempts, the booking transaction, the webhook, limits, double-send, retries", () => {
  it("M1: 12 parallel card bookings with a declining card on TWO server copies: at most perHour reach Stripe, the rest 429, exactly one running block", async () => {
    const pm = await savedCard();
    const app2 = await buildApp({ env: sim.env, logger: false, db: db(), clock: () => sim.clock.now, stripe: fake.api });
    try {
      fake.state.declineHold = true;
      // Every attempt waits inside Stripe until all have started (the real card-testing shape).
      let inside = 0;
      fake.state.probe = async (op) => { if (op === "hold") { inside++; await new Promise((r) => setTimeout(r, 150)); } };
      const quotes = await rider.quote({ categoryIds: ["economy"] });
      const body = { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm };
      const one = (k: number) => k % 2 === 0
        ? rider.post("/trips", body).then((r) => r.body["reason"] as string)
        : app2.inject({ method: "POST", url: "/api/v1/trips", headers: { authorization: `Bearer ${rider.token}`, "content-type": "application/json", "idempotency-key": `p1-par-${k}-${Date.now()}-0000000001`, "x-api-version": "0.5" }, payload: JSON.stringify(body) }).then((r) => r.json()["reason"] as string);
      const reasons = await Promise.all(Array.from({ length: 12 }, (_, k) => one(k)));
      fake.state.probe = null;
      fake.state.declineHold = false;
      expect(holdsMade()).toBeLessThanOrEqual(3);
      expect(inside).toBe(holdsMade());
      expect(reasons.filter((r) => r === "payment_declined")).toHaveLength(holdsMade());
      expect(reasons.filter((r) => r === "card_attempts_blocked")).toHaveLength(12 - holdsMade());
      expect(await runningBlocks()).toBe(1);
      expect(await failures()).toHaveLength(3);
      // Nothing is left in flight.
      expect(await db().selectFrom("card_attempt_failures" as never).selectAll().where("state" as never, "=", "pending" as never).execute()).toEqual([]);
    } finally {
      await app2.close();
    }
  });

  it("M1: a reservation left by a crash (pending, older than 2 minutes) no longer counts", async () => {
    await declineBookings(2);
    await db().insertInto("card_attempt_failures" as never).values({ rider_id: rider.id, at: sim.clock.now, source: "hold", state: "pending" } as never).execute();
    expect((await book("card", await savedCard())).body["reason"]).toBe("card_attempts_blocked");
    tick(121_000);
    expect((await book("card", await savedCard())).status).toBe(201);
  });

  it("M2: a refusal inside the booking transaction (hold placed there, the booking rolls back) is still counted; the 3rd blocks", async () => {
    // The in-transaction path: POST /trips places the hold BEFORE its transaction; the transaction places it itself only
    // when that prepared hold is missing (prepareBookingHold answered undefined / null, e.g. the wallet paid it all at
    // prepare time and no longer does) or no longer covers the hold. Called here as the transaction calls it.
    const pm = await savedCard();
    fake.state.declineHold = true;
    for (let k = 0; k < 3; k++) {
      const run = db().transaction().execute((trx) => cardHoldAtBooking(trx, { tripId: `trp_intrx_${k}`, riderId: rider.id, zoneId: "Z001", method: "card", paymentMethodId: pm, currency: "SEK", amountMinor: 10_000 }, sim.clock.now, undefined, db()));
      await expect(run).rejects.toMatchObject({ options: { reason: k < 3 ? "payment_declined" : "card_attempts_blocked" } });
    }
    fake.state.declineHold = false;
    expect((await failures()).map((f) => f.source)).toEqual(["hold", "hold", "hold"]);
    expect(await runningBlocks()).toBe(1);
    expect((await book("card", pm)).body["reason"]).toBe("card_attempts_blocked");
  });

  it("M3: a write error on setup_intent.setup_failed fails the event (not marked processed); Stripe's re-send counts once", async () => {
    await db().schema.alterTable("card_attempt_failures").renameTo("card_attempt_failures_gone").execute();
    try {
      expect((await setupFailed("evt_sf_err", rider.id)).statusCode).toBe(500);
    } finally {
      await db().schema.alterTable("card_attempt_failures_gone").renameTo("card_attempt_failures").execute();
    }
    expect(await db().selectFrom("stripe_events").select("event_id").where("event_id", "=", "evt_sf_err").execute()).toEqual([]);
    expect((await setupFailed("evt_sf_err", rider.id)).statusCode).toBe(200);
    expect((await setupFailed("evt_sf_err", rider.id)).statusCode).toBe(200);
    expect(await failures()).toEqual([{ source: "setup_failed" }]);
  });

  it("S1: a day limit below the hour limit is refused (400 card_limits_invalid)", async () => {
    const admin = await sim.admin("super");
    const res = await admin.put("/admin/payments/card-limits", { perHour: 5, perDay: 4, blockHours: 24, reason: "typo check" });
    expect([res.status, res.body["reason"]]).toEqual([400, "card_limits_invalid"]);
    expect((await admin.put("/admin/payments/card-limits", { perHour: 5, perDay: 5, blockHours: 24, reason: "same is fine" })).status).toBe(200);
  });

  it("S2: her own booking sent twice with the same 3-D Secure hold: the second is declined but NOT counted; another rider's taken hold counts", async () => {
    const pm = await savedCard();
    fake.state.holdStatus = "requires_action";
    const first = await book("card", pm);
    const pi = ((first.body["details"] as string[]) ?? []).find((d) => d.startsWith("paymentIntentId:"))!.split(":")[1]!;
    fake.confirm3ds(pi);
    fake.state.holdStatus = "requires_capture";
    expect((await book("card", pi)).status).toBe(201);
    const again = await book("card", pi);
    expect([again.status, again.body["reason"]]).toEqual([402, "payment_declined"]);
    expect(await failures()).toEqual([]);
    // The same hold named by ANOTHER rider: refused for him (not his) and counted for him.
    const otherPm = await savedCard(other);
    expect(otherPm).toBeTruthy();
    const foreign = await book("card", pi, other);
    expect(foreign.body["reason"]).toBe("payment_declined");
    expect(await failures(other)).toEqual([{ source: "adopt" }]);
  });

  it("S4 (facts): an HTTP retry of a DECLINED booking with the same Idempotency-Key is a second real Stripe attempt and counts twice", async () => {
    const pm = await savedCard();
    fake.state.declineHold = true;
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const body = { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm };
    const key = `p1-same-key-${Date.now()}-00000001`;
    const a = await rider.post("/trips", body, key);
    const b = await rider.post("/trips", body, key);
    fake.state.declineHold = false;
    expect([a.body["reason"], b.body["reason"]]).toEqual(["payment_declined", "payment_declined"]);
    // The decline is answered before the idempotent transaction (nothing stored to replay): the retry asks Stripe again.
    expect(holdsMade()).toBe(2);
    expect(new Set(fake.ops("hold").map((c) => c["idempotencyKey"])).size).toBe(2);
    expect(await failures()).toHaveLength(2);
  });
});
