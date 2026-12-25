import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * Contract 0.18.299: the staff list by the newest message (order=newest), one side at a time (personKind), the numbers for
 * the chips (counts=true), and on each row the unanswered messages and the ride. Nothing asked: exactly the list of before.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const now = new Date("2026-11-25T09:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
let database: TestDatabase;
let app: FastifyInstance;
let staff: { headers: Record<string, string> };
let boss: { headers: Record<string, string> };
let rider: string;
let driver: string;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, { now });
  staff = await adminSession(app, database.db, "support", { now });
  boss = await adminSession(app, database.db, "super", { now });
  rider = await insertRider(database.db);
  driver = await insertDriver(database.db);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  await database.db.deleteFrom("ticket_messages").execute();
  await database.db.deleteFrom("support_tickets").execute();
});

type Of = { side?: "rider" | "driver"; status?: string; waiting?: number | null; last: number; zone?: string; movera?: boolean; trip?: string; subject?: string; updated?: number; topic?: string; more?: Json };
async function ticket(id: string, t: Of) {
  const side = t.side ?? "rider";
  await database.db
    .insertInto("support_tickets")
    .values({ ticket_id: id, opened_by: t.movera ? "admin" : side, visible_to_person: true, origin: t.movera ? "movera" : "person", rider_id: side === "rider" ? rider : null, driver_id: side === "driver" ? driver : null, trip_id: t.trip ?? null, zone_id: t.zone ?? "Z001", country: "SE", category: t.topic ?? "help", subject: t.subject ?? "Help", priority: "normal", status: t.status ?? "open", waiting_since: t.waiting == null ? null : ago(t.waiting), created_at: ago(600), updated_at: ago(t.updated ?? t.last), last_message_at: ago(t.last), ...(t.more ?? {}) } as never)
    .execute();
}
let n = 0;
const say = (id: string, sender: "rider" | "driver" | "support", auto?: string) =>
  database.db.insertInto("ticket_messages").values({ message_id: `tmg_${++n}`, ticket_id: id, sender, admin_id: null, text: "x", at: now, ...(auto ? { auto } : {}) } as never).execute();
async function list(query: string, headers = staff.headers): Promise<Json> {
  const res = await call(app, "GET", `/admin/tickets${query}`, headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}
const ids = (page: Json) => (page["items"] as Json[]).map((t) => t["ticketId"]);
async function pages(query: string): Promise<string[]> {
  const all: string[] = [];
  let cursor = "";
  for (let i = 0; i < 20; i++) {
    const page = await list(`?limit=2${query}${cursor}`);
    all.push(...ids(page));
    if (page["nextCursor"] === null) return all;
    cursor = `&cursor=${page["nextCursor"]}`;
  }
  throw new Error("the pages never end");
}

describe("order=newest", () => {
  it("not asked (or order=waiting): the longest waiting first, as today; order=newest: the newest message first", async () => {
    await ticket("t_old", { waiting: 90, last: 90 });
    await ticket("t_mid", { waiting: 60, last: 60 });
    await ticket("t_new", { waiting: 30, last: 30 });
    expect(ids(await list(""))).toEqual(["t_old", "t_mid", "t_new"]);
    expect(ids(await list("?order=waiting"))).toEqual(["t_old", "t_mid", "t_new"]);
    const newest = await list("?order=newest");
    expect(ids(newest)).toEqual(["t_new", "t_mid", "t_old"]);
    // The late mark stays on every row.
    for (const t of newest["items"] as Json[]) expect(t["late"]).toEqual({ reply: true, solve: false });
    expect((await call(app, "GET", "/admin/tickets?order=oldest", staff.headers)).statusCode).toBe(400);
  });

  it("answered and waiting tickets are mixed by their newest message, not by updatedAt; both orders page through every ticket once", async () => {
    await ticket("t1", { waiting: 50, last: 10 });
    await ticket("t2", { waiting: null, last: 20, updated: 1 });
    await ticket("t3", { waiting: 40, last: 30 });
    await ticket("t4", { waiting: null, last: 30 });
    await ticket("t5", { waiting: 70, last: 30 });
    expect(await pages("&order=newest")).toEqual(["t1", "t2", "t5", "t4", "t3"]);
    expect(await pages("")).toEqual(["t5", "t1", "t3", "t2", "t4"]);
    expect(await pages("&order=newest&personKind=rider")).toEqual(["t1", "t2", "t5", "t4", "t3"]);
  });

  it("a cursor of one order is refused in the other", async () => {
    for (let i = 0; i < 3; i++) await ticket(`w${i}`, { waiting: 50 + i, last: 10 + i });
    for (let i = 0; i < 3; i++) await ticket(`o${i}`, { waiting: null, last: 20 + i });
    const refused = async (query: string) => {
      const res = await call(app, "GET", `/admin/tickets${query}`, staff.headers);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().reason).toBe("invalid_cursor");
    };
    await refused(`?cursor=${(await list("?order=newest&limit=2"))["nextCursor"]}`);
    // Both parts of today's order.
    await refused(`?order=newest&cursor=${(await list("?limit=2"))["nextCursor"]}`);
    await refused(`?order=newest&cursor=${(await list("?limit=4"))["nextCursor"]}`);
  });
});

describe("order=newest: open safety tickets always on top", () => {
  it("open and pending safety tickets first, newest first among themselves; solved and closed ones stand in the normal order", async () => {
    await ticket("n1", { last: 1 });
    await ticket("n2", { last: 2 });
    await ticket("n3", { last: 3 });
    await ticket("s_solved", { last: 4, topic: "safety", status: "resolved" });
    await ticket("n5", { last: 5 });
    await ticket("s_closed", { last: 6, topic: "safety", status: "closed" });
    await ticket("s_old", { last: 500, topic: "safety", waiting: 500 });
    await ticket("s_new", { last: 400, topic: "safety", status: "pending" });
    const first = await list("?order=newest&limit=2");
    expect(ids(first)).toEqual(["s_new", "s_old"]);
    // How a row says it is a safety ticket.
    expect((first["items"] as Json[]).map((t) => t["category"])).toEqual(["safety", "safety"]);
    const all = ["s_new", "s_old", "n1", "n2", "n3", "s_solved", "n5", "s_closed"];
    expect(await pages("&order=newest")).toEqual(all);
    // The page border in the middle of the safety tickets.
    const one = await list("?order=newest&limit=1");
    expect(ids(one)).toEqual(["s_new"]);
    expect(ids(await list(`?order=newest&limit=10&cursor=${one["nextCursor"]}`))).toEqual(all.slice(1));
    // The default order is not changed: the longest waiting first, then the newest change.
    expect(await pages("")).toEqual(["s_old", "n1", "n2", "n3", "s_solved", "n5", "s_closed", "s_new"]);
  });

  it("on each side and under each filter on its own", async () => {
    await ticket("r1", { last: 1 });
    await ticket("rs", { last: 90, topic: "safety" });
    await ticket("d1", { side: "driver", last: 2 });
    await ticket("ds", { side: "driver", last: 80, topic: "safety" });
    expect(await pages("&order=newest&personKind=rider")).toEqual(["rs", "r1"]);
    expect(await pages("&order=newest&personKind=driver")).toEqual(["ds", "d1"]);
    expect(await pages("&order=newest&status=open")).toEqual(["ds", "rs", "r1", "d1"]);
  });
});

describe("riders and drivers apart", () => {
  it("personKind: the side of the person the ticket belongs to, a ticket Movera opened included, in both orders", async () => {
    await ticket("r1", { waiting: 40, last: 40 });
    await ticket("r2", { waiting: 30, last: 30 });
    await ticket("r3", { waiting: 20, last: 20 });
    await ticket("d1", { side: "driver", waiting: 35, last: 35 });
    await ticket("d2", { side: "driver", waiting: null, last: 5, movera: true });
    expect(await pages("&personKind=rider")).toEqual(["r1", "r2", "r3"]);
    expect(await pages("&personKind=rider&order=newest")).toEqual(["r3", "r2", "r1"]);
    expect(await pages("&personKind=driver")).toEqual(["d1", "d2"]);
    expect(await pages("&personKind=driver&order=newest")).toEqual(["d2", "d1"]);
    expect((await call(app, "GET", "/admin/tickets?personKind=admin", staff.headers)).statusCode).toBe(400);
  });

  it("counts=true: every state and the unread tickets per side; status and personKind do not narrow them, the other filters do", async () => {
    const zero = { open: 0, pending: 0, resolved: 0, closed: 0, unread: 0, new: 0, ongoing: 0 };
    expect((await list("?counts=true"))["counts"]).toEqual({ rider: zero, driver: zero });
    await ticket("r1", { waiting: 40, last: 40 });
    await ticket("r2", { waiting: null, last: 30 });
    await ticket("r3", { status: "resolved", last: 30, subject: "Lost bag" });
    await ticket("d1", { side: "driver", status: "pending", last: 30 });
    await ticket("d2", { side: "driver", status: "closed", last: 5, movera: true });
    const all = { rider: { open: 2, pending: 0, resolved: 1, closed: 1, unread: 1, new: 2, ongoing: 0 }, driver: { open: 0, pending: 1, resolved: 0, closed: 1, unread: 0, new: 1, ongoing: 0 } };
    expect((await list("?counts=true"))["counts"]).toEqual(all);
    const narrowed = await list("?counts=true&status=pending&personKind=driver");
    expect(ids(narrowed)).toEqual(["d1"]);
    expect(narrowed["counts"]).toEqual(all);
    expect((await list("?counts=true&q=bag", boss.headers))["counts"]).toEqual({ rider: { ...zero, resolved: 1, closed: 1 }, driver: zero });
    // 0.18.308: an ended ticket he took no part in is not found by its words.
    expect((await list("?counts=true&q=bag"))["counts"]).toEqual({ rider: zero, driver: zero });
    expect((await list("?counts=true&origin=movera"))["counts"]).toEqual({ rider: zero, driver: { ...zero, closed: 1 } });
    // Only when asked, and only on the first page.
    expect(await list("")).not.toHaveProperty("counts");
    const first = await list("?counts=true&limit=2");
    expect(await list(`?counts=true&limit=2&cursor=${first["nextCursor"]}`)).not.toHaveProperty("counts");
  });

  it("the counts never hold a ticket the admin may not see", async () => {
    await ticket("mine", { waiting: 10, last: 10, zone: "Z001" });
    await ticket("other", { waiting: 10, last: 10, zone: "Z003" });
    await ticket("other_driver", { side: "driver", last: 10, zone: "Z003" });
    const one = await adminSession(app, database.db, "support", { now, zoneIds: ["Z001"] });
    const page = await list("?counts=true", one.headers);
    expect(ids(page)).toEqual(["mine"]);
    expect(page["counts"]).toEqual({ rider: { open: 1, pending: 0, resolved: 0, closed: 0, unread: 1, new: 1, ongoing: 0 }, driver: { open: 0, pending: 0, resolved: 0, closed: 0, unread: 0, new: 0, ongoing: 0 } });
    expect((await list("?counts=true&zoneId=Z003"))["counts"].driver.open).toBe(1);
    expect((await list("?counts=true&zoneId=Z001"))["counts"].driver.open).toBe(0);
  });
});

describe("stage: new, ongoing, closed", () => {
  const stages = (page: Json) => Object.fromEntries((page["items"] as Json[]).map((t) => [t["ticketId"], t["stage"]]));
  async function eight() {
    const { admin_id } = await database.db.selectFrom("admins").select("admin_id").limit(1).executeTakeFirstOrThrow();
    await ticket("nobody", { last: 1, waiting: 1 });
    await ticket("held", { last: 2, more: { assigned_admin_id: admin_id, taken_at: ago(2) } });
    await ticket("left", { last: 3, more: { left_at: ago(3), left_reason: "left", left_by: "adm_x" } });
    await ticket("worked", { last: 4, waiting: 4, more: { worked_by: ["adm_x"] } });
    await ticket("answered", { last: 5, status: "pending", more: { first_reply_at: ago(5) } });
    await ticket("solved", { last: 6, status: "resolved", more: { worked_by: ["adm_x"] } });
    await ticket("closed", { last: 7, status: "closed" });
    await ticket("d_new", { side: "driver", last: 8, status: "pending" });
  }
  it("the row, the filter and the counts say the same", async () => {
    await eight();
    const page = await list("?order=newest&counts=true");
    expect(stages(page)).toEqual({ nobody: "new", held: "ongoing", left: "ongoing", worked: "ongoing", answered: "ongoing", solved: "closed", closed: "closed", d_new: "new" });
    expect(page["counts"].rider).toMatchObject({ new: 1, ongoing: 4, closed: 2, resolved: 1 });
    expect(page["counts"].driver).toMatchObject({ new: 1, ongoing: 0, resolved: 0, closed: 0 });
    // status is what it was.
    expect(page["counts"].rider).toMatchObject({ open: 4, pending: 1 });
    expect(ids(await list("?order=newest&stage=new"))).toEqual(["nobody", "d_new"]);
    expect(ids(await list("?order=newest&stage=ongoing&personKind=rider"))).toEqual(["held", "left", "worked", "answered"]);
    expect(ids(await list("?order=newest&stage=closed"))).toEqual(["solved", "closed"]);
    expect(await pages("&order=newest&stage=closed&stage=new")).toEqual(["nobody", "solved", "closed", "d_new"]);
    expect((await call(app, "GET", "/admin/tickets?stage=resolved", staff.headers)).statusCode).toBe(400);
    // The chips are counted under every other filter, not under the stage chosen.
    expect((await list("?counts=true&stage=new"))["counts"]).toEqual(page["counts"]);
    expect((await call(app, "GET", "/admin/tickets?stage=old", staff.headers)).statusCode).toBe(400);
    for (const id of ["nobody", "held", "solved"]) expect((await call(app, "GET", `/admin/tickets/${id}`, boss.headers)).json().stage).toBe(stages(page)[id]);
  });
});

describe("an erased person", () => {
  it("the row and the ticket carry personErased, no name; nobody else carries it", async () => {
    const gone = await insertRider(database.db);
    await database.db.updateTable("riders").set({ erased_at: ago(5) }).where("rider_id", "=", gone).execute();
    const goneDriver = await insertDriver(database.db);
    await database.db.updateTable("drivers").set({ erased_at: ago(5) }).where("driver_id", "=", goneDriver).execute();
    await ticket("here", { last: 1 });
    await ticket("gone", { last: 2, more: { rider_id: gone } });
    await ticket("gone_driver", { side: "driver", last: 3, more: { driver_id: goneDriver } });
    const rows = (await list("?order=newest"))["items"] as Json[];
    expect(rows.map((t) => t["personErased"])).toEqual([undefined, true, true]);
    expect(rows[1]).not.toHaveProperty("person");
    expect((await call(app, "GET", "/admin/tickets/gone", staff.headers)).json()).toMatchObject({ personErased: true });
  });
});

describe("on each row", () => {
  it("unreadCountForAdmin: the person's messages after the staff's last answer; an automatic message is no answer", async () => {
    await ticket("t1", { waiting: 10, last: 10 });
    await say("t1", "rider");
    await say("t1", "support");
    await say("t1", "rider");
    await say("t1", "support", "person_wrote");
    await say("t1", "rider");
    await ticket("t2", { waiting: null, status: "pending", last: 20 });
    await say("t2", "rider");
    await say("t2", "support");
    const rows = (await list(""))["items"] as Json[];
    expect(rows.map((t) => [t["ticketId"], t["unreadForAdmin"], t["unreadCountForAdmin"]])).toEqual([["t1", true, 2], ["t2", false, 0]]);
  });

  it("trip: the ride's id, its start and its zone; a booked ride starts at its booked time; no ride, no trip", async () => {
    const live = await insertTrip(database.db, rider, { status: "completed" });
    const booked = await insertTrip(database.db, rider, { status: "completed", kind: "scheduled" });
    await database.db.updateTable("trips").set({ created_at: ago(300), zone_id: "Z001" }).where("trip_id", "in", [live, booked]).execute();
    await database.db.updateTable("trips").set({ scheduled_at: ago(120) }).where("trip_id", "=", booked).execute();
    await ticket("t1", { last: 1, trip: live });
    await ticket("t2", { last: 2, trip: booked });
    await ticket("t3", { last: 3 });
    const rows = (await list("?order=newest"))["items"] as Json[];
    expect(rows[0]!["trip"]).toEqual({ tripId: live, startsAt: ago(300).toISOString(), zoneId: "Z001", timeZone: "Europe/Stockholm" });
    expect(rows[1]!["trip"]).toEqual({ tripId: booked, startsAt: ago(120).toISOString(), zoneId: "Z001", timeZone: "Europe/Stockholm" });
    expect(rows[2]).not.toHaveProperty("trip");
    expect(ids(await list(`?tripId=${live}`))).toEqual(["t1"]);
  });
});
