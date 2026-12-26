import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { runSupportChores } from "../../src/support/chores.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Contract 0.18.317 (contract.json#supportDesk.note; owner 2026-12-25): staff save a private note on a conversation without
 * ending it. Nothing of the conversation changes; the rider and the driver never get the note.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let anna: Admin;
let bo: Admin;
const NOTE = "PRIVATE-NOTE for colleagues";

async function open(who: Rider | Driver, text = "My bag is in the car."): Promise<string> {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}
const act = (who: Admin, id: string, verb: string, body: Json = {}) => who.post(`/admin/tickets/${id}/${verb}`, body);
async function ok(who: Admin, id: string, verb: string, body: Json = {}): Promise<Json> {
  const res = await act(who, id, verb, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const note = (who: Admin, id: string, text: unknown = NOTE) => act(who, id, "note", { note: text } as Json);
const answer = async (res: ReturnType<typeof note>) => {
  const r = await res;
  return r.status === 200 ? 200 : [r.status, r.body["reason"], ...(r.body["details"] ? [r.body["details"]] : [])];
};
const stored = (id: string) => sim.db.selectFrom("support_tickets").selectAll().where("ticket_id", "=", id).executeTakeFirstOrThrow();
const logged = (id: string) => sim.db.selectFrom("admin_audit").selectAll().where("target_id", "=", id).where("action", "=", "ticket.note").orderBy("audit_id").execute();
const messages = (id: string) => sim.db.selectFrom("ticket_messages").selectAll().where("ticket_id", "=", id).orderBy("n").execute();

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  anna = await sim.admin("support");
  bo = await sim.admin("support");
  await sim.db.updateTable("admins").set({ first_name: "Anna" }).where("admin_id", "=", anna.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(120);
});

describe("0.18.317: a private note leaves the conversation as it is", () => {
  it("on a free one, a held one and one that waits for the person: not one column of the ticket changes, no message is added", async () => {
    const free = await open(rider);
    const held = await open(driver);
    await ok(anna, held, "claim");
    const waiting = await open(rider, "Another question.");
    await ok(anna, waiting, "reply", { text: "Which car was it?" });
    for (const id of [free, held, waiting]) {
      const before = { row: await stored(id), messages: await messages(id) };
      await sim.advance(60);
      const body = await ok(anna, id, "note", { note: NOTE });
      expect(body).toMatchObject({ ticketId: id, status: before.row.status });
      expect({ row: await stored(id), messages: await messages(id) }).toEqual(before);
    }
    expect((await stored(free)).assigned_admin_id).toBeNull();
    expect((await stored(held)).assigned_admin_id).toBe(anna.id);
  });

  it("the 60 minutes go on: a note is no answer, the chat is free again at the same minute", async () => {
    const id = await open(rider);
    await ok(anna, id, "claim");
    await sim.advance(50 * 60);
    await ok(anna, id, "note", { note: NOTE });
    const chores = () => sim.db.transaction().execute((trx) => runSupportChores(trx, sim.clock.now));
    await sim.advance(9 * 60);
    await chores();
    expect((await stored(id)).assigned_admin_id).toBe(anna.id);
    await sim.advance(2 * 60);
    await chores();
    expect((await stored(id)).assigned_admin_id).toBeNull();
  });

  it("the log has who, which ticket, its zone and the note, as solve's note; the same key twice saves it once", async () => {
    const id = await open(rider);
    const key = "note-key-1-0123456789";
    const once = await sim.request("POST", `/admin/tickets/${id}/note`, anna.token, { note: NOTE }, { key });
    const again = await sim.request("POST", `/admin/tickets/${id}/note`, anna.token, { note: NOTE }, { key });
    expect([once.status, again.status]).toEqual([200, 200]);
    const rows = await logged(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ admin_id: anna.id, target_type: "ticket", target_id: id, zone_id: (await stored(id)).zone_id, detail: { note: NOTE } });
  });
});

describe("0.18.317: staff read the notes in the conversation", () => {
  const notesOf = async (who: Admin, id: string) => {
    const res = await who.get(`/admin/tickets/${id}`);
    return res.status === 200 ? res.body["notes"] : [res.status, res.body["reason"], JSON.stringify(res.body).includes("PRIVATE-NOTE")];
  };

  it("the ticket carries them, oldest first, with first name, time and words, those of solve too; none = an empty list", async () => {
    const id = await open(rider);
    expect(await notesOf(anna, id)).toEqual([]);
    const first = sim.clock.now.toISOString();
    const body = await ok(anna, id, "note", { note: NOTE });
    expect(body["notes"]).toEqual([{ adminFirstName: "Anna", at: first, text: NOTE }]);
    await sim.advance(60);
    const second = sim.clock.now.toISOString();
    await ok(anna, id, "solve", { note: "PRIVATE-NOTE of solve" });
    await ok(anna, id, "reopen", { reason: "PRIVATE reason" });
    await sim.advance(60);
    await ok(anna, id, "solve");
    const all = [{ adminFirstName: "Anna", at: first, text: NOTE }, { adminFirstName: "Anna", at: second, text: "PRIVATE-NOTE of solve" }];
    expect(await notesOf(anna, id)).toEqual(all);
    expect(await notesOf(owner, id)).toEqual(all);
  });

  it("a note does not change who had the conversation; a staff member without a first name has none there, never the last name or an id", async () => {
    const id = await open(rider);
    await ok(anna, id, "claim");
    const before = (await anna.get(`/admin/tickets/${id}`)).body["history"];
    await sim.db.updateTable("admins").set({ first_name: null, name: "Anna Lastname" }).where("admin_id", "=", anna.id).execute();
    try {
      const body = await ok(anna, id, "note", { note: NOTE });
      expect(Object.keys((body["notes"] as Json[])[0]!).sort()).toEqual(["at", "text"]);
    } finally {
      await sim.db.updateTable("admins").set({ first_name: "Anna" }).where("admin_id", "=", anna.id).execute();
    }
    expect((await anna.get(`/admin/tickets/${id}`)).body["history"]).toEqual(before);
  });

  it("who may not open the conversation gets none: a colleague while it is held, after it was handed over, when it ended; nor does the list", async () => {
    const id = await open(rider);
    await ok(anna, id, "claim");
    await ok(anna, id, "note", { note: NOTE });
    expect(await notesOf(bo, id)).toEqual([403, "ticket_held_by_other", false]);
    const handed = await ok(anna, id, "assign", { adminId: bo.id, reason: "Your topic" });
    expect(JSON.stringify(handed)).not.toContain("PRIVATE-NOTE");
    expect(handed).not.toHaveProperty("notes");
    expect(await notesOf(anna, id)).toEqual([403, "ticket_held_by_other", false]);
    expect(await notesOf(bo, id)).toHaveLength(1);
    await ok(bo, id, "solve");
    expect(await notesOf(await sim.admin("support"), id)).toEqual([403, "ticket_held_by_other", false]);
    for (const who of [anna, bo, owner]) expect(JSON.stringify((await who.get("/admin/tickets?limit=100")).body)).not.toContain("PRIVATE-NOTE");
    expect(((await owner.get("/admin/tickets?limit=100&q=PRIVATE-NOTE")).body["items"] as Json[]).length).toBe(0);
  });
});

describe("0.18.317: who may write it, and what is refused; a refused note is not saved", () => {
  it("the rule of an answer: a colleague's is refused with his first name, also for a Super admin until he takes it over; another zone, no right, a rider, a driver, no such ticket", async () => {
    const id = await open(rider);
    await sim.db.updateTable("support_tickets").set({ zone_id: "Z001", country: "SE" }).where("ticket_id", "=", id).execute();
    await ok(anna, id, "claim");
    for (const who of [bo, owner]) {
      const refused = await answer(note(who, id));
      expect(refused).toEqual([409, "ticket_not_yours", ["holder:Anna"]]);
      expect(refused).toEqual(await answer(act(who, id, "reply", { text: "Hello" })));
    }
    expect(await answer(note(await sim.admin("support", ["FR-PC"]), id))).toEqual([403, "zone_out_of_scope"]);
    expect(await answer(note(await sim.admin("viewer"), id))).toEqual([403, "missing_permission"]);
    expect((await rider.post(`/admin/tickets/${id}/note`, { note: NOTE })).status).toBe(403);
    expect((await driver.post(`/admin/tickets/${id}/note`, { note: NOTE })).status).toBe(403);
    expect(await answer(note(anna, "tkt_nosuchticket"))).toEqual([404, "ticket_not_found"]);
    expect(await logged(id)).toEqual([]);
    expect(await answer(note(anna, id))).toBe(200);
  });

  it("a solved one takes a note and stays solved by who solved it; not from who took no part; a closed one takes none, as solve", async () => {
    const id = await open(rider);
    await ok(anna, id, "claim");
    await ok(anna, id, "solve");
    const before = await stored(id);
    await sim.advance(60);
    expect(await answer(note(anna, id))).toBe(200);
    expect(await answer(note(owner, id))).toBe(200);
    expect(await stored(id)).toEqual(before);
    expect(await answer(note(bo, id))).toEqual([403, "ticket_held_by_other", ["ended"]]);
    const closed = await open(rider, "To be closed.");
    await ok(anna, closed, "reply", { text: "Done.", status: "closed" });
    expect(await answer(note(anna, closed))).toEqual([409, "ticket_closed"]);
    expect(await answer(act(anna, closed, "solve", { note: NOTE }))).toEqual([409, "ticket_closed"]);
    expect(await logged(closed)).toEqual([]);
  });

  it("2000 characters are saved, 2001 are refused as in solve; no text, an empty one and one of spaces are refused", async () => {
    const id = await open(rider);
    expect((await act(anna, id, "solve", { note: "x".repeat(2001) })).status).toBe(400);
    for (const text of ["x".repeat(2001), "", "   ", "\u200B", null, 5]) expect((await note(anna, id, text)).status, String(text).slice(0, 9)).toBe(400);
    expect((await act(anna, id, "note")).status).toBe(400);
    expect(await logged(id)).toEqual([]);
    expect((await note(anna, id, "x".repeat(2000))).status).toBe(200);
    expect(((await logged(id))[0]!.detail as { note: string }).note).toHaveLength(2000);
  });
});

describe.each([["rider", () => rider], ["driver", () => driver]] as const)("0.18.317: the %s never gets the note", (_side, person) => {
  let id: string;
  let sent: string;
  const outside = async () =>
    JSON.stringify({
      push: await sim.db.selectFrom("notifications").selectAll().where("subject_id", "=", person().id).orderBy("created_at").execute(),
      email: await sim.db.selectFrom("outbound_notices").selectAll().execute(),
      sms: await sim.db.selectFrom("sms_outbox").selectAll().execute(),
    });
  let read: { ticket: unknown; list: unknown };
  const reads = async () => ({ list: (await person().get("/support/tickets")).body, ticket: (await person().get(`/support/tickets/${id}`)).body });

  beforeAll(async () => {
    id = await open(person());
    await ok(anna, id, "reply", { text: "We look for it." });
    read = await reads();
    sent = await outside();
    await sim.advance(60);
    await ok(anna, id, "note", { note: NOTE });
  });

  it("the ticket he opens: the same as before the note, unread included", async () => {
    const now = (await reads()).ticket;
    expect(now).toEqual(read.ticket);
    expect(JSON.stringify(now)).not.toContain("PRIVATE-NOTE");
  });
  it("his list of tickets: the same row, the same last message, the same time", async () => {
    const mine = (l: unknown) => ((l as { items: Json[] }).items).find((t) => t["ticketId"] === id);
    const now = (await reads()).list;
    expect({ ...mine(now), unread: false }).toEqual({ ...mine(read.list), unread: false });
    expect(JSON.stringify(now)).not.toContain("PRIVATE-NOTE");
  });
  it("the answer when he writes on the ticket", async () => {
    const res = await person().post(`/support/tickets/${id}/messages`, { text: "Thank you." });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain("PRIVATE-NOTE");
  });
  it("no push", async () => {
    expect(JSON.parse(await outside()).push).toEqual(JSON.parse(sent).push);
  });
  it("no e-mail", async () => {
    expect(JSON.parse(await outside()).email).toEqual(JSON.parse(sent).email);
  });
  it("no SMS", async () => {
    expect(JSON.parse(await outside()).sms).toEqual(JSON.parse(sent).sms);
  });
  it("it is stored in the staff's log and, as every answer of a command, in the stored answer to that staff member's own key; in no other table", async () => {
    const { rows } = await sql<{ name: string }>`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`.execute(sim.db);
    const holding: string[] = [];
    for (const { name } of rows) if ((await sql`SELECT 1 FROM ${sql.table(name)} x WHERE x::text LIKE '%PRIVATE-NOTE%' LIMIT 1`.execute(sim.db)).rows.length) holding.push(name);
    expect(holding.sort()).toEqual(["admin_audit", "idempotency_keys"]);
    const keys = (await sql<{ k: string }>`SELECT x::text AS k FROM idempotency_keys x WHERE x::text LIKE '%PRIVATE-NOTE%'`.execute(sim.db)).rows;
    for (const { k } of keys) {
      expect(k).toMatch(/^\(admin,adm_/);
      expect(k).toMatch(/\/admin\/tickets\//);
    }
  });
});
