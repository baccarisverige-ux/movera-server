import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract 0.18.317 (contract.json#supportDesk.timeZone): the Support role may not read GET /admin/zones, so the clock of
 * the ticket's zone and of its ride's zone stands beside each zoneId.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let staff: Admin;
let tripId: string;

const open = async (who: Rider | Driver, text: string, ride?: string): Promise<string> => {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text, ...(ride ? { tripId: ride } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
};
const listed = async (id: string) => ((await staff.get("/admin/tickets?limit=50")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
const opened = async (id: string) => (await staff.get(`/admin/tickets/${id}`)).body;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  staff = await sim.admin("support");
  tripId = (await bookAndAccept(sim, rider, driver)).tripId;
  // A clock no country rule would give: only the zone's own row can be the source.
  await sim.db.updateTable("zones").set({ time_zone: "America/New_York" }).where("zone_id", "=", "Z001").execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("the clock beside the zone", () => {
  it("the Support role still may not read the zones", async () => {
    expect((await staff.get("/admin/zones")).status).toBe(403);
  });
  it.each([["a rider's", () => rider], ["a driver's", () => driver]])("%s ticket with a ride: the zone's clock in the list, on its ride, and in the opened ticket", async (_n, who) => {
    const id = await open(who(), "About my ride", tripId);
    const row = await listed(id);
    expect([row["zoneId"], row["timeZone"]]).toEqual(["Z001", "America/New_York"]);
    expect(row["trip"]).toMatchObject({ tripId, zoneId: "Z001", timeZone: "America/New_York" });
    expect((await opened(id))["timeZone"]).toBe("America/New_York");
  });
  it.each([["TN", "Africa/Tunis"], ["FR", "Europe/Paris"], [null, "Europe/Stockholm"]])("a ticket without a zone, country %s: the country's clock", async (country, clock) => {
    const id = await open(rider, `No zone ${country}`);
    await sim.db.updateTable("support_tickets").set({ zone_id: null, country }).where("ticket_id", "=", id).execute();
    const row = await listed(id);
    expect(["zoneId" in row, row["timeZone"], (await opened(id))["timeZone"]]).toEqual([false, clock, clock]);
  });
  it("the rider's and the driver's own views do not change", async () => {
    const id = await open(rider, "Mine", tripId);
    expect("timeZone" in (await rider.get(`/support/tickets/${id}`)).body).toBe(false);
    expect("timeZone" in ((await rider.get("/support/tickets")).body["items"] as Json[])[0]!).toBe(false);
  });
});
