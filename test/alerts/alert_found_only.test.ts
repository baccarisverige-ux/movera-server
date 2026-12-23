import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepAlerts } from "../../src/alerts/detector.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json } from "../e2e/harness.js";

/**
 * Row L-ALERT-KIND-FROM-CALL (K's M12 point 6): a command on an alert counts only for an alert the server itself found
 * (admin_alerts_live) or one already recorded from such an alert; never for an id and kind the call makes up, for every
 * role. A refusal writes nothing.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let driver: Driver;
let owner: Admin;
let dispatcher: Admin;
const records = (id: string) => sim.db.selectFrom("admin_alert_records").select(["alert_id", "kind"]).where("alert_id", "=", id).execute();

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  driver = await sim.driver(1);
  owner = await sim.owner();
  dispatcher = await sim.admin("dispatcher", ["Z001"]);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("a command counts only for an alert the server found", () => {
  it("a dispatcher takes an id the server never found, under the dispatcher's own kind: 403, nothing written", async () => {
    const at = sim.clock.now.toISOString();
    for (const id of ["payment_failed:trip_x", "made-up.7", "long_wait:Z001"]) {
      const res = await dispatcher.post(`/admin/alerts/${id}/take`, { kind: "long_wait", level: "important", title: "x", since: at, zoneId: "Z001" });
      expect([res.status, res.body["reason"]], id).toEqual([403, "permission_missing"]);
      expect(await records(id), id).toEqual([]);
    }
  });

  it("the owner (every right) too: an unfound id is refused for every command", async () => {
    const at = sim.clock.now.toISOString();
    const body = { kind: "long_wait", level: "important", title: "x", since: at, zoneId: "Z001" };
    for (const [verb, more] of [["take", {}], ["snooze", { minutes: 5 }], ["done", {}], ["pass", { to: dispatcher.id }]] as const) {
      const res = await owner.post(`/admin/alerts/made-up.8/${verb}`, { ...body, ...more });
      expect([res.status, res.body["reason"]], verb).toEqual([403, "permission_missing"]);
    }
    expect(await records("made-up.8")).toEqual([]);
  });

  it("holds: an alert the server found is taken as before, with the server's kind", async () => {
    const res = await driver.post("/support/tickets", { category: "help", subject: "Help", text: "I need help." });
    expect(res.status).toBe(201);
    await sim.db.transaction().execute((trx) => sweepAlerts(trx, sim.clock.now));
    const book = await owner.get("/admin/alerts/book?country=SE");
    const a = (book.body["alerts"] as Json[]).find((x) => x["kind"] === "ticket_open" && x["ref"]?.["ticketId"] === res.body["ticketId"])!;
    expect(a["alertId"]).toMatch(/^ticket_open:/);
    const taken = await owner.post(`/admin/alerts/${a["alertId"]}/take`, { kind: "long_wait", level: "info", title: "x", since: a["since"] });
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect(await records(a["alertId"])).toEqual([{ alert_id: a["alertId"], kind: "ticket_open" }]);
  });
});
