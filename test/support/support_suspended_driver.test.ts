import { afterAll, beforeAll, expect, it } from "vitest";
import { fakeOsrm, Sim, type Admin, type Driver } from "../e2e/harness.js";

/** Plan job 19, package S-now point 4: the server takes a suspended driver's support messages (the driver app relies on it). */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let driver: Driver;
let owner: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  driver = await sim.driver(1);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

it("a suspended driver opens a ticket, reads the answer and writes again, also after a new sign-in", async () => {
  const profile = (await driver.get("/driver/profile")).body;
  const off = await owner.post(`/admin/drivers/${driver.id}/status`, { expectedVersion: profile["version"], accountStatus: "suspended", note: "test" });
  expect(off.status, JSON.stringify(off.body)).toBe(200);
  expect((await driver.get("/support/topics")).status).toBe(200);
  const opened = await driver.post("/support/tickets", { category: "account", subject: "My account", text: "Why am I suspended?" });
  expect(opened.status, JSON.stringify(opened.body)).toBe(201);
  const id = opened.body["ticketId"] as string;
  expect((await owner.post(`/admin/tickets/${id}/reply`, { text: "We look at it." })).status).toBe(200);
  driver.session = await sim.signIn(driver.login, "driver");
  expect((await driver.get(`/support/tickets/${id}`)).body["messages"]).toMatchObject([{ from: "driver" }, { auto: "support_joined" }, { from: "support" }]);
  expect((await driver.post(`/support/tickets/${id}/messages`, { text: "Thank you." })).status).toBe(201);
});
