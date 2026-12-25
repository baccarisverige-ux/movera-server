import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract 0.18.299: (a) each item of the staff ticket list carries lastMessage, the ticket's newest message in the shape
 * of messages[] of GET /admin/tickets/{ticketId}; a private staff note is never in it. (b) a reopened ticket tells its
 * owner, once, the way an answer does.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let staff: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  staff = await sim.admin("support");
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

describe("(b) a reopened ticket tells its owner", () => {
  it.each(["rider", "driver"] as const)("a solved ticket of a %s, reopened: exactly one notice, in words that do not say 'answer'", async (kind) => {
    const who = kind === "rider" ? rider : driver;
    await sim.db.updateTable(kind === "rider" ? "riders" : "drivers").set({ language: "sv" } as never).where(kind === "rider" ? "rider_id" : "driver_id", "=" as never, who.id as never).execute();
    const id = await open(who, `Please look again (${kind}).`);
    expect((await staff.post(`/admin/tickets/${id}/solve`, {})).status).toBe(200);
    const before = await notices(who.id, id);
    expect((await staff.post(`/admin/tickets/${id}/reopen`, { reason: "PRIVATE reason" })).status).toBe(200);
    const added = (await notices(who.id, id)).slice(before.length);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ kind: "support_reply", title: "Meddelande från Movera", body: "Supporten har öppnat ditt ärende igen.", deep_link: kind === "rider" ? `movera://support/${id}` : `movera-driver://support/${id}` });
    expect((added[0]!.data as Json)["texts"]["body"]).toEqual({ sv: "Supporten har öppnat ditt ärende igen.", fr: "L'assistance a rouvert votre conversation.", en: "Support opened your conversation again." });
    expect(JSON.stringify(added)).not.toContain("PRIVATE");
    // Refused the second time (already open): no second notice.
    expect((await staff.post(`/admin/tickets/${id}/reopen`, { reason: "again" })).status).toBe(409);
    expect(await notices(who.id, id)).toHaveLength(before.length + 1);
  });

  it("a case the person cannot see: nobody is told", async () => {
    await sim.db.insertInto("support_tickets").values({ ticket_id: "tkt_hidden", opened_by: "admin", visible_to_person: false, rider_id: rider.id, driver_id: null, trip_id: null, zone_id: "Z001", country: "SE", category: "help", subject: "Hidden", priority: "normal", status: "resolved", created_at: sim.clock.now, updated_at: sim.clock.now, last_message_at: sim.clock.now }).execute();
    expect((await staff.post("/admin/tickets/tkt_hidden/reopen", { reason: "look" })).status).toBe(200);
    expect(await notices(rider.id, "tkt_hidden")).toEqual([]);
  });

  it("a ticket Movera opened (driver): the notice is a Movera message, as its answers are", async () => {
    expect((await staff.post(`/admin/drivers/${driver.id}/message`, { text: "Please send your new licence." })).status).toBeLessThan(300);
    const id = (await sim.db.selectFrom("support_tickets").select("ticket_id").where("driver_id", "=", driver.id).where("origin", "=", "movera").executeTakeFirstOrThrow()).ticket_id;
    expect((await staff.post(`/admin/tickets/${id}/reopen`, { reason: "already open" })).status).toBe(200);
    expect(await notices(driver.id, id)).toHaveLength(1);
    await sim.db.updateTable("support_tickets").set({ status: "closed" }).where("ticket_id", "=", id).execute();
    expect((await staff.post(`/admin/tickets/${id}/reopen`, { reason: "again" })).status).toBe(200);
    const all = await notices(driver.id, id);
    expect(all).toHaveLength(2);
    expect(all.filter((x) => x.body === "Supporten har öppnat ditt ärende igen.").map((x) => x.kind)).toEqual(["movera_message"]);
  });
});
