/**
 * RED TEST by L (account 2, Fable 1), server main 2ae0a5f1, 24 Dec 2026. Fails on main today.
 * Put this file in movera-server test/e2e/ and run:  npx vitest run test/e2e/l_red_133.test.ts
 * R6 (route 133): a legal text with "accept again" AND an end date. After the end date the apps get no text to accept,
 * but booking and going online are still refused with terms_not_accepted: the zone stops.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;
beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, null);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
});

describe("R6: an expired legal text with re-accept never blocks what the apps cannot show", () => {
  it("after the end date: either the apps still get the legal text, or booking and going online are not refused for it", async () => {
    const text = { sv: "Hej", fr: "Bonjour", en: "Hello" };
    const pub = await owner.post(`/admin/content/legal/publish`, { zoneIds: ["Z001"], title: "Terms", text, reaccept: true, expiresAt: new Date(sim.clock.now.getTime() + 3_600_000).toISOString() } as Json);
    // A repair may also refuse this publish (legal with an end date): then the test is green here.
    if (pub.status !== 200) return;
    sim.clock.now = new Date(sim.clock.now.getTime() + 2 * 3_600_000);
    const slots = async (who: Rider | Driver, path: string) => ((await who.get(path)).body["items"] as Json[]).map((i) => i["slot"]);
    const riderSees = (await slots(rider, "/rider/content?zoneId=Z001")).includes("legal");
    const driverSees = (await slots(driver, "/driver/content?zoneId=Z001")).includes("legal");
    const quote = (await rider.quote({ categoryIds: ["economy"] })).body["quotes"][0];
    const book = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash" });
    const profile = (await driver.get("/driver/profile")).body;
    const online = await driver.post("/driver/availability", { expectedVersion: profile["version"], onlineStatus: "online", location: driver.fix(PLACES.nearSergels) });
    // Today: riderSees false, driverSees false, book 409 terms_not_accepted, online 409 terms_not_accepted.
    expect(riderSees || book.body["reason"] !== "terms_not_accepted", `rider sees legal: ${riderSees}, booking: ${book.status} ${book.body["reason"]}`).toBe(true);
    expect(driverSees || online.body["reason"] !== "terms_not_accepted", `driver sees legal: ${driverSees}, online: ${online.status} ${online.body["reason"]}`).toBe(true);
  });
});
