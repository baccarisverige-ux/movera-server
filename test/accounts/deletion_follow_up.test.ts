import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { findCauses } from "../../src/alerts/detector.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { adminSession } from "../support/admin.js";
import { insertTrip } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * contract v0.18.188 (contract.json#deletionFollowUp; owner 2026-11-29 "safe way" + "deleted account history"): the
 * driver's direct delete is unchanged and opens exactly one account_deletion follow-up ticket; the admin history.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-29T10:00:00Z") };
const DAY = 86_400_000;
const ALI = TEST_PHONES[0]!;
const SARA = TEST_PHONES[1]!;
const BUSY = TEST_PHONES[2]!;
let ali = "";
let sara = "";

const tickets = (driverId: string) =>
  database.db.selectFrom("support_tickets").selectAll().where("driver_id", "=", driverId).where("category", "=", "account_deletion").execute();
async function eraseOn() {
  await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 9, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: clock.now, published_by: null }).execute();
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("driver account deletion follow-up ticket (v0.18.188)", () => {
  it("deleting creates exactly one account_deletion ticket, linked to the driver; the delete itself is unchanged", async () => {
    const h = (await signIn(app, ALI, "driver")).headers;
    ali = (await database.db.selectFrom("drivers").select("driver_id").where("phone", "=", ALI).executeTakeFirstOrThrow()).driver_id;
    await database.db.updateTable("drivers").set({ first_name: "Ali", country: "SE" }).where("driver_id", "=", ali).execute();
    const res = await call(app, "POST", "/driver/account/deletion", h);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: "requested", requestedAt: clock.now.toISOString(), eraseDueAt: new Date(clock.now.getTime() + 30 * DAY).toISOString() });
    const rows = await tickets(ali);
    expect(rows.length).toBe(1);
    expect([rows[0]!.opened_by, rows[0]!.status, rows[0]!.subject, rows[0]!.rider_id]).toEqual(["driver", "open", "Radera mitt konto", null]);
    const msgs = await database.db.selectFrom("ticket_messages").select(["sender", "text"]).where("ticket_id", "=", rows[0]!.ticket_id).execute();
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.sender).toBe("driver");
    expect(msgs[0]!.text).toContain(new Date(clock.now.getTime() + 30 * DAY).toISOString().slice(0, 10));
    // Closed at once as before.
    expect((await call(app, "GET", "/driver/profile", h)).statusCode).toBe(401);
  });

  it("deleting twice does not duplicate the ticket", async () => {
    const { requestAccountDeletion } = await import("../../src/accounts/deletion.js");
    await database.db.transaction().execute((trx) => requestAccountDeletion(trx, "driver", ali, new Date(clock.now.getTime() + 1000)));
    expect((await tickets(ali)).length).toBe(1);
  });

  it("a refused request (open trip) opens no ticket; a rider deletion opens none", async () => {
    const h = (await signIn(app, BUSY, "driver")).headers;
    const busy = (await database.db.selectFrom("drivers").select("driver_id").where("phone", "=", BUSY).executeTakeFirstOrThrow()).driver_id;
    const rh = (await signIn(app, SARA, "rider")).headers;
    sara = (await database.db.selectFrom("riders").select("rider_id").where("phone", "=", SARA).executeTakeFirstOrThrow()).rider_id;
    const trip = await insertTrip(database.db, sara, { status: "accepted", driverId: busy });
    expect((await call(app, "POST", "/driver/account/deletion", h)).statusCode).toBe(409);
    expect((await tickets(busy)).length).toBe(0);
    await database.db.updateTable("trips").set({ status: "completed" }).where("trip_id", "=", trip).execute();
    await database.db.updateTable("riders").set({ first_name: "Sara" }).where("rider_id", "=", sara).execute();
    expect((await call(app, "POST", "/account/deletion", rh)).statusCode).toBe(202);
    expect((await database.db.selectFrom("support_tickets").select("ticket_id").where("rider_id", "=", sara).execute()).length).toBe(0);
  });

  it("the apps cannot open an account_deletion ticket themselves (server-only category)", async () => {
    const h = (await signIn(app, TEST_PHONES[3]!, "driver")).headers;
    const res = await call(app, "POST", "/support/tickets", h, { category: "account_deletion", subject: "x", text: "y" });
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("invalid_ticket_category");
  });

  it("the admin history: drivers tab with the ticket, status closed and days left; kept counts; never the phone", async () => {
    clock.now = new Date(clock.now.getTime() + 10 * DAY);
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const res = await call(app, "GET", "/admin/deleted-accounts?kind=driver", admin.headers);
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Array<Record<string, unknown>>;
    expect(items.length).toBe(1);
    const t = (await tickets(ali))[0]!;
    expect(items[0]).toMatchObject({ accountKind: "driver", accountId: ali, startedBy: "person", status: "closed", daysLeft: 20, firstName: "Ali", country: "SE", ticketId: t.ticket_id, kept: { trips: 0, earningsEntries: 0, walletEntries: 0, debts: 0 } });
    expect(JSON.stringify(res.json())).not.toContain(ALI.slice(1));
    const riders = (await call(app, "GET", "/admin/deleted-accounts?kind=rider", admin.headers)).json().items as Array<Record<string, unknown>>;
    expect(riders.map((r) => [r.accountId, r.status, r.ticketId, (r.kept as { trips: number }).trips])).toEqual([[sara, "closed", undefined, 1]]);
    // Filters: a date range before the request and another country find nothing.
    expect((await call(app, "GET", "/admin/deleted-accounts?kind=driver&to=2026-11-28", admin.headers)).json().items).toEqual([]);
    expect((await call(app, "GET", "/admin/deleted-accounts?kind=driver&country=FR", admin.headers)).json().items).toEqual([]);
    expect((await call(app, "GET", "/admin/deleted-accounts?kind=driver&from=2026-11-29&to=2026-11-29", admin.headers)).json().items.length).toBe(1);
  });

  it("the name only with viewSensitive; the read permission per tab", async () => {
    const finance = await adminSession(app, database.db, "finance", { now: clock.now });
    expect((await call(app, "GET", "/admin/deleted-accounts?kind=driver", finance.headers)).statusCode).toBe(403);
    const rider = (await call(app, "GET", "/admin/deleted-accounts?kind=rider", finance.headers)).json().items[0];
    expect(rider.firstName).toBeUndefined();
    const viewer = await adminSession(app, database.db, "viewer", { now: clock.now });
    expect((await call(app, "GET", "/admin/deleted-accounts?kind=driver", viewer.headers)).json().items[0].firstName).toBeUndefined();
  });

  it("CSV export: same rows and privacy", async () => {
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const res = await call(app, "GET", "/admin/deleted-accounts.csv?kind=driver", admin.headers);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    const lines = res.body.replace(/^\uFEFF/, "").trim().split("\r\n");
    expect(lines[0]).toBe("accountKind,accountId,requestedAt,startedBy,status,eraseDueAt,daysLeft,erasedAt,country,firstName,ticketId,keptTrips,keptEarningsEntries,keptWalletEntries,keptDebts,reactivatedAt");
    expect(lines.length).toBe(2);
    expect(lines[1]).toContain(ali);
    expect(res.body).not.toContain(ALI.slice(1));
  });

  it("owner \"Yes, 30 days alert\": the support setting (default 30), the overdue mark on the ticket and the deletion_follow_up alert", async () => {
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const ticketId = (await tickets(ali))[0]!.ticket_id;
    const settings = async () => (await call(app, "GET", "/admin/support/settings?country=SE", admin.headers)).json();
    const put = async (extra: Record<string, unknown>) => {
      const cur = await settings();
      return call(app, "PUT", "/admin/support/settings", admin.headers, { country: "SE", expectedRev: cur.rev, topics: cur.topics, replies: cur.replies, ...extra });
    };
    const overdue = async () => (await findCauses(database.db, clock.now)).filter((c) => c.kind === "deletion_follow_up");
    expect((await settings()).deletionFollowUpDays).toBe(30);
    // Day 10 of 30: not overdue.
    let view = (await call(app, "GET", `/admin/tickets/${ticketId}`, admin.headers)).json();
    expect(view.followUpDueAt).toBe(new Date(Date.parse(view.createdAt) + 30 * DAY).toISOString());
    expect(view.late.followUp).toBe(false);
    expect(await overdue()).toEqual([]);
    // The admin sets 7 days: overdue now, one alert for the ticket, shown on the ticket.
    expect((await put({ deletionFollowUpDays: 7 })).statusCode).toBe(200);
    expect((await settings()).deletionFollowUpDays).toBe(7);
    const causes = await overdue();
    expect(causes.length).toBe(1);
    expect(causes[0]).toMatchObject({ kind: "deletion_follow_up", level: "important", ref: { ticketId, driverId: ali } });
    view = (await call(app, "GET", `/admin/tickets/${ticketId}`, admin.headers)).json();
    expect(view.late.followUp).toBe(true);
    // A save without the field keeps it; out of range is refused.
    expect((await put({})).statusCode).toBe(200);
    expect((await settings()).deletionFollowUpDays).toBe(7);
    expect((await put({ deletionFollowUpDays: 0 })).statusCode).toBe(400);
    // Other tickets never carry the mark.
    const list = (await call(app, "GET", "/admin/tickets", admin.headers)).json().items as Array<{ category: string; late?: { followUp?: boolean } }>;
    expect(list.filter((t) => t.category !== "account_deletion").every((t) => t.late?.followUp === undefined)).toBe(true);
    // Solved: the alert goes; the deletion itself is untouched.
    await database.db.updateTable("support_tickets").set({ status: "resolved" }).where("ticket_id", "=", ticketId).execute();
    expect(await overdue()).toEqual([]);
    await database.db.updateTable("support_tickets").set({ status: "open" }).where("ticket_id", "=", ticketId).execute();
    expect((await database.db.selectFrom("drivers").select("deletion_requested_at").where("driver_id", "=", ali).executeTakeFirstOrThrow()).deletion_requested_at).not.toBeNull();
    expect((await put({ deletionFollowUpDays: 30 })).statusCode).toBe(200);
  });

  it("data retention unchanged: after the erase the ticket and the trips stay; the history shows only the id and dates", async () => {
    clock.now = new Date(clock.now.getTime() + 25 * DAY);
    await eraseOn();
    const run = await eraseDueAccounts(database.db, clock.now);
    expect(run.erased).toBe(2);
    expect((await tickets(ali)).length).toBe(1);
    expect((await database.db.selectFrom("trips").select("trip_id").where("rider_id", "=", sara).execute()).length).toBe(1);
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    for (const kind of ["driver", "rider"]) {
      const item = (await call(app, "GET", `/admin/deleted-accounts?kind=${kind}`, admin.headers)).json().items[0];
      expect(item.status).toBe("erased");
      expect(item.erasedAt).toBe(clock.now.toISOString());
      expect(item.firstName).toBeUndefined();
      expect(item.daysLeft).toBeUndefined();
    }
  });
});
