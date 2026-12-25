import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findCauses } from "../../../src/alerts/detector.js";
import { setSupportAi } from "../../../src/support/ai/parts.js";
import { wrongWithText } from "../../../src/support/ai/textChecks.js";
import { emergencyLine, WORDS } from "../../../src/support/ai/words.js";
import { EMERGENCY_DEFAULTS } from "../../../src/config/emergencyNumbers.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../../e2e/harness.js";
import { ASKS, chores, FakeAi, FULL, LIMITS, runAi, saveAi } from "./fake.js";

/**
 * Contract 0.18.323 (contract.json#supportDesk.aiFirst.danger), owner 2026-12-25 "AI always first ! When user Ask for
 * humain then humain take it": also in danger the AI answers first. The server, not the AI, puts the emergency number in
 * front, asks if he wants a person, and calls staff at once.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let anna: Admin;
let ai: FakeAi;
let nr = 0;
/** One sentence for each language; the real list waits for the owner. */
const DANGER = { sv: "Föraren hotade mig", fr: "Le chauffeur m'a menacé", en: "The driver threatened me" };
const LIST = ["hota*", "menac*", "threaten*"];

const open = async (extra: Json, who: Rider | Driver = rider): Promise<string> => {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text: `Question ${++nr}`, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
};
const read = async (id: string) => (await rider.get(`/support/tickets/${id}`)).body;
const row = (id: string) => sim.db.selectFrom("support_tickets").selectAll().where("ticket_id", "=", id).executeTakeFirstOrThrow();
const texts = (t: Json, auto: string) => (t["messages"] as Json[]).filter((m) => m["auto"] === auto).map((m) => m["text"] as string);
const alerted = async (id: string) => (await findCauses(sim.db, new Date(sim.clock.now.getTime() + 60_000))).filter((c) => c.key === `ticket_open:${id}`).map((c) => c.title.text ?? c.title);
const LINE = "Call 112 now\nIf someone is hurt or in danger, call emergency services.";

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  anna = await sim.admin("support");
  await sim.db.updateTable("riders").set({ language: "en" }).execute();
  await sim.db.updateTable("drivers").set({ language: "en" }).execute();
});
afterAll(async () => {
  setSupportAi(null);
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
  ai = new FakeAi();
  setSupportAi({ client: ai, danger: LIST, general: [{ id: "general_test", value: "A fact for the tests." }] });
  await sim.db.deleteFrom("timers").where("kind", "=", "support_ai").execute();
  await sim.db.deleteFrom("support_ai_calls").execute();
  await saveAi(owner, { countries: { SE: true, FR: false, TN: false }, limits: LIMITS });
});

/** The answer in danger: the emergency number first, the AI's text, the server's question; no Yes / No. */
const inDanger = (text: string) => `${LINE}\n\n${text}\n\n${WORDS.wantPerson.en}`;

describe("the words", () => {
  it("the country's own numbers, in his language", () => {
    expect(emergencyLine(EMERGENCY_DEFAULTS["SE"]!, "sv")).toBe("Ring 112 nu\nOm någon är skadad eller i fara, ring räddningstjänsten.");
    expect(emergencyLine(EMERGENCY_DEFAULTS["FR"]!, "fr")).toBe("Appelez le 112 maintenant\nSi quelqu'un est blessé ou en danger, appelez les secours.");
    expect(emergencyLine(EMERGENCY_DEFAULTS["TN"]!, "fr")).toBe("Appelez le 197 maintenant\nSi quelqu'un est blessé ou en danger, appelez les secours.\nSAMU (ambulance) : 190");
  });
});

describe("the AI answers first, with the emergency number in front", () => {
  it("topic Safety: staff are called at once, as today, and the AI answers", async () => {
    const id = await open({ category: "safety" });
    expect(await alerted(id)).toEqual(["Safety ticket from {0}"].map(() => expect.anything()));
    const r = await row(id);
    expect([r.ai_state, r.waiting_since, r.priority]).toEqual(["thinking", r.created_at, "high"]);
    ai.next = [ASKS];
    await runAi(sim);
    const t = await read(id);
    expect([t["aiState"], texts(t, "ai")]).toEqual(["talking", [inDanger(ASKS.text!)]]);
    expect(await alerted(id)).toHaveLength(1);
  });
  it.each(Object.entries(DANGER))("a sentence of danger under another topic (%s)", async (_l, text) => {
    const id = await open({ text });
    expect(await alerted(id)).toHaveLength(1);
    ai.next = [FULL];
    await runAi(sim);
    const t = await read(id);
    expect([t["aiState"], texts(t, "ai")]).toEqual(["talking", [inDanger(FULL.text!)]]);
  });
  it("in the subject, and from a driver", async () => {
    for (const id of [await open({ subject: DANGER.en }), await open({ text: DANGER.sv }, driver)]) expect(await alerted(id)).toHaveLength(1);
  });
  it("in a later message, also when he writes one more before the answer: staff are called then", async () => {
    const id = await open({});
    ai.next = [ASKS, ASKS, ASKS];
    await runAi(sim);
    expect(await alerted(id)).toEqual([]);
    await rider.post(`/support/tickets/${id}/messages`, { text: DANGER.en });
    expect(await alerted(id)).toHaveLength(1);
    await rider.post(`/support/tickets/${id}/messages`, { text: "Yesterday" });
    await runAi(sim);
    let t = await read(id);
    expect(texts(t, "ai")).toEqual([ASKS.text, inDanger(ASKS.text!)]);
    // The next answer has the line only when he speaks of danger again; staff stay called.
    await rider.post(`/support/tickets/${id}/messages`, { text: "It was red" });
    await runAi(sim);
    t = await read(id);
    expect(texts(t, "ai")[2]).toBe(ASKS.text);
    expect(await alerted(id)).toHaveLength(1);
  });
  it("the AI's own sign of danger counts as a word of the list", async () => {
    ai.next = [{ ...ASKS, danger: true }];
    const id = await open({});
    expect(await alerted(id)).toEqual([]);
    await runAi(sim);
    expect(texts(await read(id), "ai")).toEqual([inDanger(ASKS.text!)]);
    expect(await alerted(id)).toHaveLength(1);
  });
  it("the place in the staff list is not changed for another topic", async () => {
    const id = await open({ text: DANGER.en });
    expect((await row(id)).priority).toBe("normal");
  });
  it("the topic Safety set by staff: staff are called, the AI keeps it", async () => {
    ai.next = [FULL];
    const id = await open({});
    await runAi(sim);
    await owner.post(`/admin/tickets/${id}/topic`, { category: "safety" });
    expect((await row(id)).ai_state).toBe("asked");
    expect(await alerted(id)).toHaveLength(1);
  });
});

describe("a person takes over", () => {
  const danger = async () => {
    const id = await open({ text: DANGER.en });
    ai.next = [ASKS];
    await runAi(sim);
    return id;
  };
  const handed = async (id: string, reason: string, line: string[]) => {
    const r = await row(id);
    expect([r.ai_state, r.handed_reason, texts(await read(id), "ai_handed")]).toEqual(["handed", reason, line]);
    expect(await alerted(id)).toHaveLength(1);
  };
  it.each(["Yes", "ja!", "oui"])("he says %s to a person: at once, without the AI", async (text) => {
    const id = await danger();
    await rider.post(`/support/tickets/${id}/messages`, { text });
    await handed(id, "asked_person", [WORDS.understood.en]);
    expect(ai.sent).toHaveLength(1);
  });
  it("he says No: the AI goes on", async () => {
    const id = await danger();
    ai.next = [ASKS];
    await rider.post(`/support/tickets/${id}/messages`, { text: "No" });
    await runAi(sim);
    expect((await row(id)).ai_state).toBe("talking");
  });
  it("he asks for a person in his own words", async () => {
    ai.next = [{ kind: "wants_person" }];
    const id = await open({ category: "safety" });
    await runAi(sim);
    await handed(id, "asked_person", [WORDS.understood.en]);
  });
  it("staff write in the middle: the AI stops, its answer is thrown away", async () => {
    const id = await open({ category: "safety" });
    ai.next = [async () => {
      expect((await anna.post(`/admin/tickets/${id}/reply`, { text: "Are you safe?" })).status).toBe(200);
      return ASKS;
    }];
    await runAi(sim);
    const t = await read(id);
    expect([(await row(id)).ai_state, texts(t, "ai")]).toEqual(["handed", []]);
  });
  it("the AI does not work: today's chat, staff were already called", async () => {
    ai.next = [{ fails: "error" }];
    const id = await open({ category: "safety" });
    const before = await alerted(id);
    await runAi(sim);
    expect(await alerted(id)).toEqual(before);
    await handed(id, "error", []);
  });
  it("a chat with danger is never closed by silence: staff were called and have not answered", async () => {
    const id = await danger();
    await chores(sim, new Date(sim.clock.now.getTime() + 25 * 3_600_000));
    expect((await row(id)).status).toBe("open");
  });
  it("no automatic 'support is silent' message while the AI has it", async () => {
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    const list = (s["autoMessages"] as Json[]).map((m) => ({ ...m, on: m["when"] === "support_silent" }));
    expect((await owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"], autoMessages: list })).status).toBe(200);
    const id = await danger();
    await chores(sim, new Date(sim.clock.now.getTime() + 5 * 3_600_000));
    expect(texts(await read(id), "support_silent")).toEqual([]);
  });
});

describe("the AI gives no advice of its own on injuries, violence or medicine", () => {
  it.each(["Go to a hospital.", "Press on the wound.", "You should take a painkiller.", "Call the police.", "Try to run away from him.", "Åk till en läkare.", "Lägg tryck på såret.", "Ring polisen.", "Ta en värktablett.", "Allez à l'hôpital.", "Appelez la police.", "Prenez un médicament.", "Appuyez sur la plaie."])("not shown: %s", (text) => {
    expect(wrongWithText(text, "")).toBe("advice");
  });
  it("then a person", async () => {
    ai.next = [{ ...ASKS, text: "Go to a hospital." }];
    const id = await open({ category: "safety" });
    await runAi(sim);
    expect((await row(id)).handed_reason).toBe("text_refused");
  });
});
