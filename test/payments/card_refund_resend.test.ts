import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sendQueuedRefunds } from "../../src/payments/cardRefund.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { Sim } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";

/**
 * Fable security M2 (2026-12-15, plan step 8): Stripe keeps an idempotency key about 24 h. A queued card refund whose
 * first send reached Stripe but whose answer was lost, sent again after that, would be a SECOND refund. Now each refund
 * carries metadata[op] = its outbox key, and a row older than 20 h first looks for that refund among the PaymentIntent's
 * refunds: found = recorded done, never sent again.
 */
const fake = cardFake();
let sim: Sim;
const db = () => sim.database.db;
const HOUR = 3_600_000;

async function queued(key: string, pi: string, amountMinor: number, ageMs: number) {
  const tripId = (await db().selectFrom("trips").select("trip_id").limit(1).executeTakeFirst())?.trip_id ?? (await (await sim.rider(0)).book()).tripId;
  await db().insertInto("card_ops").values({ op_key: key, kind: "refund", ref_id: tripId, status: "pending", stripe_id: null, result: null, payload: JSON.stringify({ paymentIntentId: pi, amountMinor }), created_at: new Date(sim.clock.now.getTime() - ageMs), done_at: null }).execute();
}
const opOf = (key: string) => db().selectFrom("card_ops").select(["status", "stripe_id"]).where("op_key", "=", key).executeTakeFirstOrThrow();

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(() => {
  fake.reset();
  setCardStripe(fake.api);
});

describe("M2: a card refund is never sent twice after Stripe forgot its key", () => {
  it("each refund carries metadata op = its outbox key", async () => {
    await queued("card_refund:m2:pi_m2a:1", "pi_m2a", 300, 0);
    await sendQueuedRefunds(db(), fake.api, sim.clock.now);
    expect(fake.ops("refund")).toEqual([expect.objectContaining({ paymentIntentId: "pi_m2a", amountMinor: 300, idempotencyKey: "card_refund:m2:pi_m2a:1", metadata: { op: "card_refund:m2:pi_m2a:1" } })]);
  });
  it("a row older than 20 h whose refund already exists at Stripe is recorded done with NO second send", async () => {
    const key = "card_refund:m2:pi_m2b:1";
    // The first send reached Stripe (with its op) but the answer was lost; the row stayed pending for a day.
    await fake.api.refund({ paymentIntentId: "pi_m2b", amountMinor: 500, idempotencyKey: key, metadata: { op: key } });
    await queued(key, "pi_m2b", 500, 21 * HOUR);
    fake.calls.length = 0; // what Stripe holds stays; only the calls seen are cleared
    await sendQueuedRefunds(db(), fake.api, sim.clock.now);
    expect(fake.ops("refund")).toEqual([]);
    expect(await opOf(key)).toMatchObject({ status: "done", stripe_id: expect.stringMatching(/^re_\d+_1$/) });
  });
  it("a row older than 20 h whose refund is NOT at Stripe is sent (once)", async () => {
    const key = "card_refund:m2:pi_m2c:1";
    await queued(key, "pi_m2c", 700, 21 * HOUR);
    await sendQueuedRefunds(db(), fake.api, sim.clock.now);
    expect(fake.ops("refund")).toHaveLength(1);
    expect((await opOf(key)).status).toBe("done");
  });
});
