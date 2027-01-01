import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { sendQueuedRefunds } from "../../src/payments/cardRefund.js";
import { StripeRefused } from "../../src/payments/stripe.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * Plan job 13, server part: the rider's app is told what really happened to a card refund (RiderRefund.cardRefund), from
 * Stripe's own answers and events. A refund Stripe could not give back is never told as given: she chooses another way.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let n = 0;
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const sweep = () => cardSweep(sim.db, sim.clock.now);
const wallet = async () => Number((await sim.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).where("currency", "=", "SEK").executeTakeFirst())?.balance_minor ?? 0);

/** An ended card ride, held for its price; `captured` = the card job took it. */
async function cardRide(fare: number, captured = true): Promise<string> {
  const id = (await rider.book()).tripId;
  const pm = `pm_card__${rider.id}`;
  const pi = (await fake.card.hold({ amountMinor: fare, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: id }, idempotencyKey: `t:${id}` })).id;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: fare, wallet_applied_minor: 0, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: fare, hold_expires_at: new Date(sim.clock.now.getTime() + 86_400_000), card_state: "held" }).where("trip_id", "=", id).execute();
  if (captured) await sweep();
  return id;
}
async function refund(id: string, amountMinor: number): Promise<Json> {
  const res = await owner.post(`/admin/trips/${id}/refund`, { amount: sek(amountMinor), reason: "test refund", expectedVersion: (await owner.trip(id))["version"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const mine = async (id: string) => ((await rider.get("/rider/refunds")).body["items"] as Json[]).filter((r) => r["tripId"] === id);
const op = async (id: string) => sim.db.selectFrom("card_ops").selectAll().where("ref_id", "=", id).where("kind", "=", "refund").orderBy("op_key").executeTakeFirstOrThrow();
/** Stripe's own event about the ride's refund. */
async function stripeSays(id: string, type: "refund.failed" | "charge.refund.updated", status: string, eventId = `evt_rs_${++n}`) {
  const o = await op(id);
  const pi = (o.payload as { paymentIntentId: string }).paymentIntentId;
  if (o.stripe_id) fake.refundStatuses.set(o.stripe_id, status);
  const { raw, header } = fake.signed({ id: eventId, type, data: { object: { id: o.stripe_id ?? "re_early", payment_intent: pi, status, metadata: { op: o.op_key }, ...(status === "failed" ? { failure_reason: "expired_or_canceled_card" } : {}) } } }, sim.clock.now);
  const res = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "stripe-signature": header, "content-type": "application/json" }, payload: raw });
  expect(res.statusCode, res.body).toBe(200);
}
const CHOICES = ["wallet", "swish", "bank"];

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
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
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
});

describe("what the rider is told about a card refund", () => {
  it("on its way until Stripe has given it, then sent with the date", async () => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    expect(await mine(id)).toMatchObject([{ destination: "card", amount: sek(8_000), cardRefund: { state: "on_its_way" } }]);
    expect((await mine(id))[0]!["cardRefund"]).not.toHaveProperty("sentAt");
    await sweep();
    expect((await mine(id))[0]!["cardRefund"]).toEqual({ state: "sent", sentAt: sim.clock.now.toISOString() });
  });

  it("Stripe answers 'pending': still on its way; Stripe's later 'succeeded' makes it sent", async () => {
    const id = await cardRide(20_000);
    const real = fake.api.refund.bind(fake.api);
    fake.api.refund = async (i) => ({ ...(await real(i)), status: "pending" });
    try {
      await refund(id, 8_000);
      await sweep();
    } finally {
      fake.api.refund = real;
    }
    expect((await mine(id))[0]!["cardRefund"]).toEqual({ state: "on_its_way" });
    await stripeSays(id, "charge.refund.updated", "succeeded");
    expect((await mine(id))[0]!["cardRefund"]).toMatchObject({ state: "sent" });
  });

  it("only the end of the ride takes less (nothing was charged yet): not_charged, never 'sent'", async () => {
    const id = await cardRide(20_000, false);
    await refund(id, 8_000);
    await sweep();
    expect(fake.refunds).toEqual([]);
    expect((await mine(id))[0]!["cardRefund"]).toEqual({ state: "not_charged" });
  });

  it("a part first lowered her open card debt: amount names what really goes back to the card; the debt alone: not_charged", async () => {
    const owes = async (amount: number) => {
      const id = await cardRide(20_000);
      await sim.db.insertInto("rider_card_debts").values({ debt_id: `cdb_rs_${id}`, rider_id: rider.id, trip_id: id, currency: "SEK", amount_minor: amount, payment_method_id: null, retries: 0, next_retry_at: null, status: "open", created_at: sim.clock.now, paid_at: null }).execute();
      await sim.db.updateTable("trips").set({ fare_minor: 20_000 + amount }).where("trip_id", "=", id).execute();
      return id;
    };
    const a = await owes(3_000);
    await refund(a, 8_000);
    expect(await mine(a)).toMatchObject([{ amount: sek(8_000), cardRefund: { state: "on_its_way", amount: sek(5_000) } }]);
    await sweep();
    expect((await mine(a))[0]!["cardRefund"]).toEqual({ state: "sent", sentAt: sim.clock.now.toISOString(), amount: sek(5_000) });
    const seen = (await owner.get(`/admin/refunds?tripId=${a}`)).body["items"] as Json[];
    expect(seen[0]!["cardRefund"], "the admin reads the same").toEqual((await mine(a))[0]!["cardRefund"]);
    const b = await owes(3_000);
    await refund(b, 2_000);
    expect((await mine(b))[0]!["cardRefund"]).toEqual({ state: "not_charged" });
  });

  it("a refund made before this (no link to Stripe's refund): no cardRefund at all, so the app says nothing it does not know", async () => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    await sim.db.updateTable("card_ops").set({ payload: JSON.stringify({ paymentIntentId: "pi_old", amountMinor: 8_000 }) }).where("ref_id", "=", id).where("kind", "=", "refund").execute();
    await sim.db.updateTable("refunds").set({ card_tracked: false }).where("trip_id", "=", id).execute();
    expect((await mine(id))[0]).not.toHaveProperty("cardRefund");
  });
});

describe("Stripe could not give it back: she gets it another way", () => {
  it.each(["refund.failed", "charge.refund.updated"] as const)("%s after it was sent: never told as sent; she chooses where it goes, once; the same event again changes nothing", async (type) => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    await sweep();
    await stripeSays(id, type, "failed");
    await stripeSays(id, type, "failed");
    const rows = await mine(id);
    expect(rows).toMatchObject([{ destination: null, amount: sek(8_000), choices: CHOICES, cardRefund: { state: "failed" } }]);
    const before = await wallet();
    const path = `/rider/refunds/${String(rows[0]!["refundId"])}/destination`;
    expect((await rider.post(path, { method: "wallet" })).status).toBe(200);
    expect((await rider.post(path, { method: "wallet" })).status).toBe(409);
    expect(await wallet()).toBe(before + 8_000);
    await stripeSays(id, type, "failed");
    expect(await mine(id)).toMatchObject([{ destination: "wallet" }]);
    // The books stay: one refund of 8 000 on the ride; the admin still has the alert.
    expect(Number((await sim.db.selectFrom("trips").select("refunded_minor").where("trip_id", "=", id).executeTakeFirstOrThrow()).refunded_minor)).toBe(8_000);
    expect((await sim.db.selectFrom("card_alerts").select("title").where("trip_id", "=", id).execute()).map((a) => a.title)).toEqual(["A card refund failed"]);
  });

  it("Stripe takes the refund and answers 'failed' at once: hers to choose, never sent again", async () => {
    const id = await cardRide(20_000);
    const real = fake.api.refund.bind(fake.api);
    fake.api.refund = async (i) => ({ ...(await real(i)), status: "failed" });
    try {
      await refund(id, 8_000);
      await sendQueuedRefunds(sim.db, fake.api, sim.clock.now);
    } finally {
      fake.api.refund = real;
    }
    await sweep();
    expect(fake.ops("refund")).toHaveLength(1);
    expect(await mine(id)).toMatchObject([{ destination: null, amount: sek(8_000), choices: CHOICES, cardRefund: { state: "failed" } }]);
  });

  /** Stripe refuses the request itself, for a reason that says nothing about her card. */
  async function refusedRequest(code: string): Promise<string> {
    const id = await cardRide(20_000);
    const real = fake.api.refund;
    fake.api.refund = async () => { throw new StripeRefused(code); };
    try {
      await refund(id, 8_000);
      await sendQueuedRefunds(sim.db, fake.api, sim.clock.now); // not through the job, which only logs an error
    } finally {
      fake.api.refund = real;
    }
    await sweep();
    return id;
  }
  const failedList = async (id: string) => ((await owner.get("/admin/refunds/card-failed")).body["items"] as Json[]).filter((x) => x["tripId"] === id);

  it("Stripe refuses the request: not sent again, an alert, on the admin's list; hers to choose only when the admin says so", async () => {
    const id = await refusedRequest("charge_disputed");
    expect(fake.refunds).toEqual([]);
    expect(await mine(id)).toMatchObject([{ destination: "card", amount: sek(8_000), cardRefund: { state: "on_its_way" } }]);
    expect(await sim.db.selectFrom("notifications").select("title").where("trip_id", "=", id).where("title", "in", ["Your card could not take the refund", "Ditt kort kunde inte ta emot återbetalningen"]).execute()).toEqual([]);
    expect((await sim.db.selectFrom("card_alerts").select(["title", "solved_at"]).where("trip_id", "=", id).execute())).toEqual([{ title: "A card refund was refused by Stripe", solved_at: null }]);
    const [item] = await failedList(id);
    expect(item).toMatchObject({ amount: sek(8_000), canLetChoose: true });
    const res = await owner.post(`/admin/refunds/card-failed/${encodeURIComponent(item!["failureId"])}/let-rider-choose`, { reason: "looked in Stripe" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await mine(id)).toMatchObject([{ destination: null, amount: sek(8_000), choices: CHOICES, cardRefund: { state: "failed" } }]);
    expect(await failedList(id)).toEqual([]);
    expect((await sim.db.selectFrom("card_alerts").select("solved_at").where("trip_id", "=", id).executeTakeFirstOrThrow()).solved_at).not.toBeNull();
  });

  // v0.18.254 (cardRefundFailedAdmin.givenBack, row L-REFUND-GIVEN-BY-HAND; leading Q42).
  const givenBack = (failureId: string, body: Json = { note: "paid by Swish" }) => owner.post(`/admin/refunds/card-failed/${encodeURIComponent(failureId)}/given-back`, body);
  const setMax = async (maxMinor: number | null) => {
    await sim.db.deleteFrom("admin_approval_settings").execute();
    if (maxMinor !== null) await sim.db.insertInto("admin_approval_settings").values({ id: 1, on_switch: true, max_minor: JSON.stringify({ SEK: maxMinor }), updated_at: sim.clock.now }).execute();
  };
  it("given back outside Movera: the admin says so; she is told given_back, never sent to the card, the row and its alert go, audited; a second press is 409 settled", async () => {
    const id = await refusedRequest("charge_already_refunded");
    const [item] = await failedList(id);
    const res = await givenBack(item!["failureId"] as string);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ failureId: item!["failureId"], tripId: id, amount: sek(8_000), givenBackAt: sim.clock.now.toISOString() });
    // v0.18.293: the money did not go to her card through Movera, so nobody is told that it did.
    expect((await mine(id)).map((r) => [r["amount"], r["cardRefund"]])).toEqual([[sek(8_000), { state: "given_back", givenBackAt: sim.clock.now.toISOString() }]]);
    const seen = (await owner.get(`/admin/refunds?tripId=${id}`)).body["items"] as Json[];
    expect(seen[0]!["cardRefund"], "the admin reads the same").toEqual({ state: "given_back", givenBackAt: sim.clock.now.toISOString() });
    expect(await failedList(id)).toEqual([]);
    expect((await sim.db.selectFrom("card_alerts").select("solved_at").where("trip_id", "=", id).executeTakeFirstOrThrow()).solved_at).not.toBeNull();
    const audits = await sim.db.selectFrom("admin_audit").select(["action", "detail"]).where("target_id", "=", id).where("action", "=", "refund.given_back").execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.detail).toMatchObject({ note: "paid by Swish" });
    for (let i = 0; i < 3; i++) await sweep();
    expect(fake.refunds, "never sent to the card again").toEqual([]);
    const again = await givenBack(item!["failureId"] as string);
    expect([again.status, again.body["reason"]]).toEqual([409, "card_refund_failure_settled"]);
    expect([(await givenBack("no_such_failure")).status, (await givenBack("no_such_failure")).body["reason"]]).toEqual([404, "card_refund_failure_not_found"]);
  });
  it("v0.18.293: one of two card payments was given back by hand: a row of its own says given_back, the other stays sent; the sum stays", async () => {
    const id = await cardRide(20_000);
    await sim.db.insertInto("card_ops").values({ op_key: `ride_extra:${id}:5000`, kind: "charge", ref_id: id, status: "done", stripe_id: `pi_extra_${id}`, result: null, payload: JSON.stringify({ amountMinor: 5_000 }), created_at: new Date(sim.clock.now.getTime() + 1_000), done_at: sim.clock.now }).execute();
    await sim.db.updateTable("trips").set({ fare_minor: 25_000 }).where("trip_id", "=", id).execute();
    const real = fake.api.refund.bind(fake.api);
    fake.api.refund = async (i) => { if (i.amountMinor === 5_000) throw new StripeRefused("charge_already_refunded"); return real(i); };
    try {
      await refund(id, 25_000);
      await sendQueuedRefunds(sim.db, fake.api, sim.clock.now);
    } finally {
      fake.api.refund = real;
    }
    const [item] = await failedList(id);
    expect(item).toMatchObject({ amount: sek(5_000) });
    expect((await givenBack(item!["failureId"] as string)).status).toBe(200);
    const rows = (await mine(id)).map((r) => [r["amount"]["amountMinor"], r["destination"], r["cardRefund"]?.["state"]]).sort();
    expect(rows).toEqual([[20_000, "card", "sent"], [5_000, "card", "given_back"]].sort());
    expect(Number((await sim.db.selectFrom("trips").select("refunded_minor").where("trip_id", "=", id).executeTakeFirstOrThrow()).refunded_minor)).toBe(25_000);
  });
  // Row L-GIVEN-BACK-TWICE: money given back by hand and then by the card as well is never silent.
  const paidTwice = async (id: string) => (await sim.db.selectFrom("card_alerts").select("alert_key").where("trip_id", "=", id).where("alert_key", "like", "refund_paid_twice:%").execute()).length;
  async function chargeRefunded(id: string, refundedMinor: number) {
    const r = await sim.db.selectFrom("trips").select(["payment_intent_id"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
    const { raw, header } = fake.signed({ id: `evt_cr_${++n}`, type: "charge.refunded", data: { object: { id: `ch_${id}`, object: "charge", payment_intent: r.payment_intent_id, amount: 20_000, amount_captured: 20_000, captured: true, amount_refunded: refundedMinor, currency: "sek" } } }, sim.clock.now);
    const res = await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "stripe-signature": header, "content-type": "application/json" }, payload: raw });
    expect(res.statusCode, res.body).toBe(200);
  }
  it("L-GIVEN-BACK-TWICE: given back, then Stripe says the card refund succeeded after all: alarm refund_paid_twice, once", async () => {
    const id = await refusedRequest("charge_already_refunded");
    const [item] = await failedList(id);
    expect((await givenBack(item!["failureId"] as string)).status).toBe(200);
    await stripeSays(id, "charge.refund.updated", "succeeded");
    await stripeSays(id, "charge.refund.updated", "succeeded");
    expect(await paidTwice(id)).toBe(1);
    expect((await mine(id)).map((r) => r["cardRefund"]?.["state"]), "a person looks at it; the app says nothing new").toEqual(["given_back"]);
  });
  it("L-GIVEN-BACK-TWICE: given back, then the same amount refunded by hand in Stripe's dashboard: alarm refund_paid_twice", async () => {
    const id = await refusedRequest("charge_already_refunded");
    const [item] = await failedList(id);
    expect((await givenBack(item!["failureId"] as string)).status).toBe(200);
    await chargeRefunded(id, 8_000);
    expect(await paidTwice(id)).toBe(1);
  });
  it("L-GIVEN-BACK-TWICE (L's note): two refunds given back on one trip, then both refunded by hand in Stripe too: one alarm EACH", async () => {
    const id = await cardRide(20_000);
    const real = fake.api.refund;
    fake.api.refund = async () => { throw new StripeRefused("charge_already_refunded"); };
    try {
      await refund(id, 8_000);
      await sendQueuedRefunds(sim.db, fake.api, sim.clock.now);
      await refund(id, 5_000);
      await sendQueuedRefunds(sim.db, fake.api, sim.clock.now);
    } finally {
      fake.api.refund = real;
    }
    await sweep();
    const items = await failedList(id);
    expect(items.length, JSON.stringify(items)).toBe(2);
    for (const item of items) expect((await givenBack(item["failureId"] as string)).status).toBe(200);
    await chargeRefunded(id, 13_000);
    const alarms = await sim.db.selectFrom("card_alerts").select(["alert_key", "detail"]).where("trip_id", "=", id).where("alert_key", "like", "refund_paid_twice:%").execute();
    expect(alarms.length, JSON.stringify(alarms)).toBe(2);
    expect(alarms.map((a) => a.detail).join(" ")).toMatch(/80,00[\s\S]*50,00|50,00[\s\S]*80,00/);
  });
  it("L-GIVEN-BACK-TWICE: refunded in Stripe's dashboard first (that IS the money given back), then marked: no paid-twice alarm", async () => {
    const id = await refusedRequest("charge_already_refunded");
    await chargeRefunded(id, 8_000);
    const [item] = await failedList(id);
    expect((await givenBack(item!["failureId"] as string)).status).toBe(200);
    await chargeRefunded(id, 8_000); // Stripe sends the same charge again
    expect(await paidTwice(id)).toBe(0);
  });
  it("L-GIVEN-BACK-TWICE: the audit line carries the amount and the currency", async () => {
    const id = await refusedRequest("charge_already_refunded");
    const [item] = await failedList(id);
    expect((await givenBack(item!["failureId"] as string)).status).toBe(200);
    const line = await sim.db.selectFrom("admin_audit").select("detail").where("target_id", "=", id).where("action", "=", "refund.given_back").executeTakeFirstOrThrow();
    expect(line.detail).toMatchObject({ amountMinor: 8_000, currency: "SEK", note: "paid by Swish" });
  });

  it("given back after the admin let her choose: 409 settled, nothing changes", async () => {
    const id = await refusedRequest("charge_disputed");
    const [item] = await failedList(id);
    expect((await owner.post(`/admin/refunds/card-failed/${encodeURIComponent(item!["failureId"])}/let-rider-choose`, { reason: "looked in Stripe" })).status).toBe(200);
    const res = await givenBack(item!["failureId"] as string);
    expect([res.status, res.body["reason"]]).toEqual([409, "card_refund_failure_settled"]);
    expect(await mine(id)).toMatchObject([{ destination: null, cardRefund: { state: "failed" } }]);
  });
  it("counted once as money out (Q42): 80 kr under a 100 kr maximum runs at once (not 160); over the maximum it waits", async () => {
    try {
      await setMax(10_000);
      const id = await refusedRequest("charge_already_refunded");
      const [item] = await failedList(id);
      const res = await givenBack(item!["failureId"] as string);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await sim.db.selectFrom("approvals").select("approval_id").where("action", "=", "refund.given_back").execute()).toEqual([]);
      const id2 = await refusedRequest("charge_already_refunded");
      const [item2] = await failedList(id2);
      await setMax(5_000); // after her refund was made: the given-back alone is over the maximum
      const over = await givenBack(item2!["failureId"] as string);
      expect(over.status, JSON.stringify(over.body)).not.toBe(200);
      expect(await failedList(id2), "nothing changed while it waits").toHaveLength(1);
      expect(await mine(id2)).toMatchObject([{ cardRefund: { state: "on_its_way" } }]);
    } finally {
      await setMax(null);
    }
  });

  it("refused because it was already given back outside the server: never hers to choose by itself", async () => {
    const id = await refusedRequest("charge_already_refunded");
    for (let i = 0; i < 3; i++) await sweep();
    expect(await mine(id)).toMatchObject([{ destination: "card", cardRefund: { state: "on_its_way" } }]);
    const pick = await rider.post(`/rider/refunds/${(await mine(id))[0]!["refundId"]}/destination`, { destination: "wallet" });
    expect(pick.status).toBeGreaterThanOrEqual(400);
    expect(await failedList(id)).toHaveLength(1);
  });

  it("the failed event comes before the server wrote Stripe's answer down: still failed, not sent", async () => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    await stripeSays(id, "refund.failed", "failed");
    await sweep();
    expect(await mine(id)).toMatchObject([{ destination: null, cardRefund: { state: "failed" } }]);
  });

  it("one of two card payments could not be given back: only that part is hers to choose, together the refund", async () => {
    const id = await cardRide(20_000);
    await sim.db.insertInto("card_ops").values({ op_key: `ride_extra:${id}:5000`, kind: "charge", ref_id: id, status: "done", stripe_id: `pi_extra_${id}`, result: null, payload: JSON.stringify({ amountMinor: 5_000 }), created_at: new Date(sim.clock.now.getTime() + 1_000), done_at: sim.clock.now }).execute();
    await sim.db.updateTable("trips").set({ fare_minor: 25_000 }).where("trip_id", "=", id).execute();
    await refund(id, 25_000);
    await sweep();
    expect(fake.refunds.map((r) => r.amountMinor).sort()).toEqual([20_000, 5_000].sort());
    const extra = await sim.db.selectFrom("card_ops").select(["stripe_id", "op_key"]).where("kind", "=", "refund").where("ref_id", "=", id).where("op_key", "like", "%pi_extra%").executeTakeFirstOrThrow();
    fake.refundStatuses.set(extra.stripe_id!, "failed"); // what Stripe holds
    const { raw, header } = fake.signed({ id: `evt_part_${id}`, type: "refund.failed", data: { object: { id: extra.stripe_id, payment_intent: `pi_extra_${id}`, status: "failed", metadata: { op: extra.op_key } } } }, sim.clock.now);
    expect((await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "stripe-signature": header, "content-type": "application/json" }, payload: raw })).statusCode).toBe(200);
    const rows = (await mine(id)).map((r) => [r["amount"]["amountMinor"], r["destination"], r["cardRefund"]?.["state"]]).sort();
    expect(rows).toEqual([[20_000, "card", "sent"], [5_000, null, "failed"]].sort());
  });

  it("80 back, 30 of it lowered her open card debt, the 50 for the card fails: only 50 waits for her, 30 is done; she gets 50", async () => {
    const id = await cardRide(20_000);
    await sim.db.insertInto("rider_card_debts").values({ debt_id: `cdb_split_${id}`, rider_id: rider.id, trip_id: id, currency: "SEK", amount_minor: 3_000, payment_method_id: null, retries: 0, next_retry_at: null, status: "open", created_at: sim.clock.now, paid_at: null }).execute();
    await sim.db.updateTable("trips").set({ fare_minor: 23_000 }).where("trip_id", "=", id).execute();
    await refund(id, 8_000);
    await sweep();
    await stripeSays(id, "refund.failed", "failed");
    const rows = (await mine(id)).sort((a, b) => a["amount"]["amountMinor"] - b["amount"]["amountMinor"]);
    expect(rows.map((r) => [r["amount"]["amountMinor"], r["destination"], r["choices"] ?? null, r["cardRefund"]])).toEqual([[3_000, "card", null, { state: "not_charged" }], [5_000, null, CHOICES, { state: "failed" }]]);
    const before = await wallet();
    expect((await rider.post(`/rider/refunds/${String(rows[1]!["refundId"])}/destination`, { method: "wallet" })).status).toBe(200);
    expect(await wallet()).toBe(before + 5_000);
  });

  it("'canceled' is final too; she gets a push and bell, once, in her language", async () => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    await sweep();
    await stripeSays(id, "charge.refund.updated", "canceled");
    await stripeSays(id, "charge.refund.updated", "canceled");
    expect(await mine(id)).toMatchObject([{ destination: null, cardRefund: { state: "failed" } }]);
    const bells = await sim.db.selectFrom("notifications").select(["title", "body", "deep_link"]).where("trip_id", "=", id).where("title", "in", ["Your card could not take the refund", "Ditt kort kunde inte ta emot återbetalningen", "Votre carte n'a pas accepté le remboursement"]).execute();
    expect(bells).toHaveLength(1);
    expect(bells[0]!.body).toContain("80,00 kr");
    expect(bells[0]!.deep_link).toBe(`movera://trips/${id}/receipt`);
  });

  it("no answer from Stripe is never a no: still on its way, sent again later with the same key", async () => {
    const id = await cardRide(20_000);
    const real = fake.api.refund;
    const keys: string[] = [];
    fake.api.refund = async (i) => { keys.push(i.idempotencyKey); throw new Error("timeout"); };
    try {
      await refund(id, 8_000);
      await sweep();
    } catch { /* the job logs it and goes on */ } finally {
      fake.api.refund = real;
    }
    expect((await mine(id))[0]).toMatchObject({ destination: "card", cardRefund: { state: "on_its_way" } });
    await cardSweep(sim.db, new Date(sim.clock.now.getTime() + 3_600_000));
    expect(fake.refunds.map((r) => r.idempotencyKey)).toEqual(keys.slice(0, 1));
    expect((await mine(id))[0]).toMatchObject({ cardRefund: { state: "sent" } });
  });

  it("after the flip the card refund is closed: no job sends it again", async () => {
    const id = await cardRide(20_000);
    await refund(id, 8_000);
    await sweep();
    await stripeSays(id, "refund.failed", "failed");
    fake.calls.length = 0;
    for (const h of [1, 24, 48]) await cardSweep(sim.db, new Date(sim.clock.now.getTime() + h * 3_600_000));
    expect(fake.ops("refund")).toEqual([]);
  });

  it("Stripe says 'succeeded' after all: before she chose = sent, no choice; after she chose = a loud alert, nothing by itself", async () => {
    const a = await cardRide(20_000);
    await refund(a, 8_000);
    await sweep();
    await stripeSays(a, "refund.failed", "failed");
    await stripeSays(a, "charge.refund.updated", "succeeded");
    const back = (await mine(a))[0]!;
    expect(back).toMatchObject({ destination: "card", cardRefund: { state: "sent" } });
    expect(back).not.toHaveProperty("choices");
    expect((await rider.post(`/rider/refunds/${String(back["refundId"])}/destination`, { method: "wallet" })).status).toBe(409);

    const b = await cardRide(20_000);
    await refund(b, 8_000);
    await sweep();
    await stripeSays(b, "refund.failed", "failed");
    const before = await wallet();
    expect((await rider.post(`/rider/refunds/${String((await mine(b))[0]!["refundId"])}/destination`, { method: "wallet" })).status).toBe(200);
    await stripeSays(b, "charge.refund.updated", "succeeded");
    await stripeSays(b, "charge.refund.updated", "succeeded");
    expect(await wallet(), "nothing is taken back by itself").toBe(before + 8_000);
    expect((await sim.db.selectFrom("card_alerts").select("title").where("trip_id", "=", b).where("alert_key", "like", "refund_paid_twice:%").execute()).map((x) => x.title)).toEqual(["A refund was paid twice: the card took it after all"]);
  });

  it("'Mark as paid' asks Stripe once more: the card has it after all = 409, not paid; no answer = 503, not paid; still failed = paid", async () => {
    const swish = async () => {
      const id = await cardRide(20_000);
      await refund(id, 8_000);
      await sweep();
      await stripeSays(id, "refund.failed", "failed");
      const refundId = String((await mine(id))[0]!["refundId"]);
      expect((await rider.post(`/rider/refunds/${refundId}/destination`, { method: "swish", swish: { phone: "+46701740645" } })).status).toBe(200);
      return { id, refundId, stripeId: (await op(id)).stripe_id! };
    };
    const a = await swish();
    fake.refundStatuses.set(a.stripeId, "succeeded");
    const no = await owner.post(`/admin/refunds/${a.refundId}/paid`, {});
    expect([no.status, no.body["reason"]]).toEqual([409, "card_refund_sent"]);
    expect((await sim.db.selectFrom("refunds").select("payout_status").where("refund_id", "=", a.refundId).executeTakeFirstOrThrow()).payout_status).toBe("pending");
    expect((await owner.post(`/admin/refunds/${a.refundId}/paid`, {})).status).toBe(409);
    const b = await swish();
    fake.state.retrieveOutages = 1;
    const down = await owner.post(`/admin/refunds/${b.refundId}/paid`, {});
    expect([down.status, down.body["reason"]]).toEqual([503, "payments_unavailable"]);
    expect((await owner.post(`/admin/refunds/${b.refundId}/paid`, {})).status).toBe(200);
  });
});

describe("card refunds that failed before this: a list, one button per row", () => {
  async function old(amount = 8_000): Promise<{ id: string; failureId: string; stripeId: string }> {
    const id = await cardRide(20_000);
    await refund(id, amount);
    await sweep();
    const o = await op(id);
    await sim.db.updateTable("card_ops").set({ payload: JSON.stringify({ paymentIntentId: (o.payload as { paymentIntentId: string }).paymentIntentId, amountMinor: amount }), result: null }).where("op_key", "=", o.op_key).execute();
    await sim.db.updateTable("refunds").set({ card_tracked: false }).where("trip_id", "=", id).execute();
    await sim.db.insertInto("card_alerts").values({ alert_key: `refund_failed:${o.stripe_id}`, zone_id: "Z001", trip_id: id, driver_id: null, title: "A card refund failed", detail: "", created_at: sim.clock.now, solved_at: null }).execute();
    fake.refundStatuses.set(o.stripe_id!, "failed");
    return { id, failureId: o.op_key, stripeId: o.stripe_id! };
  }
  const list = async () => (await owner.get("/admin/refunds/card-failed")).body["items"] as Json[];
  const press = (failureId: string) => owner.post(`/admin/refunds/card-failed/${encodeURIComponent(failureId)}/let-rider-choose`, { reason: "card closed" });

  it("listed, let her choose: the same flip, audited, off the list; a second press changes nothing", async () => {
    const o = await old();
    expect((await list()).find((x) => x["failureId"] === o.failureId)).toMatchObject({ tripId: o.id, amount: sek(8_000), canLetChoose: true });
    const res = await press(o.failureId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await mine(o.id)).toMatchObject([{ destination: null, amount: sek(8_000), choices: CHOICES, cardRefund: { state: "failed" } }]);
    expect((await list()).some((x) => x["failureId"] === o.failureId)).toBe(false);
    expect((await sim.db.selectFrom("admin_audit").select("action").where("target_id", "=", o.id).where("action", "=", "refund.let_rider_choose").execute())).toHaveLength(1);
    expect([(await press(o.failureId)).status, (await mine(o.id)).length]).toEqual([404, 1]);
  });
  it("v0.18.293: an old failure given back by hand, a part of a bigger old row: only that part is told, given_back", async () => {
    const o = await old();
    await sim.db.updateTable("refunds").set({ amount_minor: 10_000 }).where("trip_id", "=", o.id).execute();
    const res = await owner.post(`/admin/refunds/card-failed/${encodeURIComponent(o.failureId)}/given-back`, { note: "paid by Swish" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = (await mine(o.id)).sort((a, b) => a["amount"]["amountMinor"] - b["amount"]["amountMinor"]);
    expect(rows.map((r) => [r["amount"]["amountMinor"], r["cardRefund"]?.["state"]])).toEqual([[2_000, undefined], [8_000, "given_back"]]);
  });
  it("given back, but Stripe says the card has it after all: 409 card_refund_sent, nothing changes", async () => {
    const o = await old();
    fake.refundStatuses.set(o.stripeId, "succeeded");
    const res = await owner.post(`/admin/refunds/card-failed/${encodeURIComponent(o.failureId)}/given-back`, { note: "paid by Swish" });
    expect([res.status, res.body["reason"]]).toEqual([409, "card_refund_sent"]);
    expect(await sim.db.selectFrom("admin_audit").select("action").where("target_id", "=", o.id).where("action", "=", "refund.given_back").execute()).toEqual([]);
  });
  it("Stripe says the card has it: refused, nothing changes", async () => {
    const o = await old();
    fake.refundStatuses.set(o.stripeId, "succeeded");
    const res = await press(o.failureId);
    expect([res.status, res.body["reason"]]).toEqual([409, "card_refund_sent"]);
    expect((await mine(o.id))[0]).toMatchObject({ destination: "card" });
  });
});
