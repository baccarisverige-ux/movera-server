import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TimerWorker } from "../../src/jobs/timers.js";
import { MOVERA_SEND, moveraSendHandler } from "../../src/support/moveraMessage.js";
import { schemaProblem } from "../../src/contract/schemas.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "./seed.js";

/**
 * The answer of a staff call that writes follows the reader's zones: a conversation is in it only when it is one of his
 * zones (contract.json#supportDesk). The message itself is sent as before.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
/** Role support, Z001 only. */
let one: Admin;
let driver: Driver;
let rider: Rider;
const WORDS = "words of the person";
const TITLE = "title of the conversation";

/** The driver works in these zones; his open Movera conversation is of the first one, with a message of his in it. */
async function conversation(zones: string[]): Promise<string> {
  await sim.db.updateTable("support_tickets").set({ status: "closed", waiting_since: null }).where("driver_id", "=", driver.id).execute();
  await sim.db.updateTable("drivers").set({ zone_ids: zones }).where("driver_id", "=", driver.id).execute();
  await sim.advance(5);
  const sent = await owner.post(`/admin/drivers/${driver.id}/message`, { text: "Hello", title: TITLE });
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  const id = sent.body["ticketId"] as string;
  expect((await driver.post(`/support/tickets/${id}/messages`, { text: WORDS })).status).toBe(201);
  await sim.advance(5);
  return id;
}
const write = (who: Admin, path: string, body: Json = { text: "Call us." }) => who.post(path, body);
const textsOf = async (id: string) => (await sim.db.selectFrom("ticket_messages").select("text").where("ticket_id", "=", id).where("auto", "is", null).orderBy("n").execute()).map((m) => m.text);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  driver = await sim.driver(1);
  rider = await sim.rider(0);
  owner = await sim.owner();
  one = await sim.admin("support", ["Z001"]);
}, 60_000);
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("a message to one driver", () => {
  it("his conversation is of another zone: the message is sent, the answer carries nothing of the conversation", async () => {
    const id = await conversation(["Z002", "Z001"]);
    await sim.db.updateTable("support_tickets").set({ feedback_text: WORDS, feedback_stars: 2, feedback_at: sim.clock.now }).where("ticket_id", "=", id).execute();
    const res = await write(one, `/admin/drivers/${driver.id}/message`);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ ticketId: id, driverId: driver.id, zoneId: "Z002", status: "open", subject: "" });
    expect(res.body).not.toHaveProperty("messages");
    expect(res.body).not.toHaveProperty("feedback");
    expect(JSON.stringify(res.body)).not.toContain(WORDS);
    expect(JSON.stringify(res.body)).not.toContain(TITLE);
    expect(schemaProblem("SupportTicket", res.body)).toBeNull();
    // Sent as before, and in the log.
    expect(await textsOf(id)).toEqual(["Hello", WORDS, "Call us."]);
    expect(await sim.db.selectFrom("admin_audit").select("detail").where("action", "=", "driver.message").where("admin_id", "=", one.id).execute()).toEqual([{ detail: { ticketId: id } }]);
    expect((await one.get(`/admin/tickets/${id}`)).body["reason"]).toBe("zone_out_of_scope");
  });

  it("the same request sent again gives the same answer", async () => {
    const id = await conversation(["Z002", "Z001"]);
    const key = "staff-message-answer-0001";
    const first = await one.send("POST", `/admin/drivers/${driver.id}/message`, { text: "Once." }, key);
    const again = await one.send("POST", `/admin/drivers/${driver.id}/message`, { text: "Once." }, key);
    expect([again.status, again.body]).toEqual([first.status, first.body]);
    expect(JSON.stringify(again.body)).not.toContain(WORDS);
    expect(await textsOf(id)).toEqual(["Hello", WORDS, "Once."]);
  });

  it("a conversation of another country without a zone: the same", async () => {
    const id = await conversation(["Z002", "Z001"]);
    await sim.db.updateTable("support_tickets").set({ zone_id: null, country: "FR" }).where("ticket_id", "=", id).execute();
    const res = await write(one, `/admin/drivers/${driver.id}/message`);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ ticketId: id, subject: "" });
    expect(res.body).not.toHaveProperty("messages");
  });

  it("of his own zone, or of his country without a zone, and for a Super admin: the whole conversation, as before", async () => {
    const mine = await conversation(["Z001", "Z002"]);
    const other = async (who: Admin) => (await write(who, `/admin/drivers/${driver.id}/message`)).body;
    const texts = (body: Json) => (body["messages"] as Json[]).map((m) => m["text"] as string);
    expect(await other(one)).toMatchObject({ ticketId: mine, subject: TITLE, zoneId: "Z001" });
    expect(texts(await other(one))).toContain(WORDS);
    await sim.db.updateTable("support_tickets").set({ zone_id: null, country: "SE" }).where("ticket_id", "=", mine).execute();
    expect(texts(await other(one))).toContain(WORDS);
    await conversation(["Z002", "Z001"]);
    const all = await other(owner);
    expect(all).toMatchObject({ subject: TITLE, zoneId: "Z002" });
    expect(texts(all)).toContain(WORDS);
  });
});

describe("the other staff calls that write to a person", () => {
  it("a message to a rider is always a new conversation: only his own message is in the answer", async () => {
    const trip = await insertTrip(sim.db, rider.id, { status: "completed", driverId: driver.id });
    await sim.db.updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "=", trip).execute();
    const open = (await rider.post("/support/tickets", { category: "help", subject: WORDS, text: WORDS })).body["ticketId"] as string;
    await sim.db.updateTable("support_tickets").set({ zone_id: "Z002" }).where("ticket_id", "=", open).execute();
    const res = await write(one, `/admin/riders/${rider.id}/message`);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body["ticketId"]).not.toBe(open);
    expect((res.body["messages"] as Json[]).map((m) => m["text"])).toEqual(["Call us."]);
    expect(JSON.stringify(res.body)).not.toContain(WORDS);
    expect(await textsOf(open)).toEqual([WORDS]);
  });

  it("a message to many: the answer and its status are an id and numbers", async () => {
    const id = await conversation(["Z002", "Z001"]);
    const res = await write(owner, "/admin/drivers/messages", { driverIds: [driver.id], title: "News", body: "New hours." });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    // Only a Super admin has the right to write to many (drivers.broadcast).
    expect((await write(one, "/admin/drivers/messages", { driverIds: [driver.id], title: "News", body: "New hours." })).body["reason"]).toBe("missing_permission");
    expect(Object.keys(res.body).sort()).toEqual(["queued", "sendId", "sentAt", "sentBy"]);
    await new TimerWorker(sim.db, { handlers: { [MOVERA_SEND]: moveraSendHandler }, logger: { warn: () => {}, error: () => {}, info: () => {} } as never, clock: () => sim.clock.now }).runDue();
    const status = await owner.get(`/admin/drivers/messages/${res.body["sendId"]}`);
    expect(status.status).toBe(200);
    expect(JSON.stringify(status.body)).not.toContain(WORDS);
    expect(JSON.stringify(status.body)).not.toContain(id);
  });

  it("a case opened from a ride: a ride of another zone is refused; of his own only his own words are in the answer", async () => {
    const body = { about: "driver", category: "help", subject: "Case", text: "For us." };
    const trip = await insertTrip(sim.db, rider.id, { status: "completed", driverId: driver.id });
    await sim.db.updateTable("trips").set({ zone_id: "Z002" }).where("trip_id", "=", trip).execute();
    const refused = await write(one, `/admin/trips/${trip}/case`, body);
    expect([refused.status, refused.body["reason"]]).toEqual([403, "zone_out_of_scope"]);
    await sim.db.updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "=", trip).execute();
    const made = await write(one, `/admin/trips/${trip}/case`, body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((made.body["messages"] as Json[]).map((m) => m["text"])).toEqual(["For us."]);
  });

  it("every command on a conversation of another zone is refused before it answers", async () => {
    const id = await conversation(["Z002", "Z001"]);
    const commands: [string, Json][] = [["reply", { text: "Hej" }], ["claim", {}], ["leave", {}], ["assign", { adminId: null, reason: "Free" }], ["topic", { category: "account" }], ["waiting", { waiting: true }], ["solve", {}], ["finish", {}], ["reopen", { reason: "Again" }], ["case", { reason: "Safety" }], ["close", {}]];
    for (const [verb, body] of commands) {
      const res = await write(one, `/admin/tickets/${id}/${verb}`, body);
      expect([res.status, res.body["reason"]], verb).toEqual([403, "zone_out_of_scope"]);
      expect(JSON.stringify(res.body), verb).not.toContain(WORDS);
    }
    expect(await textsOf(id)).toEqual(["Hello", WORDS]);
  });
});
