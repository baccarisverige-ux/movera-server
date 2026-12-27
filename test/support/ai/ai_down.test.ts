import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findCauses } from "../../../src/alerts/detector.js";
import { setSupportAi } from "../../../src/support/ai/parts.js";
import { fakeOsrm, Sim, type Admin, type Rider } from "../../e2e/harness.js";
import { ASKS, FakeAi, LIMITS, runAi, saveAi } from "./fake.js";

/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.down): when the AI does not work he notices nothing, so staff are
 * told: one alert of the kind system_health per country where it is on. It ends by itself at the first good answer.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let owner: Admin;
let ai: FakeAi;
let nr = 0;
const TITLE = "The support AI does not work: persons answer every chat";
const OFF = { SE: false, FR: false, TN: false };

const down = async () => (await findCauses(sim.db, sim.clock.now)).filter((c) => c.key.startsWith("system_health:support_ai:")).map((c) => [c.country, c.kind, c.title.t, c.detail?.t]);
const parts = (client: FakeAi | null) => setSupportAi({ client, danger: ["bomb*"], general: [{ id: "general_test", value: "A fact." }] });
async function chat(...said: FakeAi["next"]): Promise<void> {
  for (const s of said) {
    await sim.advance(5);
    ai.next = [s];
    expect((await rider.post("/support/tickets", { category: "help", subject: "Help", text: `Question ${++nr}` })).status).toBe(201);
    await runAi(sim);
  }
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  owner = await sim.owner();
});
afterAll(async () => {
  setSupportAi(null);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  ai = new FakeAi();
  parts(ai);
  await sim.db.deleteFrom("support_ai_calls").execute();
  await saveAi(owner, { countries: { ...OFF, SE: true, FR: true }, limits: { ...LIMITS, pauseAfterErrors: 3 } });
});

describe("staff see that the AI is down", () => {
  it("nothing while it works, and nothing before the first chat", async () => {
    expect(await down()).toEqual([]);
    await chat(ASKS);
    expect(await down()).toEqual([]);
  });
  it.each([["key", "Reason: the key"], ["credits", "Reason: no credits"]] as const)("%s: at the first call, for each country where it is on; over at the first good answer", async (fails, detail) => {
    await chat({ fails });
    expect((await down()).sort()).toEqual([["FR", "system_health", TITLE, detail], ["SE", "system_health", TITLE, detail]]);
    await chat(ASKS);
    expect(await down()).toEqual([]);
  });
  it.each([["slow", "Reason: too slow"], ["error", "Reason: an error"], ["form", "Reason: an error"]] as const)("%s: after as many in a row as pause the AI, not after one", async (fails, detail) => {
    await chat({ fails }, { fails });
    expect(await down()).toEqual([]);
    await chat({ fails });
    expect((await down()).map((c) => c[3])).toEqual([detail, detail]);
  });
  it("the key is missing", async () => {
    parts(null);
    expect((await down()).map((c) => c[3])).toEqual(["Reason: the key", "Reason: the key"]);
  });
  it("the danger list is missing", async () => {
    setSupportAi({ client: ai, danger: [] });
    expect((await down()).map((c) => c[3])).toEqual(["Reason: a setting is missing", "Reason: a setting is missing"]);
  });
  it("the money of the day is used up; over the next day", async () => {
    await chat(ASKS);
    await sim.db.updateTable("support_ai_calls").set({ cost_microusd: 1_000_000_000 }).execute();
    expect((await down()).map((c) => c[3])).toEqual(["Reason: the money is used up", "Reason: the money is used up"]);
    expect((await findCauses(sim.db, new Date(sim.clock.now.getTime() + 86_400_000))).filter((c) => c.key.includes("support_ai"))).toEqual([]);
  });
  it("off everywhere and nobody on the test list: never; only a test person: it is told", async () => {
    await saveAi(owner, { countries: OFF });
    parts(null);
    expect(await down()).toEqual([]);
    parts(ai);
    const id = (await sim.db.selectFrom("riders").select("rider_id").executeTakeFirstOrThrow()).rider_id;
    expect((await owner.post("/admin/support/ai/testers", { person: "rider", personId: id })).status).toBe(200);
    parts(null);
    expect((await down()).length).toBeGreaterThan(0);
    await owner.post("/admin/support/ai/testers/remove", { person: "rider", personId: id });
  });
});
