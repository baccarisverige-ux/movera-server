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
const alerted = async (id: string) => (await findCauses(sim.db, new Date(sim.clock.now.getTime() + 60_000))).filter((c) => c.key === `ticket_open:${id}`).map((c) => c.title.t);
const answer = (id: string, body: Json) => rider.post(`/support/tickets/${id}/solved`, body);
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
    expect(await alerted(id)).toEqual(["Safety ticket from {0}"]);
    const r = await row(id);
    expect([r.ai_state, r.waiting_since, r.priority]).toEqual(["thinking", r.created_at, "high"]);
    ai.next = [ASKS];
    await runAi(sim);
    const t = await read(id);
    expect([t["aiState"], texts(t, "ai")]).toEqual(["offered", [inDanger(ASKS.text!)]]);
    expect(await alerted(id)).toHaveLength(1);
  });
  it.each(Object.entries(DANGER))("a sentence of danger under another topic (%s)", async (_l, text) => {
    const id = await open({ text });
    expect(await alerted(id)).toHaveLength(1);
    ai.next = [FULL];
    await runAi(sim);
    const t = await read(id);
    expect([t["aiState"], texts(t, "ai")]).toEqual(["offered", [inDanger(FULL.text!)]]);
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
    // The number comes again only when he speaks of danger again; the question stays, and staff stay called.
    await rider.post(`/support/tickets/${id}/messages`, { text: "It was red" });
    await runAi(sim);
    t = await read(id);
    expect(texts(t, "ai")[2]).toBe(`${ASKS.text}\n\n${WORDS.wantPerson.en}`);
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
    const id = await open({ text: `${DANGER.en} ${++nr}` });
    expect((await row(id)).priority).toBe("normal");
  });
  it("the topic Safety set by staff: staff are called, the AI keeps it", async () => {
    ai.next = [FULL];
    const id = await open({});
    await runAi(sim);
    await owner.post(`/admin/tickets/${id}/topic`, { category: "safety" });
    // "Is your problem solved?" is no longer open: only staff end a chat with danger.
    expect((await row(id)).ai_state).toBe("talking");
    expect((await answer(id, { solved: true })).body["reason"]).toBe("ticket_not_asked");
    expect(await alerted(id)).toHaveLength(1);
  });
});

describe("a person takes over", () => {
  const danger = async () => {
    const id = await open({ text: `${DANGER.en} ${++nr}` });
    ai.next = [ASKS];
    await runAi(sim);
    return id;
  };
  const handed = async (id: string, reason: string, line: string[]) => {
    const r = await row(id);
    expect([r.ai_state, r.handed_reason, texts(await read(id), "ai_handed")]).toEqual(["handed", reason, line]);
    expect(await alerted(id)).toHaveLength(1);
  };
  it.each(["Yes", "ja!", "oui", "Yes please", "yes, I do", "Ja tack, gärna", "Oui, s'il vous plaît"])("he says %s to a person: at once, without the AI", async (text) => {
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
    expect((await row(id)).ai_state).toBe("offered");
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

describe("every road from the AI to a person shows the emergency number when danger was seen", () => {
  const say = (id: string, text: string) => rider.post(`/support/tickets/${id}/messages`, { text });
  /** What the server wrote, in order: which kind, and its words. */
  const wrote = async (id: string) => ((await read(id))["messages"] as Json[]).filter((m) => m["from"] === "support").map((m) => [m["auto"], m["text"]]);
  const NUMBER = ["emergency", LINE];
  const HANDED = ["ai_handed", WORDS.handOver.en];
  const worded = () => `${DANGER.en} ${++nr}`;

  it.each([
    ["failure", { fails: "error" as const }, []],
    ["refused key", { fails: "key" as const }, []],
    ["slow", { fails: "slow" as const }, []],
    ["text refused", { ...ASKS, text: "Go to a hospital." }, [HANDED]],
    ["does not know", { kind: "does_not_know" as const }, [HANDED]],
    ["wants a person", { kind: "wants_person" as const }, [["ai_handed", WORDS.understood.en]]],
    ["no fact", { ...FULL, facts: [] }, [HANDED]],
  ])("%s", async (_n, reply, line) => {
    for (const extra of [{ text: worded() }, { category: "safety" }]) {
      ai.next = [reply];
      const id = await open(extra);
      await runAi(sim);
      expect(await wrote(id)).toEqual([NUMBER, ...line]);
      expect((await row(id)).ai_state).toBe("handed");
      expect(await alerted(id)).toHaveLength(1);
    }
  });
  it("danger that only the AI saw, in an answer that may not be shown", async () => {
    ai.next = [{ ...ASKS, text: "Go to a hospital.", danger: true }];
    const id = await open({});
    await runAi(sim);
    expect(await wrote(id)).toEqual([NUMBER, HANDED]);
  });
  it("limit of answers, too long, late answer, switched off", async () => {
    const inside = async (then: (id: string) => Promise<unknown>) => {
      ai.next = [ASKS];
      const id = await open({});
      await runAi(sim);
      await then(id);
      return (await wrote(id)).slice(1);
    };
    await saveAi(owner, { limits: { ...LIMITS, answersPerTicket: 1 } });
    // The only allowed answer must be a full one.
    ai.next = [ASKS];
    const last = await open({ text: worded() });
    await runAi(sim);
    expect(await wrote(last)).toEqual([NUMBER, HANDED]);
    ai.next = [FULL];
    const used = await open({});
    await runAi(sim);
    await say(used, worded());
    expect((await wrote(used)).slice(1)).toEqual([NUMBER, HANDED]);
    await saveAi(owner, { limits: { ...LIMITS, maxMessageChars: 100 } });
    expect(await inside((id) => say(id, `${worded()} ${"a".repeat(100)}`))).toEqual([NUMBER, HANDED]);
    await saveAi(owner, { limits: LIMITS });
    expect(await inside(async (id) => {
      await say(id, worded());
      await chores(sim, new Date(sim.clock.now.getTime() + 60_000));
    })).toEqual([NUMBER]);
    expect(await inside(async (id) => {
      await say(id, worded());
      await saveAi(owner, { countries: { SE: false, FR: false, TN: false } });
      await chores(sim);
    })).toEqual([NUMBER]);
  });
  it("a chat that could not begin with the AI: the number, then today's chat", async () => {
    await saveAi(owner, { limits: { ...LIMITS, maxMessageChars: 100 } });
    const long = await open({ text: `${worded()} ${"a".repeat(100)}` });
    expect([(await row(long)).ai_state, await wrote(long)]).toEqual([null, [NUMBER]]);
    expect(await alerted(long)).toHaveLength(1);
    setSupportAi({ client: null, danger: LIST });
    expect(await wrote(await open({ category: "safety" }))).toEqual([NUMBER]);
    // Without danger, and where the AI is off: nothing is added.
    expect(await wrote(await open({}))).toEqual([]);
    setSupportAi({ client: ai, danger: LIST });
    await saveAi(owner, { countries: { SE: false, FR: false, TN: false } });
    expect(await wrote(await open({ category: "safety" }))).toEqual([]);
  });
  it("once per danger moment: not again when he was already shown it", async () => {
    ai.next = [ASKS, { kind: "does_not_know" }];
    const id = await open({ text: worded() });
    await runAi(sim);
    await say(id, "It was red");
    await runAi(sim);
    expect(await wrote(id)).toEqual([["ai", inDanger(ASKS.text!)], HANDED]);
  });
  it("the number is the server's own line: no name of the AI, and he is told of it", async () => {
    ai.next = [{ fails: "error" }];
    const id = await open({ text: worded() });
    await runAi(sim);
    const m = ((await read(id))["messages"] as Json[]).find((x) => x["auto"] === "emergency")!;
    expect("supportName" in m).toBe(false);
    const told = await sim.db.selectFrom("notifications").select(["kind", "data"]).where("subject_id", "=", (await row(id)).rider_id!).execute();
    expect(told.filter((n) => (n.data as Json)["ticketId"] === id)).toHaveLength(1);
  });
  it("what the AI is sent of its own answer has neither the server's line nor its question", async () => {
    ai.next = [ASKS, ASKS];
    const id = await open({ text: worded() });
    await runAi(sim);
    await say(id, "It was red");
    await runAi(sim);
    expect(ai.sent[1]!.request.lines.filter((l) => l.from === "ai")).toEqual([{ from: "ai", text: ASKS.text }]);
  });
});

describe("a chat with danger ends only when a staff member ends it", () => {
  it("a later full answer never asks whether it is solved, and Yes brings a person", async () => {
    ai.next = [ASKS, FULL];
    const id = await open({ text: `${DANGER.en} ${++nr}` });
    await runAi(sim);
    await rider.post(`/support/tickets/${id}/messages`, { text: "It was red" });
    await runAi(sim);
    const t = await read(id);
    expect([t["aiState"], texts(t, "ai")[1]]).toEqual(["offered", `${FULL.text}\n\n${WORDS.wantPerson.en}`]);
    expect((await answer(id, { solved: true })).body["reason"]).toBe("ticket_not_asked");
    await rider.post(`/support/tickets/${id}/messages`, { text: "Yes" });
    const r = await row(id);
    expect([r.status, r.ai_state, r.waiting_since === null]).toEqual(["open", "handed", false]);
  });
  it("stands in the staff's list, in the open counts and in the alert while the AI still has it", async () => {
    const counts = async () => (await anna.get("/admin/tickets?counts=true")).body["counts"]["rider"] as Json;
    const before = await counts();
    ai.next = [ASKS];
    const id = await open({ text: `${DANGER.en} ${++nr}` });
    for (const state of ["thinking", "offered"]) {
      const listed = ((await anna.get("/admin/tickets?status=open&limit=50&order=newest")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
      expect([listed["aiState"], listed["unreadForAdmin"], typeof listed["waitingSince"]]).toEqual([state, true, "string"]);
      const now = await counts();
      expect([now["open"], now["unread"]]).toEqual([before["open"] + 1, before["unread"] + 1]);
      expect(await alerted(id)).toHaveLength(1);
      await runAi(sim);
    }
  });
});

describe("the buttons under \"Do you want to talk to an agent?\"", () => {
  const offered = async (who: Rider | Driver = rider) => {
    ai.next = [ASKS];
    const id = await open({ text: `${DANGER.en} ${++nr}` }, who);
    await runAi(sim);
    return id;
  };
  it("Yes: his answer stands in the chat, and a person has it at once", async () => {
    const id = await offered();
    const res = await answer(id, { person: true });
    expect([res.status, res.body["aiState"]]).toEqual([200, "handed"]);
    expect((res.body["messages"] as Json[]).slice(-2)).toMatchObject([{ from: "rider", text: "Yes" }, { from: "support", auto: "ai_handed", text: WORDS.understood.en }]);
    expect((await row(id)).handed_reason).toBe("asked_person");
    expect((await answer(id, { person: true })).body["reason"]).toBe("ticket_not_asked");
  });
  it("No: his answer stands in the chat and the AI goes on; staff stay called", async () => {
    const id = await offered();
    ai.next = [ASKS];
    const res = await answer(id, { person: false });
    expect([res.status, res.body["aiState"]]).toEqual([200, "thinking"]);
    await runAi(sim);
    const t = await read(id);
    expect([t["aiState"], (t["messages"] as Json[]).at(-2)!["text"]]).toEqual(["offered", "No"]);
    expect(await alerted(id)).toHaveLength(1);
  });
  it("each answer belongs to its own question; exactly one of them", async () => {
    const id = await offered();
    expect((await answer(id, { solved: true })).body["reason"]).toBe("ticket_not_asked");
    expect((await answer(id, {})).status).toBe(400);
    expect((await answer(id, { solved: true, person: true })).status).toBe(400);
    ai.next = [FULL];
    const other = await open({});
    await runAi(sim);
    expect((await answer(other, { person: true })).body["reason"]).toBe("ticket_not_asked");
    expect((await row(other)).ai_state).toBe("asked");
  });
  it("a driver too", async () => {
    const id = await offered(driver);
    expect((await driver.post(`/support/tickets/${id}/solved`, { person: true })).body["aiState"]).toBe("handed");
  });
});
