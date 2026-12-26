import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cardHoldAtBooking, cardSweep, DEBT_RETRY_HOURS, HOLD_LIFETIME_MS, setCardStripe } from "../../src/payments/rideCard.js";
import { cardPublishProblem, cardSettingsOf, holdAmountOf } from "../../src/payments/cardZone.js";
import { transferRun } from "../../src/payments/connect.js";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { CARD_JOB_LOCK, withRunLock } from "../../src/payments/cardOps.js";
import { CardDeclined, refuseLiveKeysOutsideProduction, stripeSignatureHeader, type CardIntent, type StripeApi, type StripeCardApi } from "../../src/payments/stripe.js";
import { paymentOptionsOf, supportedPaymentMethods } from "../../src/trips/finish.js";
import { newId } from "../../src/ids.js";
import { readFileSync } from "node:fs";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { drive, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

// Set-up: the bank of every driver here is approved.
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * v0.18.223 (contract.json#cardPayments; CARD-APPLEPAY, owner 2026-12-14; Stripe TEST fake). Fails on the base branch
 * (pickup-circle db860a0e): no card flows, card listed as coming_soon in every zone, no migration 0172, no routes.
 */

const HOOK = "whsec_test_card_fake";
type Call = { op: string; [k: string]: unknown };
const calls: Call[] = [];
const intents = new Map<string, CardIntent & { captured?: number }>();
let declineHold = false;
let declineCharge = false;
let declineCapture = false;
/** Deep audit C1: Stripe makes the charge but the answer is lost (a network error after the charge). */
let loseChargeAnswer = false;
/** Deep audit C1: captures of these intents fail with an outage (not a decline). */
const failCapture = new Set<string>();
/** Deep audit H3: while Stripe is called, is the trip row locked by anyone (NOWAIT)? */
let lockSeen = false;
/** Fable GO note 4: the available_on Stripe gives back on captures and charges (undefined = not said). */
let availableOn: Date | undefined;
let probe: ((paymentIntentId: string) => Promise<void>) | null = null;
let holdStatus = "requires_capture";
let captureBefore: Date | undefined;
let balance = 1_000_000_000;
const stripeHolds: Array<{ id: string; status: string; amountMinor: number; currency: string; paymentMethodId: string | null; metadata: Record<string, string>; clientSecret?: string }> = [];
let n = 0;
const card: StripeCardApi = {
  async createCustomer(i) { calls.push({ op: "customer", ...i }); return { id: `cus_${i.riderId}` }; },
  async createSetupIntent(i) { calls.push({ op: "setup", ...i }); return { id: `seti_${++n}`, clientSecret: `seti_${n}_secret` }; },
  async createEphemeralKey(i) { calls.push({ op: "ephkey", ...i }); return { secret: "ek_test_fake" }; },
  async createCustomerSession(i) { calls.push({ op: "custsession", ...i }); return { clientSecret: "cuss_test_fake" }; },
  async availableBalance() { return balance; },
  // v0.18.226 walletBinding: a wallet pm (an id naming google / apple) reads its wallet type and is on no customer.
  async setPayoutSchedule() {},
  async paymentMethod(id) {
    const walletType = id.startsWith("pm_card") || id.startsWith("pm_other") ? undefined : /gp|google/.test(id) ? "google_pay" : /ap|apple/.test(id) ? "apple_pay" : undefined;
    return { id, customerId: id.startsWith("pm_other") ? "cus_someone" : walletType ? null : `cus_${id.split("__")[1] ?? ""}`, brand: "visa", last4: "4242", ...(walletType ? { walletType } : {}) };
  },
  async detachPaymentMethod(id) { calls.push({ op: "detach", id }); },
  async hold(i) {
    calls.push({ op: "hold", ...i });
    if (declineHold) throw new CardDeclined("insufficient_funds");
    const pi = { id: `pi_${++n}`, status: holdStatus, amountMinor: i.amountMinor, clientSecret: `pi_${n}_secret`, ...(captureBefore ? { captureBefore } : {}) };
    intents.set(pi.id, pi);
    stripeMade.push({ key: i.idempotencyKey, kind: "intent", id: pi.id, status: holdStatus });
    stripeHolds.push({ id: pi.id, status: holdStatus, amountMinor: i.amountMinor, currency: i.currency, paymentMethodId: i.paymentMethodId, metadata: i.metadata, clientSecret: pi.clientSecret });
    return pi;
  },
  async capture(i) {
    calls.push({ op: "capture", ...i });
    if (probe) await probe(i.paymentIntentId);
    if (failCapture.has(i.paymentIntentId)) throw new Error("stripe outage");
    if (declineCapture) throw new CardDeclined("expired_authorization");
    return { id: i.paymentIntentId, status: "succeeded", amountMinor: i.amountMinor, ...(availableOn ? { availableOn } : {}) };
  },
  async charge(i) {
    calls.push({ op: "charge", ...i });
    if (declineCharge) throw new CardDeclined("card_declined");
    const id = `pi_${++n}`;
    stripeMade.push({ key: i.idempotencyKey, kind: "intent", id, status: "succeeded" });
    if (loseChargeAnswer) throw new Error("socket hang up");
    return { id, status: "succeeded", amountMinor: i.amountMinor };
  },
  async cancel(id) { calls.push({ op: "cancel", id }); const h = stripeHolds.find((x) => x.id === id); if (h) h.status = "canceled"; },
  async refundedOf() { return { amountRefundedMinor: 0, currency: "SEK" }; },
  async retrieveIntent(id) { const h = stripeHolds.find((x) => x.id === id); if (!h) throw new Error("no such intent"); return { ...h }; },
  async openHolds() { return stripeHolds.filter((h) => h.status === "requires_capture" || h.status === "requires_action").map((h) => ({ ...h })); },
  async createAccount(i) { calls.push({ op: "account", ...i }); return { id: `acct_${i.driverId}` }; },
  async accountLink(i) { calls.push({ op: "link", ...i }); return { url: "https://connect.stripe.test/setup/x", expiresAt: new Date("2026-12-14T12:05:00Z") }; },
  async account() { return { payoutsEnabled: false, payoutSchedule: null }; },
  async transfer(i) { calls.push({ op: "transfer", ...i }); const id = `tr_${++n}`; stripeMade.push({ key: i.transferGroup ?? i.idempotencyKey, kind: "transfer", id, status: "paid" }); return { id }; },
  async reverseTransfer(i) { calls.push({ op: "reverse", ...i }); return { id: `trr_${++n}` }; },
  async findIntentByOp(key) {
    calls.push({ op: "find_intent", key });
    const made = stripeMade.find((m) => m.key === key && m.kind === "intent");
    return made ? { id: made.id, status: made.status, amountMinor: 0, currency: "SEK", paymentMethodId: null, metadata: { op: key } } : null;
  },
  async findTransferByGroup(group) {
    calls.push({ op: "find_transfer", group });
    const made = stripeMade.find((m) => m.key === group && m.kind === "transfer");
    return made ? { id: made.id } : null;
  },
};
/** What "Stripe" made, by key (for the find calls of the outbox re-check). */
const stripeMade: Array<{ key: string; kind: "intent" | "transfer"; id: string; status: string }> = [];
const refunds: Array<{ paymentIntentId: string; amountMinor?: number | undefined; idempotencyKey: string }> = [];
const fake: StripeApi = {
  publishableKey: "pk_test_fake",
  webhookSecret: HOOK,
  async createPaymentIntent() { throw new Error("not used by card flows"); },
  async cancelPaymentIntent() {},
  // Like Stripe: one refund per idempotency key.
  async refund(i) { if (!refunds.some((x) => x.idempotencyKey === i.idempotencyKey)) refunds.push(i); return { id: `re_${i.idempotencyKey}` }; },
  card,
};

let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const ops = (op: string) => calls.filter((c) => c.op === op);
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });

async function cardSwitch(on: boolean, holdPercent = 20) {
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on, holdPercent } }));
}
async function savedCard(): Promise<string> {
  const pm = `pm_card__${rider.id}`;
  // Saved once (card saves are rate-limited per rider and hour, Fable security 4).
  const there = await sim.database.db.selectFrom("rider_cards").select("payment_method_id").where("payment_method_id", "=", pm).where("removed_at", "is", null).executeTakeFirst();
  if (there) return pm;
  const res = await rider.post("/rider/cards", { paymentMethodId: pm, consent: true });
  // Fable 2 M5: 201 SavedCard (contract).
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return pm;
}
async function bookCard(method = "card", pmId?: string): Promise<{ status: number; body: Json; quote: Json }> {
  const quotes = await rider.quote({ categoryIds: ["economy"] });
  const quote = quotes.body["quotes"][0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: method, ...(pmId ? { paymentMethodId: pmId } : {}), ...(method === "apple_pay" || method === "google_pay" ? { walletAgreement: { version: 1, accepted: true } } : {}) });
  return { status: res.status, body: res.body, quote };
}
const sweep = () => cardSweep(sim.database.db, sim.clock.now);
const endAll = () => sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
const tripRow = (tripId: string) => sim.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();

/** Test drivers 1 and 2 are members of the test company, whose own payouts wait (company_payout_stop.test.ts): out of it. */
const noCompany = (d: { id: string }) => sim.database.db.updateTable("drivers").set({ fleet_id: null }).where("driver_id", "=", d.id).execute();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake });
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
  // v0.18.226 cardTestingLimits: the declines of one test never block the rider in the next one.
  await sim.database.db.deleteFrom("card_attempt_failures").execute();
  await sim.database.db.deleteFrom("card_attempt_blocks").execute();
  calls.length = 0;
  refunds.length = 0;
  declineHold = declineCharge = declineCapture = loseChargeAnswer = lockSeen = false;
  failCapture.clear();
  probe = null;
  availableOn = undefined;
  holdStatus = "requires_capture";
  captureBefore = undefined;
  balance = 1_000_000_000;
  for (const h of stripeHolds) h.status = "canceled";
  // Earlier tests' trips: ended and settled, their debts paid, so each test sees only its own.
  await sim.database.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.database.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await sim.database.db.updateTable("rider_card_debts").set({ status: "paid" }).where("status", "<>", "paid").execute();
});

describe("1 zone gate (RULED-HIDE-PAYMENTS fixed first)", () => {
  it("card / Apple Pay never listed: switch off, no cardPayments, a cash-only country (TN), or no Stripe card flows", () => {
    const doc = { paymentMethods: ["cash", "card", "apple_pay"] };
    const all = ["cash", "card", "apple_pay"];
    expect(paymentOptionsOf(doc, all, "SE")).toEqual([{ method: "cash", status: "available" }]);
    expect(paymentOptionsOf({ ...doc, cardPayments: { on: false } }, all, "SE")).toEqual([{ method: "cash", status: "available" }]);
    expect(paymentOptionsOf({ ...doc, cardPayments: { on: true } }, all, "TN")).toEqual([{ method: "cash", status: "available" }]);
    expect(paymentOptionsOf({ ...doc, cardPayments: { on: true } }, all, "SE").map((o) => o.status)).toEqual(["available", "available", "available"]);
    expect(paymentOptionsOf({ ...doc, cardPayments: { on: true } }, supportedPaymentMethods([], () => undefined, false), "SE").map((o) => o.status)).toEqual(["available", "coming_soon", "coming_soon"]);
    expect(supportedPaymentMethods([], () => undefined, false)).toEqual(["cash"]);
    expect(supportedPaymentMethods(["apple_pay"], () => undefined, true)).toEqual(["cash", "card", "google_pay"]);
    expect(cardSettingsOf({ cardPayments: { on: true, holdPercent: 101 } }, "SE")).toEqual({ on: true, holdPercent: 20 });
    expect(cardPublishProblem({ cardPayments: { on: true } }, "TN")).toBe("card_payments_cash_only");
    expect(cardPublishProblem({ cardPayments: { on: false } }, "TN")).toBeNull();
  });
  it("fixtures/card_payments.json: the hold amounts and the served cases", () => {
    const fx = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/card_payments.json`, "utf8")) as { holds: Array<{ price: number; holdPercent: number; hold: number }>; served: Array<{ country: string; on: boolean; adminMethods: string[]; serverTakes: string[]; available: string[] }> };
    for (const h of fx.holds) expect(holdAmountOf(h.price, h.holdPercent)).toBe(h.hold);
    for (const s of fx.served) expect(paymentOptionsOf({ paymentMethods: s.adminMethods, cardPayments: { on: s.on } }, s.serverTakes, s.country).filter((o) => o.status === "available").map((o) => o.method)).toEqual(s.available);
  });
  it("served config: switch off = cash only + cardPayments { on false, holdPercent 20 }; booking by card = payment_method_not_available", async () => {
    await cardSwitch(false);
    const served = (await rider.get("/rider/config?zoneId=Z001")).body;
    expect(served["paymentOptions"]).toEqual([{ method: "cash", status: "available" }]);
    expect(served["cardPayments"]).toEqual({ on: false, holdPercent: 20 });
    const res = await bookCard("card", "pm_x");
    expect(res.status).toBe(400);
    expect(res.body["reason"]).toBe("payment_method_not_available");
    expect(ops("hold")).toEqual([]);
  });
});

describe("2-3 hold at booking", () => {
  it("switch on: card + Apple Pay available; the hold is price + 20 % (manual capture, one key per trip)", async () => {
    await cardSwitch(true);
    const served = (await rider.get("/rider/config?zoneId=Z001")).body;
    expect(served["paymentOptions"]).toEqual([{ method: "cash", status: "available" }, { method: "card", status: "available" }, { method: "apple_pay", status: "available" }]);
    const pm = await savedCard();
    const { status, body, quote } = await bookCard("card", pm);
    expect(status, JSON.stringify(body)).toBe(201);
    const price = quote["total"]["amountMinor"] as number;
    expect(ops("hold")).toEqual([expect.objectContaining({ amountMinor: Math.ceil((price * 120) / 100), currency: "SEK", paymentMethodId: pm, idempotencyKey: expect.stringMatching(new RegExp(`^ride_hold:quote:${quote["quoteId"]}:`)) })]);
    const row = await tripRow(body["tripId"]);
    expect(row).toMatchObject({ card_state: "held", payment_status: "authorized", hold_amount_minor: String(Math.ceil((price * 120) / 100)) });
    expect(row.hold_expires_at!.getTime()).toBe(sim.clock.now.getTime() + HOLD_LIFETIME_MS);
  });
  it("a refused hold is 402 payment_declined and books nothing", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    const before = await sim.database.db.selectFrom("trips").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow();
    declineHold = true;
    const res = await bookCard("card", pm);
    expect(res.status).toBe(402);
    expect(res.body["reason"]).toBe("payment_declined");
    const after = await sim.database.db.selectFrom("trips").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow();
    expect(after.n).toBe(before.n);
  });
  it("a card not saved by this rider is refused (card_not_found); Apple Pay takes the wallet's payment method", async () => {
    await cardSwitch(true);
    expect((await bookCard("card", "pm_unknown")).body["reason"]).toBe("card_not_found");
    const apple = await bookCard("apple_pay", "pm_applepay_token");
    expect(apple.status, JSON.stringify(apple.body)).toBe(201);
  });
  it("a hold about to end before a booked ride is renewed (new hold first, then the old one is cancelled)", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    const old = (await tripRow(body["tripId"])).payment_intent_id;
    await sim.database.db.updateTable("trips").set({ driver_id: driver.id, hold_expires_at: new Date(sim.clock.now.getTime() + 60_000) }).where("trip_id", "=", body["tripId"]).execute();
    calls.length = 0;
    expect((await sweep()).renewed).toBe(1);
    expect(ops("hold")).toHaveLength(1);
    expect(ops("cancel")).toEqual([{ op: "cancel", id: old }]);
    expect((await tripRow(body["tripId"])).payment_intent_id).not.toBe(old);
  });
});

describe("4 capture at the end; 9 cashToCollect 0", () => {
  async function rideToEnd(): Promise<{ tripId: string; fare: number }> {
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    const tripId = body["tripId"] as string;
    await sim.tick();
    const offer = await driver.offerFor(tripId);
    expect(offer?.["cashToCollect"] ?? sek(0)).toEqual(sek(0));
    expect((await driver.accept(offer!)).status).toBe(200);
    await drive(driver, tripId, "in_trip");
    const dView = await driver.trip(tripId);
    expect(dView["paymentMethod"]).toBe("card");
    expect(dView["cashToCollect"] ?? sek(0)).toEqual(sek(0));
    await sim.advance(60);
    await driver.moveTo(PLACES.medborgar);
    await sim.advance(17 * 60);
    await driver.moveTo(PLACES.medborgar);
    const done = await driver.command(tripId, "complete");
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body["cashToCollect"] ?? sek(0)).toEqual(sek(0));
    return { tripId, fare: Number((await tripRow(tripId)).fare_minor) };
  }
  it("final ≤ hold: capture the final price (the rest is released)", async () => {
    const { tripId, fare } = await rideToEnd();
    calls.length = 0;
    expect((await sweep()).settled).toBe(1);
    expect(ops("capture")).toEqual([expect.objectContaining({ amountMinor: fare, idempotencyKey: `ride_capture:${tripId}` })]);
    expect(ops("charge")).toEqual([]);
    expect(await tripRow(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: String(fare) });
    // A second run changes nothing.
    calls.length = 0;
    expect((await sweep()).settled).toBe(0);
  });
  it("final > hold: capture the hold, charge the difference off-session; refused = card debt (NOT blocking)", async () => {
    const { tripId, fare } = await rideToEnd();
    await sim.database.db.updateTable("trips").set({ hold_amount_minor: fare - 500 }).where("trip_id", "=", tripId).execute();
    declineCharge = true;
    calls.length = 0;
    await sweep();
    expect(ops("capture")).toEqual([expect.objectContaining({ amountMinor: fare - 500 })]);
    expect(ops("charge")).toEqual([expect.objectContaining({ amountMinor: 500, idempotencyKey: `ride_extra:${tripId}:500` })]);
    expect((await tripRow(tripId)).card_state).toBe("debt");
    const debt = await sim.database.db.selectFrom("rider_card_debts").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    expect(debt).toMatchObject({ amount_minor: "500", status: "open", retries: 0 });
    expect((await rider.get("/rider/card-debts")).body["debts"]).toEqual(expect.arrayContaining([expect.objectContaining({ tripId, amount: sek(500), status: "open" })]));
    // 5 debtNoBlock: the card debt is not the wallet debt; paying in the car is still allowed.
    const cash = await rider.book();
    expect(cash.res.status).toBe(201);
  });
  it("final > hold, the extra charge works: both captured", async () => {
    const { tripId, fare } = await rideToEnd();
    await sim.database.db.updateTable("trips").set({ hold_amount_minor: fare - 300 }).where("trip_id", "=", tripId).execute();
    calls.length = 0;
    await sweep();
    expect(ops("charge")).toEqual([expect.objectContaining({ amountMinor: 300 })]);
    expect(await tripRow(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: String(fare) });
  });
  it("free cancel: the hold is cancelled (released), nothing captured", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    expect((await rider.command(body["tripId"], "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    calls.length = 0;
    await sweep();
    expect(ops("capture")).toEqual([]);
    expect(ops("cancel")).toHaveLength(1);
    expect((await tripRow(body["tripId"])).card_state).toBe("released");
  });
  it("cancel / no-show fee: the REAL no-show captures only the fee from the card hold (never a wallet debt), the rest released", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    const tripId = body["tripId"] as string;
    await sim.tick();
    const offer = await driver.offerFor(tripId);
    expect((await driver.accept(offer!)).status).toBe(200);
    await drive(driver, tripId, "arrived");
    await sim.advance(6 * 60);
    const res = await driver.command(tripId, "no-show", { reasonCode: "rider_no_show" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const fee = Number((res.body["cancellation"] as Json)["fee"]["amountMinor"]);
    expect(fee).toBeGreaterThan(0);
    expect(res.body["cancellation"]).toMatchObject({ feeStatus: "paid" });
    // Never into the wallet: the rider owes nothing outside the card.
    expect(await sim.database.db.selectFrom("rider_fees").select(["status"]).where("trip_id", "=", tripId).execute()).toEqual([{ status: "paid" }]);
    expect(await sim.database.db.selectFrom("wallet_entries").selectAll().where("trip_id", "=", tripId).execute()).toEqual([]);
    calls.length = 0;
    await sweep();
    expect(ops("capture")).toEqual([expect.objectContaining({ amountMinor: fee, idempotencyKey: `ride_capture:${tripId}` })]);
    expect(ops("charge")).toEqual([]);
    expect(await tripRow(tripId)).toMatchObject({ card_state: "captured", card_captured_minor: String(fee) });
  });
});

describe("5 debt retries (v0.18.228: daily, replacing 1 h / 24 h / 72 h), then the next payment; never twice", () => {
  it("v0.18.228 daily tries (zone maxTries 3 here) with one key per try; after the third: next_payment, charged with the next card ride", async () => {
    // The old schedule stays exported (Rule 21) but nothing uses it any more (contract.json#debtWallet.dailyRetry).
    expect(DEBT_RETRY_HOURS).toEqual([1, 24, 72]);
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 3 } }));
    const t0 = sim.clock.now;
    const db = sim.database.db;
    const tripId = (await rider.book()).tripId;
    await db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: t0 }).where("trip_id", "=", tripId).execute();
    const debtId = newId("cdb", t0.getTime());
    await db.insertInto("rider_card_debts").values({ debt_id: debtId, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: `pm_card__${rider.id}`, retries: 0, next_retry_at: new Date(t0.getTime() + 3_600_000), status: "open", created_at: t0, paid_at: null }).execute();
    declineCharge = true;
    const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);
    const run = (when: Date) => cardSweep(db, when);
    expect((await run(at(0.5))).retried).toBe(0);
    expect((await run(at(23))).retried).toBe(0); // v0.18.228: the first daily try is 24 h after the debt
    await run(at(24));
    await run(at(24)); // same moment again: not due any more, no second charge
    await run(at(48));
    await run(at(72));
    expect(ops("charge").filter((c) => (c["metadata"] as Record<string, string>)["debtId"] === debtId).map((c) => c["idempotencyKey"])).toEqual([`card_debt:${debtId}:0`, `card_debt:${debtId}:1`, `card_debt:${debtId}:2`]);
    // v0.18.228: tries are rows (rider_card_debt_tries), the old retries column stays 0; stop_reason max_tries.
    expect(await db.selectFrom("rider_card_debts").selectAll().where("debt_id", "=", debtId).executeTakeFirstOrThrow()).toMatchObject({ status: "next_payment", retries: 0, next_retry_at: null, stop_reason: "max_tries" });
    expect((await db.selectFrom("rider_card_debt_tries").select("n").where("debt_id", "=", debtId).execute()).map((r) => r.n)).toEqual([1, 2, 3]);
    // Not in the wallet: maxRiderDebt / rider_debt_above_max never sees it.
    const wallet = await db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).where("currency", "=", "SEK").executeTakeFirst();
    expect(Number(wallet?.balance_minor ?? 0)).toBeGreaterThanOrEqual(0);
    // The next card ride takes it.
    declineCharge = false;
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    await db.updateTable("trips").set({ status: "no_show", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 1000, wallet_applied_minor: 0 }).where("trip_id", "=", body["tripId"]).execute();
    calls.length = 0;
    await sweep();
    // v0.18.228 (debtWallet.nextRide): the next ride's try uses the debt's next key (3 tries made: :3).
    expect(ops("charge")).toEqual([expect.objectContaining({ amountMinor: 700, idempotencyKey: `card_debt:${debtId}:3` })]);
    expect((await db.selectFrom("rider_card_debts").select("status").where("debt_id", "=", debtId).executeTakeFirstOrThrow()).status).toBe("paid");
  });
});

describe("6 saved cards: Stripe customer + SetupIntent; only ids, brand, last 4", () => {
  it("setup-intent, save, list, remove (kept with removed_at)", async () => {
    const setup = await rider.post("/rider/cards/setup-intent", {});
    expect(setup.status, JSON.stringify(setup.body)).toBe(200);
    expect(setup.body).toMatchObject({ clientSecret: expect.stringMatching(/^seti_/), customerId: `cus_${rider.id}`, customerSessionClientSecret: "cuss_test_fake", publishableKey: "pk_test_fake", consentText: expect.stringMatching(/charge it|debitera/) });
    expect(ops("setup")).toEqual([expect.objectContaining({ metadata: { riderId: rider.id, ip: expect.any(String) } })]);
    expect((await rider.post("/rider/cards", { paymentMethodId: "pm_noconsent" })).status).toBe(400);
    const pm = await savedCard();
    expect((await rider.post("/rider/cards", { paymentMethodId: "pm_other_x", consent: true })).body["reason"]).toBe("card_not_found");
    const list = (await rider.get("/rider/cards")).body["cards"] as Json[];
    expect(list.find((c) => c["paymentMethodId"] === pm)).toEqual({ paymentMethodId: pm, brand: "visa", last4: "4242", expMonth: expect.any(Number), expYear: expect.any(Number), createdAt: expect.any(String) });
    const cols = await sim.database.pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'rider_cards' ORDER BY ordinal_position`);
    expect(cols.rows.map((r) => r.column_name)).toEqual(["payment_method_id", "rider_id", "brand", "last4", "created_at", "removed_at", "consent_text", "consent_at", "exp_month", "exp_year"]);
    expect(await sim.database.db.selectFrom("rider_cards").select(["consent_text", "consent_at"]).where("payment_method_id", "=", pm).executeTakeFirstOrThrow()).toMatchObject({ consent_text: expect.stringMatching(/charge it|debitera/), consent_at: expect.any(Date) });
    const del = await rider.send("DELETE", `/rider/cards/${pm}`);
    expect(del.status).toBe(204);
    expect(ops("detach")).toEqual([{ op: "detach", id: pm }]);
    expect(((await rider.get("/rider/cards")).body["cards"] as Json[]).some((c) => c["paymentMethodId"] === pm)).toBe(false);
    expect(await sim.database.db.selectFrom("rider_cards").select("removed_at").where("payment_method_id", "=", pm).executeTakeFirst()).toBeTruthy();
    await savedCard(); // added again: back
  });
});

describe("7 Connect Express: payout account, held balance, weekly transfer", () => {
  it("no bank: none + heldBalance; onboarding makes the account once; active: pending payouts transferred less cash owes, once", async () => {
    const db = sim.database.db;
    const first = (await driver.get("/driver/payout-account")).body;
    expect(first).toMatchObject({ status: "none", nextPayoutAt: null });
    const link = await driver.post("/driver/payout-account/onboarding-link", {});
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    expect(link.body).toEqual({ url: "https://connect.stripe.test/setup/x", expiresAt: "2026-12-14T12:05:00.000Z" });
    await driver.post("/driver/payout-account/onboarding-link", {});
    expect(ops("account")).toHaveLength(1);
    expect((await driver.get("/driver/payout-account")).body["status"]).toBe("pending");
    // A pending weekly payout (card rides less cash) is kept while the account is pending.
    const payoutId = newId("pyt", sim.clock.now.getTime());
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 30000, lines: JSON.stringify([]), trip_count: 1, source: "weekly", status: "pending", period_start: new Date("2026-10-19T00:00:00Z"), period_end: new Date("2026-10-26T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    const held = (await driver.get("/driver/payout-account")).body;
    expect(held["heldBalance"]["amountMinor"]).toBeGreaterThanOrEqual(30000);
    expect(await transferRun(db, sim.clock.now)).toBe(0);
    // Stripe says payouts are on (account.updated webhook, signed, once).
    const event = JSON.stringify({ id: "evt_acct_1", type: "account.updated", livemode: false, data: { object: { id: `acct_${driver.id}`, payouts_enabled: true } } });
    const hook = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(event, HOOK, sim.clock.now) }, payload: event });
    expect(hook.statusCode).toBe(200);
    expect((await driver.get("/driver/payout-account")).body).toMatchObject({ status: "active", heldBalance: sek(0) });
    calls.length = 0;
    expect(await transferRun(db, sim.clock.now)).toBeGreaterThanOrEqual(1);
    const t = ops("transfer").find((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId)!;
    expect(t).toMatchObject({ destination: `acct_${driver.id}`, idempotencyKey: `card_payout:${payoutId}` });
    expect(t["amountMinor"] as number).toBeLessThanOrEqual(30000);
    expect((await db.selectFrom("payouts").select(["status", "paid_by"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow())).toEqual({ status: "paid", paid_by: "stripe_connect" });
    calls.length = 0;
    await transferRun(db, sim.clock.now);
    expect(ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId)).toEqual([]);
  });
});

describe("8 webhooks and refunds; 10 keys", () => {
  it("a ride hold's Stripe event touches no fee / invoice row; a repeated event id changes nothing", async () => {
    const event = JSON.stringify({ id: "evt_pi_ride", type: "payment_intent.succeeded", livemode: false, data: { object: { id: "pi_1", amount: 100, currency: "sek" } } });
    for (let i = 0; i < 2; i++) {
      const res = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(event, HOOK, sim.clock.now) }, payload: event });
      expect(res.statusCode).toBe(200);
    }
    expect(await sim.database.db.selectFrom("stripe_payments").selectAll().execute()).toEqual([]);
    const bad = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=00" }, payload: event });
    expect(bad.statusCode).toBe(400);
  });
  it("an admin refund of a captured card trip refunds the card part (one key per refund)", async () => {
    const tripId = (await rider.book()).tripId;
    await sim.database.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: 20000, payment_intent_id: "pi_refund_me", card_state: "captured", card_captured_minor: 20000 }).where("trip_id", "=", tripId).execute();
    const version = (await owner.trip(tripId))["version"];
    const res = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(5000), reason: "test refund", expectedVersion: version });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    // Fable 2 M1 / M10: queued in the refund's transaction, sent by the card job (no transaction open).
    expect(refunds).toEqual([]);
    await sweep();
    expect(refunds).toEqual([expect.objectContaining({ paymentIntentId: "pi_refund_me", amountMinor: 5000, idempotencyKey: `card_refund:${tripId}:pi_refund_me:1` })]);
  });
  it("a live secret key outside production refuses to start; production takes it", () => {
    expect(() => refuseLiveKeysOutsideProduction({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "sk_live_FAKE" })).toThrow(/refused to start/);
    expect(() => refuseLiveKeysOutsideProduction({ MOVERA_ENV: "development", STRIPE_SECRET_KEY: "sk_live_FAKE" })).toThrow();
    expect(() => refuseLiveKeysOutsideProduction({ MOVERA_ENV: "production", STRIPE_SECRET_KEY: "sk_live_FAKE" })).not.toThrow();
    expect(() => refuseLiveKeysOutsideProduction({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_FAKE" })).not.toThrow();
  });
  it("without Stripe card flows: onboarding 503 payout_onboarding_unavailable, booking hold 503", async () => {
    setCardStripe(null);
    try {
      const res = await driver.post("/driver/payout-account/onboarding-link", {});
      expect(res.status).toBe(503);
      expect(res.body["reason"]).toBe("payout_onboarding_unavailable");
      await expect(sim.database.db.transaction().execute((trx) => cardHoldAtBooking(trx, { tripId: "trp_x", riderId: rider.id, zoneId: "Z001", method: "card", paymentMethodId: "pm_x", currency: "SEK", amountMinor: 100 }, sim.clock.now, undefined, sim.database.db))).rejects.toMatchObject({ options: { reason: "payments_unavailable" } });
    } finally {
      setCardStripe(fake);
    }
  });
});

describe("Fable fixes 2026-12-14", () => {
  it("(1) 3-D Secure at booking: 402 payment_action_required with the client secret, nothing booked; the second POST /trips adopts the hold", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    holdStatus = "requires_action";
    const first = await bookCard("card", pm);
    expect(first.status).toBe(402);
    expect(first.body["reason"]).toBe("payment_action_required");
    const piId = (first.body["details"] as string[]).find((d) => d.startsWith("paymentIntentId:"))!.split(":")[1]!;
    // Fable security 6: never the secret in the error; the app reads it from its own intent.
    expect(JSON.stringify(first.body)).not.toContain("secret");
    expect((await rider.get(`/rider/cards/intents/${piId}`)).body).toEqual({ paymentIntentId: piId, clientSecret: `${piId}_secret`, status: "requires_action", publishableKey: "pk_test_fake" }); // v0.18.228 (Fable step-8 G1, updated, not removed): + the PUBLIC key
    const otherRider = await sim.rider(2);
    expect((await otherRider.get(`/rider/cards/intents/${piId}`)).status).toBe(404);
    expect(ops("cancel")).toEqual([]);
    // The rider finished the bank's check in Stripe's sheet: the intent is held now.
    stripeHolds.find((h) => h.id === piId)!.status = "requires_capture";
    holdStatus = "requires_capture";
    calls.length = 0;
    const second = await bookCard("card", piId);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(ops("hold")).toEqual([]);
    expect(await tripRow(second.body["tripId"])).toMatchObject({ payment_intent_id: piId, payment_method_id: pm, card_state: "held" });
    // The same intent never books a second ride.
    await endAll();
    expect((await bookCard("card", piId)).body["reason"]).toBe("payment_declined");
  });
  it("(2) an error after the hold rolls the booking back and cancels the hold at once; the orphan sweep cancels holds with no trip", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    await sim.database.pool.query(`CREATE OR REPLACE FUNCTION card_test_fail() RETURNS trigger AS $$ BEGIN IF NEW.payment_method = 'card' AND NEW.status = 'requested' THEN RAISE EXCEPTION 'forced failure after the hold'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await sim.database.pool.query(`CREATE TRIGGER card_test_fail BEFORE UPDATE ON trips FOR EACH ROW EXECUTE FUNCTION card_test_fail()`);
    try {
      const res = await bookCard("card", pm);
      expect(res.status).toBe(500);
      const held = ops("hold")[0]!;
      // Fable final review (M10): the hold is placed before the booking transaction, keyed by the quote.
      const pi = stripeHolds.find((h) => h.metadata["quoteId"] === (held["metadata"] as Record<string, string>)["quoteId"])!;
      expect(ops("cancel")).toEqual([{ op: "cancel", id: pi.id }]);
    } finally {
      await sim.database.pool.query(`DROP TRIGGER card_test_fail ON trips; DROP FUNCTION card_test_fail()`);
    }
    // A hold left at Stripe with no trip (e.g. the commit failed): cancelled by the sweep.
    stripeHolds.push({ id: "pi_orphan", status: "requires_capture", amountMinor: 100, currency: "SEK", paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: "trp_gone", riderId: rider.id } });
    const { cancelOrphanHolds } = await import("../../src/payments/rideCard.js");
    calls.length = 0;
    expect(await cancelOrphanHolds(sim.database.db, sim.clock.now)).toBe(1);
    expect(ops("cancel")).toEqual([{ op: "cancel", id: "pi_orphan" }]);
  });
  it("(3) a payout of a driver with an active Connect account: admin Mark as paid is 409; transferred once", async () => {
    const db = sim.database.db;
    const payoutId = newId("pyt", sim.clock.now.getTime() + 1);
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 1200, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: new Date("2026-10-12T00:00:00Z"), period_end: new Date("2026-10-13T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    const res = await owner.post(`/admin/payouts/${payoutId}/paid`, {});
    expect(res.status).toBe(409);
    expect(res.body["reason"]).toBe("paid_by_card_transfer");
    calls.length = 0;
    await Promise.all([0, 1].map(() => transferRun(db, sim.clock.now)));
    expect(ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId)).toHaveLength(1);
    expect(await db.selectFrom("card_transfers").select("transfer_id").where("payout_id", "=", payoutId).execute()).toHaveLength(1);
  });
  it("(3b) the card job runs one copy at a time: a run lock held elsewhere = this run skipped, nothing sent; two timer runs at once = one transfer", async () => {
    const db = sim.database.db;
    const payoutId = newId("pyt", sim.clock.now.getTime() + 2);
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 1300, lines: JSON.stringify([]), trip_count: 1, source: "manual", status: "pending", period_start: new Date("2026-10-13T00:00:00Z"), period_end: new Date("2026-10-14T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    calls.length = 0;
    const mine = () => ops("transfer").filter((c) => (c["metadata"] as Record<string, string>)["payoutId"] === payoutId);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const other = withRunLock(db, CARD_JOB_LOCK, async () => { entered(); await held; });
    await inside;
    try {
      expect(await cardJobRun(db, sim.clock.now)).toBe(false);
      expect(await transferRun(db, sim.clock.now)).toBe(0);
      expect(mine()).toEqual([]);
    } finally {
      release();
      await other;
    }
    const runs = await Promise.all([0, 1, 2].map(() => cardJobRun(db, sim.clock.now)));
    expect(runs.filter(Boolean).length).toBeGreaterThanOrEqual(1);
    expect(mine()).toHaveLength(1);
    expect(await db.selectFrom("card_transfers").select("transfer_id").where("payout_id", "=", payoutId).execute()).toHaveLength(1);
  });

  it("(4) cash and card rides in the same week: transfer = the payout (card share less this week's cash) less OLDER owes only", async () => {
    const db = sim.database.db;
    const { makePayouts } = await import("../../src/admin/payouts.js");
    const other = await sim.driver(1, null);
    await noCompany(other);
    await db.insertInto("driver_payout_accounts").values({ driver_id: other.id, account_id: `acct_${other.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
    const t1 = (await rider.book()).tripId;
    await endAll();
    const t2 = (await rider.book()).tripId;
    await endAll();
    const at = new Date("2026-10-21T12:00:00Z");
    // Card ride: 8000 to him, no cash. Cash ride: 8000 to him, he took 10000 cash (owes 2000 commission) — same week.
    await db.insertInto("earnings_entries").values([
      { entry_id: newId("ern", 1), driver_id: other.id, trip_id: t1, kind: "trip", currency: "SEK", amount_minor: 8000, gross_minor: 10000, commission_minor: 2000, cash_minor: 0, at },
      { entry_id: newId("ern", 2), driver_id: other.id, trip_id: t2, kind: "trip", currency: "SEK", amount_minor: 8000, gross_minor: 10000, commission_minor: 2000, cash_minor: 10000, at },
    ] as never).execute();
    const made = await db.transaction().execute((trx) => makePayouts(trx, { driverId: other.id, from: new Date("2026-10-19T00:00:00Z"), to: new Date("2026-10-26T00:00:00Z"), source: "weekly", by: null }, sim.clock.now));
    expect(made.map((p) => Number(p.amount_minor))).toEqual([6000]);
    calls.length = 0;
    await transferRun(db, sim.clock.now);
    expect(ops("transfer").filter((c) => c["destination"] === `acct_${other.id}`).map((c) => c["amountMinor"])).toEqual([6000]);
    // An OLDER week he still owes 1500: taken from the next payout, once.
    await db.insertInto("payouts").values({ payout_id: newId("pyt", 5), driver_id: other.id, zone_id: "Z001", currency: "SEK", amount_minor: -1500, lines: JSON.stringify([]), trip_count: 1, source: "weekly", status: "pending", period_start: new Date("2026-10-05T00:00:00Z"), period_end: new Date("2026-10-12T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await db.insertInto("payouts").values({ payout_id: newId("pyt", 6), driver_id: other.id, zone_id: "Z001", currency: "SEK", amount_minor: 5000, lines: JSON.stringify([]), trip_count: 1, source: "weekly", status: "pending", period_start: new Date("2026-10-26T00:00:00Z"), period_end: new Date("2026-11-02T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    calls.length = 0;
    await transferRun(db, sim.clock.now);
    expect(ops("transfer").filter((c) => c["destination"] === `acct_${other.id}`).map((c) => c["amountMinor"])).toEqual([3500]);
  });
  it("(7) the webhook leaves rider_fee / driver_invoice alone: a ride event with a fee row present changes nothing", async () => {
    const db = sim.database.db;
    await db.insertInto("stripe_payments").values({ payment_intent_id: "pi_fee_keep", purpose: "rider_fee", subject_id: rider.id, ref_id: "trp_fee", currency: "SEK", amount_minor: 6500, status: "requires_payment", client_secret: "x", refund_id: null, created_at: sim.clock.now, paid_at: null, refunded_at: null }).execute();
    const before = await db.selectFrom("stripe_payments").selectAll().execute();
    for (const [id, type] of [["evt_r1", "payment_intent.amount_capturable_updated"], ["evt_r2", "payment_intent.succeeded"], ["evt_r3", "payment_intent.canceled"]] as const) {
      const event = JSON.stringify({ id, type, livemode: false, data: { object: { id: "pi_ride_x", amount: 100, currency: "sek" } } });
      expect((await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(event, HOOK, sim.clock.now) }, payload: event })).statusCode).toBe(200);
    }
    expect(await db.selectFrom("stripe_payments").selectAll().execute()).toEqual(before);
  });
});

describe("Fable money fixes 2", () => {
  it("(1) a refund whose transaction fails after the Stripe call and is tried again refunds the card once (stable key, call last)", async () => {
    const tripId = (await rider.book()).tripId;
    await sim.database.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: 20000, payment_intent_id: "pi_refund_twice", card_state: "captured", card_captured_minor: 20000 }).where("trip_id", "=", tripId).execute();
    // The first commit fails (a deferred check at commit, after the Stripe call), the retry goes through.
    await sim.database.pool.query(`CREATE SEQUENCE card_test_once;
      CREATE OR REPLACE FUNCTION card_test_commit_fail() RETURNS trigger AS $$ BEGIN IF nextval('card_test_once') = 1 THEN RAISE EXCEPTION 'commit failed'; END IF; RETURN NULL; END $$ LANGUAGE plpgsql;
      CREATE CONSTRAINT TRIGGER card_test_commit_fail AFTER INSERT ON refunds DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION card_test_commit_fail();`);
    try {
      refunds.length = 0;
      const version = (await owner.trip(tripId))["version"];
      const first = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(5000), reason: "test refund", expectedVersion: version });
      expect(first.status).toBeGreaterThanOrEqual(500);
      const second = await owner.post(`/admin/trips/${tripId}/refund`, { amount: sek(5000), reason: "test refund", expectedVersion: version });
      expect(second.status, JSON.stringify(second.body)).toBeLessThan(300);
      await sweep();
      await sweep();
      expect(refunds).toEqual([expect.objectContaining({ paymentIntentId: "pi_refund_twice", amountMinor: 5000, idempotencyKey: `card_refund:${tripId}:pi_refund_twice:1` })]);
      expect((await sim.database.db.selectFrom("refunds").select("refund_id").where("trip_id", "=", tripId).execute()).length).toBe(1);
    } finally {
      await sim.database.pool.query(`DROP TRIGGER card_test_commit_fail ON refunds; DROP FUNCTION card_test_commit_fail(); DROP SEQUENCE card_test_once;`);
    }
  });
  it("(2) the leftover-hold list reads every page (250 intents, starting_after)", async () => {
    const { stripeFromEnv } = await import("../../src/payments/stripe.js");
    const all = Array.from({ length: 250 }, (_, i) => ({ id: `pi_p${String(i).padStart(3, "0")}`, status: i % 2 ? "requires_capture" : "succeeded", amount: 100, currency: "sek", payment_method: "pm_x", metadata: { purpose: "ride_fare" } }));
    const asked: string[] = [];
    const fetcher = (async (url: string) => {
      asked.push(url);
      const after = new URL(url).searchParams.get("starting_after");
      const start = after ? all.findIndex((p) => p.id === after) + 1 : 0;
      const data = all.slice(start, start + 100);
      return new Response(JSON.stringify({ data, has_more: start + 100 < all.length }), { status: 200 });
    }) as unknown as typeof fetch;
    const s = stripeFromEnv({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_FAKE", STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE" }, fetcher)!;
    const holds = await s.card!.openHolds({ createdAfter: new Date(0), createdBefore: new Date() });
    expect(asked).toHaveLength(3);
    expect(holds).toHaveLength(125);
    expect(holds.at(-1)!.id).toBe("pi_p249");
  });
  it("(3) two bookings claiming the same 3-D Secure hold at once: one books, the other is 402 payment_declined", async () => {
    const db = sim.database.db;
    const { insertTrip } = await import("../support/seed.js");
    const pi = "pi_race_1";
    stripeHolds.push({ id: pi, status: "requires_capture", amountMinor: 999_999, currency: "SEK", paymentMethodId: "pm_race", metadata: { purpose: "ride_fare", riderId: rider.id } });
    // v0.18.226 walletBinding: the adopted hold's card is one of her saved cards.
    await db.insertInto("rider_cards").values({ payment_method_id: "pm_race", rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null }).onConflict((oc) => oc.column("payment_method_id").doNothing()).execute();
    const ids = [await insertTrip(db, rider.id, { status: "cancelled_by_admin" }), await insertTrip(db, rider.id, { status: "cancelled_by_admin" })];
    await db.updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "in", ids).execute();
    await cardSwitch(true);
    const results = await Promise.allSettled(ids.map((tripId) => db.transaction().execute((trx) => cardHoldAtBooking(trx, { tripId, riderId: rider.id, zoneId: "Z001", method: "card", paymentMethodId: pi, currency: "SEK", amountMinor: 1000 }, sim.clock.now, undefined, sim.database.db))));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 402, options: { reason: "payment_declined" } });
    expect((await db.selectFrom("trips").select("trip_id").where("payment_intent_id", "=", pi).execute()).length).toBe(1);
  });
});

describe("Fable security research fixes", () => {
  const hook = (body: object, secret = HOOK, url = "/api/v1/webhooks/stripe") => {
    const raw = JSON.stringify({ livemode: false, ...body });
    return sim.app.inject({ method: "POST", url, headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, secret, sim.clock.now) }, payload: raw });
  };
  it("(1, 2, 9, 12) the hold form: off-session saved, capture_before read back, MOVERA RIDE, keyed cancel", async () => {
    const { stripeFromEnv } = await import("../../src/payments/stripe.js");
    const sent: Array<{ url: string; body: string; key: string | null }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      sent.push({ url, body: String(init.body ?? ""), key: headers["idempotency-key"] ?? null });
      return new Response(JSON.stringify({ id: "pi_h", status: "requires_capture", amount: 120, latest_charge: { payment_method_details: { card: { capture_before: 1_800_000_000 } } } }), { status: 200 });
    }) as unknown as typeof fetch;
    const s = stripeFromEnv({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_FAKE", STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE" }, fetcher)!;
    const held = await s.card!.hold({ amountMinor: 120, currency: "SEK", customerId: "cus_1", paymentMethodId: "pm_1", metadata: { purpose: "ride_fare" }, idempotencyKey: "ride_hold:t" });
    const form = new URLSearchParams(sent[0]!.body);
    expect(form.get("setup_future_usage")).toBe("off_session");
    expect(form.get("capture_method")).toBe("manual");
    expect(form.get("statement_descriptor_suffix")).toBe("RIDE");
    expect(form.get("expand[]")).toBe("latest_charge");
    expect(held.captureBefore).toEqual(new Date(1_800_000_000_000));
    await s.card!.cancel("pi_h");
    expect(sent[1]!.key).toBe("cancel:pi_h");
  });
  it("(2) the hold ends at capture_before; a booked ride gets ONE new hold about a day before pickup", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    captureBefore = new Date(sim.clock.now.getTime() + 5 * 86_400_000);
    const { body } = await bookCard("card", pm);
    const tripId = body["tripId"] as string;
    expect((await tripRow(tripId)).hold_expires_at).toEqual(captureBefore);
    const db = sim.database.db;
    // A booked ride 3 days away whose hold ends in 2 days: nothing yet (no chain of renewals).
    await db.updateTable("trips").set({ kind: "scheduled", scheduled_at: new Date(sim.clock.now.getTime() + 3 * 86_400_000), hold_expires_at: new Date(sim.clock.now.getTime() + 2 * 86_400_000) }).where("trip_id", "=", tripId).execute();
    calls.length = 0;
    expect((await sweep()).renewed).toBe(0);
    // About a day before pickup: one new hold, then no more.
    // (its hold ends 25 h from now: it would not cover a pickup in 20 h plus the ride)
    await db.updateTable("trips").set({ scheduled_at: new Date(sim.clock.now.getTime() + 20 * 3_600_000), hold_expires_at: new Date(sim.clock.now.getTime() + 25 * 3_600_000) }).where("trip_id", "=", tripId).execute();
    captureBefore = new Date(sim.clock.now.getTime() + 5 * 86_400_000);
    expect((await sweep()).renewed).toBe(1);
    expect((await sweep()).renewed).toBe(0);
    expect(ops("hold")).toHaveLength(1);
  });
  it("(3) a hold Stripe cancelled (expired): the end charges the whole price off-session, no capture", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    const tripId = body["tripId"] as string;
    const pi = (await tripRow(tripId)).payment_intent_id!;
    expect((await hook({ id: "evt_pi_cxl", type: "payment_intent.canceled", data: { object: { id: pi } } })).statusCode).toBe(200);
    expect((await tripRow(tripId)).hold_expires_at).toEqual(sim.clock.now);
    stripeHolds.find((h) => h.id === pi)!.status = "canceled"; // Gone means gone at Stripe too (a hold still good there is taken: leading session 2026-12-23).
    await sim.database.db.updateTable("trips").set({ status: "no_show", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 3000, wallet_applied_minor: 0 }).where("trip_id", "=", tripId).execute();
    calls.length = 0;
    await sweep();
    expect(ops("capture")).toEqual([]);
    expect(ops("charge")).toEqual([expect.objectContaining({ amountMinor: 3000, idempotencyKey: `ride_extra:${tripId}:3000` })]);
  });
  it("(3, 10) a dispute: evidence pack + alert; lost: the driver's share is taken back once (a payout line); won: nothing", async () => {
    const db = sim.database.db;
    const tripId = (await rider.book()).tripId;
    await db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, driver_id: driver.id, payment_method: "card", payment_status: "captured", fare_minor: 20000, driver_earnings_minor: 15000, payment_intent_id: "pi_disputed", card_state: "captured", card_captured_minor: 20000 }).where("trip_id", "=", tripId).execute();
    const dispute = { id: "dp_1", amount: 20000, currency: "sek", reason: "fraudulent", payment_intent: "pi_disputed" };
    expect((await hook({ id: "evt_dp_1", type: "charge.dispute.created", data: { object: { ...dispute, status: "needs_response" } } })).statusCode).toBe(200);
    const row = await db.selectFrom("card_disputes").selectAll().where("dispute_id", "=", "dp_1").executeTakeFirstOrThrow();
    expect(row.evidence).toMatchObject({ tripId, driverId: driver.id, finalPrice: sek(20000), priceAccepted: expect.any(Object), pickup: expect.any(Object), dropoff: expect.any(Object) });
    const { findCauses } = await import("../../src/alerts/detector.js");
    expect((await findCauses(db, sim.clock.now)).some((c) => c.key === "card:dispute:dp_1" && c.kind === "payment_failed")).toBe(true);
    await hook({ id: "evt_dp_2", type: "charge.dispute.closed", data: { object: { ...dispute, status: "lost" } } });
    await hook({ id: "evt_dp_3", type: "charge.dispute.closed", data: { object: { ...dispute, status: "lost" } } });
    const adj = await db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "adjustment").execute();
    expect(adj.map((a) => Number(a.amount_minor))).toEqual([-15000]);
    // Won: nothing taken, the alert is solved.
    await hook({ id: "evt_dp_w1", type: "charge.dispute.created", data: { object: { ...dispute, id: "dp_2", status: "needs_response" } } });
    await hook({ id: "evt_dp_w2", type: "charge.dispute.closed", data: { object: { ...dispute, id: "dp_2", status: "won" } } });
    expect((await db.selectFrom("card_disputes").select("clawed_back_minor").where("dispute_id", "=", "dp_2").executeTakeFirstOrThrow()).clawed_back_minor).toBe("0");
    expect((await db.selectFrom("card_alerts").select("solved_at").where("alert_key", "=", "dispute:dp_2").executeTakeFirstOrThrow()).solved_at).not.toBeNull();
    // A failed refund and a reversed transfer are alerts too.
    await hook({ id: "evt_rf", type: "refund.failed", data: { object: { id: "re_x", payment_intent: "pi_disputed", status: "failed", failure_reason: "expired_or_canceled_card" } } });
    expect(await db.selectFrom("card_alerts").select("alert_key").where("alert_key", "=", "refund_failed:re_x").executeTakeFirst()).toBeTruthy();
  });
  it("(5) Connect events come to their own endpoint with their own secret; payouts off sets the account back to pending", async () => {
    const accountId = `acct_${driver.id}`;
    const body = { id: "evt_conn_1", type: "account.updated", data: { object: { id: accountId, payouts_enabled: false, requirements: { disabled_reason: "requirements.past_due" } } } };
    // Without STRIPE_CONNECT_WEBHOOK_SECRET on this server: 503.
    expect((await hook(body, "whsec_connect_x", "/api/v1/webhooks/stripe-connect")).statusCode).toBe(503);
    const { accountUpdated } = await import("../../src/payments/connect.js");
    await sim.database.db.transaction().execute((trx) => accountUpdated(trx, body.data.object, sim.clock.now));
    expect((await sim.database.db.selectFrom("driver_payout_accounts").select("status").where("account_id", "=", accountId).executeTakeFirstOrThrow()).status).toBe("pending");
    await sim.database.db.transaction().execute((trx) => accountUpdated(trx, { id: accountId, payouts_enabled: true, requirements: {} }, sim.clock.now));
    expect((await sim.database.db.selectFrom("driver_payout_accounts").select("status").where("account_id", "=", accountId).executeTakeFirstOrThrow()).status).toBe("active");
  });
  it("(5) with the Connect secret set: signed with it = handled once; signed with the platform secret = refused", async () => {
    const { buildApp } = await import("../../src/app.js");
    const { readEnv } = await import("../../src/env.js");
    const app2 = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: sim.database.url, JWT_SECRET: "a".repeat(64), STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect_only" }), logger: false, db: sim.database.db, clock: () => sim.clock.now, stripe: fake });
    try {
      const raw = JSON.stringify({ id: "evt_conn_2", type: "account.updated", livemode: false, data: { object: { id: `acct_${driver.id}`, payouts_enabled: true } } });
      const send = (secret: string) => app2.inject({ method: "POST", url: "/api/v1/webhooks/stripe-connect", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(raw, secret, sim.clock.now) }, payload: raw });
      expect((await send(HOOK)).statusCode).toBe(400);
      expect((await send("whsec_connect_only")).statusCode).toBe(200);
    } finally {
      await app2.close();
      setCardStripe(fake);
    }
  });
  it("(4) setups and saves are rate-limited per rider (429) and saved cards are capped (409)", async () => {
    const r2 = await sim.rider(1);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await r2.post("/rider/cards/setup-intent", {})).status);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
    const { CARD_LIMITS } = await import("../../src/payments/cardRoutes.js");
    await sim.database.db.insertInto("rider_cards").values(Array.from({ length: CARD_LIMITS.savedCards }, (_, i) => ({ payment_method_id: `pm_cap_${i}`, rider_id: rider.id, brand: "visa", last4: "0000", created_at: sim.clock.now, removed_at: null }))).execute();
    sim.clock.now = new Date(sim.clock.now.getTime() + 2 * 3_600_000);
    expect((await rider.post("/rider/cards/setup-intent", {})).body["reason"]).toBe("card_limit_reached");
    await sim.database.db.updateTable("rider_cards").set({ removed_at: sim.clock.now }).where("payment_method_id", "like", "pm_cap_%").execute();
  });
  it("(8) a card that holds a ride or owes a debt cannot be removed (409 card_in_use)", async () => {
    await cardSwitch(true);
    const pm = await savedCard();
    await bookCard("card", pm);
    const res = await rider.send("DELETE", `/rider/cards/${pm}`);
    expect(res.status).toBe(409);
    expect(res.body["reason"]).toBe("card_in_use");
  });
  it("(10) the platform balance below the planned transfers: an alert and no transfer of that currency", async () => {
    const db = sim.database.db;
    await db.updateTable("driver_payout_accounts").set({ status: "active" }).where("driver_id", "=", driver.id).execute();
    const payoutId = newId("pyt", sim.clock.now.getTime() + 7);
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: driver.id, zone_id: "Z001", currency: "SEK", amount_minor: 9000, lines: JSON.stringify([]), trip_count: 1, source: "weekly", status: "pending", period_start: new Date("2026-09-28T00:00:00Z"), period_end: new Date("2026-10-05T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    balance = 100;
    calls.length = 0;
    expect(await transferRun(db, sim.clock.now)).toBe(0);
    expect(ops("transfer")).toEqual([]);
    expect(await db.selectFrom("card_alerts").select("alert_key").where("alert_key", "like", "low_balance:SEK:%").executeTakeFirst()).toBeTruthy();
    balance = 1_000_000_000;
    expect(await transferRun(db, sim.clock.now)).toBeGreaterThanOrEqual(1);
  });
});

describe("deep audit C1 / H3 / H2: outbox, no Stripe call under a lock, one item at a time, rides of a transfer", () => {
  it("(C1) a charge whose answer was lost: a run 25 h later finds it at Stripe (metadata op) and never charges twice", async () => {
    const db = sim.database.db;
    const t0 = sim.clock.now;
    const tripId = (await rider.book()).tripId;
    await endAll();
    const debtId = newId("cdb", t0.getTime() + 11);
    // v0.18.228 (debtWallet.dailyRetry): the debt is a day old, so the daily try is due at t0.
    await db.insertInto("rider_card_debts").values({ debt_id: debtId, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 900, payment_method_id: `pm_card__${rider.id}`, retries: 0, next_retry_at: t0, status: "open", created_at: new Date(t0.getTime() - 24 * 3_600_000), paid_at: null }).execute();
    loseChargeAnswer = true;
    await cardSweep(db, t0);
    const key = `card_debt:${debtId}:0`;
    expect(ops("charge").filter((c) => c["idempotencyKey"] === key)).toHaveLength(1);
    expect(await db.selectFrom("card_ops").select(["status", "kind"]).where("op_key", "=", key).executeTakeFirstOrThrow()).toEqual({ status: "pending", kind: "charge" });
    expect((await db.selectFrom("rider_card_debts").select(["status", "retries"]).where("debt_id", "=", debtId).executeTakeFirstOrThrow())).toEqual({ status: "open", retries: 0 });
    loseChargeAnswer = false;
    // 25 h later Stripe no longer knows the key: the outbox asks Stripe first and finds the charge.
    await cardSweep(db, new Date(t0.getTime() + 25 * 3_600_000));
    expect(ops("charge").filter((c) => c["idempotencyKey"] === key)).toHaveLength(1);
    expect(ops("find_intent").map((c) => c["key"])).toContain(key);
    expect((await db.selectFrom("rider_card_debts").select(["status", "paid_by"]).where("debt_id", "=", debtId).executeTakeFirstOrThrow())).toEqual({ status: "paid", paid_by: "retry" });
    expect((await db.selectFrom("card_ops").select("status").where("op_key", "=", key).executeTakeFirstOrThrow()).status).toBe("done");
  });

  it("(H3 + C1) no row lock while Stripe answers; one trip's Stripe outage never undoes or stops another's capture", async () => {
    const db = sim.database.db;
    await cardSwitch(true);
    const pm = await savedCard();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { status, body } = await bookCard("card", pm);
      expect(status, JSON.stringify(body)).toBe(201);
      ids.push(body["tripId"] as string);
      await db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 1000, wallet_applied_minor: 0 }).where("trip_id", "=", body["tripId"]).execute();
    }
    const [first, second] = await Promise.all(ids.map(tripRow));
    failCapture.add(first!.payment_intent_id!);
    probe = async (pi) => {
      try {
        await db.transaction().execute(async (trx) => {
          await trx.selectFrom("trips").select("trip_id").where("payment_intent_id", "=", pi).forUpdate().noWait().execute();
        });
      } catch {
        lockSeen = true;
      }
    };
    await cardJobRun(db, sim.clock.now);
    expect(lockSeen).toBe(false);
    expect((await tripRow(second!.trip_id)).card_state).toBe("captured");
    expect((await tripRow(first!.trip_id)).card_state).toBe("held");
    failCapture.clear();
    await cardJobRun(db, new Date(sim.clock.now.getTime() + 61_000)); // after its 1-minute back-off
    expect((await tripRow(first!.trip_id)).card_state).toBe("captured");
    expect(ops("capture").filter((c) => c["paymentIntentId"] === first!.payment_intent_id).every((c) => c["idempotencyKey"] === `ride_capture:${first!.trip_id}`)).toBe(true);
    expect(lockSeen).toBe(false);
  });

  it("(H2) a transfer lists its rides; a ride with an open dispute is held out, sent when won, kept by Movera when lost", async () => {
    const db = sim.database.db;
    const d = await sim.driver(2, null);
    await noCompany(d);
    await db.insertInto("driver_payout_accounts").values({ driver_id: d.id, account_id: `acct_${d.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).execute();
    const trips: string[] = [];
    for (let i = 0; i < 3; i++) {
      trips.push((await rider.book()).tripId);
      await endAll();
    }
    const [won, plain, lost] = trips as [string, string, string];
    const payoutId = newId("pyt", sim.clock.now.getTime() + 31);
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: d.id, zone_id: "Z001", currency: "SEK", amount_minor: 12000, lines: JSON.stringify([]), trip_count: 3, source: "weekly", status: "pending", period_start: new Date("2026-11-02T00:00:00Z"), period_end: new Date("2026-11-09T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    const at = new Date("2026-11-04T12:00:00Z");
    await db.insertInto("earnings_entries").values([
      { entry_id: newId("ern", 41), driver_id: d.id, trip_id: won, kind: "trip", currency: "SEK", amount_minor: 5000, at, payout_id: payoutId },
      { entry_id: newId("ern", 42), driver_id: d.id, trip_id: plain, kind: "trip", currency: "SEK", amount_minor: 4000, at, payout_id: payoutId },
      { entry_id: newId("ern", 43), driver_id: d.id, trip_id: lost, kind: "trip", currency: "SEK", amount_minor: 3000, at, payout_id: payoutId },
    ] as never).execute();
    await db.updateTable("trips").set({ driver_id: d.id, payment_method: "card", payment_status: "captured", fare_minor: 4000, driver_earnings_minor: 3000, payment_intent_id: "pi_h2_lost", card_state: "captured", card_captured_minor: 4000 }).where("trip_id", "=", lost).execute();
    for (const [id, trip] of [["dp_h2_won", won], ["dp_h2_lost", lost]] as const) {
      await db.insertInto("card_disputes").values({ dispute_id: id, trip_id: trip, payment_intent_id: trip === lost ? "pi_h2_lost" : "pi_h2_won", currency: "SEK", amount_minor: 4000, reason: "fraudulent", status: "needs_response", evidence: JSON.stringify({}), created_at: sim.clock.now, closed_at: null }).execute();
    }
    calls.length = 0;
    await transferRun(db, sim.clock.now);
    expect(ops("transfer").filter((c) => c["destination"] === `acct_${d.id}`).map((c) => [c["amountMinor"], c["transferGroup"]])).toEqual([[4000, `card_payout:${payoutId}`]]);
    const items = await db.selectFrom("card_transfer_items").select(["trip_id", "amount_minor", "held", "outcome"]).where("payout_id", "=", payoutId).orderBy("trip_id").execute();
    expect(Object.fromEntries(items.map((i) => [i.trip_id, [Number(i.amount_minor), i.held]]))).toEqual({ [won]: [5000, true], [plain]: [4000, false], [lost]: [3000, true] });
    // Still open: nothing released.
    calls.length = 0;
    await cardJobRun(db, sim.clock.now);
    expect(ops("transfer").filter((c) => c["destination"] === `acct_${d.id}`)).toEqual([]);
    // Won: the held 5000 is sent (once). Lost: Movera keeps the held 3000; nothing more is taken from him.
    await db.updateTable("card_disputes").set({ status: "won", closed_at: sim.clock.now }).where("dispute_id", "=", "dp_h2_won").execute();
    const { handleCardEvent } = await import("../../src/payments/cardEvents.js");
    await db.transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.closed", data: { object: { id: "dp_h2_lost", amount: 4000, currency: "sek", payment_intent: "pi_h2_lost", status: "lost" } } }, sim.clock.now));
    await cardJobRun(db, sim.clock.now);
    await cardJobRun(db, sim.clock.now);
    expect(ops("transfer").filter((c) => c["destination"] === `acct_${d.id}`).map((c) => [c["amountMinor"], c["idempotencyKey"]])).toEqual([[5000, `card_hold_release:${payoutId}:${won}`]]);
    const after = await db.selectFrom("card_transfer_items").select(["trip_id", "outcome"]).where("payout_id", "=", payoutId).where("held", "=", true).orderBy("trip_id").execute();
    expect(Object.fromEntries(after.map((i) => [i.trip_id, i.outcome]))).toEqual({ [won]: "released", [lost]: "forfeited" });
    const adj = await db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", lost).where("kind", "=", "adjustment").execute();
    expect(adj).toEqual([]);
  });
});

describe("Fable GO notes: back-off of a failing item; drivers paid only from settled funds", () => {
  it("(2) a trip whose capture keeps failing waits (1 min, doubling) and never blocks the queue; it is tried again later", async () => {
    const db = sim.database.db;
    await endAll();
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    const tripId = body["tripId"] as string;
    await db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 1000, wallet_applied_minor: 0 }).where("trip_id", "=", tripId).execute();
    const pi = (await tripRow(tripId)).payment_intent_id!;
    failCapture.add(pi);
    const t0 = sim.clock.now;
    const captures = () => ops("capture").filter((c) => c["paymentIntentId"] === pi).length;
    await cardSweep(db, t0);
    expect(captures()).toBe(1);
    expect(await db.selectFrom("card_job_failures").select(["tries"]).where("ref_id", "=", tripId).executeTakeFirstOrThrow()).toEqual({ tries: 1 });
    await cardSweep(db, new Date(t0.getTime() + 30_000)); // still backed off: not tried, not in the oldest-50 list
    expect(captures()).toBe(1);
    await cardSweep(db, new Date(t0.getTime() + 61_000));
    expect(captures()).toBe(2);
    expect((await db.selectFrom("card_job_failures").select("tries").where("ref_id", "=", tripId).executeTakeFirstOrThrow()).tries).toBe(2);
    failCapture.clear();
    await cardSweep(db, new Date(t0.getTime() + 61_000 + 121_000));
    expect((await tripRow(tripId)).card_state).toBe("captured");
    expect(await db.selectFrom("card_job_failures").select("ref_id").where("ref_id", "=", tripId).executeTakeFirst()).toBeUndefined();
  });

  it("(4) a card ride whose money is not yet available is held out of the transfer and sent once settled", async () => {
    const db = sim.database.db;
    const d = await sim.driver(1, null);
    await noCompany(d);
    await db.insertInto("driver_payout_accounts").values({ driver_id: d.id, account_id: `acct_${d.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status: "active" })).execute();
    const settled = (await rider.book()).tripId;
    await endAll();
    const fresh = (await rider.book()).tripId;
    await endAll();
    const later = new Date(sim.clock.now.getTime() + 3 * 86_400_000);
    await db.updateTable("trips").set({ card_available_on: new Date(sim.clock.now.getTime() - 1000) }).where("trip_id", "=", settled).execute();
    await db.updateTable("trips").set({ card_available_on: later }).where("trip_id", "=", fresh).execute();
    const payoutId = newId("pyt", sim.clock.now.getTime() + 51);
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: d.id, zone_id: "Z001", currency: "SEK", amount_minor: 7000, lines: JSON.stringify([]), trip_count: 2, source: "weekly", status: "pending", period_start: new Date("2026-11-09T00:00:00Z"), period_end: new Date("2026-11-16T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    const at = new Date("2026-11-11T12:00:00Z");
    await db.insertInto("earnings_entries").values([
      { entry_id: newId("ern", 61), driver_id: d.id, trip_id: settled, kind: "trip", currency: "SEK", amount_minor: 3000, at, payout_id: payoutId },
      { entry_id: newId("ern", 62), driver_id: d.id, trip_id: fresh, kind: "trip", currency: "SEK", amount_minor: 4000, at, payout_id: payoutId },
    ] as never).execute();
    calls.length = 0;
    await transferRun(db, sim.clock.now);
    const mine = () => ops("transfer").filter((c) => c["destination"] === `acct_${d.id}`).map((c) => c["amountMinor"]);
    expect(mine()).toEqual([3000]);
    expect(await db.selectFrom("card_transfer_items").select(["held", "hold_reason"]).where("trip_id", "=", fresh).executeTakeFirstOrThrow()).toEqual({ held: true, hold_reason: "unsettled" });
    await cardJobRun(db, sim.clock.now);
    expect(mine()).toEqual([3000]);
    await cardJobRun(db, new Date(later.getTime() + 1000));
    expect(mine()).toEqual([3000, 4000]);
  });

  it("(4) a capture records when its money is available (balance_transaction.available_on)", async () => {
    const db = sim.database.db;
    await endAll();
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    const tripId = body["tripId"] as string;
    await db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 1000, wallet_applied_minor: 0 }).where("trip_id", "=", tripId).execute();
    availableOn = new Date(sim.clock.now.getTime() + 2 * 86_400_000);
    await sweep();
    expect((await tripRow(tripId)).card_available_on).toEqual(availableOn);
  });
});

describe("owner rule: a stop / new destination on a card ride above its hold gets an extra hold at once", () => {
  const FAR = { address: "Bromma", lat: 59.3544, lng: 17.9415 };
  async function cardTrip() {
    await endAll();
    await cardSwitch(true);
    const pm = await savedCard();
    const { status, body } = await bookCard("card", pm);
    expect(status, JSON.stringify(body)).toBe(201);
    return body["tripId"] as string;
  }
  async function changeTo(tripId: string, dropoff: object) {
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const quote = await rider.post(`/trips/${tripId}/route-quote`, { expectedVersion: v, dropoff, stops: [] });
    expect(quote.status, JSON.stringify(quote.body)).toBe(201);
    return { quote: quote.body, res: await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: quote.body["routeQuoteId"] }) };
  }

  it("a dearer route: one extra hold (difference + zone %, its own key, off-session card); the change is made", async () => {
    const tripId = await cardTrip();
    const before = await tripRow(tripId);
    calls.length = 0;
    const { quote, res } = await changeTo(tripId, FAR);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const total = Number(quote["total"]["amountMinor"]);
    expect(total).toBeGreaterThan(Number(before.hold_amount_minor));
    const extra = ops("hold");
    expect(extra).toHaveLength(1);
    const want = holdAmountOf(total, 20) - Number(before.hold_amount_minor);
    expect(extra[0]).toMatchObject({ amountMinor: want, paymentMethodId: before.payment_method_id, metadata: expect.objectContaining({ purpose: "ride_fare_extra", tripId }) });
    expect(String(extra[0]!["idempotencyKey"])).toMatch(new RegExp(`^ride_hold_extra:${tripId}:`));
    const rows = await sim.database.db.selectFrom("trip_card_holds").selectAll().where("trip_id", "=", tripId).execute();
    expect(rows.map((r) => [Number(r.amount_minor), r.status])).toEqual([[want, "held"]]);
    expect((await tripRow(tripId)).fare_minor).toBe(String(total));
    // The end: the first hold is captured in full, the extra one for the rest; nothing charged off-session.
    await sim.database.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured" }).where("trip_id", "=", tripId).execute();
    calls.length = 0;
    await sweep();
    expect(ops("capture").map((c) => [c["paymentIntentId"], c["amountMinor"]])).toEqual([[before.payment_intent_id, Number(before.hold_amount_minor)], [rows[0]!.payment_intent_id, total - Number(before.hold_amount_minor)]]);
    expect(ops("charge")).toEqual([]);
    expect((await tripRow(tripId)).card_state).toBe("captured");
    expect((await sim.database.db.selectFrom("trip_card_holds").select("status").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).status).toBe("captured");
  });

  it("refused: 402 payment_declined and the route is not changed; the bank asks for a check: 402 payment_action_required", async () => {
    const tripId = await cardTrip();
    const before = await tripRow(tripId);
    declineHold = true;
    const refused = (await changeTo(tripId, FAR)).res;
    expect(refused.status).toBe(402);
    expect(refused.body["reason"]).toBe("payment_declined");
    declineHold = false;
    holdStatus = "requires_action";
    const check = (await changeTo(tripId, FAR)).res;
    expect(check.status).toBe(402);
    expect(check.body["reason"]).toBe("payment_action_required");
    // Fable security M3 (replaces "the extra hold is cancelled"): the 402 names the PaymentIntent and it stays open for
    // the app to finish the bank's check (card_sca_flags.test.ts covers the repeat).
    const checkPi = (check.body["details"] as string[]).find((d) => d.startsWith("paymentIntentId:"))!.split(":")[1];
    expect(checkPi).toMatch(/^pi_/);
    expect(ops("cancel").map((c) => c["id"])).not.toContain(checkPi);
    const after = await tripRow(tripId);
    expect([after.fare_minor, JSON.stringify(after.dropoff)]).toEqual([before.fare_minor, JSON.stringify(before.dropoff)]);
    expect(await sim.database.db.selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", tripId).execute()).toEqual([]);
  });

  it("an unused extra hold is released at the end (fare back under the first hold); a refused change's hold is cancelled by the job", async () => {
    const tripId = await cardTrip();
    const { res } = await changeTo(tripId, FAR);
    expect(res.status).toBe(200);
    const extra = (await sim.database.db.selectFrom("trip_card_holds").select("payment_intent_id").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).payment_intent_id;
    await sim.database.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 500, wallet_applied_minor: 0 }).where("trip_id", "=", tripId).execute();
    calls.length = 0;
    await sweep();
    expect(ops("capture").map((c) => c["paymentIntentId"])).not.toContain(extra);
    expect(ops("cancel").map((c) => c["id"])).toContain(extra);
    expect((await sim.database.db.selectFrom("trip_card_holds").select("status").where("payment_intent_id", "=", extra).executeTakeFirstOrThrow()).status).toBe("released");
    // A change refused by the driver: its hold is marked to_release and cancelled by the next run.
    const { releaseExtraHold } = await import("../../src/payments/extraHold.js");
    const t2 = await cardTrip();
    expect((await changeTo(t2, FAR)).res.status).toBe(200);
    const row = await sim.database.db.selectFrom("trip_card_holds").select(["payment_intent_id", "change_id"]).where("trip_id", "=", t2).executeTakeFirstOrThrow();
    await sim.database.db.transaction().execute((trx) => releaseExtraHold(trx, t2, row.change_id));
    calls.length = 0;
    await sweep();
    expect(ops("cancel").map((c) => c["id"])).toEqual([row.payment_intent_id]);
    expect((await sim.database.db.selectFrom("trip_card_holds").select("status").where("payment_intent_id", "=", row.payment_intent_id).executeTakeFirstOrThrow()).status).toBe("released");
  });
});

describe("owner 2026-12-14 (final): after booking only a switch TO pay in car is refused", () => {
  it("card ride -> cash or payExtraInCar: 400 payment_method_locked; cash ride -> card and card -> apple_pay are not refused as locked", async () => {
    await endAll();
    await cardSwitch(true);
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    const cardTrip = body["tripId"] as string;
    for (const change of [{ paymentMethod: "cash" }, { payExtraInCar: true }]) {
      const v = (await rider.get(`/trips/${cardTrip}`)).body["version"];
      const res = await rider.send("PATCH", `/trips/${cardTrip}`, { expectedVersion: v, routeQuoteId: "rq_x", ...change });
      expect(res.status, JSON.stringify(change)).toBe(400);
      expect(res.body["reason"]).toBe("payment_method_locked");
    }
    const v0 = (await rider.get(`/trips/${cardTrip}`)).body["version"];
    const nonCash = await rider.send("PATCH", `/trips/${cardTrip}`, { expectedVersion: v0, paymentMethod: "apple_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: "pm_apay_lock" });
    expect(nonCash.status, JSON.stringify(nonCash.body)).toBe(200);
    expect(await tripRow(cardTrip)).toMatchObject({ payment_method: "apple_pay", payment_method_id: "pm_apay_lock" });
    await endAll();
    const cashTrip = (await rider.book()).tripId;
    const v = (await rider.get(`/trips/${cashTrip}`)).body["version"];
    const toCard = await rider.send("PATCH", `/trips/${cashTrip}`, { expectedVersion: v, paymentMethod: "card", paymentMethodId: pm });
    expect(toCard.status, JSON.stringify(toCard.body)).toBe(200);
    expect(await tripRow(cashTrip)).toMatchObject({ payment_method: "card", payment_method_id: pm, card_state: "held" });
  });

  it("a paymentMethod sent with routeQuoteId or pickup is refused (400 invalid_request), never dropped with a 200", async () => {
    await endAll();
    await cardSwitch(true);
    const pm = await savedCard();
    const cashTrip = (await rider.book()).tripId;
    for (const extra of [{ routeQuoteId: "rq_x" }, { pickup: { lat: 59.33, lng: 18.06 } }]) {
      const v = (await rider.get(`/trips/${cashTrip}`)).body["version"];
      const res = await rider.send("PATCH", `/trips/${cashTrip}`, { expectedVersion: v, paymentMethod: "card", paymentMethodId: pm, ...extra });
      expect([res.status, res.body["code"]], JSON.stringify(extra)).toEqual([400, "invalid_request"]);
    }
    expect((await tripRow(cashTrip)).payment_method).toBe("cash");
  });
});

describe("owner 2026-12-14: Google Pay is taken like Apple Pay", () => {
  it("booking holds it (wallet pm_, purpose ride_fare), the end captures it, cashToCollect 0; a switch to cash is refused", async () => {
    await endAll();
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
    calls.length = 0;
    const g = await bookCard("google_pay", "pm_googlepay_token");
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    const tripId = g.body["tripId"] as string;
    expect(ops("hold")).toEqual([expect.objectContaining({ paymentMethodId: "pm_googlepay_token", metadata: expect.objectContaining({ purpose: "ride_fare", riderId: rider.id }), idempotencyKey: expect.stringMatching(/^ride_hold:quote:/) })]);
    expect(await tripRow(tripId)).toMatchObject({ payment_method: "google_pay", card_state: "held", payment_status: "authorized" });
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    const toCash = await rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: "rq_x", paymentMethod: "cash" });
    expect(toCash.body["reason"]).toBe("payment_method_locked");
    await sim.database.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_status: "captured", fare_minor: 1000, wallet_applied_minor: 0 }).where("trip_id", "=", tripId).execute();
    calls.length = 0;
    await sweep();
    expect(ops("capture")).toEqual([expect.objectContaining({ amountMinor: 1000, idempotencyKey: `ride_capture:${tripId}` })]);
    expect((await tripRow(tripId)).card_state).toBe("captured");
    declineHold = true;
    expect((await bookCard("google_pay", "pm_googlepay_token")).body["reason"]).toBe("payment_declined");
  });
});

describe("owner 2026-12-14: only card methods are locked against cash; the lock comes after the ownership check", () => {
  const patch = async (tripId: string, body: object, who: Rider = rider) => {
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    return who.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, routeQuoteId: "rq_x", ...body });
  };
  it("apple_pay / google_pay -> cash refused; a wallet ride -> cash is not refused as locked; another rider gets 404", async () => {
    await endAll();
    await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));
    for (const method of ["apple_pay", "google_pay"]) {
      await endAll();
      const { status, body } = await bookCard(method, `pm_${method}_token`);
      expect(status, JSON.stringify(body)).toBe(201);
      const res = await patch(body["tripId"] as string, { paymentMethod: "cash" });
      expect([res.status, res.body["reason"]], method).toEqual([400, "payment_method_locked"]);
    }
    await endAll();
    const walletTrip = (await rider.book()).tripId;
    await sim.database.db.updateTable("trips").set({ payment_method: "wallet" }).where("trip_id", "=", walletTrip).execute();
    expect((await patch(walletTrip, { paymentMethod: "cash" })).body["reason"]).not.toBe("payment_method_locked");
    const someone = await sim.rider(1);
    const other = await patch(walletTrip, { paymentMethod: "cash" }, someone);
    expect(other.status).toBe(404);
  });
});

describe("owner 2026-12-14: switch the payment method during a ride (a hold on the new method first)", () => {
  const sw = async (tripId: string, body: object) => {
    const v = (await rider.get(`/trips/${tripId}`)).body["version"];
    return rider.send("PATCH", `/trips/${tripId}`, { expectedVersion: v, ...body });
  };
  const onAll = () => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 } }));

  it("cash -> card: hold (price + zone %) first, then the method changes; the same request again changes nothing", async () => {
    await endAll();
    await onAll();
    const pm = await savedCard();
    const tripId = (await rider.book()).tripId;
    calls.length = 0;
    const res = await sw(tripId, { paymentMethod: "card", paymentMethodId: pm });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["paymentMethod"]).toBe("card");
    const row = await tripRow(tripId);
    expect(row).toMatchObject({ payment_method: "card", payment_method_id: pm, card_state: "held", payment_status: "authorized" });
    expect(ops("hold")).toEqual([expect.objectContaining({ paymentMethodId: pm, amountMinor: holdAmountOf(Number(row.fare_minor) - Number(row.wallet_applied_minor ?? 0), 20), idempotencyKey: expect.stringMatching(new RegExp(`^ride_switch:${tripId}:`)) })]);
    expect((await sw(tripId, { paymentMethod: "card", paymentMethodId: pm })).status).toBe(200);
    expect(ops("hold")).toHaveLength(1);
  });

  it("card -> Google Pay: a new hold, the old one released by the card job; refused / 3-D Secure = 402 and the old method stays", async () => {
    await endAll();
    await onAll();
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    const tripId = body["tripId"] as string;
    const old = (await tripRow(tripId)).payment_intent_id!;
    declineHold = true;
    const refused = await sw(tripId, { paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: "pm_gpay_sw" });
    expect([refused.status, refused.body["reason"]]).toEqual([402, "payment_declined"]);
    declineHold = false;
    holdStatus = "requires_action";
    const check = await sw(tripId, { paymentMethod: "apple_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: "pm_apay_sw" });
    expect([check.status, check.body["reason"]]).toEqual([402, "payment_action_required"]);
    holdStatus = "requires_capture";
    expect(await tripRow(tripId)).toMatchObject({ payment_method: "card", payment_intent_id: old });
    const ok = await sw(tripId, { paymentMethod: "google_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: "pm_gpay_sw" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const row = await tripRow(tripId);
    expect(row.payment_method).toBe("google_pay");
    expect(row.payment_intent_id).not.toBe(old);
    calls.length = 0;
    await sweep();
    expect(ops("cancel").map((c) => c["id"])).toContain(old);
  });

  it("a wallet ride may switch to cash; a card ride may not; an ended ride cannot switch", async () => {
    await endAll();
    await onAll();
    const tripId = (await rider.book()).tripId;
    await sim.database.db.updateTable("trips").set({ payment_method: "wallet" }).where("trip_id", "=", tripId).execute();
    const res = await sw(tripId, { paymentMethod: "cash" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await tripRow(tripId)).payment_method).toBe("cash");
    await endAll();
    const pm = await savedCard();
    const { body } = await bookCard("card", pm);
    expect((await sw(body["tripId"] as string, { paymentMethod: "cash" })).body["reason"]).toBe("payment_method_locked");
    await endAll();
    expect((await sw(body["tripId"] as string, { paymentMethod: "apple_pay", walletAgreement: { version: 1, accepted: true }, paymentMethodId: "pm_x" })).body["reason"]).toBe("trip_ended");
  });
});

describe("owner 2026-12-14: a lost dispute takes ONLY the driver's share of the disputed amount", () => {
  it("300 kr ride, 30 kr disputed and lost: Movera keeps 24 kr of his held 240 kr, the other 216 kr is released; no payout line", async () => {
    const db = sim.database.db;
    const { handleCardEvent } = await import("../../src/payments/cardEvents.js");
    const d = await sim.driver(2, null);
    await noCompany(d);
    await db.insertInto("driver_payout_accounts").values({ driver_id: d.id, account_id: `acct_${d.id}`, status: "active", created_at: sim.clock.now, updated_at: sim.clock.now }).onConflict((oc) => oc.column("driver_id").doUpdateSet({ status: "active" })).execute();
    await endAll();
    const tripId = (await rider.book()).tripId;
    await endAll();
    await db.updateTable("trips").set({ driver_id: d.id, payment_method: "card", payment_status: "captured", fare_minor: 30000, driver_earnings_minor: 24000, payment_intent_id: `pi_dp30_${tripId}`, card_state: "captured", card_captured_minor: 30000, card_available_on: null }).where("trip_id", "=", tripId).execute();
    const payoutId = newId("pyt", sim.clock.now.getTime() + 71);
    await db.insertInto("payouts").values({ payout_id: payoutId, driver_id: d.id, zone_id: "Z001", currency: "SEK", amount_minor: 24000, lines: JSON.stringify([]), trip_count: 1, source: "weekly", status: "paid", period_start: new Date("2026-11-16T00:00:00Z"), period_end: new Date("2026-11-23T00:00:00Z"), created_at: sim.clock.now } as never).execute();
    await db.insertInto("card_transfer_items").values({ payout_id: payoutId, trip_id: tripId, driver_id: d.id, currency: "SEK", amount_minor: 24000, held: true, hold_reason: "dispute", created_at: sim.clock.now }).execute();
    const dispute = { id: `dp30_${tripId}`, amount: 3000, currency: "sek", payment_intent: `pi_dp30_${tripId}` };
    await db.transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.created", data: { object: { ...dispute, status: "needs_response" } } }, sim.clock.now));
    await db.transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.closed", data: { object: { ...dispute, status: "lost" } } }, sim.clock.now));
    expect(await db.selectFrom("card_transfer_items").select(["forfeited_minor", "outcome"]).where("payout_id", "=", payoutId).executeTakeFirstOrThrow()).toEqual({ forfeited_minor: "2400", outcome: null });
    expect(await db.selectFrom("card_dispute_adjustments").select(["held_kept_minor", "payout_line_minor", "reason", "trip_id"]).where("dispute_id", "=", dispute.id).executeTakeFirstOrThrow()).toEqual({ held_kept_minor: "2400", payout_line_minor: "0", reason: "card_dispute_lost", trip_id: tripId });
    expect(await db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "adjustment").execute()).toEqual([]);
    calls.length = 0;
    await cardJobRun(db, sim.clock.now);
    expect(ops("transfer").filter((c) => c["destination"] === `acct_${d.id}`).map((c) => c["amountMinor"])).toEqual([21600]);
  });

  it("no held share: only his share of the disputed amount is one adjustment line (reason + trip kept)", async () => {
    const db = sim.database.db;
    const { handleCardEvent } = await import("../../src/payments/cardEvents.js");
    await endAll();
    const tripId = (await rider.book()).tripId;
    await endAll();
    await db.updateTable("trips").set({ driver_id: driver.id, payment_method: "card", payment_status: "captured", fare_minor: 30000, driver_earnings_minor: 24000, payment_intent_id: `pi_dq30_${tripId}`, card_state: "captured", card_captured_minor: 30000 }).where("trip_id", "=", tripId).execute();
    const dispute = { id: `dq30_${tripId}`, amount: 3000, currency: "sek", payment_intent: `pi_dq30_${tripId}` };
    await db.transaction().execute((trx) => handleCardEvent(trx, { type: "charge.dispute.closed", data: { object: { ...dispute, status: "lost" } } }, sim.clock.now));
    expect(await db.selectFrom("earnings_entries").select("amount_minor").where("trip_id", "=", tripId).where("kind", "=", "adjustment").execute()).toEqual([{ amount_minor: "-2400" }]);
    expect(await db.selectFrom("card_dispute_adjustments").select(["payout_line_minor", "reason"]).where("dispute_id", "=", dispute.id).executeTakeFirstOrThrow()).toEqual({ payout_line_minor: "2400", reason: "card_dispute_lost" });
  });
});
