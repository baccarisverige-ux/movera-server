import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { setLaterRideCards } from "../../src/payments/cardZone.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { cardFake } from "../payments/cardFake.js";
import { bankPayoutsOnEverywhere } from "../support/bankPayouts.js";
import { fakeOsrm, newKey, PLACES, Sim, type Driver, type Json, type Res, type Rider } from "./harness.js";

/**
 * contract.json#cancelFreeAnyTime.keepWaitingStop: "Cancel free" (keep-waiting, answer stop) is a cancel that was shown
 * free. When a cancel fee applies (a booked ride inside its fee time, also with no driver yet) it is refused with 409
 * cancel_fee_changed and the fee of now; nothing changes, and the rider cancels through the ordinary cancel, which shows
 * the fee. When no fee applies it cancels free, as before.
 */
const fake = cardFake();
const KR = (kr: number) => ({ amountMinor: kr * 100, currency: "SEK" });
const MIN = 60_000;
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z"), stripe: fake.api });
  await bankPayoutsOnEverywhere(sim.database.db);
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  await sim.publish(await sim.owner(), "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  expect((await rider.post("/rider/cards", { paymentMethodId: `pm_card__${rider.id}`, consent: true })).status).toBe(201);
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("ended_at", "is", null).execute();
  await sim.db.updateTable("trips").set({ card_state: "released" }).where("card_state", "=", "held").execute();
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
  await sim.db.deleteFrom("rider_fees").execute();
  await sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("balance_minor", "<", "0").execute();
  await sim.db.updateTable("riders").set({ outstanding_minor: 0, outstanding_source_trip_id: null }).execute();
  fake.reset();
});

/** The clock goes on minute by minute, so every step of the search fires at its own time. */
async function until(at: number) {
  while (sim.clock.now.getTime() < at) {
    sim.clock.now = new Date(Math.min(sim.clock.now.getTime() + MIN, at));
    await sim.tick();
  }
}
/** A booked ride that no driver has; `pickup` is its time. */
async function booked(minutesAhead: number, card = false): Promise<{ tripId: string; pickup: number; made: number }> {
  const made = sim.clock.now.getTime();
  const pickup = made + minutesAhead * MIN;
  const when = { kind: "scheduled", scheduledAt: new Date(pickup).toISOString() };
  const quote = (await rider.quote({ categoryIds: ["economy"], ...when })).body["quotes"][0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], ...when, ...(card ? { paymentMethod: "card", paymentMethodId: `pm_card__${rider.id}` } : { paymentMethod: "cash" }) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { tripId: res.body["tripId"] as string, pickup, made };
}
const stop = (tripId: string, key?: string) => rider.command(tripId, "keep-waiting", { answer: "stop" }, key);
const fees = async (tripId: string) => (await sim.db.selectFrom("rider_fees").select(["kind", "amount_minor"]).where("trip_id", "=", tripId).execute()).map((f) => [f.kind, Number(f.amount_minor)]);
const answered = async (tripId: string) => (await sim.db.selectFrom("searches").select("answered").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).answered;
/** Everything a cancel, or an answer to the question, writes. */
async function written(tripId: string) {
  const q = (table: string, column = "trip_id") => sim.db.selectFrom(table as "trips").selectAll().where(column as "trip_id", "=", tripId).execute();
  return JSON.stringify({
    trip: await q("trips"), search: await q("searches"), offers: await q("offers"), events: await q("trip_events"), fees: await q("rider_fees"), earnings: await q("earnings_entries"), notices: await q("notifications"),
    wallet: await sim.db.selectFrom("rider_wallets").selectAll().execute(), rider: await sim.db.selectFrom("riders").select(["outstanding_minor", "version"]).where("rider_id", "=", rider.id).execute(),
    timers: await sim.db.selectFrom("timers").selectAll().where("ref_id", "like", `${tripId}%`).orderBy("ref_id").orderBy("kind").execute(),
  });
}
/** Refused with the fee of now; nothing written, nothing charged, the question not answered. */
async function refused(tripId: string, key?: string): Promise<Res> {
  const before = await written(tripId);
  const trip = await rider.trip(tripId);
  const res = await stop(tripId, key);
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(res.body).toMatchObject({ code: "conflict", reason: "cancel_fee_changed", projection: { tripId, status: trip.status, cancelPreview: { feeNow: KR(50), kind: "cancel" } } });
  expect(res.body["projection"]["searchStep"]).toEqual(trip["searchStep"]);
  expect(await written(tripId)).toBe(before);
  return res;
}
async function free(tripId: string, res: Res) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ status: "cancelled_by_rider", cancellation: { fee: null, reasonCode: "wait_too_long" } });
  expect(await fees(tripId)).toEqual([]);
}
/** The ordinary cancel, with the fee the refusal named. */
async function cancelWithFee(tripId: string, shownFee: Json) {
  const res = await rider.command(tripId, "cancel", { reasonCode: "wait_too_long", shownFee });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ status: "cancelled_by_rider", cancellation: { fee: KR(50) } });
  expect(await fees(tripId)).toEqual([["cancel", 5_000]]);
}

describe("a booked ride inside its fee time, no driver yet: Cancel free charges nothing", () => {
  it("the question is on the screen, 25 minutes before pickup: refused; then the ordinary cancel with the fee shown", async () => {
    const { tripId, pickup } = await booked(180);
    await until(pickup - 25 * MIN);
    expect(await rider.trip(tripId)).toMatchObject({ status: "searching", searchStep: { kind: "keep_waiting" }, cancelPreview: { feeNow: KR(50) } });
    const res = await refused(tripId);
    expect(await answered(tripId)).toEqual([]);
    expect((await rider.trip(tripId)).status).toBe("searching");
    await cancelWithFee(tripId, res.body["projection"]["cancelPreview"]["feeNow"]);
  });

  it("the question can still be answered with Keep waiting after the refusal; then Cancel free is refused the same", async () => {
    const { tripId, pickup } = await booked(180);
    await until(pickup - 25 * MIN);
    await refused(tripId);
    expect((await rider.command(tripId, "keep-waiting", { answer: "wait" })).status).toBe(200);
    await refused(tripId);
  });

  it("no question on the screen", async () => {
    const { tripId, pickup } = await booked(180);
    await until(pickup - 29 * MIN);
    const trip = await rider.trip(tripId);
    expect([trip.status, trip["searchStep"]]).toEqual(["searching", undefined]);
    await refused(tripId);
  });

  it("offered to a driver who has not answered: the offer stays open", async () => {
    const { tripId, pickup } = await booked(180);
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", driver.id).execute();
    await until(pickup - 31 * MIN);
    await driver.moveTo(PLACES.nearSergels);
    sim.clock.now = new Date(pickup - 30 * MIN);
    await sim.tick();
    for (let i = 0; i < 10 && (await rider.trip(tripId)).status !== "offered"; i += 1) await sim.advance(2);
    expect((await rider.trip(tripId)).status).toBe("offered");
    await refused(tripId);
    expect(await sim.db.selectFrom("offers").select("status").where("trip_id", "=", tripId).execute()).toEqual([{ status: "open" }]);
  });

  it("the search goes on after the refusal: the same end, and a driver who comes online gets the offer and the ride", async () => {
    const { tripId, pickup } = await booked(180);
    await until(pickup - 25 * MIN);
    const search = () => sim.db.selectFrom("searches").select(["started_at", "end_at", "steps", "fired"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const before = await search();
    await refused(tripId);
    expect(await search()).toEqual(before);
    const other = await sim.driver(2, PLACES.nearSergels);
    for (let i = 0; i < 40 && (await rider.trip(tripId)).status !== "offered"; i += 1) await sim.advance(5);
    const offer = (await other.offerFor(tripId))!;
    const taken = await other.post(`/offers/${offer["offerId"]}/accept`, { expectedVersion: offer["version"] });
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect((await rider.trip(tripId)).status).toBe("accepted");
    expect(await fees(tripId)).toEqual([]);
  });

  it("the same Idempotency-Key: a refusal is not kept, each try is judged anew", async () => {
    const { tripId, pickup } = await booked(180);
    await until(pickup - 25 * MIN);
    const key = newKey("stop");
    await refused(tripId, key);
    await refused(tripId, key);
    const body = { answer: "stop", expectedVersion: (await rider.trip(tripId)).version };
    await until(pickup);
    await free(tripId, await rider.post(`/trips/${tripId}/keep-waiting`, body, key));
  });

  it("paid by card: the money held stays held and nothing is taken", async () => {
    setLaterRideCards(true); // a booked ride that already has a card (cardPayments.laterRides refuses a new one)
    onTestFinished(() => setLaterRideCards(false));
    const { tripId, pickup } = await booked(40, true);
    await until(pickup - 25 * MIN);
    const held = () => sim.db.selectFrom("trips").select(["card_state", "card_captured_minor", "payment_intent_id"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const before = await held();
    expect(before.card_state).toBe("held");
    const asked = ["capture", "cancel"].map((op) => fake.ops(op as never).length);
    await refused(tripId);
    expect(await held()).toEqual(before);
    expect(["capture", "cancel"].map((op) => fake.ops(op as never).length)).toEqual(asked);
    expect(fake.totalPaid()).toBe(0);
  });
});

describe("the second the fee starts and ends", () => {
  it("booked at short notice: free until the last second of the free minutes after booking, refused from then on", async () => {
    const last = await booked(32);
    await until(last.made + 5 * MIN - 1000);
    expect(await rider.trip(last.tripId)).toMatchObject({ status: "searching", cancelPreview: { feeNow: KR(0) } });
    await free(last.tripId, await stop(last.tripId));

    const late = await booked(32);
    await until(late.made + 5 * MIN);
    await refused(late.tripId);
  });

  it("its pickup time passed with no driver: refused one second before, free from that second on", async () => {
    const { tripId, pickup } = await booked(32);
    await until(pickup - 1000);
    await refused(tripId);
    await until(pickup);
    await free(tripId, await stop(tripId));
  });
});

describe("as before", () => {
  it("a booked ride that is not searched for yet, 70 minutes before pickup: there is no Cancel free; the ordinary cancel is free", async () => {
    const { tripId, pickup } = await booked(180);
    await until(pickup - 70 * MIN);
    const res = await stop(tripId);
    expect([res.status, res.body["code"], res.body["reason"]]).toEqual([409, "invalid_transition", undefined]);
    expect((await rider.command(tripId, "cancel", { reasonCode: "plans_changed", shownFee: KR(0) })).body).toMatchObject({ status: "cancelled_by_rider", cancellation: { fee: null } });
  });

  it("a ride for now that is searched for: free, with and without the question", async () => {
    const first = await rider.book();
    await sim.advance(5);
    await free(first.tripId, await stop(first.tripId));
    const second = await rider.book();
    await until(sim.clock.now.getTime() + 6 * MIN);
    expect((await rider.trip(second.tripId))["searchStep"]["kind"]).toBe("no_driver_nearby");
    await free(second.tripId, await stop(second.tripId));
  });
});
