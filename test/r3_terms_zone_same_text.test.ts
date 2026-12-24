import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sim, type Admin, type Rider } from "./e2e/harness.js";

/** R3 (route 43): when the zones with this number show the SAME text, one accept still counts in all of them. */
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

describe("terms accept, same text in two zones", () => {
  it("counts in both zones, as before", async () => {
    const text = { sv: "Samma", fr: "Même", en: "Same" };
    const a = await owner.post("/admin/content/legal/publish", { zoneIds: ["Z001", "Z003"], title: "Terms", text, reaccept: true });
    expect(a.status).toBe(200);
    const version = a.body["items"][0]["version"] as number;
    expect((await rider.post("/account/terms/accept", { contentVersion: version })).status).toBe(204);
    const zones = await sim.db.selectFrom("terms_acceptances").select("zone_id").where("subject_id", "=", rider.id).orderBy("zone_id").execute();
    expect(zones.map((z) => z.zone_id)).toEqual(["Z001", "Z003"]);
  });
});
