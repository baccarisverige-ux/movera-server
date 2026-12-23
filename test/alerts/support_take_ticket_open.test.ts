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
let owner: Admin;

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

describe("M12: the support role takes a ticket_open alert, take only", () => {
  it("a support admin takes a ticket_open alert: 200; solving or snoozing it: 403 permission_missing", async () => {
    const a = await alertOf(await write());
    expect(a["alertId"], "the server's own alert id").toMatch(/\S/);
    const taken = await agent.post(`/admin/alerts/${a["alertId"]}/take`, bodyOf(a));
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect((await sim.db.selectFrom("admin_alert_records").select(["kind", "owner"]).where("alert_id", "=", a["alertId"]).executeTakeFirstOrThrow())).toEqual({ kind: "ticket_open", owner: agent.id });
    const done = await agent.post(`/admin/alerts/${a["alertId"]}/done`, bodyOf(a));
    expect([done.status, done.body["reason"]]).toEqual([403, "permission_missing"]);
    const snooze = await agent.post(`/admin/alerts/${a["alertId"]}/snooze`, { ...bodyOf(a), minutes: 15 });
    expect([snooze.status, snooze.body["reason"]]).toEqual([403, "permission_missing"]);
  });

  it("K's rights fault: support may not make another alert ticket_open by saying so in the call; nothing is written; the owner still takes it", async () => {
    const at = sim.clock.now.toISOString();
    // L-ALERT-KIND-FROM-CALL (A): only an alert the server found can be acted on, so long_wait:Z001 is a found one.
    await sim.db.insertInto("admin_alerts_live").values({ alert_id: "long_wait:Z001", cause_key: "long_wait:Z001", kind: "long_wait", country: "SE", zone_id: "Z001", level: "important", title: "x",
      title_t: JSON.stringify({ t: "x", a: [] }), since: sim.clock.now, state: "open", cause_live: true, seen_at: sim.clock.now, updated_at: sim.clock.now } as never).execute();
    for (const id of ["long_wait:Z001", "few_drivers:Z001", "payment_failed:trip_x", "made-up.42"]) {
      const res = await agent.post(`/admin/alerts/${id}/take`, { kind: "ticket_open", level: "critical", title: "x", since: at, zoneId: "Z001" });
      expect([res.status, res.body["reason"]], id).toEqual([403, "permission_missing"]);
      expect(await sim.db.selectFrom("admin_alert_records").select("alert_id").where("alert_id", "=", id).execute(), id).toEqual([]);
    }
    const taken = await owner.post("/admin/alerts/long_wait:Z001/take", { kind: "long_wait", level: "important", title: "x", since: at, zoneId: "Z001" });
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect(await sim.db.selectFrom("admin_alert_records").select("kind").where("alert_id", "=", "long_wait:Z001").execute()).toEqual([{ kind: "long_wait" }]);
  });

  it("H: support may not pass a ticket_open alert on: 403 permission_missing", async () => {
    const a = await alertOf(await write());
    const res = await agent.post(`/admin/alerts/${a["alertId"]}/pass`, { ...bodyOf(a), to: agent.id });
    expect([res.status, res.body["reason"]]).toEqual([403, "permission_missing"]);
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
