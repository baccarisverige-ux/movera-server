import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ALERT_SWEEP, sweepAlerts } from "../../src/alerts/detector.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";

/**
 * Plan job 19, server part: the alert for a support ticket, through the HTTP API. A follow-up message asks for the alert
 * check at once (support/tickets.ts writeOwnTicket), as a new ticket does; who is alerted is unchanged.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let driver: Driver;
let owner: Admin;
let agent: Admin;

const write = async (who: Driver): Promise<string> => {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text: "I need help." });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
};
const sweep = () => sim.db.transaction().execute((trx) => sweepAlerts(trx, sim.clock.now));
/** The open "Support ticket waiting" alerts this admin sees for one ticket. */
async function alertsFor(who: Admin, ticketId: string): Promise<Json[]> {
  await sweep();
  const book = await who.get("/admin/alerts/book?country=SE");
  expect(book.status, JSON.stringify(book.body)).toBe(200);
  return (book.body["alerts"] as Json[]).filter((a) => a["ref"]?.["ticketId"] === ticketId && a["state"] === "open");
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  driver = await sim.driver(1);
  owner = await sim.owner();
  agent = await sim.admin("support", ["Z001"]);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(60);
});

describe("job 19: alerts for support tickets", () => {
  it("a driver's new ticket (with a zone) is an open alert for the zone's support admin, level critical (ticketOpenRelease)", async () => {
    const id = await write(driver);
    expect(await alertsFor(agent, id)).toMatchObject([{ kind: "ticket_open", level: "critical", zoneId: "Z001" }]);
  });

  it("the admin setting makes the same alert info, a level that does not ring", async () => {
    const id = await write(driver);
    const set = async (kinds: Json) => {
      const { rev } = (await owner.get("/admin/alerts/book?country=SE")).body;
      expect((await owner.put("/admin/alerts/settings", { country: "SE", expectedRev: rev, settings: { kinds } })).status).toBe(200);
    };
    await set({ ticket_open: { on: true, level: "info" } });
    try {
      expect(await alertsFor(agent, id)).toMatchObject([{ kind: "ticket_open", level: "info" }]);
    } finally {
      await set({ ticket_open: { on: true, level: "critical" } });
    }
  });

  it("a follow-up on an answered ticket that nobody took opens the alert again", async () => {
    const id = await write(driver);
    expect(await alertsFor(agent, id)).toHaveLength(1);
    expect((await agent.post(`/admin/tickets/${id}/reply`, { text: "We look at it." })).status).toBe(200);
    expect(await alertsFor(agent, id)).toEqual([]);
    expect((await driver.post(`/support/tickets/${id}/messages`, { text: "Still not solved." })).status).toBe(201);
    expect(await alertsFor(agent, id)).toHaveLength(1);
  });

  it("a follow-up asks for the alert check at once, as a new ticket does", async () => {
    const id = await write(driver);
    await sim.db.deleteFrom("timers").where("kind", "=", ALERT_SWEEP).where("ref_id", "=", "poke").execute();
    expect((await driver.post(`/support/tickets/${id}/messages`, { text: "One more thing." })).status).toBe(201);
    const poke = await sim.db.selectFrom("timers").select("due_at").where("kind", "=", ALERT_SWEEP).where("ref_id", "=", "poke").execute();
    expect(poke).toEqual([{ due_at: sim.clock.now }]);
  });
});
