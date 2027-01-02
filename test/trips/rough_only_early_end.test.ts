import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareTestWeek } from "../../src/testWeek.js";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Owner 2026-12-27 / 28 (contract.json#sendAge.widePlace, v0.18.370): a ride that ends EARLY while the phone gave ONLY rough
 * places (over 100 m) since boarding is priced from the newest rough place, whoever ends it: the rider, the driver, or the
 * driver's cancel on board. One good place since boarding wins; an OLD place that carries its age never prices.
 *
 * Every figure below was worked out by the server of before this train (main 5e919fdc) on the same ride, never by hand.
 * Two minutes pass between the arrival and the boarding, so the good place at the pickup is clearly from before the boarding.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;

type At = { lat: number; lng: number };
type Country = "SE" | "FR" | "TN";
const RIDES: Record<Country, { pickup: At & { address: string }; dropoff: At & { address: string } }> = {
  SE: { pickup: PLACES.sergels, dropoff: { address: "far west", lat: 59.36, lng: 17.62 } },
  FR: { pickup: { address: "Hôtel de Ville", lat: 48.8566, lng: 2.3522 }, dropoff: { address: "far west", lat: 48.85, lng: 2.01 } },
  TN: { pickup: { address: "Avenue Habib Bourguiba", lat: 36.8008, lng: 10.18 }, dropoff: { address: "far west", lat: 36.79, lng: 9.9 } },
};
const WHOLE_MINUTES = 40;

beforeAll(async () => {
  sim = await Sim.start();
  const owner = await sim.owner();
  const zone = ((await owner.get("/admin/zones")).body["zones"] as Json[]).find((z) => z["zoneId"] === "TN-TC")!;
  expect((await owner.post("/admin/zones/TN-TC/open", { expectedVersion: zone["version"] })).status).toBe(200);
  await prepareTestWeek(sim.db, sim.env, { info: () => undefined }, { now: sim.clock.now });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
});
afterAll(async () => sim?.stop());

const pass = (s: number) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000);
};
const ago = (s = 0) => new Date(sim.clock.now.getTime() - s * 1000).toISOString();
const onTheWay = (c: Country, part: number): At => {
  const { pickup: a, dropoff: b } = RIDES[c];
  return { lat: a.lat + (b.lat - a.lat) * part, lng: a.lng + (b.lng - a.lng) * part };
};
async function send(...fixes: object[]): Promise<void> {
  const res = await driver.post("/driver/location", { fixes });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();

/** Today's app sends no age; a later one sends ageAtSendMs. */
type App = "today" | "later";
const fix = (app: App, at: At, accuracy: number) => ({ ...at, accuracy, measuredAt: ago(), ...(app === "later" ? { ageAtSendMs: 0 } : {}) });

/** A new ride, on board two minutes after the arrival; only the test sends places from here on. */
async function onBoard(c: Country): Promise<{ tripId: string; booked: number }> {
  await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).where("status", "not in", ["completed", "cancelled"]).execute();
  await sim.db.deleteFrom("offers").execute();
  await sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
  await sim.db.deleteFrom("driver_locations").execute();
  pass(3600);
  sim.driverApps.delete(driver);
  const { pickup, dropoff } = RIDES[c];
  await driver.goOnline(pickup);
  const { tripId } = await bookAndAccept(sim, rider, driver, { pickup, dropoff });
  await drive(driver, tripId, "arrived", pickup);
  pass(120);
  await drive(driver, tripId, "in_trip", pickup);
  const t = await row(tripId);
  const place = await sim.db.selectFrom("driver_locations").select("received_at").where("driver_id", "=", driver.id).executeTakeFirstOrThrow();
  expect(t.boarded_at!.getTime() - place.received_at.getTime()).toBeGreaterThan(60_000);
  return { tripId, booked: Number(t.fare_minor) };
}
/** One place a minute with the same width, as far as `part` of the way (1 = the drop-off). */
async function goTo(c: Country, part: number, app: App, accuracy: number): Promise<void> {
  for (let m = 1; m <= Math.round(part * WHOLE_MINUTES); m++) {
    pass(60);
    await send(fix(app, onTheWay(c, m / WHOLE_MINUTES), accuracy));
  }
}

type End = "rider" | "driver" | "cancel";
/** Ends the ride and reads the price; the driver's preview shows the same figure as his complete. */
async function end(tripId: string, by: End): Promise<{ fare: number; info: Json }> {
  let res;
  if (by === "rider") res = await rider.command(tripId, "end-early", { reasonCode: "plans_changed" });
  else if (by === "cancel") res = await driver.command(tripId, "cancel", { reasonCode: "vehicle_issue_on_trip" });
  else {
    const preview = (await driver.get(`/driver/trips/${tripId}/complete-preview`)).body;
    res = await driver.command(tripId, "complete");
    expect(Number((await row(tripId)).fare_minor)).toBe(preview["total"]["amountMinor"]);
  }
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const t = await row(tripId);
  return { fare: Number(t.fare_minor), info: t.end_info as Json };
}

/** The figures of main 5e919fdc (minor units): booked, ended at 40 % of the way, and ended at the drop-off. */
const MAIN: Record<Country, { booked: number; early: Record<End, number>; atDropoff: Record<End, number> }> = {
  SE: { booked: 80000, early: { rider: 27000, driver: 27000, cancel: 27000 }, atDropoff: { rider: 62700, driver: 80000, cancel: 80000 } },
  FR: { booked: 7520, early: { rider: 2510, driver: 2510, cancel: 2510 }, atDropoff: { rider: 5830, driver: 7520, cancel: 7520 } },
  TN: { booked: 21450, early: { rider: 7450, driver: 7450, cancel: 7450 }, atDropoff: { rider: 17300, driver: 21450, cancel: 21450 } },
};
const WHO: Record<End, string> = { rider: "the rider ends", driver: "the driver ends", cancel: "the driver cancels on board" };
const APPS = [["today", 300], ["later", 300], ["later", 0]] as const;
const named = (app: App, accuracy: number) => `${app === "today" ? "today's app" : "an app that sends the age"}, width ${accuracy}`;

describe("only rough places since boarding: the price of the newest rough place, as before", () => {
  for (const c of ["SE", "FR", "TN"] as const) for (const by of ["rider", "driver", "cancel"] as const) for (const [app, accuracy] of APPS) {
    it(`${c}, ${WHO[by]} at 40 % of the way (${named(app, accuracy)})`, async () => {
      const { tripId, booked } = await onBoard(c);
      await goTo(c, 0.4, app, accuracy);
      const ended = await end(tripId, by);
      expect({ booked, fare: ended.fare }).toEqual({ booked: MAIN[c].booked, fare: MAIN[c].early[by] });
      expect(ended.info).toMatchObject({ endedEarly: true });
    });
    it(`${c}, ${WHO[by]} at the drop-off (${named(app, accuracy)})`, async () => {
      const { tripId, booked } = await onBoard(c);
      await goTo(c, 1, app, accuracy);
      const ended = await end(tripId, by);
      expect({ booked, fare: ended.fare }).toEqual({ booked: MAIN[c].booked, fare: MAIN[c].atDropoff[by] });
    });
  }
});

/** Prices of step 1 of this train (6659eb8a): a good place wins, an old place never prices. SE, minor units. */
const KEPT = { oneGood: { rider: 18600, driver: 80000, cancel: 18600 }, oldPlace: { rider: 14200, driver: 80000, cancel: 14200 } };
/** Main 5e919fdc on the same ride. */
const WIDTH_0_ON_MAIN = 22800;
const RESENT_ON_MAIN: Record<End, number> = { rider: 31000, driver: 31000, cancel: 31000 };

describe("controls: what stays", () => {
  for (const by of ["rider", "driver", "cancel"] as const) {
    it(`one good place since boarding, then only rough ones: the good place wins (${WHO[by]})`, async () => {
      const { tripId } = await onBoard("SE");
      for (let m = 1; m <= 16; m++) {
        pass(60);
        await send(fix("today", onTheWay("SE", m / WHOLE_MINUTES), m === 8 ? 10 : 300));
      }
      expect((await end(tripId, by)).fare).toBe(KEPT.oneGood[by]);
    });

    it(`later app only: an OLD rough place (9 min by its age) never prices (${WHO[by]}); today's app has main's figure, below`, async () => {
      const { tripId } = await onBoard("SE");
      await goTo("SE", 0.4, "later", 300);
      const kept = { ...onTheWay("SE", 0.4), accuracy: 300, measuredAt: ago() };
      for (let m = 1; m <= 9; m++) {
        pass(60);
        await send({ ...kept, resentAt: ago(), ageAtSendMs: m * 60_000 });
      }
      const ended = await end(tripId, by);
      expect(ended.fare).toBe(KEPT.oldPlace[by]);
      if (by === "driver") expect(ended.info).toMatchObject({ endedEarly: false });
    });

    it(`today's app, width 0, stopped at 40 %: main's figure (${WHO[by]}); a later app's width 0 is a rough place, above`, async () => {
      const { tripId } = await onBoard("SE");
      await goTo("SE", 0.4, "today", 0);
      expect((await end(tripId, by)).fare).toBe(WIDTH_0_ON_MAIN);
    });

    it(`a rough place stored before database step 0261, no newer one yet: main's figure (${WHO[by]})`, async () => {
      const { tripId } = await onBoard("SE");
      await goTo("SE", 0.4, "today", 300);
      await sim.db.updateTable("driver_locations").set({ wide: false, good_at: null, good_accuracy: null, heard_at: null, heard_lat: null, heard_lng: null, heard_measured_at: null, heard_zone_id: null, ...onTheWay("SE", 0.4) }).where("driver_id", "=", driver.id).execute();
      expect((await end(tripId, by)).fare).toBe(MAIN.SE.early[by]);
    });

    it(`today's app, a rough place sent again for 9 minutes: main's figure (${WHO[by]})`, async () => {
      const { tripId } = await onBoard("SE");
      await goTo("SE", 0.4, "today", 300);
      const kept = { ...onTheWay("SE", 0.4), accuracy: 300, measuredAt: ago() };
      for (let m = 1; m <= 9; m++) {
        pass(60);
        await send({ ...kept, resentAt: ago() });
      }
      expect((await end(tripId, by)).fare).toBe(RESENT_ON_MAIN[by]);
    });
  }
});
