import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookAndAccept, Driver, fakeOsrm, newKey, PLACES, Sim, type Rider } from "../e2e/harness.js";

/**
 * SAFETY, S1 (b) (contract.json#sosSmsNewestPlace, working name NEXT_SOS_SMS): the driver SOS SMS carries the
 * NEWEST place the server has of this driver, the press's own GPS or the car's latest place now, by the time each was
 * measured, and says its age counted to when the SMS is written. The case's own place (it may be the rider's phone)
 * only when there is no other.
 */
describe("the SOS SMS carries the newest place, with its true age", () => {
  let sim: Sim;
  let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
  let rider: Rider;
  let a: Driver;
  let tripId: string;
  let name: string;

  beforeAll(async () => {
    osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
    sim = await Sim.start({ osrmUrl: osrm.url });
    rider = await sim.rider(0);
    a = await sim.driver(1, PLACES.nearSergels);
    name = (await sim.db.selectFrom("drivers").select("first_name").where("driver_id", "=", a.id).executeTakeFirstOrThrow()).first_name;
    expect((await a.put("/driver/emergency-contacts", { items: [{ name: "Mamma", phone: "0701740645" }] })).status).toBe(200);
    ({ tripId } = await bookAndAccept(sim, rider, a));
  });
  afterAll(async () => {
    await sim.stop();
    await osrm.close();
  });
  beforeEach(async () => {
    await sim.db.deleteFrom("sms_outbox").where("kind", "=", "sos_contact").execute();
    await sim.db.updateTable("incidents").set({ status: "resolved" }).where("trip_id", "=", tripId).execute();
    await sim.db.updateTable("drivers").set({ language: "en" }).where("driver_id", "=", a.id).execute();
  });

  const ago = (seconds: number) => new Date(sim.clock.now.getTime() - seconds * 1000).toISOString();
  /** The car's latest place on the server, measured `seconds` ago. */
  const car = (seconds: number) =>
    sim.db.updateTable("driver_locations").set({ lat: 59.33, lng: 18.06, measured_at: new Date(sim.clock.now.getTime() - seconds * 1000) }).where("driver_id", "=", a.id).execute();
  /** The press's own GPS, measured `seconds` ago. */
  const own = (seconds: number) => ({ lat: 59.3331, lng: 18.0651, accuracyM: 8, at: ago(seconds) });
  const CAR = "https://maps.google.com/?q=59.330000,18.060000";
  const OWN = "https://maps.google.com/?q=59.333100,18.065100";
  const RIDER = "https://maps.google.com/?q=59.314300,18.073500";
  const sms = (place: string) => `Movera SOS: ${name} pressed SOS during a trip and may need help. ${place}. Call ${name} or 112.`;

  /** A driver SOS pressed `pressedSecondsAgo` before it reaches the server. */
  const press = async (pressedSecondsAgo: number, extra: Record<string, unknown> = {}) => {
    const res = await a.post(`/driver/trips/${tripId}/sos`, { at: ago(pressedSecondsAgo), ...extra }, newKey("sos"));
    expect(res.status).toBe(200);
    const rows = await sim.db.selectFrom("sms_outbox").select("text").where("kind", "=", "sos_contact").execute();
    expect(rows).toHaveLength(1);
    return rows[0]!.text;
  };

  it("an SOS that arrives 20 minutes late: the car's place of 5 seconds ago, not the old one", async () => {
    await car(5);
    expect(await press(1200, { position: own(1200) })).toBe(sms(`Position: ${CAR}`));
  });

  it("an SOS that arrives 20 minutes late, the car silent longer: the press's place, 20 min ago", async () => {
    await car(1500);
    expect(await press(1200, { position: own(1200) })).toBe(sms(`Last known position (20 min ago): ${OWN}`));
  });

  it("an SOS that arrives late without its own place: the car's place, aged to now", async () => {
    await car(900);
    expect(await press(600)).toBe(sms(`Last known position (15 min ago): ${CAR}`));
  });

  it.each([
    ["sv", `Senast kända position (för 20 min sedan): ${OWN}.`],
    ["fr", `Dernière position connue (il y a 20 min) : ${OWN}.`],
  ])("the same late SOS in %s, words already decided", async (language, words) => {
    await sim.db.updateTable("drivers").set({ language }).where("driver_id", "=", a.id).execute();
    await car(1500);
    expect(await press(1200, { position: own(1200) })).toContain(words);
  });

  it("the press's place is newer than the car's: the press's place", async () => {
    await car(300);
    expect(await press(0, { position: own(10) })).toBe(sms(`Position: ${OWN}`));
  });

  it("the car's place is newer than the press's: the car's place", async () => {
    await car(10);
    expect(await press(0, { position: own(300) })).toBe(sms(`Position: ${CAR}`));
  });

  it("a case the rider opened earlier: the car's place now, not the copy kept when the case opened", async () => {
    await car(900);
    expect((await rider.post(`/rider/trips/${tripId}/sos`, { at: ago(0) }, newKey("sos"))).status).toBe(200);
    await car(5);
    expect(await press(0)).toBe(sms(`Position: ${CAR}`));
  });

  it("the rider's phone place on the case is never taken before the driver's own places", async () => {
    await car(600);
    const riderGps = { lat: PLACES.medborgar.lat, lng: PLACES.medborgar.lng, accuracyM: 5, at: ago(0) };
    expect((await rider.post(`/rider/trips/${tripId}/sos`, { at: ago(0), position: riderGps }, newKey("sos"))).status).toBe(200);
    const text = await press(0);
    expect(text).toBe(sms(`Last known position (10 min ago): ${CAR}`));
    expect(text).not.toContain(RIDER);
  });

  it("a phone clock ahead: its place counts as measured now, never as newer than now", async () => {
    await car(30);
    expect(await press(0, { position: own(-300) })).toBe(sms(`Position: ${OWN}`));
  });

  it("120 seconds old at the SMS is still fresh, 121 is not", async () => {
    await car(1000);
    expect(await press(120, { position: own(120) })).toBe(sms(`Position: ${OWN}`));
    await sim.db.deleteFrom("sms_outbox").where("kind", "=", "sos_contact").execute();
    await sim.db.updateTable("incidents").set({ status: "resolved" }).where("trip_id", "=", tripId).execute();
    expect(await press(121, { position: own(121) })).toBe(sms(`Last known position (2 min ago): ${OWN}`));
  });

  it("no place at all: the text of before", async () => {
    const kept = await sim.db.selectFrom("driver_locations").selectAll().where("driver_id", "=", a.id).executeTakeFirstOrThrow();
    await sim.db.deleteFrom("driver_locations").where("driver_id", "=", a.id).execute();
    try {
      expect(await press(0)).toBe(sms("Position not available"));
    } finally {
      await sim.db.insertInto("driver_locations").values(kept).execute();
    }
  });
});
