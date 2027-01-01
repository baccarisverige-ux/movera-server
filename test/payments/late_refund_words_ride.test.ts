import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { rereadPendingRefunds } from "../../src/payments/cardRefundReread.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { cardFake } from "./cardFake.js";

/**
 * v0.18.356 (contract.json#cardPayments.cardRefundFailed): the payment provider's messages about a ride's card refund can
 * come late and in the wrong order. A word that would undo a newer state is asked about first.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let n = 0;
/** Transactions left open while the provider was asked (must stay 0), and how often it was asked. */
let openWhileAsked: number[] = [];
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const at = (minutes: number) => new Date(sim.clock.now.getTime() + minutes * 60_000);
const MINE = 8_000;

const openTransactions = async () =>
  Number((await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`.execute(sim.db)).rows[0]!.n);
const watched = () => ({
  ...fake.api,
  async refundStatus(id: string) { openWhileAsked.push(await openTransactions()); return fake.api.refundStatus!(id); },
  async refundsOf(id: string) { openWhileAsked.push(await openTransactions()); return fake.api.refundsOf!(id); },
});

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
  setCardStripe(watched());
  openWhileAsked = [];
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
});

/** An ended card ride of 200 kr with 80 kr given back to the card (sent, the provider answered). */
async function refunded(): Promise<string> {
  const id = (await rider.book()).tripId;
  const pm = `pm_card__${rider.id}`;
  const pi = (await fake.card.hold({ amountMinor: 20_000, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: pm, metadata: { purpose: "ride_fare", tripId: id }, idempotencyKey: `t:${id}` })).id;
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now, payment_method: "card", payment_status: "captured", fare_minor: 20_000, wallet_applied_minor: 0, payment_method_id: pm, payment_intent_id: pi, hold_amount_minor: 20_000, hold_expires_at: at(1440), card_state: "held" }).where("trip_id", "=", id).execute();
  await cardSweep(sim.db, sim.clock.now);
  const res = await owner.post(`/admin/trips/${id}/refund`, { amount: sek(MINE), reason: "test refund", expectedVersion: (await owner.trip(id))["version"] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await cardSweep(sim.db, sim.clock.now);
  return id;
}
const op = (id: string) => sim.db.selectFrom("card_ops").selectAll().where("ref_id", "=", id).where("kind", "=", "refund").executeTakeFirstOrThrow();
const intentOf = (o: { payload: unknown }) => (o.payload as { paymentIntentId: string }).paymentIntentId;
/** What the provider itself holds now: this refund, and the payment's list. */
async function provider(id: string, status: "failed" | "succeeded" | "pending", others: Array<{ id: string; status: string; amountMinor: number }> = []) {
  const o = await op(id);
  fake.refundStatuses.set(o.stripe_id!, status);
  fake.refundList.set(intentOf(o), [{ id: o.stripe_id!, status, amountMinor: MINE }, ...others]);
}
async function post(event: { id?: string; type: string; object: Json }): Promise<number> {
  const { raw, header } = fake.signed({ id: event.id ?? `evt_late_${++n}`, type: event.type, data: { object: event.object } }, sim.clock.now);
  return (await sim.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "stripe-signature": header, "content-type": "application/json" }, payload: raw })).statusCode;
}
/** A message about the refund, whatever the provider holds now. */
async function says(id: string, status: "failed" | "succeeded", eventId?: string) {
  const o = await op(id);
  const code = await post({ ...(eventId ? { id: eventId } : {}), type: status === "failed" ? "refund.failed" : "charge.refund.updated", object: { id: o.stripe_id, payment_intent: intentOf(o), status, metadata: { op: o.op_key } } });
  expect(code, "the message is always answered 200").toBe(200);
}
async function chargeSays(id: string, amountRefunded = MINE) {
  const o = await op(id);
  expect(await post({ type: "charge.refunded", object: { id: `ch_${intentOf(o)}`, payment_intent: intentOf(o), amount: 20_000, amount_captured: 20_000, captured: true, amount_refunded: amountRefunded, currency: "sek" } })).toBe(200);
}
const row = async (id: string) => ((await rider.get("/rider/refunds")).body["items"] as Json[]).filter((r) => r["tripId"] === id);
const choose = async (id: string) => (await rider.post(`/rider/refunds/${String((await row(id))[0]!["refundId"])}/destination`, { method: "wallet" })).status;
const wallet = async () => Number((await sim.db.selectFrom("wallet_entries").select((eb) => eb.fn.sum("amount_minor").as("s")).where("rider_id", "=", rider.id).executeTakeFirst())?.s ?? 0);
const alerts = async (id: string) => (await sim.db.selectFrom("card_alerts").select("title").where("trip_id", "=", id).where("alert_key", "not like", "refund_failed:%").execute()).map((a) => a.title).sort();
const seen = async (id: string) => {
  const [r, ...more] = await row(id);
  expect(more).toEqual([]);
  return { state: (r!["cardRefund"] as { state: string }).state, to: r!["destination"] ?? null, alerts: await alerts(id) };
};
const HERS = { state: "failed", to: null, alerts: [] };
const SENT = { state: "sent", to: "card", alerts: [] };
const PAID_TWICE = "A refund was paid twice: the card took it after all";
const waiting = async (id: string) => (await op(id)).result !== null && ((await op(id)).result as { ask?: unknown }).ask !== undefined;

describe("a late word about a card refund", () => {
  it("N1: failed, then an old 'succeeded'; the provider says failed: still hers to choose, and the card job changes nothing", async () => {
    const id = await refunded();
    await provider(id, "failed");
    await says(id, "failed");
    await says(id, "succeeded");
    expect(await seen(id)).toEqual(HERS);
    await cardSweep(sim.db, at(2 * 1440));
    await rereadPendingRefunds(sim.db, at(2 * 1440));
    expect(await seen(id)).toEqual(HERS);
    expect(openWhileAsked.length, "the provider was asked").toBeGreaterThan(0);
    expect(openWhileAsked.every((x) => x === 0), "never with a transaction open").toBe(true);
  });

  it("N2: she chose the wallet, then an old 'succeeded'; the provider says failed: the wallet stays, no alert", async () => {
    const id = await refunded();
    await provider(id, "failed");
    await says(id, "failed");
    const before = await wallet();
    expect(await choose(id)).toBe(200);
    await says(id, "succeeded");
    expect(await seen(id)).toEqual({ state: "failed", to: "wallet", alerts: [] });
    expect(await wallet()).toBe(before + MINE);
  });

  it("N3: she chose the wallet and the provider really says succeeded now: the paid-twice alert, once", async () => {
    const id = await refunded();
    await provider(id, "failed");
    await says(id, "failed");
    expect(await choose(id)).toBe(200);
    await provider(id, "succeeded");
    await says(id, "succeeded");
    await says(id, "succeeded");
    await chargeSays(id);
    expect((await seen(id)).alerts).toEqual([PAID_TWICE]);
  });

  it("N4: no choice yet and the provider really says succeeded now: sent to the card, the choice is closed", async () => {
    const id = await refunded();
    await provider(id, "failed");
    await says(id, "failed");
    await provider(id, "succeeded");
    await says(id, "succeeded");
    expect(await seen(id)).toEqual(SENT);
    expect(await choose(id)).toBe(409);
  });

  it("after 'the card took it after all', the old failure told once more: it stays sent, the choice stays closed", async () => {
    const id = await refunded();
    await provider(id, "failed");
    await says(id, "failed");
    await provider(id, "succeeded");
    await says(id, "succeeded");
    await says(id, "failed");
    expect(await seen(id)).toEqual(SENT);
    expect(await choose(id)).toBe(409);
  });

  it("N5: the same message twice, and two words at the same moment: one result", async () => {
    const id = await refunded();
    await provider(id, "failed");
    await says(id, "failed");
    expect(await choose(id)).toBe(200);
    await provider(id, "succeeded");
    await Promise.all([says(id, "succeeded"), says(id, "succeeded"), says(id, "succeeded", "evt_late_same"), says(id, "succeeded", "evt_late_same")]);
    await rereadPendingRefunds(sim.db, at(11));
    expect((await seen(id)).alerts).toEqual([PAID_TWICE]);
    expect(await waiting(id)).toBe(false);
  });

  it("N6 (control): succeeded first, failed after it: hers to choose, as before", async () => {
    const id = await refunded();
    await says(id, "succeeded");
    await provider(id, "failed");
    await says(id, "failed");
    expect(await seen(id)).toEqual(HERS);
    expect(await choose(id)).toBe(200);
  });

  it("N10: the provider does not answer: 200, nothing changes; the card job asks again and settles it, in both directions", async () => {
    for (const truth of ["failed", "succeeded"] as const) {
      const id = await refunded();
      await provider(id, "failed");
      await says(id, "failed");
      await provider(id, truth);
      fake.state.retrieveOutages = 2;
      await says(id, "succeeded");
      expect(await seen(id)).toEqual(HERS);
      await rereadPendingRefunds(sim.db, at(11)); // still no answer
      expect([await seen(id), await waiting(id)]).toEqual([HERS, true]);
      await rereadPendingRefunds(sim.db, at(12)); // asked a minute ago: not again yet
      expect(await waiting(id)).toBe(true);
      await rereadPendingRefunds(sim.db, at(22));
      expect([await seen(id), await waiting(id)]).toEqual([truth === "failed" ? HERS : SENT, false]);
    }
  });

  it("the provider has no last word yet: nothing changes, asked again later", async () => {
    const id = await refunded();
    await provider(id, "failed");
    await says(id, "failed");
    await provider(id, "pending");
    await says(id, "succeeded");
    expect([await seen(id), await waiting(id)]).toEqual([HERS, true]);
    await provider(id, "failed");
    await rereadPendingRefunds(sim.db, at(11));
    expect([await seen(id), await waiting(id)]).toEqual([HERS, false]);
  });

  it("the card job asked, and a failure was written before its answer: the older answer does not win", async () => {
    const id = await refunded();
    const o = await op(id);
    await sim.db.updateTable("card_ops").set({ result: JSON.stringify({ stripeStatus: "pending" }) }).where("op_key", "=", o.op_key).execute();
    let first = true;
    setCardStripe({ ...fake.api, async refundStatus(x: string) {
      if (!first) return { id: x, status: "failed" };
      first = false;
      await says(id, "failed");
      return { id: x, status: "succeeded" };
    } });
    await rereadPendingRefunds(sim.db, at(2 * 1440));
    expect(await seen(id)).toEqual(HERS);
    await rereadPendingRefunds(sim.db, at(2 * 1440 + 11));
    expect([await seen(id), await waiting(id)]).toEqual([HERS, false]);
  });
});

describe("a ride charge's late 'refunded'", () => {
  it("it still counts the refund that failed: no 'made outside Movera' alert", async () => {
    const id = await refunded();
    await provider(id, "failed");
    await says(id, "failed");
    await chargeSays(id);
    expect(await seen(id)).toEqual(HERS);
    expect(openWhileAsked.every((x) => x === 0)).toBe(true);
  });
  it("control: a real refund outside Movera after the failure is still told, with its own amount", async () => {
    const id = await refunded();
    await provider(id, "failed", [{ id: "re_outside", status: "succeeded", amountMinor: 5_000 }]);
    await says(id, "failed");
    await chargeSays(id, MINE + 5_000);
    expect(await seen(id)).toEqual({ ...HERS, alerts: ["A card refund was made outside Movera"] });
    const detail = (await sim.db.selectFrom("card_alerts").select("detail").where("trip_id", "=", id).where("alert_key", "like", "refund_outside:%").executeTakeFirstOrThrow()).detail;
    expect(detail).toContain("5000 refunded at Stripe");
  });
});

describe("N11: a failed refund the staff gave back by hand", () => {
  /** An old failure as the admin's list holds it, then "given back". */
  async function givenBack(): Promise<string> {
    const id = await refunded();
    const o = await op(id);
    await sim.db.updateTable("card_ops").set({ payload: JSON.stringify({ paymentIntentId: intentOf(o), amountMinor: MINE }), result: null }).where("op_key", "=", o.op_key).execute();
    await sim.db.updateTable("refunds").set({ card_tracked: false }).where("trip_id", "=", id).execute();
    await sim.db.insertInto("card_alerts").values({ alert_key: `refund_failed:${o.stripe_id}`, zone_id: "Z001", trip_id: id, driver_id: null, title: "A card refund failed", detail: "", created_at: sim.clock.now, solved_at: null }).execute();
    await provider(id, "failed");
    expect((await owner.post(`/admin/refunds/card-failed/${encodeURIComponent(o.op_key)}/given-back`, { note: "paid by Swish" })).status).toBe(200);
    return id;
  }
  it("old words in any order, the provider says failed: no paid-twice alert", async () => {
    const id = await givenBack();
    await says(id, "succeeded");
    await chargeSays(id);
    await says(id, "failed");
    expect(await alerts(id)).toEqual([]);
    expect((await row(id))[0]!["cardRefund"]).toMatchObject({ state: "given_back" });
  });
  it("control: the provider really says succeeded now: the paid-twice alert, once", async () => {
    const id = await givenBack();
    await provider(id, "succeeded");
    await says(id, "succeeded");
    await says(id, "succeeded");
    expect(await alerts(id)).toEqual(["A refund was paid twice: it was given back by hand and the card took it too"]);
  });
});

describe("N12: the money reaches her once, in every order of the two words and her choice", () => {
  const orders = [["F", "S", "C"], ["F", "C", "S"], ["S", "F", "C"], ["S", "C", "F"], ["C", "F", "S"], ["C", "S", "F"]] as const;
  for (const truth of ["failed", "succeeded"] as const) for (const order of orders) {
    it(`${order.join(" ")}, the provider holds ${truth}`, async () => {
      const id = await refunded();
      await provider(id, truth);
      const before = await wallet();
      for (const step of order) {
        if (step === "C") await choose(id);
        else await says(id, step === "F" ? "failed" : "succeeded");
      }
      await choose(id); // when it is hers and she had not chosen yet
      const toWallet = (await wallet()) - before;
      const toCard = truth === "succeeded" ? MINE : 0;
      const told = (await alerts(id)).includes(PAID_TWICE);
      expect(toWallet + toCard, "never nothing").toBeGreaterThanOrEqual(MINE);
      expect({ twice: toWallet + toCard > MINE }, "twice only with the alert").toEqual({ twice: told });
      if (truth === "failed") expect(toWallet).toBe(MINE);
    });
  }
});

/** A refund stored by an older version may lack the provider's word: it reads as arrived everywhere. */
describe("a waiting word is never lost to another message", () => {
  for (const older of [false, true]) {
    const name = older ? "a refund stored without the provider's word" : "a refund stored with the provider's word";
    const arrived = async () => {
      const id = await refunded();
      await provider(id, "succeeded");
      await says(id, "succeeded");
      if (older) await sql`UPDATE card_ops SET result = result - 'stripeStatus' WHERE op_key = ${(await op(id)).op_key}`.execute(sim.db);
      expect(await seen(id)).toEqual(SENT);
      return id;
    };
    for (const truth of ["failed", "succeeded"] as const) {
      it(`${name}: 'failed' waits, then 'succeeded' comes, still no answer: the word waits on, and the truth (${truth}) is written`, async () => {
        const id = await arrived();
        fake.state.retrieveOutages = 1000;
        await says(id, "failed");
        const first = ((await op(id)).result as { ask: { n: string } }).ask;
        await says(id, "succeeded");
        const { ask, ...rest } = (await op(id)).result as { ask?: { n: string } };
        expect(ask, "still waiting").toBeDefined();
        expect(ask!.n, "a new word").not.toBe(first.n);
        expect("stripeStatus" in rest, "nothing else is written").toBe(!older);
        expect(await seen(id)).toEqual(SENT);
        fake.state.retrieveOutages = 0;
        await provider(id, truth);
        await rereadPendingRefunds(sim.db, at(11));
        expect(await waiting(id)).toBe(false);
        expect(await seen(id)).toEqual(truth === "failed" ? HERS : SENT);
        if (truth === "failed") expect(await choose(id)).toBe(200);
      });
    }
    it(`${name}: 'succeeded' once more, nothing waiting: nothing is written and nobody is asked`, async () => {
      const id = await arrived();
      const before = (await op(id)).result;
      const asked = openWhileAsked.length;
      await says(id, "succeeded");
      expect((await op(id)).result).toEqual(before);
      expect(openWhileAsked.length).toBe(asked);
    });
  }
});
