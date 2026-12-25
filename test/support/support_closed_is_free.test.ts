import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeOsrm, Sim, type Admin, type Rider } from "../e2e/harness.js";

/** Plan job 19, package S-now: closing a ticket ends the claim, as solving it does, so a colleague can reopen it. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let first: Admin;
let colleague: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  first = await sim.admin("support");
  colleague = await sim.admin("support");
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("a claimed ticket that ends", () => {
  it.each(["closed", "resolved"] as const)("answered with status %s: held by nobody; reopened by who took part, a colleague answers", async (status) => {
    const opened = await rider.post("/support/tickets", { category: "help", subject: "Help", text: `I need help (${status}).` });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const id = opened.body["ticketId"] as string;
    expect((await first.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
    const ended = await first.post(`/admin/tickets/${id}/reply`, { text: "Done.", status });
    expect(ended.body["status"]).toBe(status);
    expect(ended.body).not.toHaveProperty("assignedTo");
    // 0.18.308 (owner 2026-12-25): a colleague who took no part does not reopen it.
    expect((await colleague.post(`/admin/tickets/${id}/reopen`, { reason: "The rider called" })).body).toMatchObject({ reason: "ticket_held_by_other", details: ["ended"] });
    const reopened = await first.post(`/admin/tickets/${id}/reopen`, { reason: "The rider called" });
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    expect(reopened.body["status"]).toBe("open");
    expect((await colleague.post(`/admin/tickets/${id}/reply`, { text: "I help you." })).status).toBe(200);
  });
});
