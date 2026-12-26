import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { runSupportChores } from "../../src/support/chores.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract 0.18.308 (contract.json#supportDesk.access, history; owner 2026-12-25): only a Super admin opens every support
 * conversation; reading takes nothing; an answer to a free one takes it; who had it, from when to when, and who ended it.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let anna: Admin;
let bo: Admin;
let cia: Admin;
let nr = 0;
const SECRET = "words of the person";

async function open(who: Rider | Driver = rider): Promise<string> {
  const res = await who.post("/support/tickets", { category: "help", subject: `Help ${++nr}`, text: SECRET });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}
async function ok(who: Admin, id: string, verb: string, body: Json = {}): Promise<Json> {
  await sim.advance(1);
  const res = await who.post(`/admin/tickets/${id}/${verb}`, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const read = async (who: Admin, id: string) => {
  const res = await who.get(`/admin/tickets/${id}`);
  return res.status === 200 ? 200 : [res.status, res.body["reason"], res.body["details"]];
};
const refused = async (who: Admin, id: string, verb: string, body: Json = {}) => {
  const res = await who.post(`/admin/tickets/${id}/${verb}`, body);
  return [res.status, res.body["reason"], res.body["details"]];
};
const row = async (who: Admin, id: string) => ((await who.get("/admin/tickets?limit=100&order=newest")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
const stored = (id: string) => sim.db.selectFrom("support_tickets").selectAll().where("ticket_id", "=", id).executeTakeFirstOrThrow();
const HELD = [403, "ticket_held_by_other", ["holder:Anna"]];
const ENDED = [403, "ticket_held_by_other", ["ended"]];

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  anna = await sim.admin("support");
  bo = await sim.admin("support");
  cia = await sim.admin("support");
  for (const [a, n] of [[anna, "Anna"], [bo, "Bo"], [cia, "Cia"], [owner, "Olle"]] as const) await sim.db.updateTable("admins").set({ first_name: n, name: `${n} Lastname` }).where("admin_id", "=", a.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
});

describe("who opens what", () => {
  it("a free one: everybody; a held one: its holder and a Super admin; left again: everybody", async () => {
    const id = await open();
    expect([await read(anna, id), await read(bo, id), await read(owner, id)]).toEqual([200, 200, 200]);
    await ok(anna, id, "claim");
    expect([await read(anna, id), await read(bo, id), await read(owner, id)]).toEqual([200, HELD, 200]);
    await ok(anna, id, "leave");
    expect([await read(bo, id), await read(cia, id)]).toEqual([200, 200]);
  });

  it("an ended one: who took part and a Super admin, also when he only had it or only ended it", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    await ok(anna, id, "assign", { adminId: bo.id, reason: "Knows it" });
    await ok(bo, id, "finish", { text: "Done." });
    expect([await read(anna, id), await read(bo, id), await read(cia, id), await read(owner, id)]).toEqual([200, 200, ENDED, 200]);
    const solved = await open();
    await ok(cia, solved, "solve");
    expect([await read(cia, solved), await read(anna, solved)]).toEqual([200, ENDED]);
  });

  it("ended with no staff member on it: only a Super admin", async () => {
    const id = await open();
    await sim.db.updateTable("support_tickets").set({ status: "closed", waiting_since: null }).where("ticket_id", "=", id).execute();
    expect([await read(anna, id), await read(owner, id)]).toEqual([ENDED, 200]);
  });

  it("the list: a row he may not open has no words of the person, and says who has it; the rest is there", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    const [mine, his, hers] = [await row(owner, id), await row(bo, id), await row(anna, id)];
    expect(mine["canOpen"]).toBe(true);
    expect(hers).toEqual(mine);
    expect(his).toMatchObject({ canOpen: false, assignedTo: { name: "Anna" }, category: "help", stage: "ongoing", status: "open", unreadCountForAdmin: 1, person: mine["person"] });
    const { lastMessage, ...rest } = mine;
    expect(lastMessage).toMatchObject({ text: SECRET });
    expect(mine["subject"]).toMatch(/^Help \d+$/);
    // The subject is the person's own words: empty; the topic (category) says what it is about.
    expect(his).toEqual({ ...rest, canOpen: false, subject: "" });
    await ok(anna, id, "finish");
    await rider.post(`/support/tickets/${id}/feedback`, { stars: 2, text: "Private opinion" });
    const after = await row(bo, id);
    expect(after["canOpen"]).toBe(false);
    expect(after["feedback"]).toEqual({ stars: 2, text: "", at: expect.any(String) });
    expect(JSON.stringify(after)).not.toMatch(/Private opinion|words of the person/);
    expect((await row(anna, id))["feedback"]).toMatchObject({ text: "Private opinion" });
  });

  it("a search in the person's words finds only what he may open; the ticket's and the ride's number find it as before", async () => {
    const found = async (who: Admin, q: string) => ((await who.get(`/admin/tickets?limit=100&q=${encodeURIComponent(q)}`)).body["items"] as Json[]).map((t) => t["ticketId"]);
    const id = await open();
    const { subject } = await stored(id);
    await sim.db.updateTable("support_tickets").set({ subject: `Umbrella ${subject}` }).where("ticket_id", "=", id).execute();
    expect(await found(bo, "umbrella")).toEqual([id]);
    await ok(anna, id, "claim");
    expect([await found(anna, "umbrella"), await found(bo, "umbrella"), await found(owner, "umbrella"), await found(bo, id)]).toEqual([[id], [], [id], [id]]);
    await ok(anna, id, "finish");
    expect([await found(anna, "umbrella"), await found(bo, "umbrella"), await found(owner, "umbrella"), await found(bo, id)]).toEqual([[id], [], [id], [id]]);
    // Who only wrote in it took part.
    await sim.db.updateTable("support_tickets").set({ worked_by: [], solved_by: null }).where("ticket_id", "=", id).execute();
    expect([await read(anna, id), await found(anna, "umbrella")]).toEqual([200, [id]]);
  });

  it("no command is a way round it: each is refused and writes nothing; the answer of a hand-over has no words either", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    const before = await stored(id);
    expect(await refused(bo, id, "claim")).toEqual([409, "ticket_claimed", ["holder:Anna"]]);
    for (const [verb, body] of [["reply", { text: "x" }], ["solve", {}], ["finish", {}], ["topic", { category: "help" }], ["waiting", { waiting: true }], ["assign", { adminId: bo.id, reason: "x" }], ["leave", {}]] as const) {
      expect(await refused(bo, id, verb, body), verb).toEqual([409, "ticket_not_yours", ["holder:Anna"]]);
    }
    expect(await stored(id)).toEqual(before);
    const given = await ok(anna, id, "assign", { adminId: bo.id, reason: "Knows it" });
    expect(given).toMatchObject({ canOpen: false, assignedTo: { name: "Bo" } });
    expect(given).not.toHaveProperty("messages");
    expect(JSON.stringify(given)).not.toContain(SECRET);
    expect(given["subject"]).toBe("");
    await ok(bo, id, "finish");
    for (const [verb, body] of [["solve", {}], ["reopen", { reason: "x" }], ["reply", { text: "x" }], ["topic", { category: "help" }]] as const) expect(await refused(cia, id, verb, body), verb).toEqual(ENDED);
  });

  it("reopen: who took part or a Super admin; then it is free", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    await ok(anna, id, "finish");
    expect(await refused(bo, id, "reopen", { reason: "Again" })).toEqual(ENDED);
    expect(await ok(anna, id, "reopen", { reason: "Again" })).not.toHaveProperty("assignedTo");
    expect(await read(bo, id)).toBe(200);
    await ok(bo, id, "finish");
    await ok(owner, id, "reopen", { reason: "Again" });
    expect(await read(cia, id)).toBe(200);
  });

  it("a Movera conversation a colleague has: no message into it and no closing; free again: both", async () => {
    const id = (await anna.post(`/admin/drivers/${driver.id}/message`, { text: "One." })).body["ticketId"] as string;
    await ok(anna, id, "claim");
    const sent = await bo.post(`/admin/drivers/${driver.id}/message`, { text: "Two." });
    expect([sent.status, sent.body["reason"], sent.body["details"]]).toEqual(HELD);
    expect(await refused(bo, id, "close")).toEqual(HELD);
    expect(((await driver.get(`/support/tickets/${id}`)).body["messages"] as Json[]).map((m) => m["text"])).toEqual(["One."]);
    await ok(anna, id, "leave");
    const again = await bo.post(`/admin/drivers/${driver.id}/message`, { text: "Two." });
    expect([again.status, again.body["ticketId"]]).toEqual([201, id]);
    expect((await stored(id)).assigned_admin_id).toBeNull();
    await ok(bo, id, "close");
  });
});

describe("taking", () => {
  it("reading takes nothing, for everybody; a Super admin reads a held one and it stays where it is", async () => {
    const id = await open();
    const before = await stored(id);
    for (const a of [anna, owner]) {
      await a.get(`/admin/tickets/${id}`);
      await a.get("/admin/tickets?order=newest&counts=true");
    }
    expect(await stored(id)).toEqual(before);
    await ok(anna, id, "claim");
    const held = await stored(id);
    expect((await owner.get(`/admin/tickets/${id}`)).body["messages"]).toHaveLength(2);
    expect(await stored(id)).toEqual(held);
  });

  it("an answer to a free one takes it, with the line; a colleague's answer is refused with the name", async () => {
    const id = await open();
    expect(await ok(anna, id, "reply", { text: "Hello." })).toMatchObject({ assignedTo: { adminId: anna.id, name: "Anna" }, takenAt: expect.any(String), status: "pending", stage: "ongoing" });
    expect(await refused(bo, id, "reply", { text: "Me too." })).toEqual([409, "ticket_not_yours", ["holder:Anna"]]);
    await ok(anna, id, "leave");
    expect(await ok(bo, id, "reply", { text: "Hello.", status: "resolved" })).not.toHaveProperty("assignedTo");
  });

  it("two answers at once: one wins, the other hears who has it; one line, one answer", async () => {
    const id = await open();
    const both = await Promise.all([anna, bo].map((a) => a.post(`/admin/tickets/${id}/reply`, { text: "Hello." })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const [first, second] = both[0]!.status === 200 ? ["Anna", both[1]!] : ["Bo", both[0]!];
    expect(second.body["details"]).toEqual([`holder:${first}`]);
    expect(((await rider.get(`/support/tickets/${id}`)).body["messages"] as Json[]).map((m) => m["auto"] ?? m["from"])).toEqual(["rider", "support_joined", "support"]);
  });
});

describe("history", () => {
  const history = async (id: string) => ((await owner.get(`/admin/tickets/${id}`)).body["history"] as Json[]).map((h) => `${h["adminFirstName"] ?? "?"} ${h["ended"] ?? "now"}`);

  it("Anna, Bo, Anna: each time on its own, with its end; who ended it and when; the list has the names", async () => {
    const id = await open();
    expect((await owner.get(`/admin/tickets/${id}`)).body["history"]).toEqual([]);
    await ok(anna, id, "claim");
    const taken = sim.clock.now.toISOString();
    await ok(anna, id, "claim");
    await ok(anna, id, "leave");
    const left = sim.clock.now.toISOString();
    await ok(bo, id, "reply", { text: "Hello." });
    await ok(bo, id, "assign", { adminId: anna.id, reason: "Knows it" });
    await ok(owner, id, "claim");
    expect(await history(id)).toEqual(["Anna left", "Bo handed_over", "Anna taken_over", "Olle now"]);
    const all = (await owner.get(`/admin/tickets/${id}`)).body;
    expect((all["history"] as Json[])[0]).toEqual({ adminFirstName: "Anna", from: taken, until: left, ended: "left" });
    expect(all).not.toHaveProperty("endedBy");
    await ok(owner, id, "finish");
    const at = sim.clock.now.toISOString();
    expect(await history(id)).toEqual(["Anna left", "Bo handed_over", "Anna taken_over", "Olle ended"]);
    expect((await owner.get(`/admin/tickets/${id}`)).body["endedBy"]).toEqual({ adminFirstName: "Olle", at });
    const listed = await row(cia, id);
    expect([...(listed["workedBefore"] as string[])].sort()).toEqual(["Anna", "Bo", "Olle"]);
    expect(listed["endedBy"]).toEqual({ adminFirstName: "Olle", at });
    expect(listed).not.toHaveProperty("history");
  });

  it("freed by itself; given by the topic at the opening; a conversation Movera began with a rider", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    await sql`UPDATE support_tickets SET waiting_since = waiting_since - interval '2 days', taken_at = taken_at - interval '2 days' WHERE ticket_id = ${id}`.execute(sim.db);
    await sim.db.transaction().execute((trx) => runSupportChores(trx, sim.clock.now));
    expect(await history(id)).toEqual(["Anna auto_freed"]);
    const began = (await bo.post(`/admin/riders/${rider.id}/message`, { text: "Your bag." })).body["ticketId"] as string;
    expect(await history(began)).toEqual(["Bo now"]);
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    const topics = (t: string | undefined) => (s["topics"] as Json[]).map((x) => (x["code"] === "help" ? { ...x, assignTo: t } : x));
    const save = async (t: string | undefined) => {
      const rev = (await owner.get("/admin/support/settings?country=SE")).body["rev"];
      expect((await owner.put("/admin/support/settings", { country: "SE", expectedRev: rev, topics: topics(t) })).status).toBe(200);
    };
    await save(cia.id);
    const given = await open();
    await save(undefined);
    expect((await owner.get(`/admin/tickets/${given}`)).body["history"]).toEqual([{ adminFirstName: "Cia", from: (await stored(given)).created_at.toISOString() }]);
  });

  it("from before the release: a gap is unknown, never a made-up time", async () => {
    const id = await open();
    await sim.db.updateTable("support_tickets").set({ assigned_admin_id: anna.id, taken_at: sim.clock.now }).where("ticket_id", "=", id).execute();
    await sim.advance(60);
    expect((await owner.get(`/admin/tickets/${id}`)).body["history"]).toEqual([{ adminFirstName: "Anna" }]);
    await ok(owner, id, "claim");
    const over = sim.clock.now.toISOString();
    expect((await owner.get(`/admin/tickets/${id}`)).body["history"]).toEqual([{ adminFirstName: "Anna", until: over, ended: "taken_over" }, { adminFirstName: "Olle", from: over }]);
    await sim.db.updateTable("support_tickets").set({ assigned_admin_id: null, taken_at: null }).where("ticket_id", "=", id).execute();
    expect(((await owner.get(`/admin/tickets/${id}`)).body["history"] as Json[])[1]).toEqual({ adminFirstName: "Olle", from: over, ended: "unknown" });
    const old = await open();
    await sim.db.updateTable("support_tickets").set({ status: "closed", waiting_since: null }).where("ticket_id", "=", old).execute();
    expect((await owner.get(`/admin/tickets/${old}`)).body["endedBy"]).toEqual({});
  });

  it("every way of ending writes who and when", async () => {
    const ways: [string, () => Promise<string>][] = [
      ["reply closed", async () => { const t = await open(); await ok(anna, t, "reply", { text: "x", status: "closed" }); return t; }],
      ["reply resolved", async () => { const t = await open(); await ok(anna, t, "reply", { text: "x", status: "resolved" }); return t; }],
      ["solve", async () => { const t = await open(); await ok(anna, t, "solve"); return t; }],
      ["finish", async () => { const t = await open(); await ok(anna, t, "finish"); return t; }],
      ["close", async () => { const t = (await anna.post(`/admin/drivers/${driver.id}/message`, { text: "One." })).body["ticketId"] as string; await ok(anna, t, "close"); return t; }],
    ];
    for (const [name, end] of ways) {
      const id = await end();
      expect(await stored(id), name).toMatchObject({ solved_by: anna.id, solved_at: sim.clock.now });
      expect((await anna.get(`/admin/tickets/${id}`)).body["endedBy"], name).toEqual({ adminFirstName: "Anna", at: sim.clock.now.toISOString() });
    }
  });

  it("the rider and the driver never get any of it", async () => {
    for (const who of [rider, driver]) {
      const id = await open(who);
      await ok(anna, id, "claim");
      await ok(anna, id, "finish", { text: "Done." });
      const [one, list] = [(await who.get(`/support/tickets/${id}`)).body, (await who.get("/support/tickets")).body];
      expect(Object.keys(one).sort()).toEqual(["category", "createdAt", who === rider ? "riderId" : "driverId", "lastMessageAt", "messages", "openedBy", "origin", "priority", "status", "subject", "ticketId", "unread", "updatedAt", ...("zoneId" in one ? ["zoneId"] : [])].sort());
      expect(JSON.stringify([one, list])).not.toMatch(/history|endedBy|canOpen|workedBefore|assignedTo|solvedBy|stage|Lastname/);
    }
  });
});
