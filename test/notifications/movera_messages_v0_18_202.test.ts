import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";
import { MOVERA_SEND, moveraNotice, moveraSendHandler } from "../../src/support/moveraMessage.js";

/**
 * v0.18.202 job 4 step 3 (contract.json#driverNoticeGroups.moveraSend; Fable 2026-12-05): Movera messages to drivers are
 * support tickets with origin movera; each message is a movera_message notice; bulk sends run in batches from a cursor.
 */
let database: TestDatabase;
let app: Awaited<ReturnType<typeof testWorld>>;
const clock = { now: new Date("2026-12-05T08:00:00Z") };
let admin: { headers: Record<string, string>; adminId: string };
let driver: { headers: Record<string, string>; id: string };
const subject = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub as string;
const quiet = { warn: () => {}, error: () => {}, info: () => {} };
const worker = () => new TimerWorker(database.db, { handlers: { [MOVERA_SEND]: moveraSendHandler }, logger: quiet as never, clock: () => clock.now });

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const a = await adminSession(app, database.db, "super", { now: clock.now });
  admin = { headers: a.headers, adminId: a.adminId };
  const d = await signIn(app, TEST_PHONES[0]!, "driver");
  driver = { headers: d.headers, id: subject(d.token) };
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(() => {
  clock.now = new Date(clock.now.getTime() + 60_000);
});

const notices = (driverId: string) => database.db.selectFrom("notifications").selectAll().where("subject_id", "=", driverId).orderBy("created_at").execute();
const send = (driverId: string, text: string, title?: string) => call(app, "POST", `/admin/drivers/${driverId}/message`, admin.headers, { text, ...(title ? { title } : {}) });

describe("single send", () => {
  it("opens one origin movera ticket and writes a movera_message notice (messages, important, bell, ticketId, deep link, push after commit)", async () => {
    const res = await send(driver.id, "Nya regler vid Arlanda", "Arlanda");
    expect(res.statusCode, res.body).toBe(201);
    const t = res.json();
    expect(t).toMatchObject({ origin: "movera", openedBy: "admin", visibleToPerson: true, driverId: driver.id });
    const n = (await notices(driver.id)).filter((r) => r.kind === "movera_message");
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ notice_group: "messages", important: true, bell: true, title: "Arlanda", body: "Nya regler vid Arlanda", deep_link: `movera-driver://support/${t.ticketId}`, pushed_at: null });
    expect(n[0]!.data).toMatchObject({ ticketId: t.ticketId });
  });
  it("a second message goes into the same open movera ticket", async () => {
    const first = (await call(app, "GET", "/support/tickets", driver.headers)).json().items.filter((x: { origin?: string }) => x.origin === "movera");
    const res = await send(driver.id, "En sak till");
    expect(res.json().ticketId).toBe(first[0].ticketId);
    const n = (await notices(driver.id)).filter((r) => r.kind === "movera_message");
    expect(n.at(-1)!.title).toBe("Meddelande från Movera");
  });
  it.each([["emoji", "😀"], ["family emoji", "👨‍👩‍👧‍👦"], ["flag", "🇹🇳"], ["separate accent", "e\u0301"], ["Arabic", "م"], ["plain", "a"]])("a long text (%s) is cut at 300 characters, never inside one; exactly 300 stay whole", async (_name, letter) => {
    const other = await insertDriver(database.db);
    const body = async () => (await notices(other)).at(-1)!.body;
    await moveraNotice(database.db, { ticket_id: "tkt_cut", driver_id: other, zone_id: null }, letter.repeat(301), undefined, clock.now);
    expect(await body()).toBe(`${letter.repeat(299)}…`);
    await moveraNotice(database.db, { ticket_id: "tkt_cut", driver_id: other, zone_id: null }, letter.repeat(300), undefined, new Date(clock.now.getTime() + 1000));
    expect(await body()).toBe(letter.repeat(300));
  });
  it("owner 2026-12-05: bulk and all need drivers.broadcast; support.reply alone gets 403 there but may send one", async () => {
    const s = await adminSession(app, database.db, "support", { now: clock.now });
    expect((await call(app, "POST", "/admin/drivers/messages", s.headers, { driverIds: [driver.id], title: "t", body: "b" })).statusCode).toBe(403);
    expect((await call(app, "POST", "/admin/drivers/messages", s.headers, { all: true, title: "t", body: "b" })).statusCode).toBe(403);
    expect((await call(app, "POST", "/admin/drivers/messages", s.headers, { all: true, dryRun: true, title: "t", body: "b" })).statusCode).toBe(403);
    expect((await call(app, "GET", "/admin/drivers/messages/snd_x", s.headers)).statusCode).toBe(403);
    await database.db.updateTable("support_tickets").set({ status: "resolved" }).where("origin", "=", "movera").execute();
    expect((await call(app, "POST", `/admin/drivers/${driver.id}/message`, s.headers, { text: "En" })).statusCode).toBe(201);
  });
  it("only an admin with support.reply may send (finance: 403)", async () => {
    const f = await adminSession(app, database.db, "finance", { now: clock.now });
    expect((await call(app, "POST", `/admin/drivers/${driver.id}/message`, f.headers, { text: "x" })).statusCode).toBe(403);
    expect((await call(app, "POST", "/admin/drivers/messages", f.headers, { driverIds: [driver.id], title: "t", body: "b" })).statusCode).toBe(403);
  });
});

describe("replies", () => {
  it("an admin reply on a movera ticket writes movera_message; on a driver-opened ticket support_reply", async () => {
    const movera = (await send(driver.id, "Hej")).json().ticketId as string;
    await database.db.updateTable("support_tickets").set({ assigned_admin_id: null }).execute();
    expect((await call(app, "POST", `/admin/tickets/${movera}/reply`, admin.headers, { text: "Svar" })).statusCode).toBe(200);
    expect((await notices(driver.id)).at(-1)).toMatchObject({ kind: "movera_message", body: "Svar", notice_group: "messages", important: true });
    const own = await call(app, "POST", "/support/tickets", driver.headers, { category: "help", subject: "Fråga", text: "Hur?" });
    expect(own.statusCode, own.body).toBe(201);
    expect(own.json().origin).toBe("person");
    expect((await call(app, "POST", `/admin/tickets/${own.json().ticketId}/reply`, admin.headers, { text: "Så här" })).statusCode).toBe(200);
    expect((await notices(driver.id)).at(-1)).toMatchObject({ kind: "support_reply", notice_group: "messages", important: true });
  });
  it("a driver reply on an open movera ticket is accepted and unread for the admin; on a closed one 409 ticket_closed", async () => {
    const id = (await send(driver.id, "Svara gärna")).json().ticketId as string;
    const r = await call(app, "POST", `/support/tickets/${id}/messages`, driver.headers, { text: "Ok!" });
    expect(r.statusCode, r.body).toBe(201);
    expect((await call(app, "GET", `/admin/tickets/${id}`, admin.headers)).json().unreadForAdmin).toBe(true);
    const list = (await call(app, "GET", "/admin/tickets?origin=movera", admin.headers)).json().items;
    expect(list.every((t: { origin: string }) => t.origin === "movera")).toBe(true);
    expect(list.find((t: { ticketId: string }) => t.ticketId === id).unreadForAdmin).toBe(true);
    await database.db.updateTable("support_tickets").set({ status: "closed" }).where("ticket_id", "=", id).execute();
    const closed = await call(app, "POST", `/support/tickets/${id}/messages`, driver.headers, { text: "Hallå?" });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().reason).toBe("ticket_closed");
  });
});

describe("reopen", () => {
  it("admin only; open is a no-op; after reopen the driver can write again", async () => {
    await database.db.updateTable("support_tickets").set({ status: "resolved" }).where("origin", "=", "movera").execute();
    const id = (await send(driver.id, "Nytt")).json().ticketId as string;
    await database.db.updateTable("support_tickets").set({ assigned_admin_id: null }).execute();
    const before = (await call(app, "GET", `/admin/tickets/${id}`, admin.headers)).json();
    const noop = await call(app, "POST", `/admin/tickets/${id}/reopen`, admin.headers, { reason: "x" });
    expect(noop.statusCode, noop.body).toBe(200);
    expect(noop.json().status).toBe(before.status);
    await database.db.updateTable("support_tickets").set({ status: "closed" }).where("ticket_id", "=", id).execute();
    expect((await call(app, "POST", `/admin/tickets/${id}/reopen`, driver.headers, { reason: "x" })).statusCode).toBe(403);
    expect((await call(app, "POST", `/admin/tickets/${id}/reopen`, admin.headers, { reason: "Följ upp" })).json().status).toBe("open");
    expect((await call(app, "POST", `/support/tickets/${id}/messages`, driver.headers, { text: "Tack" })).statusCode).toBe(201);
  });
});

describe("reading the ticket marks its notices read", () => {
  it("every notice with that ticketId is read and the counts drop", async () => {
    await database.db.updateTable("support_tickets").set({ status: "resolved" }).where("origin", "=", "movera").execute();
    await database.db.updateTable("notifications").set({ read_at: clock.now }).execute();
    const id = (await send(driver.id, "Ett")).json().ticketId as string;
    await send(driver.id, "Två");
    expect((await call(app, "GET", "/notifications/unread-counts", driver.headers)).json().byGroup.messages).toBe(2);
    expect((await call(app, "GET", `/support/tickets/${id}`, driver.headers)).statusCode).toBe(200);
    const c = (await call(app, "GET", "/notifications/unread-counts", driver.headers)).json();
    expect([c.total, c.important, c.byGroup.messages]).toEqual([0, 0, 0]);
  });
});

describe("bulk send", () => {
  it("3 drivers: 3 tickets and 3 notices; the same Idempotency-Key again sends nothing", async () => {
    const ids = [await insertDriver(database.db), await insertDriver(database.db), await insertDriver(database.db)];
    await database.db.updateTable("drivers").set({ created_at: new Date("2026-01-01T00:00:00Z") }).execute();
    const key = "bulk-key-000000000001";
    const body = { driverIds: ids, title: "Info", body: "Hej alla" };
    const res = await call(app, "POST", "/admin/drivers/messages", admin.headers, body, key);
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toMatchObject({ queued: 3, sentBy: admin.adminId });
    await worker().runDue();
    for (const d of ids) {
      expect((await notices(d)).filter((n) => n.kind === "movera_message")).toHaveLength(1);
      expect(await database.db.selectFrom("support_tickets").select("origin").where("driver_id", "=", d).execute()).toEqual([{ origin: "movera" }]);
    }
    const again = await call(app, "POST", "/admin/drivers/messages", admin.headers, body, key);
    expect(again.json().sendId).toBe(res.json().sendId);
    await worker().runDue();
    for (const d of ids) expect((await notices(d)).filter((n) => n.kind === "movera_message")).toHaveLength(1);
    const st = (await call(app, "GET", `/admin/drivers/messages/${res.json().sendId}`, admin.headers)).json();
    expect(st).toMatchObject({ queued: 3, sent: 3, skipped: 0, done: true, all: false, sentBy: admin.adminId });
  });
  it("driverIds or all, not both; a bad body is 400", async () => {
    expect((await call(app, "POST", "/admin/drivers/messages", admin.headers, { driverIds: [driver.id], all: true, title: "t", body: "b" })).statusCode).toBe(400);
    expect((await call(app, "POST", "/admin/drivers/messages", admin.headers, { title: "t", body: "b" })).statusCode).toBe(400);
  });
  it("all: batches, skips blocked and deleted drivers, records sender, time and count; stopped halfway it goes on from its cursor", async () => {
    await database.db.deleteFrom("notifications").execute();
    const total = await database.db.selectFrom("drivers").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow();
    const extra: string[] = [];
    for (let k = 0; k < 450; k++) extra.push(await insertDriver(database.db));
    await database.db.updateTable("drivers").set({ account_status: "suspended" }).where("driver_id", "=", extra[0]!).execute();
    await database.db.updateTable("drivers").set({ deletion_requested_at: clock.now }).where("driver_id", "=", extra[1]!).execute();
    const expected = Number(total.n) + 450 - 2;
    // Fix 1 (snapshot): every driver here existed before the send.
    await database.db.updateTable("drivers").set({ created_at: new Date("2026-01-01T00:00:00Z") }).execute();
    const res = await call(app, "POST", "/admin/drivers/messages", admin.headers, { all: true, title: "Alla", body: "Till alla" });
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().queued).toBe(expected);
    const sendId = res.json().sendId as string;
    // One batch only (as if the server stopped after it), then the rest. Other kinds out of the way (no handler here).
    await database.db.deleteFrom("timers").where("kind", "!=", MOVERA_SEND).execute();
    expect(await worker().runOne()).toBe(true);
    const half = (await call(app, "GET", `/admin/drivers/messages/${sendId}`, admin.headers)).json();
    expect(half.sent + half.skipped).toBe(200);
    expect(half).toMatchObject({ done: false, all: true, sentBy: admin.adminId, sentAt: clock.now.toISOString() });
    await worker().runDue();
    const done = (await call(app, "GET", `/admin/drivers/messages/${sendId}`, admin.headers)).json();
    expect(done).toMatchObject({ queued: expected, sent: expected, done: true });
    const rows = await database.db.selectFrom("notifications").select(["subject_id"]).where("kind", "=", "movera_message").execute();
    expect(rows).toHaveLength(expected);
    expect(new Set(rows.map((r) => r.subject_id)).size).toBe(expected);
    expect(rows.map((r) => r.subject_id)).not.toContain(extra[0]);
    expect(rows.map((r) => r.subject_id)).not.toContain(extra[1]);
    const audit = await database.db.selectFrom("admin_audit").selectAll().where("action", "=", "driver.message_bulk").execute();
    expect(audit.length).toBeGreaterThan(0);
  });
});

describe("step 3 fixes (Fable 2026-12-05)", () => {
  it("fix 1: All is a snapshot: a driver created after sentAt is never sent to; sent never exceeds queued", async () => {
    await database.db.deleteFrom("timers").execute();
    await database.db.updateTable("drivers").set({ created_at: new Date("2026-01-01T00:00:00Z") }).execute();
    const res = await call(app, "POST", "/admin/drivers/messages", admin.headers, { all: true, title: "Snap", body: "Bara de som fanns" });
    const sendId = res.json().sendId as string;
    const late = await insertDriver(database.db);
    await database.db.updateTable("drivers").set({ created_at: new Date(clock.now.getTime() + 1000) }).where("driver_id", "=", late).execute();
    await worker().runDue();
    const st = (await call(app, "GET", `/admin/drivers/messages/${sendId}`, admin.headers)).json();
    expect(st.done).toBe(true);
    expect(st.sent).toBeLessThanOrEqual(st.queued);
    expect(st.sent).toBe(res.json().queued);
    expect((await notices(late)).filter((n) => n.kind === "movera_message")).toHaveLength(0);
  });
  it("fix 2: dryRun answers the server's count with the same query and sends nothing", async () => {
    const before = await database.db.selectFrom("movera_sends").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow();
    await database.db.updateTable("drivers").set({ created_at: new Date("2026-01-01T00:00:00Z") }).execute();
    const dry = await call(app, "POST", "/admin/drivers/messages", admin.headers, { all: true, dryRun: true, title: "t", body: "b" });
    expect(dry.statusCode, dry.body).toBe(200);
    const real = await call(app, "POST", "/admin/drivers/messages", admin.headers, { all: true, title: "t", body: "b" });
    expect(dry.json()).toEqual({ queued: real.json().queued });
    const after = await database.db.selectFrom("movera_sends").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(Number(before.n) + 1);
    await database.db.deleteFrom("timers").execute();
  });
  it("fix 3: close without text on a movera ticket (no notice, no push); a person ticket is 409 not_movera_ticket", async () => {
    await database.db.updateTable("support_tickets").set({ status: "resolved" }).where("origin", "=", "movera").execute();
    const id = (await send(driver.id, "Stäng mig")).json().ticketId as string;
    await database.db.updateTable("support_tickets").set({ assigned_admin_id: null }).execute();
    const count = (await notices(driver.id)).length;
    const res = await call(app, "POST", `/admin/tickets/${id}/close`, admin.headers, {});
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().status).toBe("closed");
    expect((await notices(driver.id)).length).toBe(count);
    expect((await call(app, "POST", `/admin/tickets/${id}/close`, admin.headers, {})).statusCode).toBe(200);
    const own = (await call(app, "POST", "/support/tickets", driver.headers, { category: "help", subject: "Min", text: "Fråga" })).json().ticketId as string;
    const refused = await call(app, "POST", `/admin/tickets/${own}/close`, admin.headers, {});
    expect(refused.statusCode).toBe(409);
    expect(refused.json().reason).toBe("not_movera_ticket");
  });
});
