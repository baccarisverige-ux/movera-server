import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { seedTestPhones, TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { readEnv } from "../../src/env.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { stripeSignatureHeader, type StripeApi } from "../../src/payments/stripe.js";
import { rereadStripePayments } from "../../src/payments/stripePaymentReread.js";
import { feeIntoWallet } from "../../src/riders/debt.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertTrip } from "../support/seed.js";
import { call, fixedRouter, signIn, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * v0.18.356 (contract.json#stripeFees.webhook): the payment provider's messages about a fee's payment can come late and in
 * the wrong order. A word that would undo a newer state is asked about first.
 */
const HOOK = ["whsec", "late", "words"].join("_"); // made up, test only
const FEE = 6500;
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-20T10:00:00.000Z") };
const at = (minutes: number) => new Date(clock.now.getTime() + minutes * 60_000);
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
let sara: { id: string; headers: Record<string, string> };
let finance: Record<string, string>;
let n = 0;

/** What the provider holds: the refunds of a payment, and the payment itself. */
type Held = { id: string; status: string; amountMinor: number };
const refundsAt = new Map<string, Held[]>();
const payments = new Map<string, string>();
const keys = new Map<string, string>();
let down = false;
/** Transactions left open while the provider was asked after a message (must stay 0). */
let openWhileAsked: number[] = [];
const openTransactions = async () =>
  Number((await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`.execute(database.db)).rows[0]!.n);
const answer = <T>(value: T): T => {
  if (down) throw new Error("the provider does not answer");
  return value;
};
const provider = {
  publishableKey: "pk_test_late",
  webhookSecret: HOOK,
  async createPaymentIntent(input: { amountMinor: number; currency: string }) {
    const id = `pi_late_${++n}`;
    payments.set(id, "requires_payment_method");
    return { id, clientSecret: "x", amountMinor: input.amountMinor, currency: input.currency, status: "requires_payment_method" };
  },
  async cancelPaymentIntent() {},
  async refund({ paymentIntentId, amountMinor, idempotencyKey }: { paymentIntentId: string; amountMinor?: number; idempotencyKey: string }) {
    const known = keys.get(idempotencyKey);
    if (known) return { id: known };
    const id = `re_late_${++n}`;
    keys.set(idempotencyKey, id);
    refundsAt.set(paymentIntentId, [...(refundsAt.get(paymentIntentId) ?? []), { id, status: "pending", amountMinor: amountMinor ?? FEE }]);
    return { id, status: "pending" };
  },
  async refundStatus(id: string) {
    const held = [...refundsAt.values()].flat().find((r) => r.id === id)!;
    return answer({ id, status: held.status });
  },
  async refundsOf(pi: string) {
    openWhileAsked.push(await openTransactions());
    return answer(refundsAt.get(pi) ?? []);
  },
  card: {
    async retrieveIntent(id: string) {
      openWhileAsked.push(await openTransactions());
      return answer({ id, status: payments.get(id)!, amountMinor: FEE, amountReceivedMinor: FEE, currency: "SEK" });
    },
    /** As the charge counts it: a refund that failed can still be in it. */
    async refundedOf(pi: string) {
      return answer({ amountRefundedMinor: (refundsAt.get(pi) ?? []).reduce((sum, r) => sum + r.amountMinor, 0), currency: "SEK" });
    },
  },
} as unknown as StripeApi;

beforeAll(async () => {
  database = await freshDatabase();
  await seedTestPhones(database.db);
  for (const doc of ["driver_app_config", "rider_app_config", "pricing"])
    await database.db.insertInto("config_live").values({ doc: doc as never, zone_id: "Z001", version: 1, document: JSON.stringify(sample(doc === "pricing" ? "pricing_document" : doc)), published_at: clock.now, published_by: null }).execute();
  await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 1, document: JSON.stringify({ country: "SE", currency: "SEK", riderFeeStripe: { enabled: true } }), published_at: clock.now, published_by: null }).execute();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: WORLD_JWT_SECRET }), logger: false, db: database.db, clock: () => clock.now, router: fixedRouter, stripe: provider });
  const { headers } = await signIn(app, TEST_PHONES[0]!, "rider");
  sara = { id: (await call(app, "GET", "/rider/profile", headers)).json().riderId, headers };
  finance = (await adminSession(app, database.db, "finance", { now: clock.now })).headers;
});
afterAll(async () => {
  setCardStripe(null);
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  setCardStripe(provider);
  for (const m of [refundsAt, payments, keys]) m.clear();
  down = false;
  openWhileAsked = [];
  for (const t of ["stripe_events", "stripe_payments", "wallet_entries", "rider_wallets", "rider_fees", "card_alerts"] as const) await database.db.deleteFrom(t).execute();
});

const pay = (tripId: string) => call(app, "POST", `/rider/fees/${tripId}/pay`, sara.headers, {});
async function says(type: string, object: Record<string, unknown>, id = `evt_late_${++n}`) {
  const body = JSON.stringify({ id, type, livemode: false, data: { object } });
  const res = await app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": stripeSignatureHeader(body, HOOK, clock.now) }, payload: body });
  expect(res.statusCode, "the message is always answered 200").toBe(200);
}
const intent = (type: string, pi: string) => says(`payment_intent.${type}`, { id: pi, object: "payment_intent", amount: FEE, amount_received: FEE, currency: "sek" });
const refundSays = (pi: string, id: string, status = "failed", amount = FEE) => says(status === "failed" ? "refund.failed" : "refund.updated", { id, object: "refund", payment_intent: pi, status, amount, currency: "sek" });
const chargeSays = (pi: string, amount = FEE, id?: string) => says("charge.refunded", { id: "ch_1", object: "charge", payment_intent: pi, amount_refunded: amount, currency: "sek" }, id);
const hold = (pi: string, id: string, status: string) => { refundsAt.get(pi)!.find((r) => r.id === id)!.status = status; };

async function owedFee(): Promise<string> {
  const amount = { amountMinor: FEE, currency: "SEK" };
  const tripId = await insertTrip(database.db, sara.id, { status: "cancelled_by_rider" });
  await database.db.updateTable("trips").set({ zone_id: "Z001", cancellation: JSON.stringify({ fee: amount, feeStatus: "owed" }) }).where("trip_id", "=", tripId).execute();
  await database.db.transaction().execute(async (trx) => {
    await trx.insertInto("rider_fees").values({ trip_id: tripId, rider_id: sara.id, kind: "cancel", currency: "SEK", amount_minor: FEE, status: "owed", created_at: clock.now }).execute();
    await feeIntoWallet(trx, { tripId, riderId: sara.id, amount: amount as never, at: clock.now }, clock.now);
  });
  return tripId;
}
async function paidFee() {
  const tripId = await owedFee();
  const pi = (await pay(tripId)).json().paymentIntentId as string;
  payments.set(pi, "succeeded");
  await intent("succeeded", pi);
  return { tripId, pi };
}
const press = (tripId: string) => call(app, "POST", `/admin/riders/${sara.id}/fees/${tripId}/stripe-refund`, finance, { reason: "Fee was wrong" });
/** Paid, and the staff pressed Refund: the provider has it, without a last word. */
async function asked() {
  const { tripId, pi } = await paidFee();
  expect((await press(tripId)).json()).toMatchObject({ status: "refund_pending" });
  return { tripId, pi, re: refundsAt.get(pi)![0]!.id };
}
const state = async (pi: string, tripId: string) => [
  (await database.db.selectFrom("stripe_payments").select("status").where("payment_intent_id", "=", pi).executeTakeFirstOrThrow()).status,
  (await database.db.selectFrom("rider_fees").select("status").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).status,
];
const PAID = ["succeeded", "paid"];
const BACK = ["refunded", "refunded"];
const waiting = async (pi: string) => (await database.db.selectFrom("stripe_events").select("event_id").where("event_id", "=", `ask_payment:${pi}`).execute()).length === 1;
const partAlerts = async () => (await database.db.selectFrom("card_alerts").select("alert_key").where("alert_key", "like", "refund_part:%").execute()).length;
const job = (minutes: number) => rereadStripePayments(database.db, at(minutes));

describe("a fee's refund failed, and its 'charge refunded' comes late", () => {
  it("N7: the provider lists no refund that succeeded: the fee stays paid, and staff can press Refund again", async () => {
    const { tripId, pi, re } = await asked();
    hold(pi, re, "failed");
    await refundSays(pi, re);
    await chargeSays(pi);
    expect(await state(pi, tripId)).toEqual(PAID);
    expect(openWhileAsked.length).toBeGreaterThan(0);
    await job(1440);
    expect(await state(pi, tripId)).toEqual(PAID);
    expect((await press(tripId)).json()).toMatchObject({ status: "refund_pending" });
    expect(refundsAt.get(pi)).toHaveLength(2);
  });

  it("a late word is asked about with no transaction open", async () => {
    const { pi, re } = await asked();
    hold(pi, re, "failed");
    await refundSays(pi, re);
    openWhileAsked = [];
    await chargeSays(pi);
    expect(openWhileAsked).toEqual([0]);
  });

  it("N8 (control): the provider does list it as succeeded now: refunded; and a refund that never failed is recorded as before", async () => {
    const a = await asked();
    hold(a.pi, a.re, "failed");
    await refundSays(a.pi, a.re);
    hold(a.pi, a.re, "succeeded");
    await chargeSays(a.pi);
    expect(await state(a.pi, a.tripId)).toEqual(BACK);
    const b = await asked();
    openWhileAsked = [];
    await chargeSays(b.pi);
    expect(await state(b.pi, b.tripId)).toEqual(BACK);
    expect(openWhileAsked, "nothing extra is asked").toEqual([]);
  });

  it("N9: the same for the overpaid part of a fee paid twice", async () => {
    for (const truth of ["failed", "succeeded"]) {
      const { tripId, pi } = await paidFee();
      await database.db.updateTable("stripe_payments").set({ paid_twice: true, overpaid_minor: 2500 }).where("payment_intent_id", "=", pi).execute();
      expect((await press(tripId)).json()).toMatchObject({ status: "refund_pending" });
      const re = refundsAt.get(pi)![0]!;
      expect(re.amountMinor).toBe(2500);
      re.status = "failed";
      await refundSays(pi, re.id, "failed", 2500);
      re.status = truth;
      await chargeSays(pi, 2500);
      expect(await state(pi, tripId)).toEqual([truth === "failed" ? "succeeded" : "refunded", "paid"]);
    }
  });

  it("N10: the provider does not answer: 200, nothing changes; the card job asks again and settles it, in both directions", async () => {
    for (const truth of ["failed", "succeeded"]) {
      const { tripId, pi, re } = await asked();
      hold(pi, re, "failed");
      await refundSays(pi, re);
      hold(pi, re, truth);
      down = true;
      await chargeSays(pi);
      await job(11);
      expect([await state(pi, tripId), await waiting(pi)]).toEqual([PAID, true]);
      down = false;
      await job(22);
      expect([await state(pi, tripId), await waiting(pi)]).toEqual([truth === "failed" ? PAID : BACK, false]);
    }
  });

  it("N5: two late words at the same moment, and one of them twice: one result", async () => {
    const { tripId, pi, re } = await asked();
    hold(pi, re, "failed");
    await refundSays(pi, re);
    await Promise.all([chargeSays(pi), chargeSays(pi), chargeSays(pi, FEE, "evt_late_same"), chargeSays(pi, FEE, "evt_late_same")]);
    await job(11);
    expect([await state(pi, tripId), await waiting(pi)]).toEqual([PAID, false]);
  });

  it("the first refund failed, a second is on its way, the first one's late word: the second stays on its way", async () => {
    const { tripId, pi, re } = await asked();
    hold(pi, re, "failed");
    await refundSays(pi, re);
    expect((await press(tripId)).json()).toMatchObject({ status: "refund_pending" });
    await chargeSays(pi);
    expect(await state(pi, tripId)).toEqual(["refund_pending", "paid"]);
    hold(pi, refundsAt.get(pi)![1]!.id, "succeeded");
    await chargeSays(pi);
    expect(await state(pi, tripId)).toEqual(BACK);
  });
});

describe("a refund made by hand at the provider", () => {
  const byHand = async (amountMinor = FEE) => {
    const fee = await paidFee();
    refundsAt.set(fee.pi, [{ id: `re_hand_${fee.pi}`, status: "failed", amountMinor }]);
    return { ...fee, re: `re_hand_${fee.pi}` };
  };
  it("its failure comes first, its 'charge refunded' after it: the fee stays paid", async () => {
    const { tripId, pi, re } = await byHand();
    await refundSays(pi, re);
    await chargeSays(pi);
    expect(await state(pi, tripId)).toEqual(PAID);
  });
  it("a part of the fee, in the same order: no alert that a part was given back", async () => {
    const { tripId, pi, re } = await byHand(2000);
    await refundSays(pi, re, "failed", 2000);
    await chargeSays(pi, 2000);
    expect([await state(pi, tripId), await partAlerts()]).toEqual([PAID, 0]);
  });
  it("the card job reads the payment: a refund that failed does not count, one that succeeded does", async () => {
    const { tripId, pi, re } = await byHand();
    await job(30);
    expect(await state(pi, tripId)).toEqual(PAID);
    hold(pi, re, "succeeded");
    await job(1440);
    expect(await state(pi, tripId)).toEqual(BACK);
  });
});

describe("N12: refund words in both orders", () => {
  for (const [truth, end] of [["failed", PAID], ["succeeded", BACK]] as const) for (const order of ["refund word first", "charge word first"]) {
    it(`${order}, the provider holds ${truth}: ${end[0]}`, async () => {
      const { tripId, pi, re } = await asked();
      hold(pi, re, truth);
      if (order === "refund word first") { await refundSays(pi, re); await chargeSays(pi); } else { await chargeSays(pi); await refundSays(pi, re); }
      expect(await state(pi, tripId)).toEqual(end);
    });
  }
});

describe("an old 'payment failed' while the payment is being processed", () => {
  const processing = async () => {
    const tripId = await owedFee();
    const pi = (await pay(tripId)).json().paymentIntentId as string;
    payments.set(pi, "processing");
    await intent("processing", pi);
    return { tripId, pi };
  };
  const status = async (pi: string) => (await database.db.selectFrom("stripe_payments").select("status").where("payment_intent_id", "=", pi).executeTakeFirstOrThrow()).status;
  it("the provider still processes it: no second payment can start; paid once", async () => {
    const { tripId, pi } = await processing();
    await intent("payment_failed", pi);
    expect(await status(pi)).toBe("processing");
    expect(openWhileAsked).toEqual([0]);
    expect((await pay(tripId)).json().paymentIntentId, "the same payment, no second one").toBe(pi);
    payments.set(pi, "succeeded");
    await intent("succeeded", pi);
    expect(await state(pi, tripId)).toEqual(PAID);
    expect(await database.db.selectFrom("stripe_payments").select("paid_twice").where("ref_id", "=", tripId).execute()).toEqual([{ paid_twice: false }]);
  });
  it("control: it really failed: failed, and she can pay again", async () => {
    const { tripId, pi } = await processing();
    payments.set(pi, "requires_payment_method");
    await intent("payment_failed", pi);
    expect(await status(pi)).toBe("failed");
    expect((await pay(tripId)).json().paymentIntentId).not.toBe(pi);
  });
  it("the provider does not answer: it stays processing; the card job settles it", async () => {
    const { pi } = await processing();
    payments.set(pi, "requires_payment_method");
    down = true;
    await intent("payment_failed", pi);
    expect([await status(pi), await waiting(pi)]).toEqual(["processing", true]);
    down = false;
    await job(11);
    expect([await status(pi), await waiting(pi)]).toEqual(["failed", false]);
  });
});
