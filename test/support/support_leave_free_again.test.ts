import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeOsrm, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * Owner 2026-12-27 ~19:57 local, question 31 a (Rules plan/PRIORITY.md A3-3 "QUESTION 31 a ANSWERED"): "when like he can
 * leave the chat and it goes back to the list, may someone else take it if he didn't finish." (1) Opening a chat only
 * SHOWS it, it is not taken. (2) Leaving a chat one took and did not finish puts it back in the list, free for another,
 * who can take it; read again (a page reload reads the list again from here), it is still free. Proof, no repair.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let anna: Admin;
let bo: Admin;
let nr = 0;

async function open(): Promise<string> {
  const res = await rider.post("/support/tickets", { category: "help", subject: `Leave ${++nr}`, text: "Help me" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}
async function ok(who: Admin, id: string, verb: string, body: Json = {}): Promise<Json> {
  await sim.advance(1);
  const res = await who.post(`/admin/tickets/${id}/${verb}`, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const listed = async (who: Admin, id: string) => ((await who.get("/admin/tickets?limit=100&order=newest")).body["items"] as Json[]).find((t) => t["ticketId"] === id);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  anna = await sim.admin("support");
  bo = await sim.admin("support");
  for (const [a, n] of [[anna, "Anna"], [bo, "Bo"]] as const) await sim.db.updateTable("admins").set({ first_name: n, name: `${n} Lastname` }).where("admin_id", "=", a.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
});

describe("question 31 a: a chat that is left goes back to the list, free for another", () => {
  it("opening only shows it: nobody holds it after two staff read it", async () => {
    const id = await open();
    expect((await anna.get(`/admin/tickets/${id}`)).status).toBe(200);
    expect((await bo.get(`/admin/tickets/${id}`)).status).toBe(200);
    expect(await listed(anna, id)).not.toHaveProperty("assignedTo");
    expect(await listed(bo, id)).toMatchObject({ canOpen: true });
  });

  it("taken by an answer, left unfinished: free in the list for the second staff member, who takes it and answers", async () => {
    const id = await open();
    expect(await ok(anna, id, "reply", { text: "Hello, I look at it." })).toMatchObject({ assignedTo: { adminId: anna.id } });
    expect(await listed(bo, id)).toMatchObject({ canOpen: false, assignedTo: { name: "Anna" } });
    const left = await ok(anna, id, "leave");
    expect(left).not.toHaveProperty("assignedTo");
    expect(left["status"]).not.toMatch(/resolved|closed/);
    // Read again, as after a page reload: still in the list, free, and the second staff member may open it.
    for (let i = 0; i < 2; i++) {
      const row = await listed(bo, id);
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty("assignedTo");
      expect(row).toMatchObject({ canOpen: true });
    }
    expect(await ok(bo, id, "claim")).toMatchObject({ assignedTo: { adminId: bo.id, name: "Bo" } });
    expect(await ok(bo, id, "reply", { text: "Bo here, I help you." })).toMatchObject({ assignedTo: { adminId: bo.id } });
    expect(await listed(anna, id)).toMatchObject({ canOpen: false, assignedTo: { name: "Bo" } });
  });

  it("taken by claim, left: the second staff member takes it with an answer alone", async () => {
    const id = await open();
    await ok(anna, id, "claim");
    await ok(anna, id, "leave");
    expect(await ok(bo, id, "reply", { text: "Bo here." })).toMatchObject({ assignedTo: { adminId: bo.id } });
  });
});
