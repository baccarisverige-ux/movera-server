import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sendAdminOffers } from "../../src/dispatch/runtime/adminOffers.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * LOC-5 for the other readers of the stored place, the money ones (contract.json#sendAge.width / noWidth):
 * - the admin's own offer: a driver of whom only wide places were heard has no place, so no offer and no pickup pay from it;
 *   how old a good place is counts on the server's clock (drivers/fixAge.ts positionCountsRow), as in the search;
 * - the online-hours bonus: a width of 0 is unknown, never exact, so it earns no time.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
const FAR = { lat: PLACES.sergels.lat + 0.08, lng: PLACES.sergels.lng };

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  sim.driverApps.delete(driver);
  owner = await sim.owner();
});
afterAll(async () => sim?.stop());
const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};
const ago = (s = 0) => new Date(sim.clock.now.getTime() - s * 1000).toISOString();
async function send(at: { lat: number; lng: number }, accuracy: number, more: object = {}): Promise<void> {
  const res = await driver.post("/driver/location", { fixes: [{ ...at, accuracy, measuredAt: ago(), ageAtSendMs: 0, ...more }] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
/** Forgets the driver's place, as for a driver of whom nothing was heard yet. */
const forget = () => sim.db.deleteFrom("driver_locations").where("driver_id", "=", driver.id).execute();

describe("the admin's own offer (dispatch/runtime/adminOffers.ts)", () => {
  let trip: TripRow;
  beforeEach(async () => {
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).execute();
    await sim.db.deleteFrom("offers").execute();
    pass(400);
    await driver.goOnline(PLACES.nearSergels);
    const { tripId } = await rider.book();
    trip = (await sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as TripRow;
  });
  const assign = () => sim.db.transaction().execute((trx) => sendAdminOffers(trx, trip, [driver.id], "assigned", sim.clock.now));

  it("only a wide place was ever heard: he cannot take a ride now, no offer is made from it", async () => {
    await forget();
    await send(FAR, 3000);
    await expect(assign()).rejects.toMatchObject({ options: { reason: "driver_not_available" } });
  });

  it("a good place 9 minutes old while the phone's clock runs 10 minutes ahead and wide places keep coming: too old, no offer", async () => {
    await forget();
    await send(PLACES.nearSergels, 5, { measuredAt: ago(-600) });
    pass(540);
    await send(FAR, 3000, { measuredAt: ago(-600) });
    await expect(assign()).rejects.toMatchObject({ options: { reason: "driver_not_available" } });
  });

  it("a ride booked hours ahead: with only a wide place the same offer as with no place at all; a good place 9 km away is paid for", async () => {
    const at = new Date(sim.clock.now.getTime() + 6 * 3600_000).toISOString();
    trip = { ...trip, kind: "scheduled", reservation: { mode: "list", dispatchAt: at } } as unknown as TripRow;
    const offered = async () => {
      await sim.db.deleteFrom("offers").execute();
      await assign();
      const o = await sim.db.selectFrom("offers").select(["pickup_meters", "pickup_pay_minor"]).where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
      return { meters: Number(o.pickup_meters), pay: Number(o.pickup_pay_minor) };
    };
    await send(FAR, 5);
    const good = await offered();
    await forget();
    const none = await offered();
    await send(FAR, 3000);
    expect(await offered()).toEqual(none);
    expect(none.meters).toBe(0);
    expect(good.meters).toBeGreaterThan(8000);
    expect(good.pay).toBeGreaterThan(none.pay);
  });

  it("a good place just heard: the offer is made, with the way from it (as before); a wide one after it changes nothing", async () => {
    await send(PLACES.odenplan, 5);
    await send(FAR, 3000);
    const { offers } = await assign();
    expect(offers).toHaveLength(1);
    expect((offers[0] as Json)["pickupMeters"]).toBeLessThan(3000);
  });
});

describe("the online-hours bonus (bonuses/rules.ts foldFixes)", () => {
  /** One hour and two minutes online inside the area, a place a minute with this width; the bonus entries it paid. */
  async function anHour(accuracy: number): Promise<{ seconds: number; paid: number }> {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", driver.id).execute();
    pass(400);
    await driver.goOnline(PLACES.nearSergels);
    const day = sim.clock.now.toISOString().slice(0, 10);
    const made = await owner.post("/admin/bonuses", { zoneId: "Z001", names: { sv: "Kampanj", fr: "Campagne", en: "Campaign" }, measure: "online_hours", target: 1, amount: { amountMinor: 15_000, currency: "SEK" }, startDate: day, endDate: day, polygon: [[59.32, 18.05], [59.32, 18.09], [59.345, 18.09], [59.345, 18.05]] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    pass(60);
    for (let i = 0; i <= 62; i++) {
      await send(PLACES.sergels, accuracy);
      pass(60);
    }
    const bonusId = made.body["bonusId"] as string;
    const progress = await sim.db.selectFrom("bonus_progress").select("online_seconds").where("bonus_id", "=", bonusId).executeTakeFirst();
    return { seconds: Number(progress?.online_seconds ?? 0), paid: (await sim.db.selectFrom("earnings_entries").select("entry_id").where("bonus_id", "=", bonusId).execute()).length };
  }

  it("an hour of places with width 0 (unknown): no time counted, no bonus paid", async () => {
    expect(await anHour(0)).toEqual({ seconds: 0, paid: 0 });
  });

  it("an hour of places 5 m wide: counted and paid once, as before", async () => {
    expect(await anHour(5)).toEqual({ seconds: 3600, paid: 1 });
  });
});
