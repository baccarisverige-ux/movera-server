import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sim, type Admin, type Rider } from "./e2e/harness.js";

/** Audit (read only): accepting zone A's terms must not count as accepting zone B's different terms. */
let sim: Sim;
let rider: Rider;
let owner: Admin;

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
});

describe("terms accept, two zones", () => {
  it("accepting the terms of zone Z001 does not record an accept of zone Z003's other text", async () => {
    const a = await owner.post("/admin/content/legal/publish", { zoneIds: ["Z001"], title: "Terms A", text: { sv: "A", fr: "A", en: "A" }, reaccept: true });
    const b = await owner.post("/admin/content/legal/publish", { zoneIds: ["Z003"], title: "Terms B", text: { sv: "B other", fr: "B other", en: "B other" }, reaccept: true });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const version = a.body["items"][0]["version"] as number;
    expect(b.body["items"][0]["version"]).toBe(version); // versions are counted per zone: both are 1
    // The rider saw only zone Z001's terms and accepts them.
    expect((await rider.post("/account/terms/accept", { contentVersion: version })).status).toBe(204);
    const inB = await sim.db.selectFrom("terms_acceptances").select("zone_id").where("subject_id", "=", rider.id).where("zone_id", "=", "Z003").execute();
    expect(inB, "an accept of text B that the rider never saw").toEqual([]);
  });
});
