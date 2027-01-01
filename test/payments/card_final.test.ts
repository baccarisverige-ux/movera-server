import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * Fable FINAL payment review (2026-12-15): one proof per server finding. Each test fails on the card branch head
 * 101776b5 and passes with the fixes.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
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
  await sim.database.db.updateTable("rider_card_debts").set({ status: "paid" }).where("status", "in", ["open", "next_payment"]).execute();
});

const onAll = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
async function savedCard(): Promise<string> {
  const pm = `pm_card__${rider.id}`;
  const there = await sim.database.db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
  if (!there) expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
  return pm;
}

describe("1 BLOCKER: the cancel of an OLD or EXTRA hold never marks the trip's good hold as gone", () => {
  it("card -> Google Pay switch, then the old hold's payment_intent.canceled: the good hold stays and is captured once", async () => {
    await onAll();
    const pm = await savedCard();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const tripId = booked.body["tripId"] as string;
    const oldPi = (await tripRow(tripId)).payment_intent_id!;
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const sw = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: `pm_gp_${tripId}` });
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    const good = await tripRow(tripId);
    expect(good.payment_intent_id).not.toBe(oldPi);
    expect((await hook({ id: `evt_cxl_old_${tripId}`, type: "payment_intent.canceled", data: { object: { id: oldPi } } })).statusCode).toBe(200);
    expect((await tripRow(tripId)).hold_expires_at).toEqual(good.hold_expires_at);
    await sim.database.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 9000, wallet_applied_minor: 0 }).where("trip_id", "=", tripId).execute();
    fake.reset();
    await sweep();
    expect(fake.ops("capture")).toEqual([expect.objectContaining({ paymentIntentId: good.payment_intent_id, amountMinor: 9000 })]);
    expect(fake.ops("charge")).toEqual([]);
  });
  it("an EXTRA hold of a refused stop is cancelled: the trip's main hold stays", async () => {
    const { tripId, extraPi } = await endedCardTrip(200, 100, 60);
    await sim.database.db.updateTable("trips").set({ ended_at: null, status: "in_trip" }).where("trip_id", "=", tripId).execute();
    const before = (await tripRow(tripId)).hold_expires_at;
    expect((await hook({ id: `evt_cxl_extra_${tripId}`, type: "payment_intent.canceled", data: { object: { id: extraPi } } })).statusCode).toBe(200);
    expect((await tripRow(tripId)).hold_expires_at).toEqual(before);
  });
});

describe("6 SHOULD: a waived card debt never blocks removing the card", () => {
  it("DELETE /rider/cards/{pm} with only a waived debt on it: 204", async () => {
    await onAll();
    const pm = `pm_waived__${rider.id}`;
    expect((await rider.post("/rider/cards", { paymentMethodId: pm, consent: true })).status).toBe(201);
    const tripId = (await rider.book()).tripId;
    await sim.database.db.insertInto("rider_card_debts").values({ debt_id: `cdb_w_${tripId}`, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 50, payment_method_id: pm, retries: 0, next_retry_at: null, status: "waived", created_at: sim.clock.now, paid_at: sim.clock.now }).execute();
    expect((await rider.send("DELETE", `/rider/cards/${pm}`)).status).toBe(204);
  });
});

describe("10 SHOULD server", () => {
  it("a card debt taken over twice is charged under the FIRST claimer's one key", async () => {
    const db = sim.database.db;
    const owner0 = (await rider.book()).tripId;
    await db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "=", owner0).execute();
    const debtId = `cdb_tk_${owner0}`;
    const past = sim.clock.now.getTime() - 60_000;
    await db.insertInto("rider_card_debts").values({ debt_id: debtId, rider_id: rider.id, trip_id: owner0, currency: "SEK", amount_minor: 700, payment_method_id: `pm_card__${rider.id}`, retries: 3, next_retry_at: null, status: "next_payment", paid_by: `claim:trp_first:${past}`, created_at: sim.clock.now, paid_at: null }).execute();
    await endedCardTrip(2000, 3000);
    fake.state.chargeOutages = 1; // trip B's debt charge dies
    await sweep();
    const later = new Date(sim.clock.now.getTime() + 11 * 60_000);
    await endedCardTrip(2000, 3000);
    await sweep(later);
    const keys = [...new Set(fake.ops("charge").filter((c) => (c["metadata"] as Record<string, string>)["debtId"] === debtId).map((c) => c["idempotencyKey"]))];
    // v0.18.228 (debtWallet.dailyRetry / nextRide): the old dead claim had no charge behind it, so the next try uses the
    // debt's one key for its next try (card_debt:<id>:<k>, k = 3 old retries); the charge killed by the outage is
    // finished under that SAME key, never a second one.
    expect(keys).toEqual([`card_debt:${debtId}:3`]);
    expect((await db.selectFrom("rider_card_debts").select("status").where("debt_id", "=", debtId).executeTakeFirstOrThrow()).status).toBe("paid");
  });
  it("a held share's release amount is stored with its key: a changed amount goes out under a key of its own", async () => {
    const db = sim.database.db;
    const { releaseHeldShares } = await import("../../src/payments/connect.js");
    const { tripId } = await endedCardTrip(30000, 36000);
    await db.updateTable("trips").set({ driver_id: driver.id, card_state: "captured", card_available_on: null }).where("trip_id", "=", tripId).execute();
    await db.insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: `acct_rel_${driver.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status: "active" })).execute();
    const payoutId = `po_rel_${tripId}`;
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 2400, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "paid", period_start: new Date("2026-10-12T00:00:00Z"), period_end: new Date("2026-10-13T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await db.insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: driver.id, currency: "SEK", amount_minor: 2400, held: true, hold_reason: "unsettled", created_at: sim.clock.now }).execute();
    fake.state.transferOutages = 1;
    await releaseHeldShares(db, fake.card, sim.clock.now);
    await db.updateTable("card_transfer_items").set({ forfeited_minor: 1000 }).where("payout_id", "=", payoutId).execute();
    await releaseHeldShares(db, fake.card, new Date(sim.clock.now.getTime() + 10 * 60_000));
    const sent = fake.ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId);
    const key = `card_hold_release:${payoutId}:${tripId}`;
    expect(sent.map((c) => [c["amountMinor"], c["idempotencyKey"]])).toEqual([[2400, key], [1400, `${key}:a1400`]]);
  });
  it("a refused hold renewal is tried again later with a new key (at most 3), then an alert", async () => {
    const db = sim.database.db;
    const tripId = (await rider.book()).tripId;
    const pi = (await fake.card.hold({ amountMinor: 500, currency: "SEK", customerId: "c", paymentMethodId: "pm", metadata: { purpose: "ride_fare", tripId }, idempotencyKey: `rn:${tripId}` })).id;
    const ends = new Date(sim.clock.now.getTime() + 3_600_000);
    await db.updateTable("trips").set({ driver_id: driver.id, payment_method: "card", payment_method_id: `pm_card__${rider.id}`, payment_intent_id: pi, hold_amount_minor: 500, hold_expires_at: ends, card_state: "held" }).where("trip_id", "=", tripId).execute();
    fake.reset();
    fake.state.declineHold = true;
    let at = sim.clock.now.getTime();
    for (let i = 0; i < 4; i++) {
      await sweep(new Date(at));
      at += 3 * 3_600_000; // past the back-off
    }
    const keys = fake.ops("hold").map((c) => c["idempotencyKey"]);
    expect(keys).toEqual([`ride_hold:${tripId}:${ends.getTime()}`, `ride_hold:${tripId}:${ends.getTime()}:1`, `ride_hold:${tripId}:${ends.getTime()}:2`]);
    expect(await db.selectFrom("card_alerts").select("alert_key").where("alert_key", "=", `renewal_refused:${tripId}:${ends.getTime()}`).executeTakeFirst()).toBeTruthy();
  });
});

describe("7 SHOULD (M10): no transaction is open while Stripe answers the booking hold or the payout-account read", () => {
  /** Transactions open (and waiting) in this database while "Stripe" answers. */
  const openTxDuring = (ops: string[]) => {
    const seen: number[] = [];
    fake.state.probe = async (op) => {
      if (!ops.includes(op)) return;
      const r = await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`.execute(sim.database.db);
      seen.push(r.rows[0]!.n);
    };
    return seen;
  };
  it("POST /trips by card: the hold is placed before the booking transaction, then recorded on the trip", async () => {
    await onAll();
    const pm = await savedCard();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const seen = openTxDuring(["hold"]);
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(seen).toEqual([0]);
    expect((await tripRow(booked.body["tripId"] as string)).card_state).toBe("held");
  });
  it("a booking refused after the hold (another ride going): the prepared hold is cancelled at once", async () => {
    await onAll();
    const pm = await savedCard();
    const first = (await rider.book()).tripId;
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    fake.reset();
    const res = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
    expect(res.status).toBe(409);
    const held = fake.ops("hold");
    expect(held).toHaveLength(1);
    expect(fake.ops("cancel")).toHaveLength(1);
    await sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "=", first).execute();
  });
  it("GET /driver/payout-account: Stripe's account read runs with no transaction open", async () => {
    await sim.database.db.insertInto("driver_payout_accounts").values({ driver_id: driver.id, account_id: `acct_rd_${driver.id}`, status: "pending", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status: "pending" })).execute();
    fake.state.payoutsEnabled = true;
    const seen = openTxDuring(["account"]);
    const res = await driver.get("/driver/payout-account");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["status"]).toBe("active");
    expect(seen).toEqual([0]);
  });
});

describe("Fable re-review 1 MUST: a booking sent again after it failed post-hold never records a cancelled hold", () => {
  const bookBody = (quoteId: string, pm: string, extra: Record<string, unknown> = {}) => ({ quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm, ...extra });
  const heldAtStripe = (tripId: string) => async () => {
    const pi = (await tripRow(tripId)).payment_intent_id!;
    return fake.holds.find((h) => h.id === pi)?.status;
  };
  it("another ride going (409), that ride ends, the same quote again: the trip's hold is really held at Stripe", async () => {
    await onAll();
    const pm = await savedCard();
    const first = (await rider.book()).tripId;
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const q = quotes.body["quotes"][0].quoteId as string;
    expect((await rider.post("/trips", bookBody(q, pm))).status).toBe(409);
    await sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "=", first).execute();
    const again = await rider.post("/trips", bookBody(q, pm));
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(await heldAtStripe(again.body["tripId"] as string)()).toBe("requires_capture");
  });
  it("price_changed_ask, then accepted: the trip's hold is really held at Stripe", async () => {
    await onAll();
    const pm = await savedCard();
    const agreed = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0];
    const fresh = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0];
    await sim.database.db.updateTable("quotes").set({ total_minor: 7930 }).where("quote_id", "=", agreed.quoteId).execute();
    await sim.database.db.updateTable("quotes").set({ total_minor: 7990 }).where("quote_id", "=", fresh.quoteId).execute();
    const asked = await rider.post("/trips", bookBody(fresh.quoteId, pm, { agreedQuoteId: agreed.quoteId }));
    expect(asked.body["reason"]).toBe("price_changed_ask");
    const yes = await rider.post("/trips", bookBody(fresh.quoteId, pm, { agreedQuoteId: agreed.quoteId, priceAccepted: true }));
    expect(yes.status, JSON.stringify(yes.body)).toBe(201);
    expect(await heldAtStripe(yes.body["tripId"] as string)()).toBe("requires_capture");
  });
  // Turned round on the owner's order of 26 Dec 2026: the
  // booking is no longer refused for terms, so the first one succeeds, with its hold really held.
  it("terms not accepted: the ride is booked and its hold is really held at Stripe", async () => {
    await onAll();
    const pm = await savedCard();
    const legal = await owner.post(`/admin/content/legal/publish`, { zoneIds: ["Z001"], title: "Terms", text: { sv: "Villkor", fr: "Conditions", en: "Terms" }, reaccept: true });
    expect(legal.status, JSON.stringify(legal.body)).toBeLessThan(300);
    const q = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0].quoteId as string;
    const booked = await rider.post("/trips", bookBody(q, pm));
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(await heldAtStripe(booked.body["tripId"] as string)()).toBe("requires_capture");
    expect((await rider.post("/account/terms/accept", { contentVersion: legal.body["items"][0]["version"] })).status).toBe(204);
  });
});

describe("Fable re-review 5 SHOULD: no answer from Stripe before the booking = payments_unavailable, never a hold in the transaction", () => {
  it("the pre-transaction hold fails with an outage: 503 payments_unavailable, one hold call, nothing booked", async () => {
    await onAll();
    const pm = await savedCard();
    const q = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0].quoteId as string;
    fake.reset();
    const realHold = fake.card.hold;
    fake.card.hold = async () => { throw new Error("socket hang up"); };
    try {
      const res = await rider.post("/trips", { quoteId: q, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([503, "payments_unavailable"]);
    } finally {
      fake.card.hold = realHold;
    }
    expect(await sim.database.db.selectFrom("quotes").select("used_at").where("quote_id", "=", q).executeTakeFirstOrThrow()).toEqual({ used_at: null });
  });
});

describe("Fable re-review 2 MUST: an admin reverse of a card no-show gives back only what the card took, to the card", () => {
  async function cardNoShow(): Promise<{ tripId: string; fee: number }> {
    await onAll();
    const pm = await savedCard();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const tripId = booked.body["tripId"] as string;
    await sim.tick();
    const offer = await driver.offerFor(tripId);
    expect((await driver.accept(offer!)).status).toBe(200);
    await drive(driver, tripId, "arrived");
    await sim.advance(6 * 60);
    const res = await driver.command(tripId, "no-show", { reasonCode: "rider_no_show" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { tripId, fee: Number((res.body["cancellation"] as Json)["fee"]["amountMinor"]) };
  }
  const reverse = async (tripId: string) => {
    const version = (await owner.trip(tripId))["version"];
    const res = await owner.post(`/admin/trips/${tripId}/reverse-no-show`, { expectedVersion: version, reason: "rider was there" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const walletEntries = (tripId: string) => sim.database.db.selectFrom("wallet_entries").select(["kind", "amount_minor"]).where("trip_id", "=", tripId).execute();
  it("before the capture: nothing is captured, the hold is released, nothing goes to the wallet", async () => {
    const { tripId } = await cardNoShow();
    await reverse(tripId);
    fake.reset();
    await sweep();
    expect(fake.ops("capture")).toEqual([]);
    expect(fake.ops("charge")).toEqual([]);
    expect((await tripRow(tripId)).card_state).toBe("released");
    expect(await walletEntries(tripId)).toEqual([]);
  });
  it("after the capture: the fee goes back to the card (queued, sent by the job), never to the wallet", async () => {
    const { tripId, fee } = await cardNoShow();
    await sweep();
    expect((await tripRow(tripId)).card_state).toBe("captured");
    await reverse(tripId);
    fake.reset();
    await sweep();
    expect(fake.refunds.map((r) => r.amountMinor)).toEqual([fee]);
    expect(await walletEntries(tripId)).toEqual([]);
  });
  it("a failed capture turned into a card debt: the debt is waived, nothing refunded, nothing to the wallet, never charged later", async () => {
    const { tripId } = await cardNoShow();
    fake.state.refuseCapture = true;
    fake.state.declineCharge = true;
    await sweep();
    expect((await tripRow(tripId)).card_state).toBe("debt");
    await reverse(tripId);
    fake.reset();
    await sweep(new Date(sim.clock.now.getTime() + 2 * 3_600_000));
    expect(fake.refunds).toEqual([]);
    expect(fake.ops("charge")).toEqual([]);
    expect((await sim.database.db.selectFrom("rider_card_debts").select("status").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).status).toBe("waived");
    expect(await walletEntries(tripId)).toEqual([]);
  });
});

describe("Fable re-review 7: the rider-cancel fee on a card ride, real flow", () => {
  it("the rider cancels after the free minutes: the fee is captured from the card hold, never a wallet debt", async () => {
    await onAll();
    const pm = await savedCard();
    const quotes = await rider.quote({ categoryIds: ["economy"] });
    const booked = await rider.post("/trips", { quoteId: quotes.body["quotes"][0].quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const tripId = booked.body["tripId"] as string;
    await sim.tick();
    const offer = await driver.offerFor(tripId);
    expect((await driver.accept(offer!)).status).toBe(200);
    await drive(driver, tripId, "driver_to_pickup");
    await sim.advance(5 * 60);
    const res = await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const fee = Number((res.body["cancellation"] as Json)["fee"]?.["amountMinor"] ?? 0);
    expect(fee).toBeGreaterThan(0);
    expect(res.body["cancellation"]).toMatchObject({ feeStatus: "paid" });
    expect(await sim.database.db.selectFrom("wallet_entries").selectAll().where("trip_id", "=", tripId).execute()).toEqual([]);
    fake.reset();
    await sweep();
    expect(fake.ops("capture")).toEqual([expect.objectContaining({ amountMinor: fee })]);
    expect(await tripRow(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: String(fee) });
  });
});

describe("Fable round 3 E: Stripe's 400 on the pre-booking hold is a refusal for the rider", () => {
  it("the hold request answers HTTP 400: 402 payment_declined (not 503), nothing booked, the quote unused", async () => {
    await onAll();
    const pm = await savedCard();
    const q = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0].quoteId as string;
    const { StripeRefused } = await import("../../src/payments/stripe.js");
    const realHold = fake.card.hold;
    fake.card.hold = async () => { throw new StripeRefused("payment_method_not_available"); };
    try {
      const res = await rider.post("/trips", { quoteId: q, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "card", paymentMethodId: pm });
      expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([402, "payment_declined"]);
    } finally {
      fake.card.hold = realHold;
    }
    expect(await sim.database.db.selectFrom("quotes").select("used_at").where("quote_id", "=", q).executeTakeFirstOrThrow()).toEqual({ used_at: null });
  });
});
