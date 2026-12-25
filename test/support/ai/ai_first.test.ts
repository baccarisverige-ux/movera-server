import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findCauses } from "../../../src/alerts/detector.js";
import { setSupportAi } from "../../../src/support/ai/parts.js";
import { WORDS } from "../../../src/support/ai/words.js";
import { fakeOsrm, newKey, Sim, type Admin, type Driver, type Json, type Rider } from "../../e2e/harness.js";
import { ASKS, chores, fakeAi, FakeAi, FULL, LIMITS, runAi, saveAi, WORD } from "./fake.js";

/** Contract 0.18.323 (contract.json#supportDesk.aiFirst): the AI answers first in the support chat, a person after. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let anna: Admin;
let ai: FakeAi;
let nr = 0;

const open = async (who: Rider | Driver = rider, extra: Json = {}): Promise<string> => {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text: `Question number ${++nr}`, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
};
const read = async (id: string, who: Rider | Driver = rider) => (await who.get(`/support/tickets/${id}`)).body;
const staff = async (id: string) => (await owner.get(`/admin/tickets/${id}`)).body;
const row = (id: string) => sim.db.selectFrom("support_tickets").selectAll().where("ticket_id", "=", id).executeTakeFirstOrThrow();
const write = (id: string, text: string, who: Rider | Driver = rider) => who.post(`/support/tickets/${id}/messages`, { text });
const solved = (id: string, yes: boolean, who: Rider | Driver = rider) => who.post(`/support/tickets/${id}/solved`, { solved: yes });
const writers = (t: Json) => (t["messages"] as Json[]).map((m) => m["auto"] ?? m["from"]);
const lines = (t: Json) => (t["messages"] as Json[]).filter((m) => m["auto"] === "ai_handed").map((m) => m["text"]);
const calls = (id: string) => sim.db.selectFrom("support_ai_calls").selectAll().where("ticket_id", "=", id).orderBy("message_n").execute();
/** A chat the AI has just answered in full. */
async function asked(who: Rider | Driver = rider): Promise<string> {
  ai.next = [FULL];
  const id = await open(who);
  await runAi(sim);
  expect((await read(id, who))["aiState"]).toBe("asked");
  return id;
}
/** A person has it: once, with one line, and staff are called from now on. */
async function expectHanded(id: string, reason: string, line: string = WORDS.handOver.en) {
  const t = await staff(id);
  expect([t["aiState"], t["handedReason"], t["status"], lines(t)]).toEqual(["handed", reason, "open", [line]]);
  expect((await row(id)).waiting_since).not.toBeNull();
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  anna = await sim.admin("support");
  await sim.db.updateTable("riders").set({ language: "en" }).execute();
  await sim.db.updateTable("drivers").set({ language: "en" }).execute();
  await sim.db.updateTable("admins").set({ first_name: "Anna" }).where("admin_id", "=", anna.id).execute();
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
  await saveAi(owner, { countries: { SE: true, FR: false, TN: false }, limits: LIMITS });
});

describe("1. off is as today", () => {
  const asToday = async (id: string, who: Rider | Driver = rider) => {
    const t = await read(id, who);
    expect(writers(t)).toEqual([who === rider ? "rider" : "driver"]);
    expect("aiState" in t).toBe(false);
    const r = await row(id);
    expect([r.ai_state, r.handed_at, r.handed_reason]).toEqual([null, null, null]);
    expect(r.waiting_since).toEqual(r.created_at);
    expect(await runAi(sim)).toBe(0);
    expect(ai.sent).toEqual([]);
  };
  it("the settings start with every country off, no model, no limits, nobody on the test list", async () => {
    await sim.db.deleteFrom("support_ai_settings").execute();
    expect((await owner.get("/admin/support/ai")).body).toMatchObject({ countries: { SE: false, FR: false, TN: false }, model: null, limits: null, testers: [], ready: false });
    await asToday(await open());
  });
  it("the country off", async () => {
    await saveAi(owner, { countries: { SE: false, FR: true, TN: true } });
    await asToday(await open());
    await asToday(await open(driver), driver);
  });
  it("no key on the server", async () => {
    setSupportAi({ client: null, danger: [WORD] });
    await asToday(await open());
  });
  it("no list of danger words", async () => {
    setSupportAi({ client: ai, danger: [] });
    await asToday(await open());
  });
  it("a chat that began without the AI stays without it when the switch goes on", async () => {
    await saveAi(owner, { countries: { SE: false, FR: false, TN: false } });
    const id = await open();
    await saveAi(owner, { countries: { SE: true, FR: false, TN: false } });
    expect((await write(id, "Hello?")).status).toBe(201);
    expect((await row(id)).ai_state).toBeNull();
    expect(await runAi(sim)).toBe(0);
  });
});

describe("2. the talk", () => {
  it("the AI asks first, answers in full, then asks if it is solved; staff are not called", async () => {
    const id = await open();
    expect((await read(id))["aiState"]).toBe("thinking");
    ai.next = [ASKS, FULL];
    await runAi(sim);
    let t = await read(id);
    expect([t["aiState"], writers(t)]).toEqual(["talking", ["rider", "ai"]]);
    expect((t["messages"] as Json[])[1]).toMatchObject({ from: "support", auto: "ai", text: "Did you wait for the car?", supportName: "Movera AI assistant" });
    await sim.advance(5);
    t = (await write(id, "No, I did not")).body;
    expect(t["aiState"]).toBe("thinking");
    await runAi(sim);
    t = await read(id);
    expect([t["aiState"], writers(t)]).toEqual(["asked", ["rider", "ai", "rider", "ai"]]);
    expect((t["messages"] as Json[])[3]!["text"]).toBe(`${FULL.text}\n\n${WORDS.question.en}`);
    const r = await row(id);
    expect([r.status, r.waiting_since, r.assigned_admin_id, r.first_reply_at]).toEqual(["open", null, null, null]);
    expect((await staff(id))["unreadForAdmin"]).toBe(false);
    // The second question is sent with the talk so far, without the server's own question.
    expect(ai.sent[1]!.request.lines).toEqual([{ from: "person", text: expect.stringMatching(/^Question/) }, { from: "ai", text: ASKS.text }, { from: "person", text: "No, I did not" }]);
  });
  it("he writes on instead of pressing: the talk goes on", async () => {
    const id = await asked();
    await sim.advance(5);
    await write(id, "And the time?");
    ai.next = [FULL];
    await runAi(sim);
    const t = await read(id);
    expect([t["aiState"], writers(t)]).toEqual(["asked", ["rider", "ai", "rider", "ai"]]);
  });
  it("the AI writes in the language of his app, whatever he writes in (owner 2026-12-25)", async () => {
    await sim.db.updateTable("riders").set({ language: "sv" }).where("rider_id", "=", rider.id).execute();
    try {
      ai.next = [{ ...FULL, text: "Adressen ändrades inte." }];
      const id = await open(rider, { text: "Hello, why this price?" });
      await runAi(sim);
      expect(ai.sent[0]!.request.language).toBe("sv");
      expect((await read(id))["messages"][1]["text"]).toBe(`Adressen ändrades inte.\n\n${WORDS.question.sv}`);
      expect(lines((await solved(id, false)).body)).toEqual([WORDS.understood.sv]);
    } finally {
      await sim.db.updateTable("riders").set({ language: "en" }).where("rider_id", "=", rider.id).execute();
    }
  });
  it("the answer is a notice on his phone and leaves the chat unread, as every answer", async () => {
    ai.next = [FULL];
    const id = await open();
    const notices = async () => (await sim.db.selectFrom("notifications").select("kind").where("deep_link", "like", `%${id}`).execute()).map((n) => n.kind);
    expect(await notices()).toEqual([]);
    await runAi(sim);
    expect(await notices()).toEqual(["support_reply"]);
    const mine = ((await rider.get("/support/tickets?limit=50")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
    expect([mine["unread"], mine["aiState"], mine["lastMessage"]["supportName"]]).toEqual([true, "asked", "Movera AI assistant"]);
  });
  it("a driver is answered the same way", async () => {
    const id = await asked(driver);
    expect(ai.sent[0]!.request.person).toBe("driver");
    expect((await solved(id, true, driver)).body["aiState"]).toBe("solved");
  });
  it("the automatic message after the first words is not sent, also not at the hand-over", async () => {
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    const list = (s["autoMessages"] as Json[]).map((m) => ({ ...m, on: m["when"] === "person_wrote" || m["when"] === "support_silent" }));
    expect((await owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"], autoMessages: list })).status).toBe(200);
    try {
      const id = await asked();
      await solved(id, false);
      expect(writers(await read(id))).toEqual(["rider", "ai", "rider", "ai_handed"]);
    } finally {
      const again = (await owner.get("/admin/support/settings?country=SE")).body;
      await owner.put("/admin/support/settings", { country: "SE", expectedRev: again["rev"], topics: again["topics"], autoMessages: list.map((m) => ({ ...m, on: false })) });
    }
  });
});

describe("3. Yes and No", () => {
  it("Yes: solved, nobody is called, the stars work, his choice stands in the chat", async () => {
    const id = await asked();
    const t = (await solved(id, true)).body;
    expect([t["aiState"], t["status"], (t["messages"] as Json[]).at(-1)]).toMatchObject(["solved", "resolved", { from: "rider", text: "Yes" }]);
    expect(lines(t)).toEqual([]);
    expect((await row(id)).waiting_since).toBeNull();
    expect((await rider.post(`/support/tickets/${id}/feedback`, { stars: 5 })).status).toBe(201);
  });
  it("after Yes it takes no more messages, as every solved conversation (owner 2026-11-02)", async () => {
    const id = await asked();
    await solved(id, true);
    expect((await write(id, "One more thing")).body["reason"]).toBe("ticket_solved");
  });
  it.each([["the question", FULL], ["a question of the AI", ASKS]])("24 hours without an answer to %s: it closes, without a person", async (_n, said) => {
    ai.next = [said];
    const id = await open();
    await runAi(sim);
    const at = (await row(id)).ai_since!.getTime();
    await chores(sim, new Date(at + 24 * 3_600_000 - 1000));
    expect((await row(id)).status).toBe("open");
    await chores(sim, new Date(at + 24 * 3_600_000));
    const t = await read(id);
    expect([t["status"], t["aiState"], lines(t)]).toEqual(["resolved", "solved", []]);
    expect((await row(id)).waiting_since).toBeNull();
    expect((await rider.post(`/support/tickets/${id}/feedback`, { stars: 4 })).status).toBe(201);
  });
  it("No: a person, one line", async () => {
    const id = await asked();
    const before = sim.clock.now;
    await sim.advance(5);
    const t = (await solved(id, false)).body;
    expect((t["messages"] as Json[]).slice(-2)).toMatchObject([{ from: "rider", text: "No" }, { from: "support", auto: "ai_handed", supportName: "Movera AI assistant" }]);
    expect("handedReason" in t).toBe(false);
    await expectHanded(id, "not_solved", WORDS.understood.en);
    expect((await row(id)).waiting_since!.getTime()).toBeGreaterThan(before.getTime());
  });
  it.each([["no", "handed"], ["Nej!", "handed"], [" non ", "handed"], ["YES", "solved"], ["ja.", "solved"], ["Oui", "solved"]])("an app without the buttons: he writes %s", async (text, state) => {
    const id = await asked();
    expect((await write(id, text)).body["aiState"]).toBe(state);
  });
  it("no is an ordinary word while the AI only asked something", async () => {
    const id = await open();
    await runAi(sim);
    expect((await write(id, "no")).body["aiState"]).toBe("thinking");
  });
  it("only while it is asked, once, and only by the owner of the chat", async () => {
    const id = await open();
    expect((await solved(id, true)).body["reason"]).toBe("ticket_not_asked");
    await runAi(sim);
    const other = await asked();
    const key = newKey();
    const twice = await Promise.all([1, 2].map(() => rider.post(`/support/tickets/${other}/solved`, { solved: false }, key)));
    expect(twice.map((r) => r.status)).toEqual([200, 200]);
    expect((await solved(other, false)).body["reason"]).toBe("ticket_not_asked");
    expect(lines(await read(other))).toHaveLength(1);
    expect((await driver.post(`/support/tickets/${other}/solved`, { solved: true })).status).toBe(404);
  });
});

describe("4. a person takes over, exactly once", () => {
  it.each([
    ["he asks for a person", { kind: "wants_person" as const }, "asked_person", WORDS.understood.en],
    ["the AI sees danger", { kind: "danger" as const }, "danger", WORDS.handOver.en],
    ["the AI does not know", { kind: "does_not_know" as const }, "does_not_know", WORDS.handOver.en],
    ["a full answer without a fact", { ...FULL, facts: [] }, "no_fact", WORDS.handOver.en],
    ["a fact that was never sent", { ...FULL, facts: ["made_up"] }, "no_fact", WORDS.handOver.en],
    ["a text that may not be shown", { ...FULL, text: "You get 500 kr back" }, "text_refused", WORDS.handOver.en],
    ["it offers a person", { ...ASKS, text: "Shall I call an agent?" }, "text_refused", WORDS.handOver.en],
  ])("%s", async (_name, said, reason, line) => {
    ai.next = [said];
    const id = await open();
    await runAi(sim);
    await expectHanded(id, reason, line);
    expect(ai.sent).toHaveLength(1);
    // Never back to the AI, and never a second line.
    await write(id, "Hello?");
    await runAi(sim);
    await chores(sim, new Date(sim.clock.now.getTime() + 3_600_000));
    expect(ai.sent).toHaveLength(1);
    expect(lines(await read(id))).toHaveLength(1);
  });
  it("the topic's own staff member gets it at the hand-over, not before; the limits count from there", async () => {
    const s = (await owner.get("/admin/support/settings?country=SE")).body;
    const topics = (s["topics"] as Json[]).map((t) => (t["code"] === "help" ? { ...t, assignTo: anna.id } : t));
    await owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics });
    try {
      const id = await asked();
      expect((await row(id)).assigned_admin_id).toBeNull();
      await sim.advance(5);
      await solved(id, false);
      const t = (await anna.get(`/admin/tickets/${id}`)).body;
      expect(t["assignedTo"]["adminId"]).toBe(anna.id);
      const min = (topics.find((x) => x["code"] === "help")!["firstReplyMin"] as number) * 60_000;
      expect(new Date(t["firstReplyDueAt"]).getTime()).toBe(new Date(t["handedAt"]).getTime() + min);
    } finally {
      const again = (await owner.get("/admin/support/settings?country=SE")).body;
      await owner.put("/admin/support/settings", { country: "SE", expectedRev: again["rev"], topics: s["topics"] });
    }
  });
  it.each(["claim", "reply", "assign", "finish", "solve"])("a staff member takes it: %s", async (verb) => {
    const id = await asked();
    const body = { claim: {}, reply: { text: "Hi, Anna here" }, assign: { adminId: anna.id, reason: "x" }, finish: { text: "Done" }, solve: {} }[verb]!;
    const res = await anna.post(`/admin/tickets/${id}/${verb}`, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const t = await staff(id);
    expect([t["aiState"], t["handedReason"], lines(t).length]).toEqual(["handed", "staff", 1]);
    expect((await solved(id, true)).status).not.toBe(200);
  });
  it("a staff member takes it while the AI writes: the answer is thrown away", async () => {
    const id = await open();
    ai.next = [async () => {
      expect((await anna.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
      return FULL;
    }];
    await runAi(sim);
    const t = await staff(id);
    expect([t["aiState"], writers(t)]).toEqual(["handed", ["rider", "ai_handed", "support_joined"]]);
    expect((await calls(id)).map((c) => c.result)).toEqual(["dropped"]);
  });
  it("staff only look, write a private note or change the topic: the AI keeps it; topic Safety: a person", async () => {
    const id = await asked();
    await staff(id);
    await owner.post(`/admin/tickets/${id}/note`, { note: "x" });
    await owner.post(`/admin/tickets/${id}/topic`, { category: "payment" });
    expect((await row(id)).ai_state).toBe("asked");
    await owner.post(`/admin/tickets/${id}/topic`, { category: "safety" });
    await expectHanded(id, "danger");
  });
  it("a chat he called solved and staff open again is a person's", async () => {
    const id = await asked();
    await solved(id, true);
    expect((await owner.post(`/admin/tickets/${id}/reopen`, { reason: "x" })).status).toBe(200);
    expect((await row(id)).ai_state).toBe("handed");
    await write(id, "Hello");
    expect(await runAi(sim)).toBe(0);
  });
  it("the switch goes off: every chat of the AI is a normal chat", async () => {
    const [a, b] = [await asked(), await open()];
    await saveAi(owner, { countries: { SE: false, FR: false, TN: false } });
    ai.next = [FULL];
    await runAi(sim);
    await chores(sim);
    await chores(sim);
    await expectNormal(a, "switched_off", ["rider", "ai"]);
    await expectNormal(b, "switched_off", ["rider"]);
  });
});

/** Owner 2026-12-25: "If something wrong with the key, it works like normal". Today's chat, not a word about AI. */
async function expectNormal(id: string, reason: string, said: string[]) {
  const t = await read(id);
  expect([writers(t), "aiState" in t, t["status"]]).toEqual([said, false, "open"]);
  if (!said.includes("ai")) expect(JSON.stringify(t)).not.toMatch(/\bAI\b|aiState/);
  const r = await row(id);
  expect([r.ai_state, r.handed_reason, r.waiting_since !== null]).toEqual(["handed", reason, true]);
  const later = new Date(sim.clock.now.getTime() + 3_600_000);
  expect((await findCauses(sim.db, later)).some((c) => c.key === `ticket_open:${id}`)).toBe(true);
  expect((await solved(id, true)).body["reason"]).toBe("ticket_not_asked");
}
const personWrote = async (on: boolean) => {
  const s = (await owner.get("/admin/support/settings?country=SE")).body;
  const list = (s["autoMessages"] as Json[]).map((m) => ({ ...m, on: on && m["when"] === "person_wrote" }));
  expect((await owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"], autoMessages: list })).status).toBe(200);
};

describe("4b. the AI does not work: today's chat, exactly", () => {
  const FAULTS = [["refused key", "key", "error"], ["no credits", "credits", "error"], ["error", "error", "error"], ["time-out", "slow", "slow"], ["broken answer", "form", "error"], ["it refuses", "refused", "error"]] as const;
  it.each(FAULTS)("%s, on the first message", async (_n, fails, reason) => {
    ai.next = [{ fails }];
    const id = await open();
    await runAi(sim);
    await expectNormal(id, reason, ["rider"]);
    // Never back to the AI, never twice.
    await write(id, "Hello?");
    expect(await runAi(sim)).toBe(0);
    await chores(sim);
    expect(writers(await read(id))).toEqual(["rider", "rider"]);
  });
  it.each(FAULTS)("%s, in the middle of a chat: what was said stays, no line about it", async (_n, fails, reason) => {
    const id = await asked();
    await sim.advance(5);
    await write(id, "And why?");
    ai.next = [{ fails }];
    await runAi(sim);
    await expectNormal(id, reason, ["rider", "ai", "rider"]);
  });
  it("the automatic message goes out when it is switched on, at the start and in the middle", async () => {
    await personWrote(true);
    try {
      ai.next = [{ fails: "key" }];
      const first = await open();
      await runAi(sim);
      await expectNormal(first, "error", ["rider", "person_wrote"]);
      const middle = await asked();
      await write(middle, "And why?");
      ai.next = [{ fails: "key" }];
      await runAi(sim);
      await expectNormal(middle, "error", ["rider", "ai", "rider", "person_wrote"]);
    } finally {
      await personWrote(false);
    }
  });
  it("the key is gone in the middle of a chat", async () => {
    const id = await asked();
    setSupportAi({ client: null, danger: [WORD] });
    await write(id, "And why?");
    await expectNormal(id, "switched_off", ["rider", "ai", "rider"]);
  });
  it("the money of the day or month is used up in the middle of a chat", async () => {
    const id = await asked();
    await saveAi(owner, { limits: { ...LIMITS, usdPerDay: 0.0001, usdPerMonth: 0.0001 } });
    await write(id, "And why?");
    await expectNormal(id, "budget", ["rider", "ai", "rider"]);
  });
  it("the AI comes back: new chats get it again by themselves", async () => {
    await saveAi(owner, { limits: { ...LIMITS, pauseAfterErrors: 1, pauseMinutes: 10 } });
    ai.next = [{ fails: "key" }];
    await open();
    await runAi(sim);
    expect((await row(await open())).ai_state).toBeNull();
    await sql`UPDATE support_ai_calls SET ended_at = ended_at - interval '11 minutes'`.execute(sim.db);
    await asked();
  });
});

describe("4c. one conversation, kept whole", () => {
  const both = async (id: string) => [writers(await read(id)), writers(await staff(id))];
  it("solved by the AI alone: staff find it in their list and read all of it, he too", async () => {
    const id = await asked();
    await solved(id, true);
    const list = (await owner.get("/admin/tickets?limit=100")).body["items"] as Json[];
    expect(list.map((t) => t["ticketId"])).toContain(id);
    for (const w of await both(id)) expect(w).toEqual(["rider", "ai", "rider"]);
    expect(((await rider.get("/support/tickets?limit=100")).body["items"] as Json[]).map((t) => t["ticketId"])).toContain(id);
  });
  it("a person joins: the whole talk with the AI stays above, for him and for staff; also after reopening and a second staff member", async () => {
    const id = await asked();
    await solved(id, false);
    const talk = ["rider", "ai", "rider", "ai_handed"];
    expect((await anna.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
    expect((await anna.post(`/admin/tickets/${id}/reply`, { text: "Hi" })).status).toBe(200);
    for (const w of await both(id)) expect(w).toEqual([...talk, "support_joined", "support"]);
    expect((await anna.post(`/admin/tickets/${id}/finish`, { text: "Bye" })).status).toBe(200);
    expect((await owner.post(`/admin/tickets/${id}/reopen`, { reason: "x" })).status).toBe(200);
    expect((await owner.post(`/admin/tickets/${id}/reply`, { text: "Me now" })).status).toBe(200);
    const all = await both(id);
    expect(all[0]).toEqual(all[1]);
    expect(all[0]!.slice(0, 7)).toEqual([...talk, "support_joined", "support", "support"]);
    expect(all[0]!.filter((w) => w === "support_joined")).toHaveLength(2);
    expect((await read(id))["ticketId"]).toBe(id);
  });
});

describe("5. the second watch, two servers, two messages", () => {
  it("the job is gone: a person after the set seconds, not before", async () => {
    const id = await open();
    await sim.db.deleteFrom("timers").where("kind", "=", "support_ai").execute();
    await chores(sim, new Date(sim.clock.now.getTime() + 14_000));
    expect((await row(id)).ai_state).toBe("thinking");
    await chores(sim, new Date(sim.clock.now.getTime() + 21_000));
    await expectNormal(id, "slow", ["rider"]);
  });
  it("two servers start the same job: one call, one answer", async () => {
    const id = await open();
    let release = () => undefined as void;
    const gate = new Promise<void>((r) => (release = r));
    ai.next = [async () => { await gate; return FULL; }, FULL];
    const first = runAi(sim);
    while (ai.sent.length === 0) await new Promise((r) => setTimeout(r, 5));
    await runAi(sim);
    release();
    await first;
    expect(ai.sent).toHaveLength(1);
    expect(writers(await read(id))).toEqual(["rider", "ai"]);
  });
  it("he writes again while the AI writes: the old answer is thrown away, the new one answers both", async () => {
    const id = await open();
    ai.next = [async () => { await write(id, "And one more thing"); return FULL; }, FULL];
    await runAi(sim);
    const t = await read(id);
    expect([t["aiState"], writers(t)]).toEqual(["asked", ["rider", "rider", "ai"]]);
    expect((await calls(id)).map((c) => c.result)).toEqual(["dropped", "answer"]);
  });
  it("two messages before the AI began: one call", async () => {
    const id = await open();
    await write(id, "And one more thing");
    ai.next = [FULL];
    await runAi(sim);
    expect(ai.sent).toHaveLength(1);
    expect((await calls(id)).map((c) => [c.result, Number(c.cost_microusd) > 0])).toEqual([["dropped", false], ["answer", true]]);
  });
  it("the same send twice: one chat, one call", async () => {
    const body = { category: "help", subject: "Help", text: `Same ${++nr}` };
    const [a, b] = [await rider.post("/support/tickets", body), await rider.post("/support/tickets", body)];
    expect(a.body["ticketId"]).toBe(b.body["ticketId"]);
    await runAi(sim);
    expect(ai.sent).toHaveLength(1);
  });
});

describe("6. never the AI", () => {
  const person = async (id: string) => {
    await runAi(sim);
    expect(ai.sent).toEqual([]);
    const r = await row(id);
    expect([r.ai_state, r.waiting_since !== null]).toEqual([null, true]);
  };
  it("the topic Safety", async () => person(await open(rider, { category: "safety" })));
  it("a word of danger in the first message or its subject, in any topic", async () => {
    await person(await open(rider, { text: `there is a ${WORD}!` }));
    await person(await open(rider, { subject: `${WORD.toUpperCase()}S` }));
  });
  it("a very long first message", async () => {
    await person(await open(rider, { text: "a".repeat(LIMITS.maxMessageChars + 1) }));
  });
  it.each([["danger", () => `a ${WORD}`, "danger"], ["very long", () => "a ".repeat(800), "too_long"]])("a later message: %s", async (_n, text, reason) => {
    const id = await asked();
    ai.sent = [];
    await write(id, text());
    await expectHanded(id, reason);
    await runAi(sim);
    expect(ai.sent).toEqual([]);
  });
  it("a paused rider gets the AI first too, and can press Yes and No; the AI hears nothing about the pause (owner 2026-12-25)", async () => {
    const paused = await sim.rider(2);
    const { version } = await sim.db.selectFrom("riders").select("version").where("rider_id", "=", paused.id).executeTakeFirstOrThrow();
    expect((await owner.post(`/admin/riders/${paused.id}/moderation`, { expectedVersion: version, level: "paused", pauseDays: 7, reason: "secret reason" })).status).toBe(200);
    const id = await asked(paused);
    expect(JSON.stringify(ai.sent)).not.toMatch(/pause|secret reason|suspend/i);
    expect((await solved(id, false, paused)).body["aiState"]).toBe("handed");
  });
});

describe("7. the limits, taken before the call", () => {
  it("the answers of one conversation: the last one without a full answer goes to a person", async () => {
    await saveAi(owner, { limits: { ...LIMITS, answersPerTicket: 2 } });
    const id = await open();
    ai.next = [ASKS, ASKS];
    await runAi(sim);
    await write(id, "No");
    await runAi(sim);
    await expectHanded(id, "limit");
    expect(writers(await read(id))).toEqual(["rider", "ai", "rider", "ai_handed"]);
  });
  it("after the last full answer he writes on: a person", async () => {
    await saveAi(owner, { limits: { ...LIMITS, answersPerTicket: 1 } });
    const id = await asked();
    await write(id, "But why?");
    await expectHanded(id, "limit");
  });
  it("one person's day; another person is still answered", async () => {
    await saveAi(owner, { limits: { ...LIMITS, answersPerPersonDay: 1 } });
    await asked();
    const second = await open();
    expect((await row(second)).ai_state).toBeNull();
    await asked(driver);
  });
  it("twenty chats at once cannot pass a limit", async () => {
    await saveAi(owner, { limits: { ...LIMITS, answersPerPersonDay: 3 } });
    const ids = await Promise.all(Array.from({ length: 20 }, () => open()));
    const states = await Promise.all(ids.map(async (id) => (await row(id)).ai_state));
    expect(states.filter((s) => s === "thinking")).toHaveLength(3);
  });
  it.each([["the day", { usdPerDay: 0.01, usdPerMonth: 1 }, 0], ["the month", { usdPerDay: 0.01, usdPerMonth: 0.01 }, 1]])("the money of all: %s", async (_n, money, daysAgo) => {
    await saveAi(owner, { limits: { ...LIMITS, ...money } });
    await asked();
    await sql`UPDATE support_ai_calls SET cost_microusd = 9000, booked_at = booked_at - make_interval(days => ${daysAgo})`.execute(sim.db);
    expect((await row(await open())).ai_state).toBeNull();
    await sql`UPDATE support_ai_calls SET booked_at = booked_at - interval '40 days'`.execute(sim.db);
    expect((await row(await open())).ai_state).toBe("thinking");
  });
  it("what a call cost is written from what the AI counted; one that never came back keeps the most it can cost", async () => {
    const id = await asked();
    expect((await calls(id))[0]).toMatchObject({ result: "answer", input_tokens: 1000, output_tokens: 100, cost_microusd: "150", model: "claude-haiku-5-5" });
    ai.next = [{ fails: "slow" }];
    const slow = await open();
    await runAi(sim);
    expect(Number((await calls(slow))[0]!.cost_microusd)).toBeGreaterThan(150);
  });
  it("several errors in a row: the AI pauses, then tries again", async () => {
    await saveAi(owner, { limits: { ...LIMITS, pauseAfterErrors: 2, pauseMinutes: 10 } });
    ai.next = [{ fails: "error" }, { fails: "credits" }];
    await open();
    await runAi(sim);
    await open();
    await runAi(sim);
    expect((await row(await open())).ai_state).toBeNull();
    await sql`UPDATE support_ai_calls SET ended_at = ended_at - interval '11 minutes'`.execute(sim.db);
    expect((await row(await open())).ai_state).toBe("thinking");
  });
});

describe("8. nothing is kept that may not be", () => {
  it("neither his words nor the AI's stand in the table of calls", async () => {
    ai.next = [{ ...FULL, text: "Unmistakable words" }];
    const id = await open(rider, { text: "Secret words of mine" });
    await runAi(sim);
    expect(JSON.stringify(await calls(id))).not.toMatch(/Secret|Unmistakable/);
  });
  it("the staff alert waits for the hand-over, and the count of open tickets too", async () => {
    const later = new Date(sim.clock.now.getTime() + 3_600_000);
    const alerts = async (id: string) => (await findCauses(sim.db, later)).filter((c) => c.key === `ticket_open:${id}`).length;
    const id = await asked();
    expect(await alerts(id)).toBe(0);
    await solved(id, false);
    expect(await alerts(id)).toBe(1);
  });
});
