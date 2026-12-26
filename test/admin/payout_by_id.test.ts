import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";
import { testWorld } from "../support/world.js";

/**
 * Contract v0.18.312 (contract.json#payoutById): GET /admin/payouts/{payoutId} gives one payout, the same row as in the
 * list GET /admin/payouts, with the list's rights and zone rule. Unknown and outside the admin's zones are the same 404.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-20T10:00:00Z") };
const heads: Record<string, Record<string, string>> = {};
const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url: `/api/v1${url}`, headers });

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  const driver = await insertDriver(database.db);
  const payout = (n: number, zone: string | null) => ({
    payout_id: `pyt_one_${n}`, driver_id: driver, zone_id: zone, currency: "SEK", amount_minor: 1000 * n, lines: JSON.stringify([]), trip_count: 0, source: "weekly", status: n === 1 ? "paid" : "pending",
    period_start: new Date(Date.UTC(2026, 9, n)), period_end: new Date(Date.UTC(2026, 9, n + 1)), created_at: new Date(Date.UTC(2026, 9, n + 1)), paid_at: n === 1 ? new Date(Date.UTC(2026, 9, 9)) : null,
  });
  await database.db.insertInto("payouts").values([payout(1, "Z001"), payout(2, "Z001"), payout(3, "Z002"), payout(4, null)] as never).execute();
  heads["super"] = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  heads["z001"] = (await adminSession(app, database.db, "super", { zoneIds: ["Z001"], now: clock.now })).headers;
  heads["support"] = (await adminSession(app, database.db, "support", { now: clock.now })).headers;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

describe("GET /admin/payouts/{payoutId}", () => {
  it("gives a payout that is not on the first page, exactly the list's row", async () => {
    const first = (await get("/admin/payouts?limit=1", heads["super"])).json();
    expect(first.items.map((p: { payoutId: string }) => p.payoutId)).not.toContain("pyt_one_1");
    const all = (await get("/admin/payouts?limit=50", heads["super"])).json().items as { payoutId: string }[];
    expect(all).toHaveLength(4);
    for (const item of all) {
      const res = await get(`/admin/payouts/${item.payoutId}`, heads["super"]);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual(item);
    }
  });

  it("follows the list's zones: outside them (or without a zone) is the same answer as unknown", async () => {
    const inside = ((await get("/admin/payouts?limit=50", heads["z001"])).json().items as { payoutId: string }[]).map((p) => p.payoutId).sort();
    expect(inside).toEqual(["pyt_one_1", "pyt_one_2"]);
    for (const id of inside) expect((await get(`/admin/payouts/${id}`, heads["z001"])).statusCode).toBe(200);
    const answers = [];
    for (const id of ["pyt_one_3", "pyt_one_4", "pyt_none"]) {
      const res = await get(`/admin/payouts/${id}`, heads["z001"]);
      const { requestId: _requestId, ...body } = res.json();
      answers.push({ status: res.statusCode, body });
    }
    expect(answers[0]).toMatchObject({ status: 404, body: { code: "not_found", reason: "payout_not_found" } });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it("asks for the list's right: every kind of admin gets the list's answer, and nobody without sign-in", async () => {
    for (const who of Object.keys(heads)) {
      const list = (await get("/admin/payouts", heads[who])).statusCode;
      expect((await get("/admin/payouts/pyt_one_1", heads[who])).statusCode, who).toBe(list);
    }
    expect((await get("/admin/payouts", heads["support"])).statusCode).toBe(403);
    expect((await get("/admin/payouts/pyt_one_1")).statusCode).toBe(401);
  });

  it("reads only", async () => {
    const read = async () => JSON.stringify([await database.db.selectFrom("payouts").selectAll().orderBy("payout_id").execute(), await database.db.selectFrom("admin_audit").selectAll().execute()]);
    const before = await read();
    expect((await get("/admin/payouts/pyt_one_2", heads["super"])).statusCode).toBe(200);
    expect(await read()).toBe(before);
  });
});
