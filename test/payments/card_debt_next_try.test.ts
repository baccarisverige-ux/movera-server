import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";
import { cardFake } from "./cardFake.js";

/**
 * L-DEBT-NEXT-TRY: CardDebt.nextRetryAt says truthfully when the daily try comes (debtWallet.dailyRetry): 24 h /
 * triesPerDay after the last try (or after the debt was made), and null when no try is planned: daily tries switched
 * off in admin, all tries used, the card stopped, no card, or not open. It was null on every debt.
 */
const fake = cardFake();
const H = 3_600_000;
let sim: Sim;
let rider: Rider;
let owner: Admin;
let seq = 0;
const db = () => sim.database.db;
const now = () => sim.clock.now;
const ago = (h: number) => new Date(now().getTime() - h * H);

async function debt(o: { ageH?: number; lastTryH?: number; status?: string; retries?: number; pm?: string | null } = {}): Promise<string> {
  const tripId = await insertTrip(db(), rider.id, { status: "completed" });
  await db().updateTable("trips").set({ zone_id: "Z001", payment_method: "card", card_state: "debt" }).where("trip_id", "=", tripId).execute();
  await db().insertInto("rider_card_debts").values({ debt_id: `cdb_n_${++seq}_${tripId}`, rider_id: rider.id, trip_id: tripId, currency: "SEK", amount_minor: 700, payment_method_id: o.pm === undefined ? `pm_card__${rider.id}` : o.pm,
    retries: o.retries ?? 0, next_retry_at: null, status: o.status ?? "open", created_at: ago(o.ageH ?? 2), last_try_at: o.lastTryH === undefined ? null : ago(o.lastTryH) } as never).execute();
  return tripId;
}
async function settings(s: { enabled?: boolean; triesPerDay?: number; maxTries?: number }) {
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, cardDebtRetry: { enabled: true, triesPerDay: 1, maxTries: 8, ...s } }));
}
/** An app on 0.18.228 or later (the CardDebt view of debtWallet). */
const NEW = { "x-contract-version": "0.18.251" };
const next = async (tripId: string) => ((await sim.request("GET", "/rider/card-debts", rider.token, undefined, { headers: NEW })).body["debts"] as Json[]).find((d) => d["tripId"] === tripId)?.["nextRetryAt"];

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  rider = await sim.rider(0);
  owner = await sim.owner();
  await db().insertInto("rider_cards").values({ payment_method_id: `pm_card__${rider.id}`, rider_id: rider.id, brand: "visa", last4: "4242", created_at: now(), removed_at: null, consent_at: now() }).execute();
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  fake.reset();
  setCardStripe(fake.api);
  await settings({});
});

describe("the next daily try of a card debt, as it really is", () => {
  it("no try yet: a day after the debt was made", async () => {
    const tripId = await debt({ ageH: 2 });
    expect(await next(tripId)).toBe(new Date(ago(2).getTime() + 24 * H).toISOString());
  });

  it("after a try: 24 h / triesPerDay after it", async () => {
    await settings({ triesPerDay: 3 });
    const tripId = await debt({ ageH: 30, lastTryH: 1, retries: 1 });
    expect(await next(tripId)).toBe(new Date(ago(1).getTime() + 8 * H).toISOString());
  });

  it("due already: the moment it became due (the job takes it within a minute)", async () => {
    const tripId = await debt({ ageH: 30 });
    expect(await next(tripId)).toBe(ago(6).toISOString());
  });

  it("no try planned: switched off in admin, all tries used, no card, or tries over (next_payment): null", async () => {
    const plain = await debt();
    const used = await debt({ retries: 8 });
    const noCard = await debt({ pm: null });
    const over = await debt({ status: "next_payment", retries: 8 });
    expect(await next(used)).toBeNull();
    expect(await next(noCard)).toBeNull();
    expect(await next(over)).toBeNull();
    expect(await next(plain)).not.toBeNull();
    await settings({ enabled: false });
    expect(await next(plain), "daily tries switched off").toBeNull();
  });
});
