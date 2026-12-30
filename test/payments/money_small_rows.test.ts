import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cardJobRun } from "../../src/jobs/cardSweep.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { feeIntoWallet } from "../../src/riders/debt.js";
import { PLACES, Sim, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Two small payment rows (2026-12-22), through the real card job:
 *   - a fee or a driver's invoice paid at Stripe whose message to the server never came is read again and recorded once;
 *   - a rider whose rides again and again leave a card part under Stripe's smallest charge: one alert in 30 days.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
const db = () => sim.database.db;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(sim.clock.now.getTime() + ms);

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  for (const t of ["stripe_events", "stripe_payments", "wallet_entries", "rider_wallets", "rider_fees", "rider_card_debts", "card_alerts", "card_job_failures"] as const) await db().deleteFrom(t).execute();
});

describe("a payment by Stripe whose message never came", () => {
  let n = 0;
  type Stripe = { status: string; received?: number; currency?: string };
  /** A 65 kr fee with an open payment, as POST /rider/fees/{tripId}/pay leaves it; `there` = how it stands at Stripe. */
  async function openFee(there: Stripe | null, local = "requires_payment") {
    const tripId = await insertTrip(db(), rider.id, { status: "cancelled_by_rider" });
    const now = sim.clock.now;
    await db().updateTable("trips").set({ zone_id: "Z001", cancellation: JSON.stringify({ fee: { amountMinor: 6500, currency: "SEK" }, feeStatus: "owed" }) }).where("trip_id", "=", tripId).execute();
    await db().transaction().execute(async (trx) => {
      await trx.insertInto("rider_fees").values({ trip_id: tripId, rider_id: rider.id, kind: "cancel", currency: "SEK", amount_minor: 6500, status: "owed", created_at: now }).execute();
      await feeIntoWallet(trx, { tripId, riderId: rider.id, amount: { amountMinor: 6500, currency: "SEK" }, at: now }, now);
    });
    return { tripId, id: await payment("rider_fee", rider.id, tripId, 6500, there, local) };
  }
  async function payment(purpose: "rider_fee" | "driver_invoice", subject: string, ref: string, amount: number, there: Stripe | null, local = "requires_payment") {
    const id = `pi_small_${++n}`;
    await db().insertInto("stripe_payments").values({ payment_intent_id: id, purpose, subject_id: subject, ref_id: ref, currency: "SEK", amount_minor: amount, status: local as never, client_secret: null, refund_id: null, created_at: sim.clock.now, paid_at: null, refunded_at: null }).execute();
    if (there) fake.holds.push({ id, status: there.status, amountMinor: amount, currency: there.currency ?? "SEK", paymentMethodId: null, metadata: {}, clientSecret: "x", ...(there.received === undefined ? {} : { amountReceivedMinor: there.received }) });
    return id;
  }
  const row = (id: string) => db().selectFrom("stripe_payments").selectAll().where("payment_intent_id", "=", id).executeTakeFirstOrThrow();
  const fee = async (tripId: string) => (await db().selectFrom("rider_fees").select("status").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).status;
  const reads = (id: string) => fake.ops("retrieve").filter((c) => c["id"] === id).length;
  const entries = async () => (await db().selectFrom("wallet_entries").select("amount_minor").where("rider_id", "=", rider.id).execute()).map((e) => Number(e.amount_minor)).sort((a, b) => a - b);

  it("paid at Stripe: the card job records the fee as paid, once; the message that comes later changes nothing", async () => {
    const { tripId, id } = await openFee({ status: "succeeded", received: 6500 });
    await cardJobRun(db(), at(1 * MIN));
    expect([await fee(tripId), reads(id)], "the message normally comes first").toEqual(["owed", 0]);
    await cardJobRun(db(), at(6 * MIN));
    expect(await fee(tripId)).toBe("paid");
    expect(await row(id)).toMatchObject({ status: "succeeded", paid_twice: false });
    expect(await entries()).toEqual([-6500, 6500]);
    for (const m of [10, 600, 6000]) await cardJobRun(db(), at(m * MIN));
    const { handleStripeEvent } = await import("../../src/payments/stripeWebhook.js");
    const { riderFeeUse } = await import("../../src/riders/feeStripe.js");
    await db().transaction().execute((trx) => handleStripeEvent(trx, { rider_fee: riderFeeUse }, { id: "evt_late", type: "payment_intent.succeeded", data: { object: { id, amount_received: 6500, currency: "sek" } } } as never, at(7000 * MIN)));
    expect(await entries()).toEqual([-6500, 6500]);
    expect(reads(id), "read once, then never again").toBe(1);
  });

  it("the driver's invoice payment too: money above what he owes is marked for the admin", async () => {
    const driverId = (await db().selectFrom("drivers").select("driver_id").executeTakeFirstOrThrow()).driver_id;
    const id = await payment("driver_invoice", driverId, "ref-1", 5000, { status: "succeeded", received: 5000 });
    await cardJobRun(db(), at(6 * MIN));
    expect(await row(id)).toMatchObject({ status: "succeeded", paid_twice: true, overpaid_minor: "5000" });
  });

  it("still open: read again, but less and less often; paid later: recorded", async () => {
    const { tripId, id } = await openFee({ status: "requires_payment_method" });
    for (let m = 0; m <= 2 * 24 * 60; m += 30) await cardJobRun(db(), at(m * MIN));
    expect([await fee(tripId), (await row(id)).status]).toEqual(["owed", "requires_payment"]);
    expect(reads(id)).toBeGreaterThan(3);
    expect(reads(id)).toBeLessThan(30);
    Object.assign(fake.holds.find((h) => h.id === id)!, { status: "succeeded", amountReceivedMinor: 6500 });
    await cardJobRun(db(), at(3 * DAY));
    expect(await fee(tripId)).toBe("paid");
    // 97 card job rounds: since v0.18.343 round 2 (driverBankDetails.approvedBank.stripeZone) a payout of an active Connect
    // account is looked at further each round, so this one case takes longer than the 20 s default.
  }, 60_000);

  it("another amount or currency at Stripe: no fee changes, marked for the admin; cancelled there: cancelled here", async () => {
    const wrong = await openFee({ status: "succeeded", received: 6400 });
    const euro = await openFee({ status: "succeeded", received: 6500, currency: "EUR" });
    const gone = await openFee({ status: "canceled" });
    await cardJobRun(db(), at(6 * MIN));
    for (const f of [wrong, euro]) expect([await fee(f.tripId), (await row(f.id)).amount_mismatch]).toEqual(["owed", true]);
    expect([await fee(gone.tripId), (await row(gone.id)).status]).toEqual(["owed", "canceled"]);
    for (const m of [400, 4000]) await cardJobRun(db(), at(m * MIN));
    expect([wrong, euro, gone].map((f) => reads(f.id)), "final answers are read once").toEqual([1, 1, 1]);
  });

  /** The fee is paid and recorded; then an admin asks its refund, and the message charge.refunded never comes. */
  async function refundAsked(more: { paid_twice?: boolean; overpaid_minor?: number } = {}) {
    const { tripId, id } = await openFee({ status: "succeeded", received: 6500 });
    await cardJobRun(db(), at(6 * MIN));
    await db().updateTable("stripe_payments").set({ status: "refund_pending", refund_id: "re_1", ...more }).where("payment_intent_id", "=", id).execute();
    return { tripId, id };
  }

  it("a refund whose message never came: recorded once, and the fee is not owed again", async () => {
    const { tripId, id } = await refundAsked();
    await cardJobRun(db(), at(30 * MIN));
    expect([(await row(id)).status, await fee(tripId)], "nothing given back yet").toEqual(["refund_pending", "paid"]);
    fake.givenBack.set(id, 6500);
    await cardJobRun(db(), at(DAY));
    expect([(await row(id)).status, (await row(id)).refunded_at, await fee(tripId)]).toEqual(["refunded", at(DAY), "refunded"]);
    const asked = fake.ops("refunded_of").length;
    await cardJobRun(db(), at(3 * DAY));
    expect(fake.ops("refunded_of").length, "never read again").toBe(asked);
    expect(await entries(), "a card refund moves no wallet money").toEqual([-6500, 6500]);
  });

  it("a refund that FAILED at Stripe whose message never came: the card job sees it, the admin is told, Refund can be pressed again", async () => {
    const { tripId, id } = await refundAsked();
    await cardJobRun(db(), at(30 * MIN));
    expect((await row(id)).status, "still on its way: unchanged").toBe("refund_pending");
    fake.refundStatuses.set("re_1", "failed");
    await cardJobRun(db(), at(DAY));
    expect([(await row(id)).status, await fee(tripId)]).toEqual(["succeeded", "paid"]);
    const alerts = await db().selectFrom("card_alerts").select(["alert_key", "trip_id"]).where("alert_key", "=", "refund_failed:re_1").execute();
    expect(alerts).toEqual([{ alert_key: "refund_failed:re_1", trip_id: tripId }]);
  });

  it("L-REFUND-BY-HAND-STRIPE: a refund made by hand at Stripe, never asked here, whose message never came: read by the card job, recorded once", async () => {
    const { tripId, id } = await openFee({ status: "succeeded", received: 6500 });
    await cardJobRun(db(), at(6 * MIN));
    expect([(await row(id)).status, await fee(tripId)], "setup: paid").toEqual(["succeeded", "paid"]);
    await cardJobRun(db(), at(30 * MIN));
    expect((await row(id)).status, "nothing given back: unchanged").toBe("succeeded");
    fake.givenBack.set(id, 6500); // the admin gave it back in Stripe's dashboard
    await cardJobRun(db(), at(DAY));
    expect([(await row(id)).status, (await row(id)).refunded_at, await fee(tripId)]).toEqual(["refunded", at(DAY), "refunded"]);
    const asked = fake.ops("refunded_of").length;
    await cardJobRun(db(), at(3 * DAY));
    expect(fake.ops("refunded_of").length, "never read again").toBe(asked);
  });

  it("a PART given back by hand at Stripe: the fee stays paid and ONE staff alert, by the card job or the message", async () => {
    const { tripId, id } = await openFee({ status: "succeeded", received: 6500 });
    await cardJobRun(db(), at(6 * MIN));
    fake.givenBack.set(id, 2000);
    await cardJobRun(db(), at(DAY));
    await cardJobRun(db(), at(3 * DAY));
    expect([(await row(id)).status, await fee(tripId)], "nothing recorded as refunded").toEqual(["succeeded", "paid"]);
    const alerts = await db().selectFrom("card_alerts").select(["alert_key", "trip_id", "zone_id", "detail"]).where("trip_id", "=", tripId).execute();
    expect(alerts.map((a) => [a.alert_key, a.zone_id])).toEqual([[`refund_part:${id}:2000`, "Z001"]]);
    expect(alerts[0]!.detail).toContain("2000");
  });

  it("L-REFUND-BY-HAND-STRIPE: a paid payment is read for such a refund only in its first 180 days", async () => {
    const { id } = await openFee({ status: "succeeded", received: 6500 });
    await cardJobRun(db(), at(6 * MIN));
    fake.givenBack.set(id, 6500);
    await db().updateTable("stripe_payments").set({ created_at: at(-181 * DAY) }).where("payment_intent_id", "=", id).execute();
    const asked = fake.ops("refunded_of").length;
    await cardJobRun(db(), at(DAY));
    expect([fake.ops("refunded_of").length, (await row(id)).status]).toEqual([asked, "succeeded"]);
  });

  it("L-FEE-REFUND-READER-PROOF: a FAILED refund that Stripe still counts in amount_refunded never reads as refunded", async () => {
    const { tripId, id } = await refundAsked();
    fake.givenBack.set(id, 6500); // the charge still counts it
    fake.refundStatuses.set("re_1", "failed"); // but the payment's own refund failed
    await cardJobRun(db(), at(DAY));
    expect([(await row(id)).status, await fee(tripId)], "paid again, not refunded").toEqual(["succeeded", "paid"]);
    await cardJobRun(db(), at(3 * DAY));
    expect([(await row(id)).status, await fee(tripId)], "the reader does not undo the undo").toEqual(["succeeded", "paid"]);
    fake.refundStatuses.set("re_1", "pending");
    const pending = await refundAsked();
    fake.givenBack.set(pending.id, 6500);
    await cardJobRun(db(), at(DAY));
    expect((await row(pending.id)).status, "its own refund not yet succeeded: still on its way").toBe("refund_pending");
  });

  it("Q92: for 14 days after a refund the card job asks once a day for the refund's own state; a late failure: the alert and paid again", async () => {
    const { tripId, id } = await refundAsked();
    fake.givenBack.set(id, 6500);
    await cardJobRun(db(), at(30 * MIN));
    expect([(await row(id)).status, await fee(tripId)], "setup: refunded").toEqual(["refunded", "refunded"]);
    const asks = () => fake.ops("refund_status").filter((c) => c["id"] === "re_1").length;
    const before = asks();
    await cardJobRun(db(), at(2 * 60 * MIN));
    expect(asks(), "not again within the day").toBe(before);
    await cardJobRun(db(), at(DAY + 60 * MIN));
    expect(asks(), "once a day").toBe(before + 1);
    expect((await row(id)).status, "still succeeded at Stripe: unchanged").toBe("refunded");
    fake.refundStatuses.set("re_1", "failed");
    await cardJobRun(db(), at(3 * DAY));
    expect([(await row(id)).status, await fee(tripId)], "the same way back as with the message").toEqual(["succeeded", "paid"]);
    expect(await db().selectFrom("card_alerts").select("trip_id").where("alert_key", "=", "refund_failed:re_1").execute()).toEqual([{ trip_id: tripId }]);
    expect(fake.ops("refund").length, "reads only: no new refund").toBe(0);
  });

  it("small find 00:57: from day 14 to day 90 after the refund it is asked once a WEEK; a failure on day 20 (message lost) is recorded", async () => {
    const { tripId, id } = await refundAsked();
    fake.givenBack.set(id, 6500);
    await cardJobRun(db(), at(30 * MIN));
    await db().updateTable("stripe_payments").set({ refunded_at: at(-15 * DAY), last_read_at: at(-2 * DAY) }).where("payment_intent_id", "=", id).execute();
    const asks = () => fake.ops("refund_status").filter((c) => c["id"] === "re_1").length;
    const before = asks();
    await cardJobRun(db(), at(31 * MIN));
    expect(asks(), "read 2 days ago: not yet (once a week past day 14)").toBe(before);
    await cardJobRun(db(), at(5 * DAY + MIN));
    expect(asks(), "7 days after the last read: asked").toBe(before + 1);
    expect((await row(id)).status).toBe("refunded");
    fake.refundStatuses.set("re_1", "failed");
    await cardJobRun(db(), at(13 * DAY));
    expect([(await row(id)).status, await fee(tripId)], "a failure past day 14 is recorded as its message would be").toEqual(["succeeded", "paid"]);
    expect(fake.ops("refund").length, "reads only").toBe(0);
  });

  it("small find 00:57: past 90 days after the refund it is not read any more", async () => {
    const { id } = await refundAsked();
    fake.givenBack.set(id, 6500);
    await cardJobRun(db(), at(30 * MIN));
    await db().updateTable("stripe_payments").set({ refunded_at: at(-91 * DAY), last_read_at: at(-30 * DAY) }).where("payment_intent_id", "=", id).execute();
    fake.refundStatuses.set("re_1", "failed");
    const before = fake.ops("refund_status").length;
    await cardJobRun(db(), at(3 * DAY));
    expect([fake.ops("refund_status").length, (await row(id)).status]).toEqual([before, "refunded"]);
  });

  it("small find 21:08: refund R1 failed, then staff gave it back by hand at Stripe and its message was lost: the card job sees the succeeded refund", async () => {
    const { tripId, id } = await refundAsked();
    const { applyIntentEvent } = await import("../../src/payments/stripeWebhook.js");
    const { riderFeeUse } = await import("../../src/riders/feeStripe.js");
    await db().transaction().execute((trx) => applyIntentEvent(trx, { rider_fee: riderFeeUse }, "refund.failed", { id: "re_1", object: "refund", payment_intent: id, status: "failed" }, at(10 * MIN)));
    fake.refundStatuses.set("re_1", "failed");
    expect([(await row(id)).status, await fee(tripId)], "R1 failed: paid again").toEqual(["succeeded", "paid"]);
    // By hand in Stripe's dashboard; Stripe may still count the failed R1 in amount_refunded, so only its list is trusted.
    fake.refundList.set(id, [{ id: "re_1", status: "failed", amountMinor: 6500 }, { id: "re_hand", status: "succeeded", amountMinor: 6500 }]);
    await cardJobRun(db(), at(DAY));
    expect([(await row(id)).status, await fee(tripId)], "the job read the list: refunded").toEqual(["refunded", "refunded"]);
    expect((await row(id)).refund_id, "R1 stays readable").toBe("re_1");
  });

  it("small find 21:08 (L): R1 failed and another refund of the full amount is still PENDING at Stripe: stays paid", async () => {
    const { tripId, id } = await refundAsked();
    const { applyIntentEvent } = await import("../../src/payments/stripeWebhook.js");
    const { riderFeeUse } = await import("../../src/riders/feeStripe.js");
    await db().transaction().execute((trx) => applyIntentEvent(trx, { rider_fee: riderFeeUse }, "refund.failed", { id: "re_1", object: "refund", payment_intent: id, status: "failed" }, at(10 * MIN)));
    fake.refundStatuses.set("re_1", "failed");
    fake.refundList.set(id, [{ id: "re_1", status: "failed", amountMinor: 6500 }, { id: "re_hand", status: "pending", amountMinor: 6500 }]);
    await cardJobRun(db(), at(DAY));
    expect([(await row(id)).status, await fee(tripId)], "a refund still on its way gives nothing back yet").toEqual(["succeeded", "paid"]);
  });

  it("small find 21:08: R1 failed and nothing else succeeded (Stripe still counts R1 in amount_refunded): stays paid", async () => {
    const { tripId, id } = await refundAsked();
    const { applyIntentEvent } = await import("../../src/payments/stripeWebhook.js");
    const { riderFeeUse } = await import("../../src/riders/feeStripe.js");
    await db().transaction().execute((trx) => applyIntentEvent(trx, { rider_fee: riderFeeUse }, "refund.failed", { id: "re_1", object: "refund", payment_intent: id, status: "failed" }, at(10 * MIN)));
    fake.refundStatuses.set("re_1", "failed");
    fake.givenBack.set(id, 6500);
    fake.refundList.set(id, [{ id: "re_1", status: "failed", amountMinor: 6500 }]);
    await cardJobRun(db(), at(DAY));
    expect([(await row(id)).status, await fee(tripId)]).toEqual(["succeeded", "paid"]);
  });

  it("L-REFUND-SPENT-ID: refund R1 fails, staff refund by hand, the card job a day later: the payment and the fee stay refunded", async () => {
    const { tripId, id } = await refundAsked();
    const { applyIntentEvent } = await import("../../src/payments/stripeWebhook.js");
    const { riderFeeUse } = await import("../../src/riders/feeStripe.js");
    // 1. Stripe's message: R1 failed (the job's later read of R1 then has a new event id of its own).
    await db().transaction().execute((trx) => applyIntentEvent(trx, { rider_fee: riderFeeUse }, "refund.failed", { id: "re_1", object: "refund", payment_intent: id, status: "failed" }, at(10 * MIN)));
    fake.refundStatuses.set("re_1", "failed");
    expect([(await row(id)).status, await fee(tripId)], "1. R1 failed: paid again").toEqual(["succeeded", "paid"]);
    await db().transaction().execute((trx) => applyIntentEvent(trx, { rider_fee: riderFeeUse }, "charge.refunded", { payment_intent: id, amount_refunded: 6500, currency: "sek" }, at(60 * MIN)));
    expect([(await row(id)).status, await fee(tripId)], "2. refunded by hand in Stripe").toEqual(["refunded", "refunded"]);
    await cardJobRun(db(), at(DAY + 2 * 60 * MIN));
    await cardJobRun(db(), at(3 * DAY));
    expect([(await row(id)).status, await fee(tripId)], "3. the job reads the spent R1 again: nothing changes").toEqual(["refunded", "refunded"]);
  });

  it("only the overpaid part was asked back: refunded, the fee stays paid; another amount changes nothing", async () => {
    const part = await refundAsked({ paid_twice: true, overpaid_minor: 1500 });
    fake.givenBack.set(part.id, 1000);
    await cardJobRun(db(), at(30 * MIN));
    expect((await row(part.id)).status).toBe("refund_pending");
    fake.givenBack.set(part.id, 1500);
    await cardJobRun(db(), at(DAY));
    expect([(await row(part.id)).status, await fee(part.tripId)]).toEqual(["refunded", "paid"]);
  });

  it("what Stripe gave back is read from the payment's own charge", async () => {
    const { stripeFromEnv } = await import("../../src/payments/stripe.js");
    let asked = "";
    const fetcher = (async (url: string) => {
      asked = url;
      return new Response(JSON.stringify({ id: "pi_b", status: "succeeded", amount: 6500, currency: "sek", latest_charge: { id: "ch_b", amount_refunded: 1500, currency: "sek" } }), { status: 200 });
    }) as unknown as typeof fetch;
    const s = stripeFromEnv({ MOVERA_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_FAKE", STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE" }, fetcher)!;
    expect(await s.card!.refundedOf("pi_b")).toEqual({ amountRefundedMinor: 1500, currency: "SEK" });
    expect(asked).toContain("payment_intents/pi_b?expand[]=latest_charge");
  });

  it("cancelled or failed here but paid at Stripe: the money counts", async () => {
    for (const local of ["canceled", "failed"]) {
      const { tripId, id } = await openFee({ status: "succeeded", received: 6500 }, local);
      await cardJobRun(db(), at(6 * MIN));
      expect([await fee(tripId), (await row(id)).status], local).toEqual(["paid", "succeeded"]);
    }
  });

  it("no answer, or a payment Stripe does not know: nothing changes, no alert, and the others go on", async () => {
    const unknown = await openFee(null);
    const paid = await openFee({ status: "succeeded", received: 6500 });
    fake.state.retrieveOutages = 2;
    await cardJobRun(db(), at(6 * MIN));
    expect([await fee(unknown.tripId), await fee(paid.tripId)]).toEqual(["owed", "owed"]);
    await cardJobRun(db(), at(30 * MIN));
    expect([await fee(unknown.tripId), (await row(unknown.id)).status, await fee(paid.tripId)]).toEqual(["owed", "requires_payment", "paid"]);
    expect(await db().selectFrom("card_alerts").select("title").execute()).toEqual([]);
  });
});

describe("a card part under Stripe's smallest charge, again and again", () => {
  /** An ended ride whose card part of `amount` was refused or too small: the open debt the job then drops. */
  async function small(amount: number, days: number, who = rider.id) {
    const tripId = await insertTrip(db(), who, { status: "completed" });
    await db().updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "=", tripId).execute();
    await db().insertInto("rider_card_debts").values({ debt_id: `cdb_${tripId}`, rider_id: who, trip_id: tripId, currency: "SEK", amount_minor: amount, status: "open", created_at: at(days * DAY) } as never).execute();
    await cardSweep(db(), at(days * DAY));
  }
  const alerts = async () => (await db().selectFrom("card_alerts").select(["title", "detail"]).where("alert_key", "like", "small_card_parts:%").execute());

  it("the fifth within 30 days: one alert with the count and the sum; the sixth adds none; spread out or another rider: none", async () => {
    for (let i = 0; i < 4; i++) await small(200, i);
    expect(await alerts()).toEqual([]);
    const other = await sim.rider(1);
    await small(200, 4, other.id);
    expect(await alerts()).toEqual([]);
    await small(250, 4);
    expect(await alerts()).toEqual([{ title: "A rider often leaves a card part too small to charge", detail: `${rider.id}: 5 rides in 30 days, 10.50 SEK carried by Movera` }]);
    await small(200, 5);
    expect(await alerts()).toHaveLength(1);
  });

  it("five rides over more than 30 days: no alert", async () => {
    for (let i = 0; i < 5; i++) await small(200, i * 10);
    expect(await alerts()).toEqual([]);
  });
});

describe("small find 01:14: the card job writes one line per round, with counts only", () => {
  it("one line per run: each part with its count, how many payments it read; no ids, no amounts", async () => {
    const tripId = await insertTrip(db(), rider.id, { status: "cancelled_by_rider" });
    await db().insertInto("stripe_payments").values({ payment_intent_id: "pi_round_1", purpose: "rider_fee", subject_id: rider.id, ref_id: tripId, currency: "SEK", amount_minor: 6500, status: "requires_payment" as never, client_secret: null, created_at: new Date(sim.clock.now.getTime() - 10 * MIN) } as never).execute();
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await cardJobRun(db(), at(0));
      const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("card job: round"));
      expect(lines.length, lines.join("\n")).toBe(1);
      const line = JSON.parse(lines[0]!) as { msg: string; parts: Record<string, unknown>; failed: string[]; ms: number };
      expect(line.parts["paymentsReread"]).toEqual({ read: 1, recorded: 0 });
      expect(Object.keys(line.parts)).toEqual(expect.arrayContaining(["sweep", "transfers", "refundsReread", "health"]));
      expect(line.failed).toEqual([]);
      expect(lines[0]).not.toContain("pi_round_1");
      expect(lines[0]).not.toContain(rider.id);
    } finally {
      spy.mockRestore();
    }
  });
});
