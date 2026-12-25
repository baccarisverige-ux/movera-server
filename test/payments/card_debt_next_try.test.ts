import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dailyTry } from "../../src/payments/cardDebtRetry.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * CardDebt.nextRetryAt (contract.json#debtWallet): "the next daily try; null when none is planned". It was always null
 * since the daily tries came (0.18.228). Now it is told from the very rule the daily job uses.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
let t0: Date;
let seq = 0;
const H = 3_600_000;
const db = () => sim.db;
const at = (h: number) => new Date(t0.getTime() + h * H);
const iso = (h: number) => at(h).toISOString();
const sweep = (d: Date) => cardSweep(db(), d);
const charges = (id: string) => fake.ops("charge").filter((c) => (c["metadata"] as Record<string, string>)["debtId"] === id).length;

/** An open debt made `ageH` hours before t0. */
async function debt(ageH: number, more: { status?: "open" | "disputed"; pm?: string | null } = {}): Promise<{ id: string; tripId: string }> {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", card_state: "debt" }).where("trip_id", "=", tripId).execute();
  const id = `cdb_n_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: more.pm === undefined ? `pm_card__${rider.id}` : more.pm, retries: 0, next_retry_at: null, status: more.status ?? "open", created_at: at(-ageH), paid_at: null }).execute();
  return { id, tripId };
}
const settings = (s: Json) => sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8, ...s } }));
/** What the rider's wallet and her debt list say; both must say the same. */
async function told(tripId: string): Promise<string | null> {
  const get = (path: string) => sim.request("GET", path, rider.token, undefined, { headers: { "x-contract-version": "0.18.228" } });
  const list = (await get("/rider/card-debts")).body["debts"] as Json[];
  const wallet = (await get("/wallet?currency=SEK")).body["cardDebt"]["debts"] as Json[];
  const one = (rows: Json[]) => rows.find((d) => d["tripId"] === tripId)!["nextRetryAt"] as string | null;
  expect(one(wallet)).toBe(one(list));
  return one(list);
}

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  owner = await sim.owner();
  await db().insertInto("rider_cards").values({ payment_method_id: `pm_card__${rider.id}`, rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now, removed_at: null, consent_at: sim.clock.now }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await sim.advance(60);
  t0 = sim.clock.now;
  await db().updateTable("rider_card_debts").set({ status: "waived" }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  await db().deleteFrom("card_job_failures").execute();
  await settings({});
});

describe("nextRetryAt tells when the next daily try really comes", () => {
  it("24 hours after the debt was made; nothing is tried before that moment, one try at it", async () => {
    const { id, tripId } = await debt(3);
    expect(await told(tripId)).toBe(iso(21));
    fake.state.declineCharge = true;
    await sweep(new Date(at(21).getTime() - 60_000));
    expect(charges(id)).toBe(0);
    await sweep(at(21));
    expect(charges(id)).toBe(1);
  });

  it("after a try: 24 hours after it; with two tries a day 12 hours", async () => {
    const { tripId } = await debt(30);
    fake.state.declineCharge = true;
    fake.state.chargeDeclineCode = "insufficient_funds";
    await sweep(t0);
    expect(await told(tripId)).toBe(iso(24));
    await settings({ triesPerDay: 2 });
    expect(await told(tripId)).toBe(iso(12));
  });

  it("already due (the job was behind): now, never a time in the past", async () => {
    const { tripId } = await debt(50);
    expect(await told(tripId)).toBe(iso(0));
  });

  it("Stripe gave no answer: the time the job tries it again", async () => {
    const { id, tripId } = await debt(30);
    fake.state.chargeOutages = 1;
    await sweep(t0);
    const again = (await db().selectFrom("card_job_failures").select("next_try_at").where("ref_id", "=", id).executeTakeFirstOrThrow()).next_try_at;
    expect(again.getTime()).toBeGreaterThan(t0.getTime());
    expect(await told(tripId)).toBe(again.toISOString());
  });

  it("the admin's list says the same", async () => {
    const { tripId } = await debt(3);
    const rows = (await owner.get("/admin/payments/card")).body["debts"] as Json[];
    expect(rows.find((d) => d["tripId"] === tripId)!["nextRetryAt"]).toBe(iso(21));
  });
});

describe("null when no try will come", () => {
  const none = async (tripId: string) => expect(await told(tripId)).toBeNull();
  it("the tries are switched off in the ride's zone; switched on again: the time", async () => {
    const { tripId } = await debt(3);
    await settings({ enabled: false });
    await none(tripId);
    await settings({});
    expect(await told(tripId)).toBe(iso(21));
  });
  it("all tries used: ended by the last try, or the admin lowered the number", async () => {
    const { tripId } = await debt(30);
    await settings({ maxTries: 2 });
    fake.state.declineCharge = true;
    fake.state.chargeDeclineCode = "insufficient_funds";
    await sweep(t0);
    expect(await told(tripId)).toBe(iso(24));
    await settings({ maxTries: 1 });
    await none(tripId);
    await settings({ maxTries: 2 });
    await sweep(at(24));
    await none(tripId);
  });
  it.each(["stolen_card", "authentication_required"])("the card is stopped for this debt (%s), also when the debt is open again", async (code) => {
    const { id, tripId } = await debt(30);
    fake.state.declineCharge = true;
    fake.state.chargeDeclineCode = code;
    await sweep(t0);
    await none(tripId);
    await db().updateTable("rider_card_debts").set({ status: "open", stop_reason: null }).where("debt_id", "=", id).execute();
    await none(tripId);
    await sweep(at(48));
    expect(charges(id), "and the job agrees").toBe(1);
  });
  it("the job itself refuses a debt whose card is missing", async () => {
    const { id } = await debt(50, { pm: null });
    const d = await db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow();
    expect(await dailyTry(db(), fake.card, d, t0)).toBe(false);
    await sweep(t0);
    expect(charges(id)).toBe(0);
    expect(await db().selectFrom("card_ops").select("op_key").where("ref_id", "=", id).execute()).toEqual([]);
  });
  it("paused by support, no card on the debt, or card payments off on the server", async () => {
    await none((await debt(3, { status: "disputed" })).tripId);
    await none((await debt(3, { pm: null })).tripId);
    const { tripId } = await debt(3);
    setCardStripe(null);
    await none(tripId);
  });
  it("another charge of the debt waits for Stripe's answer: no new try until it is clear", async () => {
    const { id, tripId } = await debt(3);
    await db().insertInto("card_ops").values({ op_key: `card_debt:${id}:pay:1`, kind: "charge", ref_id: id, status: "pending", stripe_id: "pi_waits", result: null, payload: JSON.stringify({ amountMinor: 700, kind: "pay_now" }), created_at: t0, done_at: null }).execute();
    await none(tripId);
  });
});
