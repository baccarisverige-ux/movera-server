import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract 0.18.299: (a) each item of the staff ticket list carries lastMessage, the ticket's newest message in the shape
 * of messages[] of GET /admin/tickets/{ticketId}; a private staff note is never in it. (b) one more moment in the list of automatic
 * messages, `reopened`: nothing is sent until staff write it and switch it on.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let staff: Admin;
let owner: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  staff = await sim.admin("support");
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(120);
});

async function open(who: Rider | Driver, text: string): Promise<string> {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}
async function listed(admin: Admin, id: string): Promise<Json | undefined> {
  const res = await admin.get("/admin/tickets?limit=50");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body["items"] as Json[]).find((t) => t["ticketId"] === id);
}
const newestOf = async (id: string) => ((await staff.get(`/admin/tickets/${id}`)).body["messages"] as Json[]).at(-1);
const notices = (subjectId: string, id: string) =>
  sim.db.selectFrom("notifications").select(["kind", "title", "body", "deep_link", "data"]).where("subject_id", "=", subjectId).where(sql<boolean>`data->>'ticketId' = ${id}`).orderBy("created_at").execute();

describe("(a) the staff list carries the last words", () => {
  it("the rider's message, exactly as the ticket itself shows it; then the rider's next one, then the answer", async () => {
    const id = await open(rider, "My bag is in the car.");
    const first = (await staff.get("/admin/tickets")).body["items"][0] as Json;
    expect(first["ticketId"]).toBe(id);
    expect(first["lastMessage"]).toMatchObject({ from: "rider", text: "My bag is in the car." });
    expect(first["lastMessage"]).toEqual(await newestOf(id));
    await sim.advance(5);
    await rider.post(`/support/tickets/${id}/messages`, { text: "It is a blue bag." });
    expect((await listed(staff, id))!["lastMessage"]).toMatchObject({ from: "rider", text: "It is a blue bag." });
    await sim.advance(5);
    expect((await staff.post(`/admin/tickets/${id}/reply`, { text: "We ask the driver." })).status).toBe(200);
    const last = (await listed(staff, id))!["lastMessage"];
    expect(last).toMatchObject({ from: "support", text: "We ask the driver." });
    expect(last).toEqual(await newestOf(id));
  });

  it("a private note written after it never replaces it and is nowhere in the list", async () => {
    const id = await open(rider, "I was charged twice.");
    const before = (await listed(staff, id))!["lastMessage"];
    expect(before).toMatchObject({ from: "rider", text: "I was charged twice." });
    await sim.advance(5);
    // A note is what staff write for each other when they solve or reopen: only in the audit log.
    expect((await staff.post(`/admin/tickets/${id}/solve`, { note: "PRIVATE NOTE one" })).status).toBe(200);
    expect((await staff.post(`/admin/tickets/${id}/reopen`, { reason: "PRIVATE NOTE two" })).status).toBe(200);
    const res = await staff.get("/admin/tickets?limit=50");
    expect((res.body["items"] as Json[]).find((t) => t["ticketId"] === id)!["lastMessage"]).toEqual(before);
    expect(JSON.stringify(res.body)).not.toContain("PRIVATE NOTE");
  });

  it("each ticket of the page has its own; a ticket without a message has none; the zone rule is unchanged", async () => {
    const one = await open(rider, "First ticket.");
    const two = await open(driver, "Second ticket.");
    await sim.db.updateTable("support_tickets").set({ zone_id: "Z001", country: "SE" }).where("ticket_id", "in", [one, two]).execute();
    expect((await listed(staff, one))!["lastMessage"]).toMatchObject({ from: "rider", text: "First ticket." });
    expect((await listed(staff, two))!["lastMessage"]).toMatchObject({ from: "driver", text: "Second ticket." });
    const france = await sim.admin("support", ["FR-PC"]);
    const theirs = await france.get("/admin/tickets?limit=50");
    expect(theirs.status).toBe(200);
    expect(JSON.stringify(theirs.body)).not.toContain("First ticket.");
    await sim.db.insertInto("support_tickets").values({ ticket_id: "tkt_no_words", opened_by: "admin", rider_id: rider.id, driver_id: null, trip_id: null, zone_id: "Z001", country: "SE", category: "help", subject: "Empty", priority: "normal", created_at: sim.clock.now, updated_at: sim.clock.now, last_message_at: sim.clock.now }).execute();
    expect(await listed(staff, "tkt_no_words")).toBeDefined();
    expect(await listed(staff, "tkt_no_words")).not.toHaveProperty("lastMessage");
  });
});

describe("(b) the automatic message `reopened`", () => {
  const TEXT = { sv: "Öppnat igen.", fr: "Rouvert.", en: "Opened again." };
  async function save(list: Json[]) {
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    return owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"], autoMessages: list });
  }
  const words = async (id: string) => ((await staff.get(`/admin/tickets/${id}`)).body["messages"] as Json[]).map((m) => m["auto"] ?? m["from"]);
  async function reopened(who: Rider | Driver, text: string) {
    const id = await open(who, text);
    expect((await staff.post(`/admin/tickets/${id}/solve`, {})).status).toBe(200);
    const before = (await notices(who.id, id)).length;
    expect((await staff.post(`/admin/tickets/${id}/reopen`, { reason: "PRIVATE reason" })).status).toBe(200);
    return { id, added: (await notices(who.id, id)).slice(before) };
  }

  it("not in the list, or in the list and off: a reopen writes nothing and tells nobody, as today", async () => {
    const none = await reopened(rider, "One");
    expect([await words(none.id), none.added]).toEqual([["rider"], []]);
    expect((await save([{ id: "reopened", when: "reopened", on: false, text: TEXT }])).status).toBe(200);
    const off = await reopened(rider, "Two");
    expect([await words(off.id), off.added]).toEqual([["rider"], []]);
  });

  it.each(["rider", "driver"] as const)("on: a %s gets the staff's own text once, as an automatic message, with one notice; the ticket still waits for an answer", async (kind) => {
    const who = kind === "rider" ? rider : driver;
    await sim.db.updateTable(kind === "rider" ? "riders" : "drivers").set({ language: "sv" } as never).where(kind === "rider" ? "rider_id" : "driver_id", "=" as never, who.id as never).execute();
    expect((await save([{ id: "reopened", when: "reopened", on: true, text: TEXT }])).status).toBe(200);
    const { id, added } = await reopened(who, `Please look again (${kind}).`);
    expect(await words(id)).toEqual([kind, "reopened"]);
    expect(added.map((x) => x.kind)).toEqual(["support_reply"]);
    const row = (await listed(staff, id))!;
    expect(row["lastMessage"]).toMatchObject({ from: "support", text: TEXT.sv, auto: "reopened" });
    expect(row["lastMessage"]).not.toHaveProperty("adminName");
    expect(row).toMatchObject({ status: "open", unreadForAdmin: true });
    expect(row).not.toHaveProperty("firstReplyAt");
    expect(JSON.stringify([added, row])).not.toContain("PRIVATE");
    // Already open: refused, nothing more.
    expect((await staff.post(`/admin/tickets/${id}/reopen`, { reason: "again" })).status).toBe(409);
    expect(await words(id)).toEqual([kind, "reopened"]);
  });

  it("a case the person cannot see: nothing written, nobody told; {name} and minutes are refused", async () => {
    await sim.db.insertInto("support_tickets").values({ ticket_id: "tkt_hidden", opened_by: "admin", visible_to_person: false, rider_id: rider.id, driver_id: null, trip_id: null, zone_id: "Z001", country: "SE", category: "help", subject: "Hidden", priority: "normal", status: "resolved", created_at: sim.clock.now, updated_at: sim.clock.now, last_message_at: sim.clock.now }).execute();
    // 0.18.308: it ended with no staff member on it, so only a Super admin opens and reopens it.
    expect((await staff.post("/admin/tickets/tkt_hidden/reopen", { reason: "look" })).status).toBe(403);
    expect((await owner.post("/admin/tickets/tkt_hidden/reopen", { reason: "look" })).status).toBe(200);
    expect(await words("tkt_hidden")).toEqual([]);
    expect(await notices(rider.id, "tkt_hidden")).toEqual([]);
    expect((await save([{ id: "reopened", when: "reopened", on: true, text: { ...TEXT, sv: "Hej {name}" } }])).body).toMatchObject({ reason: "auto_message_name_not_allowed" });
    expect((await save([{ id: "reopened", when: "reopened", on: true, minutes: 5, text: TEXT }])).body).toMatchObject({ reason: "auto_message_invalid" });
    expect((await save([{ id: "reopened", when: "finished", on: true, text: TEXT }])).body).toMatchObject({ reason: "auto_message_invalid" });
  });
});

describe("(c) the person's own list carries the last words (contract 0.18.268)", () => {
  it.each(["rider", "driver"] as const)("a %s: the newest message as the ticket itself shows it, the first name of staff only; reading the list reads nothing", async (side) => {
    const who = side === "rider" ? rider : driver;
    await sim.db.updateTable("admins").set({ first_name: "Anna", name: "Anna Lastname" }).where("admin_id", "=", staff.id).execute();
    const mine = async (id: string) => ((await who.get("/support/tickets")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
    const id = await open(who, "Hello, a question.");
    expect((await mine(id))["lastMessage"]).toMatchObject({ from: side, text: "Hello, a question." });
    await sim.advance(5);
    await staff.post(`/admin/tickets/${id}/reply`, { text: "Here is the answer." });
    const row = await mine(id);
    expect(row["lastMessage"]).toMatchObject({ from: "support", text: "Here is the answer.", supportName: "Anna", adminName: "Anna" });
    expect(JSON.stringify(row)).not.toContain("Lastname");
    // The list read marks nothing read; opening the ticket does.
    expect((await mine(id))["unread"]).toBe(true);
    expect(row["lastMessage"]).toEqual(((await who.get(`/support/tickets/${id}`)).body["messages"] as Json[]).at(-1));
    expect((await mine(id))["unread"]).toBe(false);
    for (const staffOnly of ["stage", "personErased", "unreadCountForAdmin", "trip"]) expect(row).not.toHaveProperty(staffOnly);
  });
});
