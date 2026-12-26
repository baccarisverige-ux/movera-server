import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setSupportAi } from "../../../src/support/ai/parts.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../../e2e/harness.js";
import { fakeAi, FakeAi, LIMITS, runAi, saveAi, WORD } from "./fake.js";

/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.beforeWriting): GET /support/topics says before the first message
 * whether the AI answers first. `agrees` writes at once afterwards: the read and the ticket must say the same.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let ai: FakeAi;
let nr = 0;
const YES = { answersFirst: true, name: "Movera AI assistant" };
const TOPICS = ["ride_dispute", "help", "lost_item", "payment", "account", "safety", "other"];
const OFF = { SE: false, FR: false, TN: false };
const said = async (who: Rider | Driver = rider): Promise<Json> => {
  const res = await who.get("/support/topics");
  expect(res.status).toBe(200);
  return res.body;
};
/** The whole answer: today's, and the field only for yes. Then he writes, and the AI has the chat or has not. */
async function agrees(yes: boolean, who: Rider | Driver = rider): Promise<void> {
  expect(await said(who)).toEqual({ country: "SE", topics: TOPICS, ...(yes ? { supportAi: YES } : {}) });
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text: `Question ${++nr}` });
  expect([res.status, res.body["aiState"]]).toEqual([201, yes ? "thinking" : undefined]);
}
const testers = (verb: string, personId: string) => owner.post(`/admin/support/ai/testers${verb}`, { person: "rider", personId });

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
});
afterAll(async () => {
  setSupportAi(null);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
  ai = fakeAi();
  await sim.db.deleteFrom("timers").where("kind", "=", "support_ai").execute();
  await sim.db.deleteFrom("support_ai_calls").execute();
  await sim.db.deleteFrom("support_ai_testers").execute();
  await saveAi(owner, { countries: { ...OFF, SE: true }, limits: LIMITS });
});

describe("yes", () => {
  it("a rider and a driver whose country is on", async () => {
    await agrees(true);
    await agrees(true, driver);
  });
  it("a person on the test list while every country is off; nobody else", async () => {
    await saveAi(owner, { countries: OFF });
    await testers("", rider.id);
    await agrees(true);
    await agrees(false, driver);
    await testers("/remove", rider.id);
    await agrees(false);
  });
  it("a paused rider", async () => {
    const paused = await sim.rider(2);
    const { version } = await sim.db.selectFrom("riders").select("version").where("rider_id", "=", paused.id).executeTakeFirstOrThrow();
    expect((await owner.post(`/admin/riders/${paused.id}/moderation`, { expectedVersion: version, level: "paused", pauseDays: 7, reason: "A reason" })).status).toBe(200);
    await agrees(true, paused);
  });
});

describe("no: today's answer, without a word why", () => {
  it("nothing was ever set, and the country off", async () => {
    await saveAi(owner, { countries: { SE: false, FR: true, TN: true } });
    await agrees(false);
    await agrees(false, driver);
    await sim.db.deleteFrom("support_ai_settings").execute();
    await agrees(false);
  });
  it("no key, no danger list", async () => {
    setSupportAi({ client: null, danger: [WORD] });
    await agrees(false);
    setSupportAi({ client: ai, danger: [] });
    await agrees(false);
  });
  it.each(["model", "limits"])("no %s", async (part) => {
    await sql`UPDATE support_ai_settings SET doc = doc - ${part}::text`.execute(sim.db);
    await agrees(false);
  });
  it("paused after errors; yes again after the pause", async () => {
    await saveAi(owner, { limits: { ...LIMITS, pauseAfterErrors: 1 } });
    ai.next = [{ fails: "error" }];
    await agrees(true);
    await runAi(sim);
    await agrees(false);
    await sim.advance(LIMITS.pauseMinutes * 60 + 60);
    await agrees(true);
  });
  it.each([["day", { usdPerDay: 10, usdPerMonth: 100 }, 10], ["month", { usdPerDay: 50, usdPerMonth: 100 }, 100]])("the money of the %s is used up", async (which, money, spent) => {
    await saveAi(owner, { limits: { ...LIMITS, ...money } });
    await agrees(true);
    // The month's money was spent on its first day, so today's limit is not what stops it.
    const first = new Date(Date.UTC(sim.clock.now.getUTCFullYear(), sim.clock.now.getUTCMonth(), 1));
    await sql`UPDATE support_ai_calls SET cost_microusd = ${spent * 1e6}, booked_at = ${which === "month" ? first : sim.clock.now}`.execute(sim.db);
    await agrees(false);
  });
  it("his own answers of the day; another person still yes", async () => {
    await saveAi(owner, { limits: { ...LIMITS, answersPerPersonDay: 1 } });
    await agrees(true);
    await agrees(false);
    await agrees(true, driver);
  });
});

describe("only a read", () => {
  it("books nothing, and does not wait while somebody holds the lock of the limits", async () => {
    await sim.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('support_ai_places'))`.execute(trx);
      expect((await said())["supportAi"]).toEqual(YES);
    });
    expect(await sim.db.selectFrom("support_ai_calls").select("call_id").execute()).toEqual([]);
    expect(await sim.db.selectFrom("timers").select("ref_id").where("kind", "=", "support_ai").execute()).toEqual([]);
    expect(ai.sent).toEqual([]);
  });
});
