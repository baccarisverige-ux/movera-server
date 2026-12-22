import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, Sim, type Admin, type Json, type Rider } from "../e2e/harness.js";

/**
 * Plan job 19, package S-now point 1: the time limits of a ticket without a zone are its own country's (the country is
 * stored on the ticket when it is opened), not Sweden's.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let french: Rider;
let swedish: Rider;
let owner: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-10-26T09:00:00Z") });
  swedish = await sim.rider(0);
  french = await sim.rider(2);
  owner = await sim.owner();
  // A number kept for fiction: the rider has never travelled, so the country comes from the phone.
  await sim.db.updateTable("riders").set({ phone: "+33199000001" }).where("rider_id", "=", french.id).execute();
  const s = (await owner.get("/admin/support/settings?country=FR")).body;
  const topics = (s["topics"] as Json[]).map((t) => (t["code"] === "help" ? { ...t, firstReplyMin: 7, solveHours: 3 } : t));
  const saved = await owner.put("/admin/support/settings", { country: "FR", expectedRev: s["rev"], topics, replies: s["replies"] });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

const limits = (t: Json) => ({
  reply: (Date.parse(t["firstReplyDueAt"]) - Date.parse(t["createdAt"])) / 60_000,
  solve: (Date.parse(t["solveDueAt"]) - Date.parse(t["createdAt"])) / 3_600_000,
});
async function openHelp(rider: Rider): Promise<string> {
  const res = await rider.post("/support/tickets", { category: "help", subject: "Help", text: "I need help." });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body).not.toHaveProperty("zoneId");
  return res.body["ticketId"] as string;
}

describe("time limits of a ticket without a zone", () => {
  it("a French ticket has the French limits, on the ticket and in the list", async () => {
    const id = await openHelp(french);
    expect(limits((await owner.get(`/admin/tickets/${id}`)).body)).toEqual({ reply: 7, solve: 3 });
    const row = ((await owner.get("/admin/tickets")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
    expect(limits(row)).toEqual({ reply: 7, solve: 3 });
    // 8 minutes later the first answer is late (Sweden's limit would still say no).
    await sim.advance(8 * 60);
    expect((await owner.get(`/admin/tickets/${id}`)).body["late"]).toMatchObject({ reply: true });
  });

  it("a Swedish ticket without a zone keeps the Swedish limits", async () => {
    const id = await openHelp(swedish);
    const se = ((await owner.get("/admin/support/settings?country=SE")).body["topics"] as Json[]).find((t) => t["code"] === "help")!;
    expect(limits((await owner.get(`/admin/tickets/${id}`)).body)).toEqual({ reply: se["firstReplyMin"], solve: se["solveHours"] });
  });
});
