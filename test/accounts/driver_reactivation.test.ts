import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { TEST_CODE } from "../../src/auth/service.js";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { adminSession } from "../support/admin.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * contract v0.18.188 (contract.json#deletionFollowUp.reactivation; owner 2026-11-29 "a driver who deleted his account
 * can REACTIVATE it within the 30 days, for example by signing in again with SMS; after 30 days the data is erased as
 * today"): sign-in in the window restores the account, cancels the erase, closes the follow-up ticket with a note;
 * debts and blocks still apply; after the window 403 account_closed; riders unchanged.
 */

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-29T10:00:00Z") };
const DAY = 86_400_000;
const ALI = TEST_PHONES[0]!;
const BO = TEST_PHONES[1]!;
const SARA = TEST_PHONES[2]!;

async function verify(phone: string, appName: "driver" | "rider") {
  const challenge = await app.inject({ method: "POST", url: "/api/v1/auth/otp/request", payload: { phone, app: appName } });
  return app.inject({ method: "POST", url: "/api/v1/auth/otp/verify", payload: { phone, sessionId: challenge.json().sessionId, code: TEST_CODE } });
}
const driverId = async (phone: string) => (await database.db.selectFrom("drivers").select("driver_id").where("phone", "=", phone).executeTakeFirstOrThrow()).driver_id;
const deletionTickets = (id: string) => database.db.selectFrom("support_tickets").selectAll().where("driver_id", "=", id).where("category", "=", "account_deletion").orderBy("created_at").execute();

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("driver reactivation within the erase window (v0.18.188)", () => {
  let ali = "";

  it("a sign-in on day 10 restores the account: erase cancelled, ticket closed with a note, kept debt record gone, block kept", async () => {
    const h = (await signIn(app, ALI, "driver")).headers;
    ali = await driverId(ALI);
    await database.db.updateTable("drivers").set({ first_name: "Ali", country: "SE", account_status: "suspended" }).where("driver_id", "=", ali).execute();
    expect((await call(app, "POST", "/driver/account/deletion", h)).statusCode).toBe(202);
    await database.db.insertInto("kept_debts").values({ account_kind: "driver", account_id: ali, first_name: "Ali", last_name: "", phone: ALI, amount_minor: 12000, currency: "SEK", created_at: clock.now }).execute();
    clock.now = new Date(clock.now.getTime() + 10 * DAY);
    const res = await verify(ALI, "driver");
    expect(res.statusCode).toBe(200);
    expect(res.json().reactivated).toBe(true);
    const row = await database.db.selectFrom("drivers").select(["deletion_requested_at", "account_status", "online_status"]).where("driver_id", "=", ali).executeTakeFirstOrThrow();
    expect(row.deletion_requested_at).toBeNull();
    // Blocks still apply: the status is untouched; he stays offline.
    expect([row.account_status, row.online_status]).toEqual(["suspended", "offline"]);
    expect((await database.db.selectFrom("kept_debts").select("account_id").where("account_id", "=", ali).execute()).length).toBe(0);
    const [t] = await deletionTickets(ali);
    expect(t!.status).toBe("closed");
    const msgs = await database.db.selectFrom("ticket_messages").select("text").where("ticket_id", "=", t!.ticket_id).orderBy("n").execute();
    expect(msgs[msgs.length - 1]!.text).toContain("Reactivated by the driver by signing in on 2026-12-09");
    // The welcome-back flag comes once.
    const again = await verify(ALI, "driver");
    expect(again.statusCode).toBe(200);
    expect(again.json().reactivated).toBeUndefined();
  });

  it("the erase job never erases a reactivated driver; a later delete opens a new follow-up ticket", async () => {
    clock.now = new Date(clock.now.getTime() + 40 * DAY);
    await eraseDueAccounts(database.db, clock.now);
    expect((await database.db.selectFrom("drivers").select("erased_at").where("driver_id", "=", ali).executeTakeFirstOrThrow()).erased_at).toBeNull();
    await database.db.updateTable("drivers").set({ account_status: "active" }).where("driver_id", "=", ali).execute();
    const h = (await signIn(app, ALI, "driver")).headers;
    expect((await call(app, "POST", "/driver/account/deletion", h)).statusCode).toBe(202);
    const all = await deletionTickets(ali);
    expect(all.map((x) => x.status)).toEqual(["closed", "open"]);
  });

  it("at the end of the window (day 30) the sign-in is refused as before", async () => {
    const h = (await signIn(app, BO, "driver")).headers;
    const bo = await driverId(BO);
    await database.db.updateTable("drivers").set({ country: "SE" }).where("driver_id", "=", bo).execute();
    expect((await call(app, "POST", "/driver/account/deletion", h)).statusCode).toBe(202);
    clock.now = new Date(clock.now.getTime() + 30 * DAY);
    const res = await verify(BO, "driver");
    expect(res.statusCode).toBe(403);
    expect(res.json().reason).toBe("account_closed");
    expect((await database.db.selectFrom("drivers").select("deletion_requested_at").where("driver_id", "=", bo).executeTakeFirstOrThrow()).deletion_requested_at).not.toBeNull();
  });

  it("riders are unchanged: a sign-in in the window is still 403 account_closed", async () => {
    const h = (await signIn(app, SARA, "rider")).headers;
    expect((await call(app, "POST", "/account/deletion", h)).statusCode).toBe(202);
    clock.now = new Date(clock.now.getTime() + 2 * DAY);
    const res = await verify(SARA, "rider");
    expect(res.statusCode).toBe(403);
    expect(res.json().reason).toBe("account_closed");
  });

  it("the admin history shows the reactivated deletion with its date, also in the CSV", async () => {
    const admin = await adminSession(app, database.db, "super", { now: clock.now });
    const items = (await call(app, "GET", "/admin/deleted-accounts?kind=driver", admin.headers)).json().items as Array<Record<string, unknown>>;
    const mine = items.filter((x) => x.accountId === ali);
    expect(mine.map((x) => x.status)).toEqual(["closed", "reactivated"]);
    expect(mine[1]!.reactivatedAt).toBe("2026-12-09T10:00:00.000Z");
    expect(mine[1]!.ticketId).toBe((await deletionTickets(ali))[0]!.ticket_id);
    const csv = (await call(app, "GET", "/admin/deleted-accounts.csv?kind=driver", admin.headers)).body.replace(/^\uFEFF/, "");
    expect(csv.split("\r\n")[0]!.endsWith(",reactivatedAt")).toBe(true);
    expect(csv).toContain(",reactivated,");
  });
});
