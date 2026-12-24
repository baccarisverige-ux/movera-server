import { afterAll, beforeAll, expect, it } from "vitest";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import type { PushMessage, PushSender, SendResult } from "../../src/push/fcm.js";

/** Whole support conversation, both ways, over HTTP, for driver and rider. Only Google's sending is replaced. */
let sim: Sim; let osrm: Awaited<ReturnType<typeof fakeOsrm>>; let rider: Rider; let driver: Driver; let agent: Admin; let tripId: string;
const sent: PushMessage[] = [];
const sender = { send: async (m: PushMessage): Promise<SendResult> => { sent.push(m); return "sent"; } } as unknown as PushSender;
beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-10-26T09:00:00Z") });
  rider = await sim.rider(0); driver = await sim.driver(1, PLACES.nearSergels); agent = await sim.admin("support");
  await sim.db.updateTable("admins").set({ first_name: "Sara" }).where("admin_id", "=", agent.id).execute();
  ({ tripId } = await bookAndAccept(sim, rider, driver)); await drive(driver, tripId, "in_trip");
  expect((await driver.command(tripId, "complete")).status).toBe(200);
}, 60000);
afterAll(async () => { await sim.stop(); await osrm.close(); });

for (const who of ["driver", "rider"] as const) it(`${who}: writes, support reads and answers, push, reads, writes back, support sees it`, async () => {
  const me = who === "driver" ? driver : rider; const step = (s: string) => console.log(`OK ${who}: ${s}`);
  const mine = async (id: string) => (await me.get("/support/tickets")).body["items"].find((t: Json) => t["ticketId"] === id);
  const now = sim.clock.now;
  await sim.db.insertInto("push_devices").values({ token: `phone-${who}`, actor: who, subject_id: me.id, platform: "ios", provider: "fcm", created_at: now, updated_at: now, last_seen_at: now } as never).execute().catch(async () => {
    await sim.db.insertInto("push_devices").values({ token: `phone-${who}`, actor: who, subject_id: me.id, platform: "ios", provider: "fcm" } as never).execute(); });
  const topics = await me.get("/support/topics"); expect(topics.status).toBe(200);
  const opened = await me.post("/support/tickets", { tripId, category: "ride_dispute", subject: "Problem with a ride", text: `Hello from the ${who}` });
  expect(opened.status).toBe(201); const id = opened.body["ticketId"] as string; step("message with the ride is sent");
  const inbox = (await agent.get("/admin/tickets?status=open")).body["items"].find((t: Json) => t["ticketId"] === id);
  expect(inbox).toMatchObject({ tripId, unreadForAdmin: true }); step("support sees it as unread, with the trip number");
  const read = await agent.get(`/admin/tickets/${id}`); expect(read.body["messages"].some((m: Json) => m["text"] === `Hello from the ${who}`)).toBe(true); step("support reads the text");
  expect((await agent.get(`/admin/trips/${tripId}`)).status).toBe(200); step("support opens the trip");
  expect((await agent.post(`/admin/tickets/${id}/reply`, { text: "We help you." })).status).toBe(200); step("support answers");
  await new PushDispatcher(sim.db, sender, { clock: () => sim.clock.now, sleep: async () => {} }).sweep();
  const push = sent.find((m) => m.token === `phone-${who}` && m.data["kind"] === "support_reply");
  expect(push?.data["deepLink"]).toContain(id); step(`push handed over for the phone, opens ${push!.data["deepLink"]!.replace(id, "{ticket}")}`);
  expect((await mine(id))["unread"]).toBe(true); step("shown as unread in the list");
  const seen = await me.get(`/support/tickets/${id}`); expect(seen.body["messages"].at(-1)).toMatchObject({ from: "support", text: "We help you.", supportName: "Sara" }); step("reads the answer");
  expect((await mine(id))["unread"]).toBe(false); step("no longer unread");
  expect((await me.post(`/support/tickets/${id}/messages`, { text: "Thank you." })).status).toBe(201); step("writes back");
  const again = await agent.get(`/admin/tickets/${id}`); expect(again.body["messages"].at(-1)).toMatchObject({ from: who, text: "Thank you." }); expect(again.body["unreadForAdmin"]).toBe(true); step("support sees it, unread again");
  const stranger = who === "driver" ? rider : driver; expect((await stranger.get(`/support/tickets/${id}`)).status).toBe(404); step("nobody else can read it");
  expect((await agent.post(`/admin/tickets/${id}/solve`, {})).status).toBe(200); expect((await me.post(`/support/tickets/${id}/messages`, { text: "x" })).body["reason"]).toBe("ticket_solved"); step("closed conversation takes no more messages");
});
