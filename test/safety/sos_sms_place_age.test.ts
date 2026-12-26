import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookAndAccept, Driver, fakeOsrm, newKey, PLACES, Sim, type Rider } from "../e2e/harness.js";

/**
 * SAFETY (contract.json#sosContactsSms.placeAge, words PROPOSED, the owner decides them): when the SOS SMS carries the
 * last known place instead of the press's own, and that place was measured more than 120 seconds before the press, the
 * text says how old it is. A fresher place, the press's own place and no place: byte for byte the text of before.
 */
describe("the SOS SMS says how old a last known place is", () => {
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

  /** The driver's last place, measured `seconds` before now. */
  const lastPlace = (seconds: number) =>
    sim.db.updateTable("driver_locations").set({ lat: 59.33, lng: 18.06, measured_at: new Date(sim.clock.now.getTime() - seconds * 1000) }).where("driver_id", "=", a.id).execute();
  const press = async (extra: Record<string, unknown> = {}) => {
    const res = await a.post(`/driver/trips/${tripId}/sos`, { at: sim.clock.now.toISOString(), ...extra }, newKey("sos"));
    expect(res.status).toBe(200);
    const rows = await sim.db.selectFrom("sms_outbox").select("text").where("kind", "=", "sos_contact").execute();
    expect(rows).toHaveLength(1);
    return rows[0]!.text;
  };
  const LINK = "https://maps.google.com/?q=59.330000,18.060000";
  const today = (place: string) => `Movera SOS: ${name} pressed SOS during a trip and may need help. ${place}. Call ${name} or 112.`;

  it.each([
    ["en", `Last known position (10 min ago): ${LINK}.`],
    ["sv", `Senast kända position (för 10 min sedan): ${LINK}.`],
    ["fr", `Dernière position connue (il y a 10 min) : ${LINK}.`],
  ])("measured 10 minutes before the press, %s", async (language, words) => {
    await sim.db.updateTable("drivers").set({ language }).where("driver_id", "=", a.id).execute();
    await lastPlace(600);
    const text = await press();
    expect(text).toContain(words);
    expect(text).not.toMatch(/Position ?: https/);
  });

  it("the age counts from this driver's press, also on a case the rider opened earlier", async () => {
    await lastPlace(60);
    expect((await rider.post(`/rider/trips/${tripId}/sos`, { at: sim.clock.now.toISOString() }, newKey("sos"))).status).toBe(200);
    await sim.db.updateTable("incidents").set({ driver_fix: sql`jsonb_set(driver_fix::jsonb, '{measuredAt}', to_jsonb(${new Date(sim.clock.now.getTime() - 400_000).toISOString()}::text))` }).where("trip_id", "=", tripId).where("status", "=", "open").execute();
    expect(await press()).toContain("Last known position (6 min ago): ");
  });

  it("120 seconds is still fresh, 121 is not", async () => {
    await lastPlace(120);
    expect(await press()).toBe(today(`Position: ${LINK}`));
    await sim.db.deleteFrom("sms_outbox").where("kind", "=", "sos_contact").execute();
    await sim.db.updateTable("incidents").set({ status: "resolved" }).where("trip_id", "=", tripId).execute();
    await lastPlace(121);
    expect(await press()).toBe(today(`Last known position (2 min ago): ${LINK}`));
  });

  it("the press's own place: the text of before, whatever the age of the last place", async () => {
    await lastPlace(600);
    const own = { lat: 59.3331, lng: 18.0651, accuracyM: 8, at: sim.clock.now.toISOString() };
    expect(await press({ position: own })).toBe(today("Position: https://maps.google.com/?q=59.333100,18.065100"));
  });

  /** Before0_18_NEXT (contract sosPlaceTime): the press's own place is a place with a time like any other. */
  it.each([
    [600, `Last known position (10 min ago): ${LINK}`],
    [121, `Last known position (2 min ago): ${LINK}`],
    [120, `Position: ${LINK}`],
  ])("the press's own place measured %i s before the press says its age only when old", async (seconds, place) => {
    await lastPlace(0);
    const own = { lat: 59.33, lng: 18.06, accuracyM: 8, at: new Date(sim.clock.now.getTime() - seconds * 1000).toISOString() };
    expect(await press({ position: own })).toBe(today(place));
  });

  it("no place at all: the text of before", async () => {
    const kept = await sim.db.selectFrom("driver_locations").selectAll().where("driver_id", "=", a.id).executeTakeFirstOrThrow();
    await sim.db.deleteFrom("driver_locations").where("driver_id", "=", a.id).execute();
    expect(await press()).toBe(today("Position not available"));
    await sim.db.insertInto("driver_locations").values(kept).execute();
  });
});
