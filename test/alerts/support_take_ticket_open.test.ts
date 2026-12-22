import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sweepAlerts } from "../../src/alerts/detector.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";

/**
 * Order M12, row L-SUPPORT-ROLE-ALERT (contract.json#alertDesk.permissions.ticketOpen, v0.18.246): an admin with
 * support.reply may TAKE a ticket_open alert, take only; solving, snoozing and passing it need riders.block or
 * alerts.manage as before. And the green text "Answered in Support" only when support really answered.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let driver: Driver;
let agent: Admin;

const write = async (): Promise<string> => {
  const res = await driver.post("/support/tickets", { category: "help", subject: "Help", text: "I need help." });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
};
const sweep = () => sim.db.transaction().execute((trx) => sweepAlerts(trx, sim.clock.now));
async function alertOf(ticketId: string): Promise<Json> {
  await sweep();
  const book = await agent.get("/admin/alerts/book?country=SE");
  expect(book.status, JSON.stringify(book.body)).toBe(200);
  const found = (book.body["alerts"] as Json[]).filter((a) => a["ref"]?.["ticketId"] === ticketId);
  expect(found, JSON.stringify(book.body["alerts"])).toHaveLength(1);
  return found[0]!;
}
const bodyOf = (a: Json) => ({ kind: a["kind"], level: a["level"], title: typeof a["title"] === "string" ? a["title"] : "Support ticket", since: a["since"], ...(a["zoneId"] ? { zoneId: a["zoneId"] } : {}) });

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  driver = await sim.driver(1);
  await sim.owner();
  agent = await sim.admin("support", ["Z001"]);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(60);
});

describe("M12: the support role takes a ticket_open alert, take only", () => {
  it("a support admin takes a ticket_open alert: 200; solving or snoozing it: 403 permission_missing", async () => {
    const a = await alertOf(await write());
    const taken = await agent.post(`/admin/alerts/${a["id"]}/take`, bodyOf(a));
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    const done = await agent.post(`/admin/alerts/${a["id"]}/done`, bodyOf(a));
    expect([done.status, done.body["reason"]]).toEqual([403, "permission_missing"]);
    const snooze = await agent.post(`/admin/alerts/${a["id"]}/snooze`, { ...bodyOf(a), minutes: 15 });
    expect([snooze.status, snooze.body["reason"]]).toEqual([403, "permission_missing"]);
  });

  it("another kind, taken by a support admin: 403 permission_missing, as before", async () => {
    const res = await agent.post("/admin/alerts/long_wait:Z001/take", { kind: "long_wait", level: "important", title: "x", since: sim.clock.now.toISOString(), zoneId: "Z001" });
    expect([res.status, res.body["reason"]]).toEqual([403, "permission_missing"]);
  });
});

describe("M12: 'Answered in Support' only when support answered", () => {
  it("answered: the green text says Answered in Support", async () => {
    const id = await write();
    await alertOf(id);
    expect((await agent.post(`/admin/tickets/${id}/reply`, { text: "We look at it." })).status).toBe(200);
    const a = await alertOf(id);
    expect([a["state"], String(a["solvedText"])]).toEqual(["solved", expect.stringContaining("Answered in Support")]);
  });

  it("solved in Support with no answer: the green text does not say Answered", async () => {
    const id = await write();
    await alertOf(id);
    expect((await agent.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
    const solved = await agent.post(`/admin/tickets/${id}/solve`, {});
    expect(solved.status, JSON.stringify(solved.body)).toBe(200);
    const msgs = await sim.db.selectFrom("ticket_messages").select(["sender", "auto"]).where("ticket_id", "=", id).execute();
    const a = await alertOf(id);
    expect(a["state"], JSON.stringify(msgs)).toBe("solved");
    expect(String(a["solvedText"]), JSON.stringify(msgs)).not.toContain("Answered in Support");
  });
});
