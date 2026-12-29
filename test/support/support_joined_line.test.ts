import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { runSupportChores } from "../../src/support/chores.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract 0.18.305 (contract.json#supportDesk.joinedLine; owner 2026-12-25): each time another staff member comes into a
 * support conversation, one line says so, with the first name only. It is no answer and no setting.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let anna: Admin;
let bo: Admin;
let nobody: Admin;
let nr = 0;

const LINE = { sv: " har gått med i konversationen", fr: " a rejoint la conversation", en: " has joined the conversation" };
const names = async (who: Admin, first: string | null) =>
  sim.db.updateTable("admins").set({ first_name: first, name: `${first ?? "Secret"} Lastname` }).where("admin_id", "=", who.id).execute();
async function open(who: Rider | Driver = rider): Promise<string> {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text: `Question ${++nr}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}
async function ok(who: Admin, id: string, verb: string, body: Json = {}, key?: string): Promise<Json> {
  const res = await who.post(`/admin/tickets/${id}/${verb}`, body, key);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const seen = async (id: string, who: Rider | Driver = rider) => (await who.get(`/support/tickets/${id}`)).body["messages"] as Json[];
/** The lines of one ticket, by first name; every other message as its kind. */
const thread = async (id: string, who: Rider | Driver = rider) => (await seen(id, who)).map((m) => (m["auto"] === "support_joined" ? `+${m["supportName"] ?? "?"}` : (m["auto"] ?? m["from"])));
const notices = async (id: string) => (await sim.db.selectFrom("notifications").select("kind").where(sql<boolean>`data->>'ticketId' = ${id}`).execute()).length;
const stored = (id: string) => sim.db.selectFrom("support_tickets").selectAll().where("ticket_id", "=", id).executeTakeFirstOrThrow();

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  anna = await sim.admin("support");
  bo = await sim.admin("support");
  nobody = await sim.admin("support");
  await names(anna, "Anna");
  await names(bo, "Bo");
  await names(owner, "Olle");
  await names(nobody, null);
  await sim.db.updateTable("riders").set({ language: "sv" }).where("rider_id", "=", rider.id).execute();
  await sim.db.updateTable("drivers").set({ language: "fr" }).where("driver_id", "=", driver.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
});

describe("when the line is written", () => {
  it("the first take; the same one again, a second take and his answers write nothing more", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    await ok(anna, id, "claim");
    await ok(anna, id, "reply", { text: "Hello." });
    await ok(anna, id, "leave");
    await ok(anna, id, "claim");
    expect(await thread(id)).toEqual(["rider", "+Anna", "support"]);
  });

  it("Anna, Bo, Anna = three lines: left and picked up, then handed over", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    await ok(anna, id, "leave");
    await ok(bo, id, "claim");
    await ok(bo, id, "assign", { adminId: anna.id, reason: "Knows the case" });
    expect(await thread(id)).toEqual(["rider", "+Anna", "+Bo", "+Anna"]);
    await ok(anna, id, "reply", { text: "Hello again." });
    expect(await thread(id)).toEqual(["rider", "+Anna", "+Bo", "+Anna", "support"]);
    await ok(anna, id, "assign", { adminId: null, reason: "Free" });
    expect(await thread(id)).toHaveLength(5);
  });

  it("a Super admin's take over; a pick-up after the chat was freed by itself", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    await ok(owner, id, "claim");
    expect(await thread(id)).toEqual(["rider", "+Anna", "+Olle"]);
    await sql`UPDATE support_tickets SET waiting_since = waiting_since - interval '2 days', taken_at = taken_at - interval '2 days' WHERE ticket_id = ${id}`.execute(sim.db);
    await sim.db.transaction().execute((trx) => runSupportChores(trx, sim.clock.now));
    expect((await stored(id)).assigned_admin_id).toBeNull();
    expect(await thread(id)).toHaveLength(3);
    await ok(bo, id, "claim");
    expect(await thread(id)).toEqual(["rider", "+Anna", "+Olle", "+Bo"]);
  });

  it("an answer without a take: the line stands just before it", async () => {
    const id = await open(driver);
    await ok(anna, id, "reply", { text: "Hello." });
    expect(await thread(id, driver)).toEqual(["driver", "+Anna", "support"]);
  });

  it("reading writes nothing: the list, the ticket, a second reader", async () => {
    const id = await open();
    await anna.get("/admin/tickets");
    await anna.get(`/admin/tickets/${id}`);
    await owner.get(`/admin/tickets/${id}`);
    expect(await thread(id)).toEqual(["rider"]);
  });

  it("the same request sent again and two at once: one line", async () => {
    const id = await open();
    const key = `joined-once-${id}-0001`;
    await ok(anna, id, "claim", {}, key);
    await ok(anna, id, "claim", {}, key);
    expect(await thread(id)).toEqual(["rider", "+Anna"]);
    const other = await open();
    const both = await Promise.all([anna, bo].map((a) => a.post(`/admin/tickets/${other}/claim`, {})));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await thread(other)).toEqual(["rider", both[0]!.status === 200 ? "+Anna" : "+Bo"]);
  });

  it("who began the conversation for Movera is already in it; a colleague's answer writes the line", async () => {
    const id = (await anna.post(`/admin/riders/${rider.id}/message`, { text: "Your bag is here." })).body["ticketId"] as string;
    await rider.post(`/support/tickets/${id}/messages`, { text: "Thanks." });
    await ok(anna, id, "reply", { text: "Welcome." });
    expect(await thread(id)).toEqual(["support", "rider", "support"]);
    await ok(anna, id, "leave");
    await ok(bo, id, "claim");
    expect((await thread(id)).at(-1)).toBe("+Bo");
    // A second Movera message to the same driver goes into the open conversation: the colleague who writes it joins.
    const d = (await anna.post(`/admin/drivers/${driver.id}/message`, { text: "One." })).body["ticketId"] as string;
    const two = (await bo.post(`/admin/drivers/${driver.id}/message`, { text: "Two." })).body;
    expect(two["ticketId"]).toBe(d);
    expect((two["messages"] as Json[]).map((m) => m["auto"] ?? m["from"])).toEqual(["support", "support_joined", "support"]);
    expect(await thread(d, driver)).toEqual(["support", "+Bo", "support"]);
  });

  it("not on a case the person cannot see, and not on an account deletion ticket", async () => {
    const id = await open();
    await sim.db.updateTable("support_tickets").set({ opened_by: "admin", visible_to_person: false }).where("ticket_id", "=", id).execute();
    await ok(anna, id, "claim");
    const gone = await open();
    await sim.db.updateTable("support_tickets").set({ category: "account_deletion" }).where("ticket_id", "=", gone).execute();
    await ok(anna, gone, "claim");
    expect(await sim.db.selectFrom("ticket_messages").select("auto").where("ticket_id", "in", [id, gone]).where("auto", "is not", null).execute()).toEqual([]);
  });

  it("a conversation from before this release: who answered last is in it; another one joins", async () => {
    const id = await open();
    await sim.db.insertInto("ticket_messages").values({ message_id: `tmg_old_${id}`.slice(0, 40), ticket_id: id, sender: "support", admin_id: anna.id, text: "Old answer", at: sim.clock.now }).execute();
    await ok(anna, id, "claim");
    expect(await thread(id)).toEqual(["rider", "support"]);
    await ok(anna, id, "leave");
    await ok(bo, id, "claim");
    expect(await thread(id)).toEqual(["rider", "support", "+Bo"]);
  });
});

describe("what the line is", () => {
  it("from support, the whole sentence in the person's language, the first name only; the staff read the same", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    const line = (await seen(id))[1]!;
    expect(line).toEqual({ messageId: expect.any(String), from: "support", auto: "support_joined", text: `Anna${LINE.sv}`, at: expect.any(String), adminName: "Anna", supportName: "Anna" });
    const staff = ((await anna.get(`/admin/tickets/${id}`)).body["messages"] as Json[])[1]!;
    expect(staff).toEqual({ messageId: line["messageId"], from: "support", auto: "support_joined", text: line["text"], at: line["at"], adminName: "Anna" });
    const d = await open(driver);
    await ok(anna, d, "claim");
    expect((await seen(d, driver))[1]!["text"]).toBe(`Anna${LINE.fr}`);
  });

  it("no first name: Movera Support, and never the last name", async () => {
    const id = await open();
    await ok(nobody, id, "claim");
    const line = (await seen(id))[1]!;
    expect(line["text"]).toBe(`Movera Support${LINE.sv}`);
    expect(line).not.toHaveProperty("supportName");
    expect(line).not.toHaveProperty("adminName");
    expect(JSON.stringify(line)).not.toContain("Lastname");
  });

  it("no answer: the clocks, the status, the unread marks, the last words and the place in the list stay; no notice", async () => {
    const id = await open();
    const row = async () => ((await owner.get("/admin/tickets?order=newest")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
    const own = async () => ((await rider.get("/support/tickets")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
    const [before, was, mine] = [await stored(id), await row(), await own()];
    await sim.advance(60);
    await ok(anna, id, "claim");
    expect(await thread(id)).toEqual(["rider", "+Anna"]);
    // A second line, so that the person has not opened the ticket since.
    await ok(owner, id, "claim");
    const after = await stored(id);
    for (const key of ["status", "waiting_since", "first_reply_at", "last_message_at", "solved_at"] as const) expect(after[key], key).toEqual(before[key]);
    const is = await row();
    for (const key of ["lastMessage", "lastMessageAt", "unreadForAdmin", "unreadCountForAdmin", "status", "late", "waitingSince"]) expect(is[key], key).toEqual(was[key]);
    const now = await own();
    for (const key of ["lastMessage", "lastMessageAt", "unread", "status"]) expect(now[key], key).toEqual(mine[key]);
    expect(now["unread"]).toBe(false);
    expect(await notices(id)).toBe(0);
  });

  it("the greeting support_took is on: the line first, then the greeting, then the answer", async () => {
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    const list = (s["autoMessages"] as Json[]).map((m) => ({ ...m, on: m["id"] === "support_took" }));
    expect((await owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"], autoMessages: list })).status).toBe(200);
    const id = await open();
    await ok(anna, id, "claim");
    expect(await thread(id)).toEqual(["rider", "+Anna", "support_took"]);
    const other = await open();
    await ok(anna, other, "reply", { text: "Hello." });
    expect(await thread(other)).toEqual(["rider", "+Anna", "support_took", "support"]);
    // Nobody can write the line's word into the list of automatic messages.
    const s2 = (await owner.get("/admin/support/settings?country=SE")).body;
    const own = { id: "mine", when: "support_joined", on: true, text: { sv: "a", fr: "b", en: "c" } };
    expect((await owner.put("/admin/support/settings", { country: "SE", expectedRev: s2["rev"], topics: s2["topics"], autoMessages: [own] })).status).toBe(400);
  });
});
