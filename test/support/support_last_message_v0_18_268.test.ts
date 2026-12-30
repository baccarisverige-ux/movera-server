import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, Sim, type Admin, type Rider } from "../e2e/harness.js";

/**
 * Contract v0.18.268 (contract.json#supportDesk.lastWords; Rules plan/PRIORITY.md T24): each item of the person's own
 * ticket list, GET /support/tickets, carries SupportTicket.lastMessage, the newest message the person can see, in the
 * same shape as one message of GET /support/tickets/{ticketId}. No message = no lastMessage. Reading the list marks
 * nothing read. Person views only: GET /admin/tickets is not changed.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let other: Rider;
let agent: Admin;
let nr = 0;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  agent = await sim.admin("support");
  await sim.db.updateTable("admins").set({ first_name: "Bo" }).where("admin_id", "=", agent.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

type Item = Record<string, unknown> & { ticketId: string; lastMessage?: Record<string, unknown> };
const open = async (who: Rider, text = `Lost my bag ${++nr}`) =>
  (await who.post("/support/tickets", { category: "help", subject: "Lost item", text })).body["ticketId"] as string;
const list = async (who: Rider): Promise<Item[]> => (await who.get("/support/tickets?limit=50")).body["items"] as Item[];
const item = async (who: Rider, id: string) => (await list(who)).find((t) => t.ticketId === id);
const lastOfChat = async (who: Rider, id: string) => ((await who.get(`/support/tickets/${id}`)).body["messages"] as Record<string, unknown>[]).at(-1);

describe("GET /support/tickets: lastMessage", () => {
  it("the person's own first message, as in the chat", async () => {
    const id = await open(rider, "My bag is in the car");
    const got = await item(rider, id);
    expect(got?.lastMessage).toMatchObject({ from: "rider", text: "My bag is in the car" });
    expect(got?.lastMessage).toEqual(await lastOfChat(rider, id));
  });

  it("support's answer with the first name only (supportName), never the full name or an e-mail", async () => {
    const id = await open(rider);
    expect((await agent.post(`/admin/tickets/${id}/reply`, { text: "We are asking the driver." })).status).toBe(200);
    const last = (await item(rider, id))?.lastMessage;
    expect(last).toMatchObject({ from: "support", text: "We are asking the driver.", supportName: "Bo", adminName: "Bo" });
    expect(Object.keys(last ?? {}).sort()).toEqual(["adminName", "at", "from", "messageId", "supportName", "text"]);
    expect(JSON.stringify(last)).not.toMatch(/@|support admin/);
    expect(last).toEqual(await lastOfChat(rider, id));
  });

  it("an automatic message counts as the newest", async () => {
    const id = await open(rider);
    await sim.db.insertInto("ticket_messages").values({ message_id: `tmg_auto_lm_${nr}`, ticket_id: id, sender: "support", admin_id: null, text: "Thank you for waiting.", auto: "support_silent", at: sim.clock.now }).execute();
    const last = (await item(rider, id))?.lastMessage;
    expect(last).toMatchObject({ from: "support", text: "Thank you for waiting.", auto: "support_silent" });
    expect(last).not.toHaveProperty("supportName");
  });

  it("a ticket without a message has no lastMessage", async () => {
    const id = await open(rider);
    await sim.db.deleteFrom("ticket_messages").where("ticket_id", "=", id).execute();
    const got = await item(rider, id);
    expect(got).toBeDefined();
    expect(got).not.toHaveProperty("lastMessage");
  });

  it("only the person's own tickets; a hidden admin case is not listed; a visible one is", async () => {
    const theirs = await open(other, "Someone else's words");
    expect(await item(rider, theirs)).toBeUndefined();
    expect(JSON.stringify(await list(rider))).not.toContain("Someone else's words");
    const hidden = await open(rider, "Hidden case words");
    await sim.db.updateTable("support_tickets").set({ opened_by: "admin", visible_to_person: false }).where("ticket_id", "=", hidden).execute();
    expect(await item(rider, hidden)).toBeUndefined();
    expect(JSON.stringify(await list(rider))).not.toContain("Hidden case words");
    await sim.db.updateTable("support_tickets").set({ visible_to_person: true }).where("ticket_id", "=", hidden).execute();
    expect((await item(rider, hidden))?.lastMessage).toMatchObject({ text: "Hidden case words" });
  });

  it("reading the list marks nothing read; opening the ticket does", async () => {
    const id = await open(rider);
    await agent.post(`/admin/tickets/${id}/reply`, { text: "Found it." });
    expect(await item(rider, id)).toMatchObject({ unread: true, lastMessage: { text: "Found it." } });
    expect(await item(rider, id)).toMatchObject({ unread: true });
    await rider.get(`/support/tickets/${id}`);
    expect(await item(rider, id)).toMatchObject({ unread: false, lastMessage: { text: "Found it." } });
  });

  it("every item on a longer page has its own newest message", async () => {
    const ids = [await open(rider, "first words A"), await open(rider, "first words B")];
    await agent.post(`/admin/tickets/${ids[0]}/reply`, { text: "answer A" });
    const items = await list(rider);
    expect(items.find((t) => t.ticketId === ids[0])?.lastMessage).toMatchObject({ text: "answer A" });
    expect(items.find((t) => t.ticketId === ids[1])?.lastMessage).toMatchObject({ text: "first words B" });
  });

  it("the rest of the list item is as before (only lastMessage is added)", async () => {
    const id = await open(rider);
    const got = await item(rider, id);
    expect(Object.keys(got ?? {}).sort()).toEqual(["category", "createdAt", "lastMessage", "lastMessageAt", "openedBy", "origin", "priority", "riderId", "status", "subject", "ticketId", "unread", "unreadForAdmin", "updatedAt", "zoneId"].filter((k) => k in (got ?? {})).sort());
    expect(got).toHaveProperty("unreadForAdmin");
    expect(got).not.toHaveProperty("messages");
  });

  // Orbit repair 2026-12-29, join of the Support page (A3-3): T24 was written when GET /admin/tickets carried no
  // lastMessage. The Support page's contract 0.18.299 (contract.json#supportDesk.staffLastWords) gives the staff list
  // the same newest message, in the same shape. The two jobs meet here; the contract decides.
  it("GET /admin/tickets carries the same newest message (contract 0.18.299, the Support page)", async () => {
    const id = await open(rider);
    const items = (await agent.get("/admin/tickets?limit=100")).body["items"] as Item[];
    const row = items.find((t) => t.ticketId === id);
    expect(row).toBeDefined();
    expect(row?.lastMessage).toEqual((await item(rider, id))?.lastMessage);
  });
});
