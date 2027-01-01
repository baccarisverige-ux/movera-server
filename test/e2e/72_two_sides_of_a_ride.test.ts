import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Driver, type Rider } from "./harness.js";

/** Scan: what rider and driver of one ride read about each other, during and after it (views, lists, events). */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let other: Rider;
let tripId = "";
const r = { phone: "", email: "made.up.rider@example.test" };
const d = { phone: "", email: "made.up.driver@example.test" };
beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  driver = await sim.driver(1, PLACES.nearSergels);
  await sim.db.updateTable("riders").set({ email: r.email }).where("rider_id", "=", rider.id).execute();
  await sim.db.updateTable("drivers").set({ email: d.email }).where("driver_id", "=", driver.id).execute();
  r.phone = (await sim.db.selectFrom("riders").select("phone").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).phone;
  d.phone = (await sim.db.selectFrom("drivers").select("phone").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).phone!;
  ({ tripId } = await bookAndAccept(sim, rider, driver));
}, 60_000);
afterAll(async () => {
  await sim?.stop();
  await osrm?.close();
});
const reads = async (p: Rider | Driver, base: string) => {
  const out = await Promise.all([`/trips/${tripId}`, `/trips/${tripId}/events?after=0&limit=200`, `/trips/${tripId}/messages`, base].map((x) => p.get(x)));
  expect(out.map((x) => x.status)).toEqual([200, 200, 200, 200]);
  return JSON.stringify(out.map((x) => x.body));
};
async function check() {
  const asDriver = await reads(driver, "/driver/trips");
  const asRider = await reads(rider, "/rider/trips");
  expect({ dPhone: asDriver.includes(r.phone.slice(1)), dMail: asDriver.includes(r.email) }).toEqual({ dPhone: false, dMail: false });
  expect({ rPhone: asRider.includes(d.phone.slice(1)), rMail: asRider.includes(d.email), rEarn: asRider.includes("driverEarnings") }).toEqual({ rPhone: false, rMail: false, rEarn: false });
  expect((await other.get(`/trips/${tripId}`)).status).toBe(404);
  expect((await other.get(`/trips/${tripId}/events?after=0`)).status).toBe(404);
}
describe("what the two sides of a ride read", () => {
  it("during the ride", async () => {
    await drive(driver, tripId, "in_trip");
    await check();
  });
  it("after the ride", async () => {
    await sim.advance(60);
    await driver.moveTo(PLACES.medborgar);
    expect((await driver.command(tripId, "complete", {})).status).toBe(200);
    await check();
  });
});
