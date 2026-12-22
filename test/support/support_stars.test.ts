import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, Sim, type Admin, type Rider } from "../e2e/harness.js";

/** Contract v0.18.231 (contract.json#supportDesk.feedback): stars 1-5 and an optional comment; the older form stays. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let agent: Admin;
let nr = 0;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  agent = await sim.admin("support");
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

async function finished(): Promise<string> {
  const id = (await rider.post("/support/tickets", { category: "help", subject: "Help", text: `Question ${++nr}` })).body["ticketId"] as string;
  expect((await rider.post(`/support/tickets/${id}/feedback`, { stars: 5 })).body["reason"]).toBe("ticket_not_solved");
  expect((await agent.post(`/admin/tickets/${id}/finish`, {})).status).toBe(200);
  return id;
}

describe("rating a finished conversation", () => {
  it.each([
    [{ stars: 4 }, { stars: 4, text: "" }],
    [{ stars: 1, text: " Slow " }, { stars: 1, text: "Slow" }],
    [{ text: "Good" }, { text: "Good" }],
  ])("%j: once; the admin sees it", async (body, want) => {
    const id = await finished();
    const given = await rider.post(`/support/tickets/${id}/feedback`, body);
    expect(given.status, JSON.stringify(given.body)).toBe(201);
    const { at, ...rest } = given.body["feedback"];
    expect(rest).toEqual(want);
    expect(typeof at).toBe("string");
    expect((await agent.get(`/admin/tickets/${id}`)).body["feedback"]).toMatchObject(want);
    expect((await rider.post(`/support/tickets/${id}/feedback`, { stars: 5, text: "again" })).body["reason"]).toBe("feedback_given");
  });

  it.each([{}, { stars: 0 }, { stars: 6 }, { stars: 2.5 }, { text: "  " }])("%j is refused", async (body) => {
    const id = await finished();
    const res = await rider.post(`/support/tickets/${id}/feedback`, body);
    expect(res.status).toBe(400);
    expect(res.body["reason"]).toBe("invalid_body");
  });
});
