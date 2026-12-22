import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Plan job 19, package S-now point 3: the safety net against double tickets. The same person sends the same subject and
 * text about the same ride again within 60 seconds with a NEW key (an app that lost the answer): the first ticket comes
 * back. The key itself still covers a resend with the same key.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let other: Rider;
let driver: Driver;
let owner: Admin;
let tripId: string;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-10-26T09:00:00Z") });
  rider = await sim.rider(0);
  other = await sim.rider(2);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  ({ tripId } = await bookAndAccept(sim, rider, driver));
  await drive(driver, tripId, "in_trip");
  expect((await driver.command(tripId, "complete")).status).toBe(200);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(120);
});

const body = { category: "help", subject: "Help", text: "I need help." };
async function open(who: Rider | Driver, extra: Json = {}): Promise<string> {
  const res = await who.post("/support/tickets", { ...body, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}

describe("the same ticket sent twice with two keys", () => {
  it("within 60 seconds: the first ticket comes back, with one message", async () => {
    const first = await open(rider);
    await sim.advance(50);
    const again = await rider.post("/support/tickets", body);
    expect(again.status).toBe(201);
    expect(again.body["ticketId"]).toBe(first);
    expect(again.body["messages"]).toHaveLength(1);
  });

  it("at the same moment: one ticket", async () => {
    const ids = await Promise.all([1, 2, 3, 4].map(() => open(rider)));
    expect(new Set(ids).size).toBe(1);
  });

  it("works for a driver and for a ticket about a ride", async () => {
    expect(await open(driver, { tripId })).toBe(await open(driver, { tripId }));
  });

  it("after 60 seconds it is a new ticket", async () => {
    const first = await open(rider);
    await sim.advance(61);
    expect(await open(rider)).not.toBe(first);
  });

  it("another text, subject, ride or person is a new ticket", async () => {
    const ids = [await open(rider), await open(rider, { text: "Something else." }), await open(rider, { subject: "Other" }), await open(rider, { tripId }), await open(other)];
    expect(new Set(ids).size).toBe(5);
  });

  it("another topic with the same subject and text is a new ticket", async () => {
    const first = await open(rider);
    await sim.advance(10);
    expect(await open(rider, { category: "other" })).not.toBe(first);
  });

  it("a safety ticket sent again is never folded into the first one", async () => {
    const first = await open(rider, { category: "safety" });
    await sim.advance(10);
    const again = await open(rider, { category: "safety" });
    expect(again).not.toBe(first);
    const ids = await Promise.all([1, 2].map(() => open(driver, { category: "safety", tripId })));
    expect(new Set(ids).size).toBe(2);
  });

  it("a first ticket that is solved takes no messages, so the person gets a new one", async () => {
    const first = await open(rider);
    expect((await owner.post(`/admin/tickets/${first}/solve`, {})).status).toBe(200);
    expect(await open(rider)).not.toBe(first);
  });
});
