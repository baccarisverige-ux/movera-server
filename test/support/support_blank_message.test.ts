import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, Sim, type Rider } from "../e2e/harness.js";

/** Plan job 19, package S-now point 2: a support message of only spaces is refused, on a new ticket and on an old one. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

const BLANK = " \n\t  ";
const ticket = { category: "help", subject: "Help", text: "I need help." };

describe("a message of only spaces", () => {
  it("is refused as the text or the subject of a new ticket; no ticket is made", async () => {
    for (const body of [{ ...ticket, text: BLANK }, { ...ticket, subject: BLANK }]) {
      const res = await rider.post("/support/tickets", body);
      expect(res.status).toBe(400);
      expect(res.body["reason"]).toBe("invalid_ticket_body");
    }
    expect((await rider.get("/support/tickets")).body["items"]).toHaveLength(0);
  });

  it("is refused on an open ticket; a real message is stored without the spaces around it", async () => {
    const opened = await rider.post("/support/tickets", { ...ticket, text: "  I need help.\n" });
    expect(opened.status).toBe(201);
    expect(opened.body["messages"]).toMatchObject([{ text: "I need help." }]);
    const path = `/support/tickets/${opened.body["ticketId"] as string}/messages`;
    expect((await rider.post(path, { text: BLANK })).status).toBe(400);
    const written = await rider.post(path, { text: " Line one\n\nLine two " });
    expect(written.status).toBe(201);
    expect(written.body["messages"]).toMatchObject([{ text: "I need help." }, { text: "Line one\n\nLine two" }]);
  });

  it("is refused as a staff answer; nothing is written and the person still waits; a real answer is stored trimmed", async () => {
    const id = (await rider.post("/support/tickets", { ...ticket, text: "Is anybody there?" })).body["ticketId"] as string;
    const admin = await sim.admin("support", ["Z001"]);
    await sim.db.updateTable("support_tickets").set({ zone_id: "Z001" }).where("ticket_id", "=", id).execute();
    for (const extra of [{}, { status: "resolved" }]) expect((await admin.post(`/admin/tickets/${id}/reply`, { text: BLANK, ...extra })).status).toBe(400);
    const row = await sim.db.selectFrom("support_tickets").select(["status", "waiting_since"]).where("ticket_id", "=", id).executeTakeFirstOrThrow();
    expect(row.status).toBe("open");
    expect(row.waiting_since).not.toBeNull();
    const said = await admin.post(`/admin/tickets/${id}/reply`, { text: "  Yes.\n" });
    expect(said.status).toBe(200);
    expect(said.body["messages"]).toMatchObject([{ text: "Is anybody there?" }, { auto: "support_joined" }, { text: "Yes." }]);
  });
  it("is refused as a staff answer or a finishing answer when it holds only invisible spaces; nothing is written", async () => {
    const id = (await rider.post("/support/tickets", { ...ticket, text: "Hello?" })).body["ticketId"] as string;
    const admin = await sim.admin("support", ["Z001"]);
    await sim.db.updateTable("support_tickets").set({ zone_id: "Z001" }).where("ticket_id", "=", id).execute();
    const INVISIBLE = " \u200B\u200C\u200D\u2060\u180E\uFEFF\u00A0 ";
    expect((await admin.post(`/admin/tickets/${id}/reply`, { text: INVISIBLE })).status).toBe(400);
    expect((await admin.post(`/admin/tickets/${id}/reply`, { text: INVISIBLE, status: "resolved" })).status).toBe(400);
    expect((await admin.post(`/admin/tickets/${id}/finish`, { text: INVISIBLE })).status).toBe(400);
    const row = await sim.db.selectFrom("support_tickets").select(["status", "waiting_since"]).where("ticket_id", "=", id).executeTakeFirstOrThrow();
    expect(row.status).toBe("open");
    expect(row.waiting_since).not.toBeNull();
    const messages = await sim.db.selectFrom("ticket_messages").select("sender").where("ticket_id", "=", id).execute();
    expect(messages.filter((m) => m.sender === "support")).toHaveLength(0);
    const said = await admin.post(`/admin/tickets/${id}/reply`, { text: "Yes \u200B." });
    expect(said.status).toBe(200);
  });
});
