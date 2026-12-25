import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { writeOffErasedDebts } from "../../src/payments/cardDebtWriteOff.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Rider } from "../e2e/harness.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";

/**
 * Contract cardPayments.walletNeverAutomatic: the debt of an Apple Pay / Google Pay ride waits for the rider. One made
 * before that rule is still "open", and the app then says "We'll try again tomorrow" (debtWallet.stateTexts): the card job
 * sets it to next_payment, unless a card she saved after it gets the daily tries (debtWallet.newCard).
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
type Json = Record<string, unknown>;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WALLETS = ["apple_pay", "google_pay"] as const;
const db = () => sim.database.db;
const at = (h: number) => new Date(sim.clock.now.getTime() + h * HOUR);
const pm = (name: string) => `pm_card_${name}__${rider.id}`;
const own = (method: string) => (method === "card" ? pm("own") : `pm_${method === "apple_pay" ? "apple" : "gp"}_${rider.id}`);
let seq = 0;
/** An open debt as the server made them before the rule. */
async function debt(method: string, o: { ageH?: number; retries?: number; riderId?: string } = {}) {
  const riderId = o.riderId ?? rider.id;
  const tripId = await insertTrip(db(), riderId, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: method, card_state: "debt", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
  const id = `cdb_o_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: riderId, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: own(method), retries: o.retries ?? 0, next_retry_at: null, status: "open", created_at: at(-(o.ageH ?? 30)), paid_at: null }).execute();
  return { id, tripId, row: () => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow() };
}
const add = async (id: string) => expect((await rider.post("/rider/cards", { paymentMethodId: id, consent: true })).status).toBe(201);
const tried = () => fake.ops("charge").map((c) => c["paymentMethodId"]);
/** The debt as every installed app reads it. */
async function shown(tripId: string): Promise<Json> {
  const wallet = await sim.request("GET", "/wallet?currency=SEK", rider.token, undefined, { headers: { "x-contract-version": "0.18.228" } });
  return ((wallet.body["cardDebt"] as Json)["debts"] as Json[]).find((x) => x["tripId"] === tripId)!;
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 }, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  fake.state.declineCharge = false;
  await sim.advance(3600);
  await db().updateTable("rider_card_debts").set({ status: "waived", paid_by: null }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  await db().deleteFrom("card_job_failures").execute();
  await db().deleteFrom("rider_cards").execute();
  await add(pm("own"));
  await db().updateTable("rider_cards").set({ created_at: at(-1000), consent_at: at(-1000) }).execute();
  await sim.advance(60);
  fake.calls.length = 0;
});

describe("an open debt of an Apple Pay / Google Pay ride from before the rule", () => {
  it.each(WALLETS)("%s: it waits for the rider at the first run, also before a try would be due; no promise of a try; nothing is charged", async (method) => {
    const [fresh, old] = [await debt(method, { ageH: 1 }), await debt(method, { ageH: 60, retries: 3 })];
    await cardSweep(db(), at(0));
    for (const d of [fresh, old]) {
      expect(await d.row()).toMatchObject({ status: "next_payment", stop_reason: null, amount_minor: "700", paid_by: null, last_try_at: null });
      const seen = await shown(d.tripId);
      expect([seen["status"], seen["stopReason"], seen["nextRetryAt"], seen["amount"]]).toEqual(["next_payment", null, null, { amountMinor: 700, currency: "SEK" }]);
    }
    expect(fake.calls).toEqual([]);
  });

  it.each(WALLETS)("%s: the next runs change nothing more, and the rider can pay it", async (method) => {
    const d = await debt(method);
    await cardSweep(db(), at(0));
    const first = await d.row();
    expect(first.status).toBe("next_payment");
    for (const h of [0, 1, 24, 48]) await cardSweep(db(), at(h));
    expect(await d.row()).toEqual(first);
    expect(tried()).toEqual([]);
    expect((await rider.post(`/rider/card-debts/${d.tripId}/pay`, { paymentMethodId: pm("own") })).status).toBe(200);
    expect((await d.row()).status).toBe("paid");
  });

  it("a card she saved after it: it stays open and the card gets the daily try, never the wallet", async () => {
    const d = await debt("apple_pay", { ageH: 2 });
    await add(pm("mc_new"));
    fake.calls.length = 0;
    await cardSweep(db(), at(0));
    expect((await d.row()).status).toBe("open");
    expect((await shown(d.tripId))["nextRetryAt"]).toEqual(expect.any(String));
    await cardSweep(db(), at(23));
    expect(tried()).toEqual([pm("mc_new")]);
    expect((await d.row()).status).toBe("paid");
  });

  it("a card she saves after it waits: open again, and tried", async () => {
    const d = await debt("apple_pay");
    await cardSweep(db(), at(0));
    expect((await d.row()).status).toBe("next_payment");
    await add(pm("mc_new"));
    expect((await d.row()).status).toBe("open");
    await cardSweep(db(), at(1));
    expect(tried()).toEqual([pm("mc_new")]);
  });

  it("a charge sent before the rule and not answered yet is finished first, under its own key; then it waits", async () => {
    const d = await debt("apple_pay");
    const key = `card_debt:${d.id}:0`;
    await db().insertInto("card_ops").values({ op_key: key, kind: "charge", ref_id: d.id, status: "pending", stripe_id: null, result: null, payload: JSON.stringify({ amountMinor: 700, currency: "SEK", customerId: `cus_${rider.id}`, paymentMethodId: own("apple_pay"), metadata: {}, kind: "daily", offSession: true }), created_at: at(-1), done_at: null }).execute();
    fake.state.declineCharge = true;
    fake.state.chargeDeclineCode = "insufficient_funds";
    await cardSweep(db(), at(0));
    await cardSweep(db(), at(1));
    expect(fake.ops("charge").map((c) => c["idempotencyKey"])).toEqual([key]);
    expect(await d.row()).toMatchObject({ status: "next_payment", stop_reason: null });
  });

  it("the 14 days of an erased rider stay", async () => {
    const riderId = await insertRider(db());
    await db().updateTable("riders").set({ erased_at: sim.clock.now }).where("rider_id", "=", riderId).execute();
    const d = await debt("apple_pay", { riderId });
    await cardSweep(db(), at(0));
    expect((await d.row()).status).toBe("next_payment");
    const day = (n: number) => new Date(at(0).getTime() + n * DAY);
    await writeOffErasedDebts(db(), day(13));
    expect((await d.row()).status).toBe("next_payment");
    await writeOffErasedDebts(db(), day(14));
    expect((await d.row()).status).toBe("written_off");
  });
});

describe("control: every other debt is untouched", () => {
  it("an open debt of a card ride stays open and is still tried", async () => {
    const d = await debt("card", { ageH: 2 });
    await cardSweep(db(), at(0));
    expect((await d.row()).status).toBe("open");
    expect((await shown(d.tripId))["nextRetryAt"]).toEqual(expect.any(String));
    await cardSweep(db(), at(23));
    expect(tried()).toEqual([pm("own")]);
    expect((await d.row()).status).toBe("paid");
  });

  it.each(["disputed", "paid", "waived"] as const)("a wallet debt that is %s", async (status) => {
    const d = await debt("apple_pay");
    await db().updateTable("rider_card_debts").set({ status, ...(status === "disputed" ? { disputed_reason: "asked", disputed_at: at(0) } : { paid_at: at(0), paid_by: "admin" }) }).where("debt_id", "=", d.id).execute();
    const before = await d.row();
    await cardSweep(db(), at(0));
    expect(await d.row()).toEqual(before);
  });
});
