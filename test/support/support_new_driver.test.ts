import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sweepAlerts } from "../../src/alerts/detector.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";

/**
 * Plan job 19 (owner: a new driver who is signed in but not approved may contact support): sign-up not finished,
 * waiting for approval, and rejected. The ticket is the driver's country team's and raises the alert.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let driver: Driver;
let owner: Admin;
let sweden: Admin;
let france: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  driver = await sim.driver(1);
  owner = await sim.owner();
  sweden = await sim.admin("support", ["Z001"]);
  france = await sim.admin("support", ["FR-PC"]);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(120);
});

const ids = (list: Json) => (list["items"] as Json[]).map((t) => t["ticketId"]);
async function alerts(who: Admin, ticketId: string): Promise<Json[]> {
  const book = await who.get("/admin/alerts/book?country=SE");
  expect(book.status, JSON.stringify(book.body)).toBe(200);
  return (book.body["alerts"] as Json[]).filter((a) => a["ref"]?.["ticketId"] === ticketId && a["state"] === "open");
}

describe("a driver who is not approved", () => {
  // A new sign-up: a phone number and nothing else (no zone, no car, no country).
  const NEW = { account_status: "pending", zone_ids: [] as string[], country: null };
  it.each([
    ["sign-up not finished, no zone yet", NEW, null],
    ["waiting for approval, zone chosen", { ...NEW, zone_ids: ["Z001"], country: "SE" }, "Z001"],
    ["not approved (on hold)", { ...NEW, account_status: "on_hold", zone_ids: ["Z001"], country: "SE" }, "Z001"],
  ] as const)("%s: writes, is answered, writes again; the Swedish team has it", async (name, set, zone) => {
    await sim.db.updateTable("drivers").set({ ...set, zone_ids: [...set.zone_ids] } as never).where("driver_id", "=", driver.id).execute();
    driver.session = await sim.signIn(driver.login, "driver");
    expect((await driver.get("/support/topics")).body["country"]).toBe("SE");
    const opened = await driver.post("/support/tickets", { category: "account", subject: "My sign-up", text: `Which paper is missing? (${name})` });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body["zoneId"] ?? null).toBe(zone);
    const id = opened.body["ticketId"] as string;
    await sim.db.transaction().execute((trx) => sweepAlerts(trx, sim.clock.now));
    expect(await alerts(owner, id)).toHaveLength(1);
    // A ticket without a zone alerts the country team only with the support contract (S-contract, alerts).
    if (zone) expect(await alerts(sweden, id)).toHaveLength(1);
    expect(ids((await sweden.get("/admin/tickets")).body)).toContain(id);
    expect(ids((await france.get("/admin/tickets")).body)).not.toContain(id);
    expect((await sweden.post(`/admin/tickets/${id}/reply`, { text: "Your licence." })).status).toBe(200);
    expect((await driver.get(`/support/tickets/${id}`)).body["messages"]).toMatchObject([{ from: "driver" }, { from: "support", text: "Your licence." }]);
    expect((await driver.post(`/support/tickets/${id}/messages`, { text: "Thank you." })).status).toBe(201);
  });
});
