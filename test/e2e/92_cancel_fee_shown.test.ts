import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookAndAccept, drive, fakeOsrm, newKey, PLACES, Sim, type Driver, type Json, type Res, type Rider } from "./harness.js";

/**
 * contract.json#priceDisplay.cancelPreview.shownFee: a rider's cancel may say which fee the rider was shown. The server
 * still works out the fee itself; when it is higher than the one shown (or in another currency) nothing is cancelled and
 * nothing is charged: 409 conflict, cancel_fee_changed, with the ride and its fee of now, so the app asks again. The same
 * or a lower fee, or no shownFee (older apps): cancelled, with the fee of now.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;

const KR = (kr: number) => ({ amountMinor: kr * 100, currency: "SEK" });
const FREE = KR(0);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z") });
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_rider", "cancelled_by_admin", "expired", "cancelled_by_system", "no_show", "failed", "cancelled_by_driver"]).execute();
  await sim.db.updateTable("drivers").set({ online_status: "online" }).where("online_status", "=", "on_trip").execute();
  await sim.db.deleteFrom("rider_fees").execute();
  await sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("balance_minor", "<", "0").execute();
  await sim.db.updateTable("riders").set({ outstanding_minor: 0, outstanding_source_trip_id: null }).execute();
  await sim.advance(5);
  await a.moveTo(PLACES.nearSergels);
});

const cancel = (tripId: string, shownFee?: unknown, key?: string) => rider.command(tripId, "cancel", { reasonCode: "plans_changed", ...(shownFee === undefined ? {} : { shownFee }) }, key);
const feeNow = async (tripId: string): Promise<Json> => (await rider.trip(tripId)).cancelPreview.feeNow;
/** Everything a cancel writes: the ride, its events, the fee, the driver's share, the wallet, the notices and the driver. */
async function written(tripId: string) {
  const q = async (table: string, column = "trip_id") => sim.db.selectFrom(table as "trips").selectAll().where(column as "trip_id", "=", tripId).execute();
  return JSON.stringify({
    trip: await q("trips"), events: await q("trip_events"), fees: await q("rider_fees"), earnings: await q("earnings_entries"), notices: await q("notifications"),
    wallet: await sim.db.selectFrom("rider_wallets").selectAll().execute(), driver: await sim.db.selectFrom("drivers").select(["online_status", "version"]).where("driver_id", "=", a.id).execute(),
  });
}
const fees = async (tripId: string) => (await sim.db.selectFrom("rider_fees").select(["kind", "amount_minor"]).where("trip_id", "=", tripId).execute()).map((f) => [f.kind, Number(f.amount_minor)]);

/** Refused with the fee of now, and nothing written. */
async function refused(tripId: string, shownFee: unknown, now: { fee: Json; kind: string }, key?: string): Promise<Res> {
  const before = await written(tripId);
  const status = (await rider.trip(tripId)).status;
  const res = await cancel(tripId, shownFee, key);
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(res.body).toMatchObject({ code: "conflict", reason: "cancel_fee_changed", projection: { tripId, status, cancelPreview: { feeNow: now.fee, kind: now.kind } } });
  expect(res.body.projection).not.toHaveProperty("driverEarnings");
  expect(await written(tripId)).toBe(before);
  return res;
}
/** Cancelled, and exactly this fee charged. */
async function done(tripId: string, res: Res, fee: Json | null, kind = "cancel") {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ status: "cancelled_by_rider", cancellation: { fee } });
  if (fee) expect(res.body.cancellation.feeKind).toBe(kind);
  expect(await fees(tripId)).toEqual(fee ? [[kind, fee["amountMinor"]]] : []);
}

/** A live ride the driver is coming to, `seconds` after his accept. */
async function coming(seconds: number): Promise<string> {
  const { tripId } = await bookAndAccept(sim, rider, a);
  await drive(a, tripId, "driver_to_pickup");
  await sim.advance(seconds);
  return tripId;
}
/** The free minutes are over and the driver comes closer. */
async function feeStarts() {
  await sim.advance(150);
  await a.moveTo(PLACES.sergels);
}
async function jump(seconds: number) {
  sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000);
  await a.heartbeat();
  await sim.tick();
}
/** A booked ride 3 hours ahead that the driver holds. */
async function booked(): Promise<Json> {
  await jump(6 * 3600);
  const at = new Date(sim.clock.now.getTime() + 180 * 60_000).toISOString();
  const quote = (await rider.quote({ categoryIds: ["economy"], kind: "scheduled", scheduledAt: at })).body.quotes[0];
  const made = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "scheduled", scheduledAt: at, paymentMethod: "cash" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await a.post(`/driver/reservations/${made.body.tripId}/accept`, {})).status).toBe(200);
  await jump(6 * 60);
  return rider.trip(made.body.tripId);
}

describe("the fee is higher than the rider was shown: nothing happens, she is asked again", () => {
  it("free when she looked, the free minutes end before the cancel arrives; then she takes the new fee", async () => {
    const tripId = await coming(30);
    expect(await feeNow(tripId)).toEqual(FREE);
    await feeStarts();
    await refused(tripId, FREE, { fee: KR(35), kind: "cancel" });
    await done(tripId, await cancel(tripId, KR(35)), KR(35));
  });

  it("the cancel fee when she looked, the no-show fee when it arrives", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    await drive(a, tripId, "arrived");
    await sim.advance(200);
    expect(await feeNow(tripId)).toEqual(KR(35));
    await sim.advance(101);
    await refused(tripId, KR(35), { fee: KR(65), kind: "no_show" });
    await done(tripId, await cancel(tripId, KR(65)), KR(65), "no_show");
  });

  it("a booked ride: the free time ends while the question is open", async () => {
    const trip = await booked();
    expect(trip.cancelPreview).toMatchObject({ feeNow: { amountMinor: 0 }, feeAfterFree: { currency: "SEK" } });
    const fee = trip.cancelPreview.feeAfterFree as Json;
    expect(fee["amountMinor"]).toBeGreaterThan(0);
    await jump((Date.parse(trip.cancelPreview.freeUntil) - sim.clock.now.getTime()) / 1000 + 30);
    await refused(trip.tripId, FREE, { fee, kind: "cancel" });
    await done(trip.tripId, await cancel(trip.tripId, fee), fee);
  });

  it("the same Idempotency-Key may carry the new fee: a refused cancel keeps no key", async () => {
    const tripId = await coming(30);
    await feeStarts();
    const key = newKey("shown");
    await refused(tripId, FREE, { fee: KR(35), kind: "cancel" }, key);
    await done(tripId, await cancel(tripId, KR(35), key), KR(35));
  });

  it("one öre more is more", async () => {
    const tripId = await coming(30);
    await feeStarts();
    await refused(tripId, { amountMinor: 3499, currency: "SEK" }, { fee: KR(35), kind: "cancel" });
  });

  it("the same number in another currency is not the fee she was shown", async () => {
    const tripId = await coming(30);
    await feeStarts();
    await refused(tripId, { amountMinor: 3500, currency: "EUR" }, { fee: KR(35), kind: "cancel" });
  });

  it("a ride that keeps no rules of its own has no preview: the answer still says the fee", async () => {
    const tripId = await coming(30);
    await feeStarts();
    await sim.db.updateTable("trips").set({ booking_rules: null }).where("trip_id", "=", tripId).execute();
    expect(await rider.trip(tripId)).not.toHaveProperty("cancelPreview");
    await refused(tripId, FREE, { fee: KR(35), kind: "cancel" });
    await done(tripId, await cancel(tripId, KR(35)), KR(35));
  });

  it("the older address /rides/{rideId}/cancel does the same", async () => {
    const tripId = await coming(30);
    await feeStarts();
    const trip = await rider.trip(tripId);
    const res = await rider.post(`/rides/${tripId}/cancel`, { expectedVersion: trip.version, reasonCode: "plans_changed", shownFee: FREE });
    expect([res.status, res.body.reason]).toEqual([409, "cancel_fee_changed"]);
    expect((await rider.trip(tripId)).status).toBe("driver_to_pickup");
  });
});

describe("the same or a lower fee, or none told: cancelled as today, with the fee of now", () => {
  it("equal", async () => {
    const tripId = await coming(30);
    await feeStarts();
    await done(tripId, await cancel(tripId, KR(35)), KR(35));
  });

  it("free and shown free", async () => {
    const tripId = await coming(30);
    await done(tripId, await cancel(tripId, FREE), null);
  });

  it("the fee went down after she looked: the lower one is charged, never the one she was shown", async () => {
    const tripId = await coming(30);
    await feeStarts();
    await done(tripId, await cancel(tripId, KR(65)), KR(35));
  });

  it("the driver stopped coming, the cancel became free: nothing is charged", async () => {
    const tripId = await coming(30);
    await feeStarts();
    expect(await feeNow(tripId)).toEqual(KR(35));
    const ago = (s: number) => new Date(sim.clock.now.getTime() - s * 1000).toISOString();
    await sim.db.updateTable("trips").set({ heading_check: JSON.stringify({ heading: false, checkedAt: ago(1), notHeadingSince: ago(600), freeAfter: ago(300), meters: 3_000 }) as never }).where("trip_id", "=", tripId).execute();
    expect(await feeNow(tripId)).toEqual(FREE);
    await done(tripId, await cancel(tripId, KR(35)), null);
  });

  it("no driver yet: free", async () => {
    const { tripId } = await rider.book();
    await done(tripId, await cancel(tripId, FREE), null);
  });

  it("an older app that tells no fee: the fee of now", async () => {
    const tripId = await coming(30);
    await feeStarts();
    await done(tripId, await cancel(tripId), KR(35));
  });

  it("the same cancel once more gets its first answer; a new one is told that the ride is over", async () => {
    const tripId = await coming(30);
    await feeStarts();
    const trip = await rider.trip(tripId);
    const body = { expectedVersion: trip.version, reasonCode: "plans_changed", shownFee: KR(35) };
    const key = newKey("twice");
    const first = await rider.post(`/trips/${tripId}/cancel`, body, key);
    await done(tripId, first, KR(35));
    expect(await rider.post(`/trips/${tripId}/cancel`, body, key)).toMatchObject({ status: 200, body: first.body });
    expect(await fees(tripId)).toEqual([["cancel", 3500]]);
    const late = await cancel(tripId, FREE);
    expect([late.status, late.body.code, late.body.reason]).toEqual([409, "invalid_transition", undefined]);
  });
});

describe("what else may come", () => {
  it("a broken shownFee is 400 and cancels nothing", async () => {
    const tripId = await coming(30);
    for (const shownFee of [{ amountMinor: -1, currency: "SEK" }, { amountMinor: 1.5, currency: "SEK" }, { amountMinor: "0", currency: "SEK" }, { amountMinor: 0 }, { amountMinor: 0, currency: "kr" }, 0, null]) {
      const res = await cancel(tripId, shownFee);
      expect([res.status, res.body.code], JSON.stringify(shownFee)).toEqual([400, "invalid_request"]);
    }
    expect((await rider.trip(tripId)).status).toBe("driver_to_pickup");
  });

  it("an old version is still told first; on board the cancel is refused as before", async () => {
    const tripId = await coming(30);
    await feeStarts();
    const old = await rider.post(`/trips/${tripId}/cancel`, { expectedVersion: 1, reasonCode: "plans_changed", shownFee: FREE });
    expect([old.status, old.body.code]).toEqual([409, "version_mismatch"]);
    await drive(a, tripId, "in_trip");
    const res = await cancel(tripId, FREE);
    expect([res.status, res.body.code]).toEqual([409, "invalid_transition"]);
  });

  it("the driver's cancel does not know the field: as before", async () => {
    const tripId = await coming(30);
    await feeStarts();
    const back = await a.command(tripId, "cancel", { reasonCode: "rider_not_at_pickup", shownFee: FREE });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await fees(tripId)).toEqual([]);
  });

  it("the admin's cancel goes through while the rider's fee runs, whatever shownFee says", async () => {
    const tripId = await coming(30);
    await feeStarts();
    expect((await feeNow(tripId)).amountMinor).toBeGreaterThan(0);
    const owner = await sim.admin("super");
    const trip = await owner.trip(tripId);
    const ended = await owner.post(`/admin/trips/${tripId}/cancel`, { expectedVersion: trip.version, reasonCode: "admin_other", note: "Test", shownFee: FREE });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect((await owner.trip(tripId)).status).toBe("cancelled_by_admin");
    expect(await fees(tripId)).toEqual([]);
  });
});
