import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sweepAlerts } from "../../src/alerts/detector.js";
import { mayHearLive } from "../../src/realtime/adminEvents.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract v0.18.231, plan job 19, S-contract step 3: the ticket_open rule, the country team for a ticket without a
 * zone (alerts, live events, list), Sweden for a ticket without a country, and staff messages to a rider.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let sweden: Admin;
let sweden2: Admin;
let france: Admin;
let nr = 0;

const sweep = () => sim.db.transaction().execute((trx) => sweepAlerts(trx, sim.clock.now));
const COUNTRY = { SE: "+46700000", FR: "+33600000", none: "+49301234" } as const;
/** A ticket without a zone (no ride) of a person with this phone's country. */
async function open(country: keyof typeof COUNTRY = "SE"): Promise<string> {
  await sim.db.updateTable("riders").set({ phone: `${COUNTRY[country]}${String(++nr).padStart(3, "0")}` }).where("rider_id", "=", rider.id).execute();
  const res = await rider.post("/support/tickets", { category: "help", subject: "Help", text: `Question ${nr}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body).not.toHaveProperty("zoneId");
  return res.body["ticketId"] as string;
}
async function alertsOf(who: Admin, id: string, kind = "ticket_open", country = "SE"): Promise<Json[]> {
  const book = await who.get(`/admin/alerts/book?country=${country}`);
  expect(book.status, JSON.stringify(book.body)).toBe(200);
  return (book.body["alerts"] as Json[]).filter((a) => a["kind"] === kind && a["ref"]?.["ticketId"] === id);
}
const openAlert = async (who: Admin, id: string) => (await alertsOf(who, id)).find((a) => a["state"] === "open");
const listed = async (who: Admin, query = "") => ((await who.get(`/admin/tickets?limit=100${query}`)).body["items"] as Json[]).map((t) => t["ticketId"]);
const act = (who: Admin, a: Json, verb: string, more: Json = {}) => who.post(`/admin/alerts/${a["alertId"]}/${verb}`, { kind: a["kind"], level: a["level"], title: a["title"], since: a["since"], ...more });
const record = async (who: Admin, a: Json) => ((await who.get("/admin/alerts/book?country=SE")).body["records"] as Json[]).find((r) => r["alertId"] === a["alertId"]);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  sweden = await sim.admin("support", ["Z001"]);
  sweden2 = await sim.admin("support", ["Z002"]);
  france = await sim.admin("support", ["FR-PC"]);
  await sim.db.updateTable("admins").set({ first_name: "Anna" }).where("admin_id", "=", sweden.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
});

describe("ticket_open: a person waits for an answer", () => {
  it("critical, stays while somebody has the ticket (the detail names them), solved by the answer, back when the person writes", async () => {
    const id = await open();
    await sweep();
    expect(await openAlert(owner, id)).toMatchObject({ level: "critical" });
    await sweden.post(`/admin/tickets/${id}/claim`, {});
    await sweep();
    expect((await openAlert(owner, id))?.["detail"]).toContain("Anna");
    await sweden.post(`/admin/tickets/${id}/reply`, { text: "Which ride?" });
    await sweep();
    expect((await alertsOf(owner, id)).map((a) => a["state"])).toEqual(["solved"]);
    await rider.post(`/support/tickets/${id}/messages`, { text: "The last one." });
    await sweep();
    expect(await openAlert(owner, id)).toBeDefined();
    await sweden.post(`/admin/tickets/${id}/waiting`, { waiting: true });
    await sweep();
    expect(await openAlert(owner, id)).toBeUndefined();
  });

  it("an automatic message does not solve it; finish does", async () => {
    const id = await open();
    await sim.db.insertInto("ticket_messages").values({ message_id: `tmg_auto_${id}`.slice(0, 40), ticket_id: id, sender: "support", admin_id: null, text: "Thanks", auto: "person_wrote", at: sim.clock.now }).execute();
    await sweep();
    expect(await openAlert(owner, id)).toBeDefined();
    await sweden.post(`/admin/tickets/${id}/finish`, {});
    await sweep();
    expect(await openAlert(owner, id)).toBeUndefined();
  });

  it("a ticket Movera opened: no alert until the person has answered it", async () => {
    const sent = await owner.post(`/admin/riders/${rider.id}/message`, { text: "Your bag is here." });
    const id = sent.body["ticketId"] as string;
    await sweep();
    expect(await alertsOf(owner, id)).toEqual([]);
    await rider.post(`/support/tickets/${id}/messages`, { text: "When can I get it?" });
    await sweep();
    expect(await openAlert(owner, id)).toMatchObject({ title: expect.stringContaining("Support ticket from") });
  });

  it("marked done: quiet for this wait, a new alert for the next wait, also when both happen between two checks", async () => {
    const id = await open();
    await sweep();
    const first = (await openAlert(owner, id))!;
    expect((await act(owner, first, "done")).status).toBe(200);
    await sweep();
    expect(await openAlert(owner, id)).toBeUndefined();
    sim.clock.now = new Date(sim.clock.now.getTime() + 5000);
    await sweden.post(`/admin/tickets/${id}/reply`, { text: "Which ride?" });
    await rider.post(`/support/tickets/${id}/messages`, { text: "This one." });
    await sweep();
    const next = await openAlert(owner, id);
    expect(next).toBeDefined();
    expect(next!["alertId"]).not.toBe(first["alertId"]);
    await sweep();
    expect((await alertsOf(owner, id)).filter((a) => a["state"] === "open")).toHaveLength(1);
  });
});

describe("a ticket without a zone: the country team", () => {
  it("every admin with a zone in the country sees the alert, takes, passes, snoozes and ends it; others do not", async () => {
    const id = await open("SE");
    await sweep();
    for (const who of [owner, sweden, sweden2]) expect(await openAlert(who, id)).not.toHaveProperty("zoneId");
    const a = (await openAlert(sweden, id))!;
    expect((await france.get("/admin/alerts/book?country=SE")).status).toBe(403);
    // Acting needs riders.block or alerts.manage (alertDesk.permissions): ops. The support role may only take it (its own test).
    const [ops, ops2, opsFr] = [await sim.admin("ops", ["Z001"]), await sim.admin("ops", ["Z002"]), await sim.admin("ops", ["FR-PC"])];
    expect((await act(sweden, a, "done")).body["reason"]).toBe("permission_missing");
    expect((await act(opsFr, a, "take")).body["reason"]).toBe("zone_out_of_scope");
    expect((await act(ops, a, "take")).status).toBe(200);
    expect(await record(sweden2, a)).toMatchObject({ status: "taken", owner: ops.id });
    expect((await act(ops, a, "pass", { to: opsFr.id })).body["reason"]).toBe("assignee_not_allowed");
    expect((await act(ops, a, "pass", { to: ops2.id })).status).toBe(200);
    expect((await act(ops2, a, "snooze", { minutes: 5 })).status).toBe(200);
    expect((await act(ops2, a, "done")).status).toBe(200);
    expect(((await sweden.get("/admin/alerts/history?country=SE")).body["items"] as Json[]).map((r) => r["alertId"])).toContain(a["alertId"]);
    expect(((await france.get("/admin/alerts/history?country=FR")).body["items"] as Json[]).map((r) => r["alertId"])).not.toContain(a["alertId"]);
  });

  it("the support role (support.reply) takes a ticket alert, this kind only; it does not end, snooze or pass it; the answer solves it", async () => {
    const id = await open("SE");
    await sweep();
    const a = (await openAlert(sweden, id))!;
    const refused = async (alert: Json, verb: string, more: Json = {}) => {
      const res = await act(sweden, alert, verb, more);
      expect([res.status, res.body["reason"]], verb).toEqual([403, "permission_missing"]);
    };
    for (const step of ["before", "after"]) {
      await refused(a, "done");
      await refused(a, "snooze", { minutes: 5 });
      await refused(a, "pass", { to: sweden2.id });
      if (step === "before") expect((await act(sweden, a, "take")).status).toBe(200);
    }
    expect(await record(owner, a)).toMatchObject({ status: "taken", owner: sweden.id });
    // Somebody else has it, another country, an admin who may not answer tickets.
    expect((await act(sweden2, a, "take")).body["reason"]).toBe("alert_taken");
    const other = await open("SE");
    await sweep();
    const b = (await openAlert(sweden, other))!;
    expect((await act(france, b, "take")).body["reason"]).toBe("zone_out_of_scope");
    expect((await act(await sim.admin("viewer", ["Z001"]), b, "take")).body["reason"]).toBe("permission_missing");
    // Only this kind: the kind the server found counts, never the one the call sends.
    await sim.db.updateTable("support_tickets").set({ category: "account_deletion", created_at: new Date(sim.clock.now.getTime() - 40 * 86_400_000) }).where("ticket_id", "=", other).execute();
    await sweep();
    const late = (await alertsOf(sweden, other, "deletion_follow_up"))[0]!;
    await refused(late, "take");
    await refused({ ...late, kind: "ticket_open" }, "take");
    await sweden.post(`/admin/tickets/${id}/reply`, { text: "Here you are." });
    await sweep();
    const solved = (await alertsOf(owner, id)).find((x) => x["alertId"] === a["alertId"]);
    expect(JSON.stringify(solved)).toContain("Answered in Support");
  });

  it("the deletion follow-up alert too; another kind without a zone stays with the Super admins", async () => {
    const id = await open("SE");
    await sim.db.updateTable("support_tickets").set({ category: "account_deletion", created_at: new Date(sim.clock.now.getTime() - 40 * 86_400_000) }).where("ticket_id", "=", id).execute();
    await sweep();
    expect(await alertsOf(sweden, id, "deletion_follow_up")).toHaveLength(1);
    await sim.db.insertInto("admin_alerts_live").values({ alert_id: "sys.1", cause_key: "sys", kind: "driver_no_country", country: "SE", zone_id: null, level: "info", title: "x", title_t: "{}", detail: "", since: sim.clock.now, state: "open", cause_live: true, ref: "{}", seen_at: sim.clock.now, updated_at: sim.clock.now } as never).execute();
    const ops = await sim.admin("ops", ["Z001"]);
    const kinds = async (who: Admin) => ((await who.get("/admin/alerts/book?country=SE")).body["alerts"] as Json[]).map((x) => x["alertId"]);
    expect(await kinds(owner)).toContain("sys.1");
    expect(await kinds(ops)).not.toContain("sys.1");
    expect((await ops.post("/admin/alerts/made-up.1/take", { kind: "ticket_open", level: "info", title: "x", since: sim.clock.now.toISOString() })).body["reason"]).toBe("zone_out_of_scope");
  });

  it("live: ticket and alert events carry the country and reach its team only; the Super admin's filter works too", async () => {
    const start = (await owner.get("/admin/events?limit=1&after=999999999")).status;
    expect(start).toBe(200);
    const top = Number((await sim.db.selectFrom("admin_live_events").select((eb) => eb.fn.max("sequence").as("t")).executeTakeFirst())?.t ?? 0);
    const [se, fr, none] = [await open("SE"), await open("FR"), await open("none")];
    await sweep();
    const heard = async (who: Admin, filter = "") => {
      const items = (await who.get(`/admin/events?limit=200&after=${top}${filter}`)).body["items"] as Json[];
      const has = (id: string, type: string) => items.find((e) => e["type"] === type && String(e["entityId"]).includes(id));
      return { items, of: (type: string) => [se, fr, none].map((id) => (has(id, type) ? (has(id, type)!["country"] as string) : null)) };
    };
    for (const type of ["ticket.changed", "alert.changed"]) {
      expect((await heard(owner)).of(type)).toEqual(["SE", "FR", "SE"]);
      expect((await heard(sweden)).of(type)).toEqual(["SE", null, "SE"]);
      expect((await heard(france)).of(type)).toEqual([null, "FR", null]);
      // A Super admin under a filter also hears the ticket of no country (their list shows it); its alert is in the book of Sweden.
      expect((await heard(owner, "&country=FR")).of(type)).toEqual([null, "FR", type === "ticket.changed" ? "SE" : null]);
    }
    const sys = (await heard(sweden)).items.filter((e) => e["zoneId"] === null && !["ticket.changed", "alert.changed"].includes(e["type"] as string));
    expect(sys).toEqual([]);
  });
});

describe("no zone and no country: Sweden's team", () => {
  it("list, one ticket, claim and assign; shown without a country; a Super admin sees it under every country", async () => {
    const id = await open("none");
    for (const who of [sweden, sweden2, owner]) expect(await listed(who)).toContain(id);
    expect(await listed(france)).not.toContain(id);
    expect((await france.get(`/admin/tickets/${id}`)).body["reason"]).toBe("zone_out_of_scope");
    expect((await sweden.get(`/admin/tickets/${id}`)).body).not.toHaveProperty("country");
    for (const c of ["SE", "FR"]) expect(await listed(owner, `&country=${c}`)).toContain(id);
    const allZones = await sim.admin("support");
    expect(await listed(allZones, "&country=FR")).not.toContain(id);
    expect((await owner.post(`/admin/tickets/${id}/assign`, { adminId: france.id, reason: "x" })).body["reason"]).toBe("assignee_not_allowed");
    expect((await owner.post(`/admin/tickets/${id}/assign`, { adminId: sweden.id, reason: "x" })).status).toBe(200);
    await sweep();
    expect((await sweden.get(`/admin/tickets/${id}`)).body["assignedTo"]["adminId"]).toBe(sweden.id);
    expect(await openAlert(sweden2, id)).toBeDefined();
  });

  it("the topic's assignee of Sweden gets it", async () => {
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    const topics = (s["topics"] as Json[]).map((t) => (t["code"] === "help" ? { ...t, assignTo: sweden.id } : t));
    const saved = await owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics });
    expect(saved.status).toBe(200);
    const id = await open("none");
    expect((await sweden.get(`/admin/tickets/${id}`)).body).toMatchObject({ assignedTo: { adminId: sweden.id }, takenAt: sim.clock.now.toISOString() });
    await owner.put("/admin/support/settings", { country: "SE", expectedRev: saved.body["rev"], topics: s["topics"] });
  });
});

describe("staff write to a person", () => {
  it.each([["sv", "Meddelande från Movera"], ["fr", "Message de Movera"], ["en", "Message from Movera"]])("a message to a rider (%s): one notice with the text, pushed, also with ride updates off", async (language, title) => {
    await sim.db.updateTable("riders").set({ language, phone: "+46700000999" }).where("rider_id", "=", rider.id).execute();
    const sent = await owner.post(`/admin/riders/${rider.id}/message`, { text: "Your bag is at the office." });
    expect(sent.status).toBe(201);
    const id = sent.body["ticketId"] as string;
    const rows = await sim.db.selectFrom("notifications").select(["kind", "title", "body", "deep_link", "bell", "data", "subject_id", "audience"]).where("deep_link", "=", `movera://support/${id}`).execute();
    expect(rows).toEqual([{ kind: "support_reply", title, body: "Your bag is at the office.", deep_link: `movera://support/${id}`, bell: true, data: { ticketId: id }, subject_id: rider.id, audience: "rider" }]);
  });

  it("a message to a driver is as before: one Movera notice", async () => {
    const sent = await owner.post(`/admin/drivers/${driver.id}/message`, { text: "Call us." });
    const rows = await sim.db.selectFrom("notifications").select(["kind", "body"]).where("subject_id", "=", driver.id).where("deep_link", "like", `%${sent.body["ticketId"]}`).execute();
    expect(rows).toEqual([{ kind: "movera_message", body: "Call us." }]);
  });

  it("a Super admin under a country filter hears it too, like the list; other admins of that country do not", () => {
    const row = { type: "ticket.changed", zone_id: null, country: null };
    const perms = ["support.reply", "overview.read"];
    const as = (role: string) => mayHearLive({ actor: "admin", subjectId: "adm_x", sessionId: "s", zones: ["FR-PC"], countries: ["FR"], role, perms }, row);
    expect(as("super")).toBe(true);
    expect(as("support")).toBe(false);
    // Only a ticket of no country: Sweden's own tickets are not France's under the filter.
    expect(mayHearLive({ actor: "admin", subjectId: "adm_x", sessionId: "s", zones: ["FR-PC"], countries: ["FR"], role: "super", perms }, { ...row, country: "SE" })).toBe(false);
    expect(mayHearLive({ actor: "admin", subjectId: "adm_x", sessionId: "s", zones: ["FR-PC"], countries: ["FR"], role: "super", perms }, { ...row, type: "driver.changed" })).toBe(false);
  });
});
