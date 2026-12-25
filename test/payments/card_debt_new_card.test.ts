import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextDailyTries } from "../../src/payments/cardDebtRetry.js";
import { writeOffErasedDebts } from "../../src/payments/cardDebtWriteOff.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Admin, type Rider } from "../e2e/harness.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";

/**
 * Owner 2026-12-25: a new card the rider adds gets the daily tries of an unpaid card ride too, inside the same limit (8 in
 * all, one a day), never a card that was hard-stopped. The debt of an Apple Pay / Google Pay ride too: the card is tried,
 * never the wallet. And his 14 days (2026-12-19) stay for a wallet debt of an erased rider.
 */
const fake = cardFake();
let sim: Sim;
let rider: Rider;
let owner: Admin;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WALLETS = ["apple_pay", "google_pay"] as const;
const db = () => sim.database.db;
const at = (h: number) => new Date(sim.clock.now.getTime() + h * HOUR);
const pm = (name: string) => `pm_card_${name}__${rider.id}`;
const wallet = (method: string) => `pm_${method === "apple_pay" ? "apple" : "gp"}_${rider.id}`;
let seq = 0;

async function debt(method: string, o: { status?: "open" | "next_payment"; retries?: number; own?: string; ageH?: number; stop?: string } = {}) {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: method, card_state: "debt", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
  const id = `cdb_n_${++seq}_${tripId}`;
  await db().insertInto("rider_card_debts").values({ debt_id: id, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: o.own ?? (method === "card" ? pm("own") : wallet(method)), retries: o.retries ?? 0, next_retry_at: null, status: o.status ?? (method === "card" ? "open" : "next_payment"), ...(o.stop ? { stop_reason: o.stop } : {}), created_at: at(-(o.ageH ?? 30)), paid_at: null }).execute();
  return { id, tripId, row: () => db().selectFrom("rider_card_debts").selectAll().where("debt_id", "=", id).executeTakeFirstOrThrow() };
}
type Debt = Awaited<ReturnType<typeof debt>>;
const add = async (id: string) => expect((await rider.post("/rider/cards", { paymentMethodId: id, consent: true })).status).toBe(201);
const remove = async (id: string) => expect((await sim.request("DELETE", `/rider/cards/${id}`, rider.token)).status).toBe(204);
const tried = () => fake.ops("charge").map((c) => c["paymentMethodId"]);
const sweep = (h: number) => cardSweep(db(), at(h));
const next = async (d: Debt, h = 0) => (await nextDailyTries(db(), [{ ...(await d.row()), zone_id: "Z001" }], at(h))).get(d.id);
const decline = (code: string | null) => {
  fake.state.declineCharge = code !== null;
  if (code) fake.state.chargeDeclineCode = code;
};

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay", "google_pay"], cardPayments: { on: true, holdPercent: 20 }, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8 } }));
  await db().updateTable("riders").set({ last_seen_zone_id: "Z001", language: "en" }).where("rider_id", "=", rider.id).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  decline(null);
  await sim.advance(3600);
  await db().updateTable("rider_card_debts").set({ status: "waived", paid_by: null }).where("status", "in", ["open", "next_payment", "disputed"]).execute();
  await db().deleteFrom("card_job_failures").execute();
  await db().deleteFrom("rider_cards").execute();
  await add(pm("own"));
  await db().updateTable("rider_cards").set({ created_at: at(-1000), consent_at: at(-1000) }).execute();
  await sim.advance(60);
  fake.calls.length = 0;
});

describe("a new card while the daily tries still go on", () => {
  it("the next daily try is on the new card, once, off-session, and pays the debt", async () => {
    const d = await debt("card", { retries: 2 });
    await add(pm("mc_new"));
    expect(await next(d)).toBeInstanceOf(Date);
    await sweep(0);
    expect(fake.ops("charge").map((c) => [c["paymentMethodId"], c["offSession"], c["amountMinor"]])).toEqual([[pm("mc_new"), true, 700]]);
    expect((await d.row()).status).toBe("paid");
  });

  it("one try a day in all, not one for each card", async () => {
    const d = await debt("card");
    await add(pm("mc_new"));
    decline("insufficient_funds");
    await sweep(0);
    await sweep(1);
    await sweep(23);
    expect(tried()).toEqual([pm("mc_new")]);
    await sweep(25);
    expect(tried()).toEqual([pm("mc_new"), pm("mc_new")]);
    expect((await d.row()).status).toBe("open");
  });

  it("the newest of two new cards is tried", async () => {
    await debt("card");
    await add(pm("mc_first"));
    await sim.advance(60);
    await add(pm("mc_second"));
    await sweep(0);
    expect(tried()).toEqual([pm("mc_second")]);
  });

  it("a card she already had before the debt is not a new card: the ride's own, as before", async () => {
    await add(pm("mc_old"));
    await sim.advance(60);
    await debt("card", { ageH: 0 });
    await sweep(25);
    expect(tried()).toEqual([pm("own")]);
  });

  it("the notice of a refused try names the card that was tried", async () => {
    const d = await debt("card");
    await add(pm("mc_new"));
    decline("insufficient_funds");
    await sweep(0);
    const n = await db().selectFrom("notifications").select("body").where("trip_id", "=", d.tripId).where("kind", "=", "card_debt_try_failed").executeTakeFirstOrThrow();
    expect(n.body).toContain("4444");
  });
});

describe("the tries had stopped", () => {
  it("the ride's own card was hard-stopped: the new card starts the daily tries again, the old card is never tried", async () => {
    const d = await debt("card");
    decline("lost_card");
    await sweep(0);
    expect(await d.row()).toMatchObject({ status: "next_payment", stop_reason: "lost_card" });
    await add(pm("mc_new"));
    expect(await d.row()).toMatchObject({ status: "open", stop_reason: null });
    decline("insufficient_funds");
    await sweep(25);
    await sweep(50);
    expect(tried()).toEqual([pm("own"), pm("mc_new"), pm("mc_new")]);
  });

  it("all 8 are used: a new card gets no daily try", async () => {
    const d = await debt("card", { status: "next_payment", retries: 8, stop: "max_tries" });
    await add(pm("mc_new"));
    expect(await d.row()).toMatchObject({ status: "next_payment", stop_reason: "max_tries" });
    expect(await next(d)).toBeUndefined();
    await sweep(25);
    expect(tried()).toEqual([]);
  });

  it("8 in all over both cards, never a ninth", async () => {
    const d = await debt("card", { retries: 6 });
    decline("insufficient_funds");
    await sweep(0);
    await add(pm("mc_new"));
    for (const h of [25, 50, 75]) await sweep(h);
    expect(tried()).toEqual([pm("own"), pm("mc_new")]);
    expect(await d.row()).toMatchObject({ status: "next_payment", stop_reason: "max_tries" });
  });

  it("the same card saved again (a new id at Stripe) stays stopped", async () => {
    const d = await debt("card");
    decline("stolen_card");
    await sweep(0);
    await add(pm("own_again"));
    expect((await d.row()).status).toBe("next_payment");
    await sweep(25);
    expect(tried()).toEqual([pm("own")]);
  });

  it("a debt in dispute is not touched by a new card; taken out of the dispute it is tried on the new card", async () => {
    const d = await debt("apple_pay");
    const dispute = async (disputed: boolean) => expect((await owner.post(`/admin/payments/card-debts/${d.tripId}/dispute`, { disputed, reason: "The rider asked us to look at it" })).status).toBe(200);
    await dispute(true);
    await add(pm("mc_new"));
    expect((await d.row()).status).toBe("disputed");
    await sweep(0);
    expect(tried()).toEqual([]);
    await dispute(false);
    expect((await d.row()).status).toBe("open");
  });
});

describe("the new card stops or goes away", () => {
  it("a card refused at Pay now ends the daily tries as before (only a daily try goes on with another card)", async () => {
    const d = await debt("card");
    decline("lost_card");
    expect((await rider.post(`/rider/card-debts/${d.tripId}/pay`, { paymentMethodId: `pm_card_mc_plain__${rider.id}` })).status).toBe(402);
    expect(await d.row()).toMatchObject({ status: "next_payment", stop_reason: "lost_card" });
  });

  it("the new card is hard-stopped: back to the ride's own card the next day, never the new one again", async () => {
    const d = await debt("card");
    await add(pm("mc_new"));
    decline("lost_card");
    await sweep(0);
    expect(await d.row()).toMatchObject({ status: "open", stop_reason: null });
    decline("insufficient_funds");
    await sweep(25);
    await sweep(50);
    expect(tried()).toEqual([pm("mc_new"), pm("own"), pm("own")]);
  });

  it("the new card is removed: back to the ride's own card", async () => {
    const d = await debt("card");
    await add(pm("mc_new"));
    await remove(pm("mc_new"));
    expect((await d.row()).status).toBe("open");
    await sweep(0);
    expect(tried()).toEqual([pm("own")]);
  });

  it("the new card is removed and the ride's own was stopped: no try and no promise of one", async () => {
    const d = await debt("card");
    decline("lost_card");
    await sweep(0);
    await add(pm("mc_new"));
    await remove(pm("mc_new"));
    expect(await next(d, 25)).toBeUndefined();
    expect((await d.row()).status).toBe("next_payment");
    await sweep(25);
    expect(tried()).toEqual([pm("own")]);
  });
});

describe("the debt of an Apple Pay / Google Pay ride", () => {
  it.each(WALLETS)("%s: a new saved card gets the daily try, never the wallet", async (method) => {
    const d = await debt(method);
    await sweep(0);
    expect(tried()).toEqual([]);
    await add(pm("mc_new"));
    expect(await next(d)).toBeInstanceOf(Date);
    await sweep(0);
    expect(tried()).toEqual([pm("mc_new")]);
    expect((await d.row()).status).toBe("paid");
  });

  it.each(WALLETS)("%s: the new card is hard-stopped or removed: no try on the wallet", async (method) => {
    const d = await debt(method);
    await add(pm("mc_new"));
    decline("lost_card");
    await sweep(0);
    expect(await d.row()).toMatchObject({ status: "next_payment", stop_reason: "lost_card" });
    await remove(pm("mc_new"));
    const other = await debt(method);
    await add(pm("mc_third"));
    await remove(pm("mc_third"));
    expect((await other.row()).status).toBe("next_payment");
    fake.calls.length = 0;
    await sweep(25);
    expect(tried()).toEqual([]);
  });
});

describe("an erased rider's debt of an Apple Pay / Google Pay ride keeps the 14 days (owner 2026-12-19)", () => {
  async function erased(method: string, o: { status: "open" | "next_payment"; stop?: string; retries?: number }) {
    const riderId = await insertRider(db());
    await db().updateTable("riders").set({ erased_at: sim.clock.now }).where("rider_id", "=", riderId).execute();
    const d = await debt(method, o);
    await db().updateTable("rider_card_debts").set({ rider_id: riderId }).where("debt_id", "=", d.id).execute();
    return d;
  }
  it.each(WALLETS)("%s: not written off at once, not on day 13, written off on day 14", async (method) => {
    const d = await erased(method, { status: "next_payment" });
    await writeOffErasedDebts(db(), at(0));
    await writeOffErasedDebts(db(), new Date(at(0).getTime() + 13 * DAY));
    expect((await d.row()).status).toBe("next_payment");
    await writeOffErasedDebts(db(), new Date(at(0).getTime() + 14 * DAY));
    expect((await d.row()).status).toBe("written_off");
    const audit = await db().selectFrom("admin_audit").select("detail").where("action", "=", "card_debt.write_off").where("target_id", "=", d.tripId).executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({ rule: "day_14" });
  });
  it.each([["card", {}], ["apple_pay", { stop: "lost_card" }], ["apple_pay", { stop: "max_tries", retries: 8 }]] as const)("%s %j whose tries are over: at once, as before", async (method, o) => {
    const d = await erased(method, { status: "next_payment", ...o });
    await writeOffErasedDebts(db(), at(0));
    expect((await d.row()).status).toBe("written_off");
  });
});
