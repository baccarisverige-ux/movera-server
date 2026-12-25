import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { contract } from "../../src/contract/contract.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { runSupportChores } from "../../src/support/chores.js";

/** Contract v0.18.231 (contract.json#supportDesk.autoMessages, finish, personUnread): plan job 19, S-contract step 1. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let anna: Admin;
let bo: Admin;

const AUTO = (contract as unknown as { supportDesk: { autoMessages: { defaults: Json[] } } }).supportDesk.autoMessages;
const textOf = (id: string, lang = "sv", name = "") => (AUTO.defaults.find((m) => m["id"] === id)!["text"][lang] as string).replace("{name}", name);
let nr = 0;

async function settings(who: Admin, change: Json) {
  const s = (await owner.get("/admin/support/settings?country=SE")).body;
  return who.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"], ...change });
}
const only = (...ids: string[]): Json[] => AUTO.defaults.map((m) => ({ ...m, on: ids.includes(m["id"]) }));
/** The five standard messages with only these on, switched on a week ago. */
async function on(...ids: string[]) {
  const res = await settings(owner, { autoMessages: only(...ids) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const since = JSON.stringify(Object.fromEntries(ids.map((id) => [id, new Date(sim.clock.now.getTime() - 7 * 86_400_000).toISOString()])));
  await sql`UPDATE support_settings SET doc = jsonb_set(doc, '{autoSince}', ${since}::jsonb) WHERE country = 'SE'`.execute(sim.db);
}
async function open(who: Rider | Driver = rider, extra: Json = {}): Promise<string> {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text: `Question ${++nr}`, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}
const messages = async (id: string, who: Rider | Driver = rider) => (await who.get(`/support/tickets/${id}`)).body["messages"] as Json[];
const autos = async (id: string, who: Rider | Driver = rider) => (await messages(id, who)).map((m) => m["auto"] ?? m["from"]);
const pushes = async (id: string) => (await sim.db.selectFrom("notifications").select(["kind", "deep_link"]).where("deep_link", "like", `%${id}`).execute()).length;
/** Everything on the ticket happened this much earlier (moving the clock itself would end every sign-in). */
async function age(id: string, seconds: number) {
  await sql`UPDATE ticket_messages SET at = at - make_interval(secs => ${seconds}) WHERE ticket_id = ${id}`.execute(sim.db);
  await sql`UPDATE support_tickets SET waiting_since = waiting_since - make_interval(secs => ${seconds}) WHERE ticket_id = ${id}`.execute(sim.db);
}
/** The support chat's own 30-second job. */
const sweep = () => sim.db.transaction().execute((trx) => runSupportChores(trx, sim.clock.now));

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  anna = await sim.admin("support");
  bo = await sim.admin("support");
  await sim.db.updateTable("riders").set({ language: "sv" }).where("rider_id", "=", rider.id).execute();
  await sim.db.updateTable("admins").set({ first_name: "Anna", name: "Anna Lastname" }).where("admin_id", "=", anna.id).execute();
  await sim.db.updateTable("admins").set({ first_name: "Bo", name: "Bo Lastname" }).where("admin_id", "=", bo.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
});

describe("the list in the settings", () => {
  it("never saved: the five standard messages, all off, and nothing is sent", async () => {
    const s = (await owner.get("/admin/support/settings?country=FR")).body;
    expect(s["autoMessages"]).toEqual(AUTO.defaults);
    expect((s["autoMessages"] as Json[]).every((m) => m["on"] === false)).toBe(true);
    const id = await open();
    await anna.post(`/admin/tickets/${id}/claim`, {});
    // Only the line that Anna joined (0.18.305), which is no setting.
    expect(await autos(id)).toEqual(["rider", "support_joined"]);
  });

  it("the whole list is saved; without the field the stored list stays; a removed standard message stays removed", async () => {
    const own = { id: "night", when: "person_wrote", on: false, text: { sv: "Natt", fr: "Nuit", en: "Night" } };
    expect((await settings(owner, { autoMessages: [AUTO.defaults[0], own] })).status).toBe(200);
    expect((await settings(owner, {})).status).toBe(200);
    expect((await owner.get("/admin/support/settings?country=SE")).body["autoMessages"]).toEqual([AUTO.defaults[0], own]);
  });

  const text = { sv: "a", fr: "b", en: "c" };
  it.each([
    ["two with one id", [{ id: "a", when: "finished", on: true, text }, { id: "a", when: "finished", on: true, text }], "auto_message_invalid", "a"],
    ["no French text", [{ id: "a", when: "finished", on: true, text: { sv: "a", en: "c" } }], "auto_message_invalid", "a"],
    ["only spaces", [{ id: "a", when: "finished", on: true, text: { ...text, fr: "  " } }], "auto_message_invalid", "a"],
    ["no minutes on a silence", [{ id: "a", when: "support_silent", on: true, text }], "auto_message_invalid", "a"],
    ["minutes where none belong", [{ id: "a", when: "finished", on: true, minutes: 5, text }], "auto_message_invalid", "a"],
    ["an unknown when", [{ id: "a", when: "midnight", on: true, text }], "auto_message_invalid", "a"],
    ["a standard id with another when", [{ id: "person_wrote", when: "finished", on: true, text }], "auto_message_invalid", "person_wrote"],
    ["{name} where nobody took the chat", [{ id: "a", when: "person_wrote", on: true, text: { ...text, sv: "Hej {name}" } }], "auto_message_name_not_allowed", "a"],
  ])("refused: %s", async (_name, list, reason, id) => {
    const res = await settings(owner, { autoMessages: list });
    expect(res.status).toBe(400);
    expect(res.body["reason"]).toBe(reason);
    expect(JSON.stringify(res.body["details"])).toContain(id);
  });

  it("at most 30", async () => {
    const res = await settings(owner, { autoMessages: Array.from({ length: 31 }, (_, i) => ({ id: `m${i}`, when: "finished", on: false, text })) });
    expect(res.body["reason"]).toBe("auto_message_invalid");
  });
});

describe("the beginning", () => {
  it("person_wrote: once per ticket after the first message; not an answer, not unread, no push, no name", async () => {
    await on("person_wrote");
    const id = await open();
    await rider.post(`/support/tickets/${id}/messages`, { text: "More." });
    const seen = await messages(id);
    expect(seen.map((m) => m["auto"] ?? m["from"])).toEqual(["rider", "person_wrote", "rider"]);
    expect(seen[1]).toMatchObject({ from: "support", text: textOf("person_wrote") });
    expect(seen[1]).not.toHaveProperty("adminName");
    expect(seen[1]).not.toHaveProperty("supportName");
    const admin = (await anna.get(`/admin/tickets/${id}`)).body;
    expect(admin).toMatchObject({ status: "open", unreadForAdmin: true });
    expect(admin).not.toHaveProperty("firstReplyAt");
    expect(await pushes(id)).toBe(0);
    const id2 = await open();
    expect(((await rider.get("/support/tickets")).body["items"] as Json[]).find((t) => t["ticketId"] === id2)!["unread"]).toBe(false);
  });

  it("support_took: at the first claim, once per staff member, with the first name only, and one push", async () => {
    await on("support_took");
    const id = await open();
    await anna.post(`/admin/tickets/${id}/claim`, {});
    await anna.post(`/admin/tickets/${id}/leave`, {});
    await anna.post(`/admin/tickets/${id}/claim`, {});
    await anna.post(`/admin/tickets/${id}/reply`, { text: "Hello." });
    expect(await autos(id)).toEqual(["rider", "support_joined", "support_took", "support"]);
    const first = (await messages(id))[2]!;
    expect(first).toMatchObject({ text: textOf("support_took", "sv", "Anna"), adminName: "Anna", supportName: "Anna" });
    expect(JSON.stringify(first)).not.toContain("Lastname");
    // the greeting and the answer: one push each
    expect(await pushes(id)).toBe(2);
    await anna.post(`/admin/tickets/${id}/leave`, {});
    await bo.post(`/admin/tickets/${id}/claim`, {});
    expect((await messages(id)).at(-1)).toMatchObject({ auto: "support_took", text: textOf("support_took", "sv", "Bo") });
  });

  it("support_took with a first answer: just before it, together one push; the greeting is not the answer", async () => {
    await on("support_took");
    const id = await open(driver);
    await anna.post(`/admin/tickets/${id}/reply`, { text: "Hello." });
    expect(await autos(id, driver)).toEqual(["driver", "support_joined", "support_took", "support"]);
    expect(await pushes(id)).toBe(1);
    const id2 = await open(driver);
    const claimed = (await anna.post(`/admin/tickets/${id2}/claim`, {})).body;
    expect(claimed).toMatchObject({ status: "open", unreadForAdmin: true });
    expect(claimed).not.toHaveProperty("firstReplyAt");
  });

  it("a ticket only GIVEN to somebody greets when he answers; no first name = no greeting; an internal case gets none", async () => {
    await on("support_took");
    const id = await open();
    // the owner has no first name in Team
    await owner.post(`/admin/tickets/${id}/claim`, {});
    await owner.post(`/admin/tickets/${id}/assign`, { adminId: anna.id, reason: "Knows it" });
    expect(await autos(id)).toEqual(["rider", "support_joined", "support_joined"]);
    await anna.post(`/admin/tickets/${id}/reply`, { text: "Hello." });
    expect(await autos(id)).toEqual(["rider", "support_joined", "support_joined", "support_took", "support"]);
    const internal = await open();
    await sim.db.updateTable("support_tickets").set({ opened_by: "admin", visible_to_person: false }).where("ticket_id", "=", internal).execute();
    await anna.post(`/admin/tickets/${internal}/claim`, {});
    expect(await pushes(internal)).toBe(0);
    expect((await anna.get(`/admin/tickets/${internal}`)).body["messages"]).toHaveLength(1);
  });
});

describe("silence (the 30-second check)", () => {
  it("support_silent: after its minutes, once per silence; a new one after an answer and a new message; never a push", async () => {
    await on("support_silent");
    const id = await open();
    await age(id, 9 * 60);
    await sweep();
    expect(await autos(id)).toEqual(["rider"]);
    await age(id, 61);
    await Promise.all([sweep(), sweep()]);
    await age(id, 3600);
    await sweep();
    expect(await autos(id)).toEqual(["rider", "support_silent"]);
    // more words in the same silence start no new one
    await rider.post(`/support/tickets/${id}/messages`, { text: "Hello?" });
    await age(id, 3600);
    await sweep();
    expect(await autos(id)).toEqual(["rider", "support_silent", "rider"]);
    expect((await anna.get(`/admin/tickets/${id}`)).body).toMatchObject({ unreadForAdmin: true });
    await anna.post(`/admin/tickets/${id}/reply`, { text: "Here." });
    await rider.post(`/support/tickets/${id}/messages`, { text: "And this?" });
    expect(await pushes(id)).toBe(1);
    await age(id, 601);
    await sweep();
    expect((await autos(id)).slice(3)).toEqual(["support_joined", "support", "rider", "support_silent"]);
    expect(await pushes(id)).toBe(1);
  });

  it("switched on, or other minutes: only for a silence that began after it; the switch-on time stays on the server", async () => {
    await settings(owner, { autoMessages: only() });
    const old = await open();
    const oldAnswered = await open();
    await anna.post(`/admin/tickets/${oldAnswered}/reply`, { text: "Which ride?" });
    for (const t of [old, oldAnswered]) await age(t, 3 * 86_400);
    const saved = await settings(owner, { autoMessages: only("support_silent", "person_silent") });
    expect(JSON.stringify([saved.body, (await owner.get("/admin/support/settings?country=SE")).body])).not.toContain("autoSince");
    await sweep();
    expect(await autos(old)).toEqual(["rider"]);
    expect(await autos(oldAnswered)).toEqual(["rider", "support_joined", "support"]);
    // A silence that began after the switch-on gets it; the same settings saved again do not move the start.
    const setBack = (seconds: number) => sql`UPDATE support_settings SET doc = jsonb_set(doc, '{autoSince,support_silent}', to_jsonb(to_char((${sim.clock.now}::timestamptz - make_interval(secs => ${seconds})) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) WHERE country = 'SE'`.execute(sim.db);
    await setBack(700);
    const fresh = await open();
    await age(fresh, 601);
    await settings(owner, { autoMessages: only("support_silent", "person_silent") });
    await sweep();
    expect(await autos(fresh)).toEqual(["rider", "support_silent"]);
    expect(await autos(old)).toEqual(["rider"]);
    // Other minutes: it starts again.
    const later = await open();
    await age(later, 601);
    await settings(owner, { autoMessages: only("support_silent").map((m) => (m["id"] === "support_silent" ? { ...m, minutes: 5 } : m)) });
    await sweep();
    expect(await autos(later)).toEqual(["rider"]);
    for (const t of [old, oldAnswered, fresh, later]) await anna.post(`/admin/tickets/${t}/finish`, {});
  });

  it("person_silent: a day after the answer, once per silence, with a push; not on a solved or a Movera ticket", async () => {
    await on("person_silent");
    const id = await open();
    const solved = await open();
    await anna.post(`/admin/tickets/${id}/reply`, { text: "Which ride?" });
    await anna.post(`/admin/tickets/${solved}/reply`, { text: "Done.", status: "resolved" });
    const movera = (await owner.post(`/admin/drivers/${driver.id}/message`, { text: "News" })).body["ticketId"] as string;
    for (const t of [id, solved, movera]) await age(t, 86_400 - 60);
    await sweep();
    expect(await autos(id)).toEqual(["rider", "support_joined", "support"]);
    for (const t of [id, solved, movera]) await age(t, 61);
    await sweep();
    // a second answer without a word from the person is the same silence
    await anna.post(`/admin/tickets/${id}/reply`, { text: "Are you there?" });
    await age(id, 2 * 86_400);
    await sweep();
    expect(await autos(id)).toEqual(["rider", "support_joined", "support", "person_silent", "support"]);
    expect(await pushes(id)).toBe(3);
    expect((await anna.get(`/admin/tickets/${id}`)).body["status"]).toBe("pending");
    expect(await autos(solved)).toEqual(["rider", "support_joined", "support"]);
    expect(await autos(movera, driver)).toEqual(["support"]);
  });
});

describe("finish", () => {
  it("answer, the finished messages, solved, free, one push; a reopened ticket can be finished again", async () => {
    await on("finished");
    const id = await open();
    await anna.post(`/admin/tickets/${id}/claim`, {});
    expect((await bo.post(`/admin/tickets/${id}/finish`, {})).body["reason"]).toBe("ticket_not_yours");
    const done = await anna.post(`/admin/tickets/${id}/finish`, { text: "You have your money back." });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ status: "resolved", solvedBy: anna.id, unreadForAdmin: false });
    expect(done.body).toHaveProperty("firstReplyAt");
    expect(done.body).not.toHaveProperty("assignedTo");
    expect(await autos(id)).toEqual(["rider", "support_joined", "support", "finished"]);
    expect((await messages(id))[3]).not.toHaveProperty("adminName");
    expect(await pushes(id)).toBe(1);
    expect((await anna.post(`/admin/tickets/${id}/finish`, {})).body["reason"]).toBe("ticket_not_open");
    const audit = await sim.db.selectFrom("admin_audit").select("detail").where("target_id", "=", id).where("action", "=", "ticket.finish").execute();
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain("money");
    // 0.18.308: who took part reopens it; then it is free for a colleague.
    expect((await bo.post(`/admin/tickets/${id}/reopen`, { reason: "Again" })).status).toBe(403);
    expect((await anna.post(`/admin/tickets/${id}/reopen`, { reason: "Again" })).status).toBe(200);
    expect((await bo.post(`/admin/tickets/${id}/finish`, {})).status).toBe(200);
    expect(await autos(id)).toEqual(["rider", "support_joined", "support", "finished", "finished"]);
    expect(await pushes(id)).toBe(2);
  });

  it("nothing to send: no push; closed: ticket_closed; the same key twice: once", async () => {
    await on();
    const id = await open();
    expect((await anna.post(`/admin/tickets/${id}/finish`, {})).body["status"]).toBe("resolved");
    expect(await pushes(id)).toBe(0);
    const closed = await open();
    await anna.post(`/admin/tickets/${closed}/reply`, { text: "x", status: "closed" });
    expect((await anna.post(`/admin/tickets/${closed}/finish`, {})).body["reason"]).toBe("ticket_closed");
    await on("finished");
    const twice = await open();
    const key = "finish-key-000000000001";
    expect((await anna.post(`/admin/tickets/${twice}/finish`, {}, key)).status).toBe(200);
    expect((await anna.post(`/admin/tickets/${twice}/finish`, {}, key)).status).toBe(200);
    expect(await autos(twice)).toEqual(["rider", "finished"]);
  });

  it("solve stays silent for an older admin", async () => {
    await on("finished");
    const id = await open();
    await anna.post(`/admin/tickets/${id}/solve`, {});
    expect(await autos(id)).toEqual(["rider"]);
  });
});

describe("unread for the person", () => {
  it("true after an answer, false once he opened it or wrote", async () => {
    await on();
    const id = await open();
    const unread = async () => ((await rider.get("/support/tickets")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!["unread"];
    expect(await unread()).toBe(false);
    await anna.post(`/admin/tickets/${id}/reply`, { text: "Hello." });
    expect(await unread()).toBe(true);
    expect((await anna.get(`/admin/tickets/${id}`)).body).not.toHaveProperty("unread");
    expect(await unread()).toBe(true);
    expect((await rider.get(`/support/tickets/${id}`)).body["unread"]).toBe(false);
    expect(await unread()).toBe(false);
    await anna.post(`/admin/tickets/${id}/reply`, { text: "More." });
    expect((await rider.post(`/support/tickets/${id}/messages`, { text: "Thanks." })).body["unread"]).toBe(false);
    expect(await unread()).toBe(false);
  });
});
