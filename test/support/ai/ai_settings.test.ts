import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setSupportAi } from "../../../src/support/ai/parts.js";
import { fakeOsrm, Sim, type Admin, type Json, type Rider } from "../../e2e/harness.js";
import { fakeAi, LIMITS, saveAi } from "./fake.js";

/** Contract 0.18.323 (contract.json#supportDesk.aiFirst.settings): the country switch, the model, the limits, the test list. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let owner: Admin;
let admin: Admin;
let one: Rider;
let two: Rider;
const OFF = { SE: false, FR: false, TN: false };

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  admin = await sim.admin("support");
  one = await sim.rider(0);
  two = await sim.rider(1);
});
afterAll(async () => {
  setSupportAi(null);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
  fakeAi();
  await sim.db.deleteFrom("support_ai_testers").execute();
  await saveAi(owner, { countries: OFF, limits: LIMITS });
});
const stateOf = async (who: Rider, text: string) => (await who.post("/support/tickets", { category: "help", subject: "Help", text })).body["aiState"];
const logged = async (action: string) => sim.db.selectFrom("admin_audit").select(["admin_id", "target_id", "detail"]).where("action", "=", action).orderBy("audit_id", "desc").executeTakeFirst();

describe("only a Super admin", () => {
  it("reads and writes; everybody else is refused", async () => {
    const put = { expectedRev: 1, countries: OFF, model: null, limits: null };
    for (const res of [await admin.get("/admin/support/ai"), await admin.put("/admin/support/ai", put), await admin.post("/admin/support/ai/testers", { person: "rider", personId: one.id }), await admin.post("/admin/support/ai/testers/remove", { person: "rider", personId: one.id })]) expect(res.status).toBe(403);
    expect((await one.get("/admin/support/ai")).status).toBe(403);
  });
});

describe("the switch", () => {
  it("is saved with its number, logged, and refused when somebody saved first", async () => {
    const before = (await owner.get("/admin/support/ai")).body;
    const saved = await saveAi(owner, { countries: { ...OFF, SE: true } });
    expect([saved["countries"], saved["rev"]]).toEqual([{ ...OFF, SE: true }, before["rev"] + 1]);
    expect((await owner.put("/admin/support/ai", { expectedRev: before["rev"], countries: OFF, model: null, limits: null })).status).toBe(409);
    expect(await logged("support.ai_settings")).toMatchObject({ admin_id: owner.id, detail: { before: { countries: OFF }, after: { countries: { ...OFF, SE: true } } } });
  });
  it.each([
    ["no model", { model: null }, "model"],
    ["no limits", { limits: null }, "limits"],
  ])("cannot go on with %s", async (_n, change, missing) => {
    const now = (await owner.get("/admin/support/ai")).body;
    const res = await owner.put("/admin/support/ai", { expectedRev: now["rev"], countries: { ...OFF, SE: true }, model: now["model"], limits: now["limits"], ...change });
    expect([res.status, res.body["reason"], res.body["details"]]).toEqual([409, "ai_not_ready", [missing]]);
  });
  it.each([["key", { client: null, danger: ["x"] }], ["danger_words", { client: { answer: async () => { throw new Error("no"); } }, danger: [] }]])("cannot go on without: %s", async (missing, parts) => {
    setSupportAi(parts);
    const now = (await owner.get("/admin/support/ai")).body;
    expect([now["ready"], now["missing"]]).toEqual([false, [missing]]);
    const res = await owner.put("/admin/support/ai", { expectedRev: now["rev"], countries: { ...OFF, SE: true }, model: now["model"], limits: now["limits"] });
    expect(res.body["reason"]).toBe("ai_not_ready");
  });
  it.each([
    ["an unknown model", { model: "some-model" }],
    ["an unknown country", { countries: { ...OFF, XX: true } }],
    ["a missing country", { countries: { SE: false } }],
    ["a limit of nothing", { limits: { ...LIMITS, answersPerTicket: 0 } }],
    ["a limit left out", { limits: { ...LIMITS, usdPerDay: undefined } }],
    ["the day above the month", { limits: { ...LIMITS, usdPerDay: 20, usdPerMonth: 10 } }],
  ])("refused: %s", async (_n, change) => {
    const now = (await owner.get("/admin/support/ai")).body;
    expect((await owner.put("/admin/support/ai", { expectedRev: now["rev"], countries: now["countries"], model: now["model"], limits: now["limits"], ...change })).status).toBe(400);
  });
  it("the old support settings page neither shows nor changes it", async () => {
    await saveAi(owner, { countries: { ...OFF, SE: true } });
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    expect((await owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"] })).status).toBe(200);
    expect((await owner.get("/admin/support/ai")).body["countries"]).toEqual({ ...OFF, SE: true });
    expect(JSON.stringify(s)).not.toContain("aiFirst");
  });
});

describe("the test list", () => {
  it("with every country off: the AI answers who is on it, and nobody else", async () => {
    const res = await owner.post("/admin/support/ai/testers", { person: "rider", personId: one.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["testers"]).toEqual([expect.objectContaining({ person: "rider", personId: one.id, addedBy: owner.id })]);
    expect(await logged("support.ai_tester_add")).toMatchObject({ admin_id: owner.id, target_id: one.id });
    expect(await stateOf(one, "Hello 1")).toBe("thinking");
    expect(await stateOf(two, "Hello 1")).toBeUndefined();
    const gone = await owner.post("/admin/support/ai/testers/remove", { person: "rider", personId: one.id });
    expect(gone.body["testers"]).toEqual([]);
    expect(await logged("support.ai_tester_remove")).toMatchObject({ admin_id: owner.id, target_id: one.id });
    expect(await stateOf(one, "Hello 2")).toBeUndefined();
  });
  it("twice is once; a person that does not exist is refused; no phone number and no name is kept", async () => {
    await owner.post("/admin/support/ai/testers", { person: "rider", personId: one.id });
    expect(((await owner.post("/admin/support/ai/testers", { person: "rider", personId: one.id })).body["testers"] as Json[])).toHaveLength(1);
    expect((await owner.post("/admin/support/ai/testers", { person: "rider", personId: "rdr_none" })).status).toBe(404);
    expect(Object.keys((await sim.db.selectFrom("support_ai_testers").selectAll().executeTakeFirstOrThrow())).sort()).toEqual(["added_at", "added_by", "person", "person_id"]);
  });
});
