import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { liveDocument } from "../../src/config/service.js";
import { MIGRATIONS_DIR } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { cardSweep, setCardStripe } from "../../src/payments/rideCard.js";
import { PLACES, Sim, type Rider } from "../e2e/harness.js";
import { cardFake } from "./cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";

/**
 * A ride that ends with no driver must let the held card money go. The card job (cardSweep, every minute) releases a
 * hold only for a trip whose ended_at is set; with no ended_at it RENEWS the hold. The search's own end
 * (dispatch/runtime/end.ts expireSearch) wrote no ended_at. Stripe TEST fake only; src/payments is not changed.
 */
const REPAIR = `${MIGRATIONS_DIR}/0215_expired_trips_ended_at.sql`;
const DAY_MS = 86_400_000;
const fake = cardFake();
let sim: Sim;
let rider: Rider;

beforeAll(async () => {
  sim = await Sim.start({ stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  const saved = await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  fake.reset();
});

const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();

async function bookWithCard(scheduledAt?: string): Promise<string> {
  const when = scheduledAt ? { kind: "scheduled", scheduledAt } : { kind: "live" };
  const quote = (await rider.quote({ categoryIds: ["economy"], ...when })).body["quotes"][0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], ...when, paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const tripId = res.body["tripId"] as string;
  expect((await row(tripId)).card_state, "setup: money is held").toBe("held");
  return tripId;
}

/** `run` with no published dispatch rules, neither the zone's own nor its country's standard: a search then ends by itself after 10 minutes. */
async function withoutDispatchRules<T>(run: () => Promise<T>): Promise<T> {
  const live = await sim.db.selectFrom("config_live").selectAll().where("doc", "=", "dispatch").execute();
  expect(live.length, "setup: there are rules to take away").toBeGreaterThan(0);
  await sim.db.deleteFrom("config_live").where("doc", "=", "dispatch").execute();
  try {
    expect(await liveDocument(sim.db, "dispatch", "Z001"), "setup: no rules").toBeNull();
    return await run();
  } finally {
    await sim.db.insertInto("config_live").values(live.map((r) => ({ ...r, document: JSON.stringify(r.document) }))).execute();
  }
}

/** The next run of the card job, then one a week later (when a hold that still lives is renewed). */
async function expectReleased(tripId: string): Promise<void> {
  const intent = (await row(tripId)).payment_intent_id;
  await cardSweep(sim.db, sim.clock.now);
  const after = await row(tripId);
  expect({ status: after.status, cardState: after.card_state, captured: Number(after.card_captured_minor ?? 0) }).toEqual({ status: "expired", cardState: "released", captured: 0 });
  expect(fake.ops("cancel").map((c) => c["id"])).toEqual([intent]);
  await cardSweep(sim.db, new Date(sim.clock.now.getTime() + 7 * DAY_MS));
  expect(fake.ops("hold"), "no new hold is ever placed").toHaveLength(1);
  expect(fake.totalPaid()).toBe(0);
}

/** The repair as the start-up runs it. */
async function runRepair(): Promise<void> {
  expect(existsSync(REPAIR), "the repair migration exists").toBe(true);
  for (const statement of splitSql(readFileSync(REPAIR, "utf8"))) await sim.database.pool.query(statement);
}

describe("a ride that ends with no driver writes its end time, so the card job lets the hold go", () => {
  it("a zone without dispatch rules: the search ends after 10 minutes, the hold is released", async () => {
    const tripId = await withoutDispatchRules(async () => {
      const id = await bookWithCard();
      await sim.advance(10 * 60 + 5);
      return id;
    });
    const ended = await row(tripId);
    expect(ended.status, "setup: the search ended by itself").toBe("expired");
    expect(ended.ended_at, "the end time is written").not.toBeNull();
    expect(ended.ended_at!.getTime()).toBe(ended.updated_at.getTime());
    await expectReleased(tripId);
  });

  it("guard: a booked ride with no driver (pickup + 15 minutes) already writes it, with and without dispatch rules", async () => {
    // A booked ride that already has a card (cardPayments.laterRides refuses a new one).
    setLaterRideCards(true);
    onTestFinished(() => setLaterRideCards(false));
    const at = () => new Date(sim.clock.now.getTime() + 40 * 60_000).toISOString();
    const withRules = await bookWithCard(at());
    await sim.advance(56 * 60);
    expect((await row(withRules)).ended_at).not.toBeNull();
    await expectReleased(withRules);
    fake.reset();
    const noRules = await withoutDispatchRules(async () => {
      const id = await bookWithCard(at());
      await sim.advance(56 * 60);
      return id;
    });
    expect((await row(noRules)).ended_at).not.toBeNull();
    await expectReleased(noRules);
  });
});

describe("0215: the one-time repair of trips that ended before the fix", () => {
  it("an old expired trip gets the time it was last changed as its end; its hold is released; other trips are untouched; twice is safe", async () => {
    const old = await bookWithCard();
    const endedLongAgo = new Date(sim.clock.now.getTime() - 3 * DAY_MS);
    await sim.db.updateTable("trips").set({ status: "expired", ended_by_command: "expire", ended_at: null, updated_at: endedLongAgo }).where("trip_id", "=", old).execute();
    await sim.db.deleteFrom("timers").where("ref_id", "like", `${old}%`).execute();
    // Another expired trip that has its end time, and a ride still searching (no end time, must stay so).
    const other = await rider.book();
    const kept = new Date(sim.clock.now.getTime() - 5 * DAY_MS);
    await sim.db.updateTable("trips").set({ status: "expired", ended_at: kept }).where("trip_id", "=", other.tripId).execute();
    const searching = await rider.book();
    const untouched = [await row(other.tripId), await row(searching.tripId)];
    const before = await row(old);

    await runRepair();
    const repaired = await row(old);
    expect(repaired, "only ended_at changed").toEqual({ ...before, ended_at: endedLongAgo });
    expect([await row(other.tripId), await row(searching.tripId)]).toEqual(untouched);

    await runRepair();
    expect(await row(old), "a second run changes nothing").toEqual(repaired);
    await expectReleased(old);
  });
});
