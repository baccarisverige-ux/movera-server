import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changeAdminRole } from "../../src/admin/auth.js";
import { fakeOsrm, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { runSupportChores } from "../../src/support/chores.js";

/** Contract v0.18.231 (contract.json#supportDesk.adminState, autoFree): plan job 19, S-contract step 2. */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;
let anna: Admin;
let bo: Admin;
let nr = 0;

/** The support chat's own 30-second job. */
const sweep = () => sim.db.transaction().execute((trx) => runSupportChores(trx, sim.clock.now));
/** The ticket's messages, wait and claim happened this much earlier. */
async function age(id: string, minutes: number, what: { taken?: boolean; waiting?: boolean } = { taken: true, waiting: true }) {
  if (what.waiting) await sql`UPDATE support_tickets SET waiting_since = waiting_since - make_interval(mins => ${minutes}) WHERE ticket_id = ${id}`.execute(sim.db);
  if (what.taken) await sql`UPDATE support_tickets SET taken_at = taken_at - make_interval(mins => ${minutes}) WHERE ticket_id = ${id}`.execute(sim.db);
}
async function open(who: Rider | Driver = rider): Promise<string> {
  const res = await who.post("/support/tickets", { category: "help", subject: "Help", text: `Question ${++nr}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
}
async function claimed(by: Admin = anna): Promise<string> {
  const id = await open();
  expect((await by.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
  return id;
}
const see = async (id: string) => (await owner.get(`/admin/tickets/${id}`)).body;
const held = async (id: string) => (await see(id))["assignedTo"]?.["adminId"] as string | undefined;
async function settings(who: Admin, change: Json) {
  const s = (await owner.get("/admin/support/settings?country=SE")).body;
  return who.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"], ...change });
}

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  driver = await sim.driver(1);
  owner = await sim.owner();
  anna = await sim.admin("support", ["Z001"]);
  bo = await sim.admin("support", ["Z001"]);
  for (const [a, n] of [[anna, "Anna"], [bo, "Bo"]] as const) await sim.db.updateTable("admins").set({ first_name: n, name: `${n} Lastname` }).where("admin_id", "=", a.id).execute();
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.advance(5);
});

describe("left and not finished", () => {
  it("leave: not finished, by whom and when; taking it again clears it", async () => {
    const id = await claimed();
    expect((await see(id))["takenAt"]).toBe(sim.clock.now.toISOString());
    const left = (await anna.post(`/admin/tickets/${id}/leave`, {})).body;
    expect(left).toMatchObject({ notFinished: true, leftReason: "left", leftAt: sim.clock.now.toISOString(), leftBy: { adminId: anna.id, name: "Anna" }, workedBefore: ["Anna"] });
    expect(left).not.toHaveProperty("takenAt");
    const row = ((await bo.get("/admin/tickets")).body["items"] as Json[]).find((t) => t["ticketId"] === id)!;
    expect(row).toMatchObject({ notFinished: true, leftBy: { name: "Anna" } });
    const taken = (await bo.post(`/admin/tickets/${id}/claim`, {})).body;
    for (const f of ["notFinished", "leftAt", "leftReason", "leftBy"]) expect(taken).not.toHaveProperty(f);
    expect(taken["workedBefore"]).toEqual(["Anna"]);
    expect(JSON.stringify(taken)).not.toContain("Lastname");
    // the person sees none of it
    const own = (await rider.get(`/support/tickets/${id}`)).body;
    for (const f of ["notFinished", "leftAt", "leftBy", "workedBefore", "takenAt", "person"]) expect(own).not.toHaveProperty(f);
  });

  it("another person's chat cannot be given to nobody, not by a Super admin either; after a takeover, left by the one who had it", async () => {
    const id = await claimed(anna);
    const nobody = { adminId: null, reason: "Shift is over" };
    expect((await owner.post(`/admin/tickets/${id}/assign`, nobody)).body["reason"]).toBe("ticket_not_yours");
    expect(await held(id)).toBe(anna.id);
    const mine = await anna.post(`/admin/tickets/${id}/assign`, nobody);
    expect(mine.body).toMatchObject({ notFinished: true, leftReason: "left", leftBy: { adminId: anna.id, name: "Anna" } });
    await anna.post(`/admin/tickets/${id}/claim`, {});
    expect((await owner.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
    expect((await owner.post(`/admin/tickets/${id}/assign`, nobody)).body).toMatchObject({ notFinished: true, leftBy: { adminId: owner.id }, workedBefore: ["Anna"] });
    expect(await held(id)).toBeUndefined();
  });

  it("handing it over clears it; solving it clears it for good", async () => {
    const id = await claimed();
    await anna.post(`/admin/tickets/${id}/leave`, {});
    await owner.post(`/admin/tickets/${id}/assign`, { adminId: bo.id, reason: "x" });
    expect(await see(id)).not.toHaveProperty("notFinished");
    await bo.post(`/admin/tickets/${id}/leave`, {});
    expect((await anna.post(`/admin/tickets/${id}/finish`, {})).body).not.toHaveProperty("notFinished");
    expect((await anna.post(`/admin/tickets/${id}/reopen`, { reason: "x" })).body).not.toHaveProperty("notFinished");
  });

  it("takenAt: the same person claiming his own ticket does not move it; a new person or a claim after leaving does", async () => {
    const id = await claimed();
    const first = (await see(id))["takenAt"];
    await sim.advance(5);
    await anna.post(`/admin/tickets/${id}/claim`, {});
    await anna.post(`/admin/tickets/${id}/assign`, { adminId: anna.id, reason: "x" });
    expect((await see(id))["takenAt"]).toBe(first);
    await owner.post(`/admin/tickets/${id}/claim`, {});
    expect((await see(id))["takenAt"]).toBe(sim.clock.now.toISOString());
    await owner.post(`/admin/tickets/${id}/leave`, {});
    await sim.advance(5);
    await owner.post(`/admin/tickets/${id}/claim`, {});
    expect((await see(id))["takenAt"]).toBe(sim.clock.now.toISOString());
  });

  it("person: the first name of the rider or driver, never the last; blocked for a blocked rider; nothing after the erase", async () => {
    await sim.db.updateTable("riders").set({ first_name: "Lina" }).where("rider_id", "=", rider.id).execute();
    await sim.db.updateTable("drivers").set({ first_name: "Omar", last_name: "Hidden" }).where("driver_id", "=", driver.id).execute();
    const id = await open();
    const d = await open(driver);
    expect((await see(id))["person"]).toEqual({ firstName: "Lina" });
    expect((await see(d))["person"]).toEqual({ firstName: "Omar" });
    expect(JSON.stringify([await see(id), await see(d)])).not.toContain("Hidden");
    await sim.db.updateTable("riders").set({ status: "suspended", moderation_level: "banned" }).where("rider_id", "=", rider.id).execute();
    expect((await see(id))["person"]).toEqual({ firstName: "Lina", blocked: true });
    await sim.db.updateTable("riders").set({ status: "active", moderation_level: "none" }).where("rider_id", "=", rider.id).execute();
    await sim.db.updateTable("drivers").set({ erased_at: sim.clock.now }).where("driver_id", "=", driver.id).execute();
    expect(await see(d)).not.toHaveProperty("person");
    await sim.db.updateTable("drivers").set({ erased_at: null }).where("driver_id", "=", driver.id).execute();
  });
});

describe("free by itself", () => {
  it("60 minutes without an answer: free, not finished, audited by the system; anybody can go on", async () => {
    const id = await claimed();
    await age(id, 59);
    await sweep();
    expect(await held(id)).toBe(anna.id);
    await age(id, 2);
    await sweep();
    const t = await see(id);
    expect(t).not.toHaveProperty("assignedTo");
    expect(t).toMatchObject({ notFinished: true, leftReason: "auto", leftAt: sim.clock.now.toISOString(), leftBy: { adminId: anna.id } });
    await sweep();
    const audit = await sim.db.selectFrom("admin_audit").select(["admin_id", "detail"]).where("target_id", "=", id).where("action", "=", "ticket.auto_free").execute();
    expect(audit).toEqual([{ admin_id: null, detail: { before: anna.id, reason: "auto", minutes: 60 } }]);
    expect(await sim.db.selectFrom("notifications").select("kind").where("deep_link", "like", `%${id}`).execute()).toHaveLength(0);
    expect((await bo.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
  });

  it("whoever takes a chat that has waited long has the full time, also the same person again", async () => {
    const id = await open();
    await age(id, 300, { waiting: true });
    await anna.post(`/admin/tickets/${id}/claim`, {});
    await sweep();
    expect(await held(id)).toBe(anna.id);
    await age(id, 61, { taken: true });
    await sweep();
    expect(await held(id)).toBeUndefined();
    await anna.post(`/admin/tickets/${id}/claim`, {});
    await sweep();
    expect(await held(id)).toBe(anna.id);
  });

  it("an answer stops the clock; an automatic message does not; waiting for the person is never freed", async () => {
    const answered = await claimed();
    await age(answered, 59);
    await anna.post(`/admin/tickets/${answered}/reply`, { text: "Which ride?" });
    await age(answered, 600);
    const waiting = await claimed();
    await anna.post(`/admin/tickets/${waiting}/waiting`, { waiting: true });
    await age(waiting, 600);
    const auto = await claimed();
    await sim.db.insertInto("ticket_messages").values({ message_id: "tmg_auto_1", ticket_id: auto, sender: "support", admin_id: null, text: "Thank you for waiting.", auto: "support_silent", at: sim.clock.now }).execute();
    await rider.post(`/support/tickets/${auto}/messages`, { text: "Hello?" });
    await age(auto, 61);
    await sweep();
    expect([await held(answered), await held(waiting), await held(auto)]).toEqual([anna.id, anna.id, undefined]);
  });

  it("two checks at once free it once", async () => {
    const id = await claimed();
    await age(id, 61);
    await Promise.all([sweep(), sweep(), sweep()]);
    expect(await sim.db.selectFrom("admin_audit").select("action").where("target_id", "=", id).where("action", "=", "ticket.auto_free").execute()).toHaveLength(1);
  });

  it("a ticket a request works on now is left for the next check (no waiting, no deadlock)", async () => {
    const id = await claimed();
    await age(id, 61);
    await sim.db.transaction().execute(async (trx) => {
      await trx.selectFrom("support_tickets").select("ticket_id").where("ticket_id", "=", id).forUpdate().execute();
      await sweep();
    });
    expect(await held(id)).toBe(anna.id);
    await sweep();
    expect(await held(id)).toBeUndefined();
  });
});

describe("the minutes: only a Super admin", () => {
  it("default 60; another value from others is refused and nothing is saved; the stored value or none is fine", async () => {
    const editor = await sim.admin("ops", ["Z001"]);
    expect((await editor.get("/admin/support/settings?country=SE")).body["autoFreeMinutes"]).toBe(60);
    const before = (await owner.get("/admin/support/settings?country=SE")).body;
    const refused = await settings(editor, { autoFreeMinutes: 30, deletionFollowUpDays: 11 });
    expect(refused.status).toBe(403);
    expect(refused.body["reason"]).toBe("super_admin_only");
    expect((await owner.get("/admin/support/settings?country=SE")).body).toEqual(before);
    expect((await settings(editor, { autoFreeMinutes: 60 })).status).toBe(200);
    expect((await settings(owner, { autoFreeMinutes: 30 })).body["autoFreeMinutes"]).toBe(30);
    expect((await settings(editor, {})).body["autoFreeMinutes"]).toBe(30);
    for (const bad of [9, 1441, 30.5, "30", null]) expect((await settings(owner, { autoFreeMinutes: bad })).body["reason"]).toBe("invalid_body");
    const id = await claimed();
    await age(id, 31);
    await sweep();
    expect(await held(id)).toBeUndefined();
    await settings(owner, { autoFreeMinutes: 60 });
  });
});

describe("a staff member who can no longer work on it", () => {
  it("another role without support: free at once, open and pending, in the same step", async () => {
    const carl = await sim.admin("support", ["Z001"]);
    const [a, b] = [await claimed(carl), await claimed(carl)];
    await carl.post(`/admin/tickets/${b}/reply`, { text: "Which ride?" });
    const other = await claimed();
    await changeAdminRole(sim.db, carl.id, "viewer", sim.clock.now, owner.id);
    for (const id of [a, b]) expect(await see(id)).toMatchObject({ notFinished: true, leftReason: "staff_off", leftBy: { adminId: carl.id } });
    expect(await held(other)).toBe(anna.id);
    const audit = await sim.db.selectFrom("admin_audit").select("detail").where("target_id", "=", a).where("action", "=", "ticket.auto_free").execute();
    expect(audit).toEqual([{ detail: { before: carl.id, reason: "staff_off" } }]);
  });

  it("a request that works on his ticket during the role change: both finish, the ticket is free", async () => {
    const fia = await sim.admin("support", ["Z001"]);
    const id = await claimed(fia);
    let change: Promise<unknown> = Promise.resolve();
    await sim.db.transaction().execute(async (trx) => {
      await trx.selectFrom("support_tickets").select("ticket_id").where("ticket_id", "=", id).forUpdate().execute();
      change = changeAdminRole(sim.db, fia.id, "viewer", sim.clock.now, owner.id);
      await new Promise((r) => setTimeout(r, 200));
      await trx.selectFrom("admins").select("admin_id").where("admin_id", "=", fia.id).forKeyShare().execute();
    });
    await change;
    expect(await see(id)).toMatchObject({ leftReason: "staff_off" });
  });

  it("a role that keeps support keeps the chats", async () => {
    const dana = await sim.admin("support", ["Z001"]);
    const id = await claimed(dana);
    await changeAdminRole(sim.db, dana.id, "ops", sim.clock.now, owner.id);
    expect(await held(id)).toBe(dana.id);
  });

  it.each([["account off", { active: false }], ["other zones", { zone_ids: ["FR-PC"] }]] as const)("changed in the database (%s): free at the next check", async (_name, change) => {
    const eva = await sim.admin("support", ["Z001"]);
    const id = await claimed(eva);
    await sim.db.updateTable("admins").set({ ...change, ...("zone_ids" in change ? { zone_ids: [...change.zone_ids] } : {}) } as never).where("admin_id", "=", eva.id).execute();
    await sweep();
    expect(await see(id)).toMatchObject({ notFinished: true, leftReason: "staff_off" });
  });
});
