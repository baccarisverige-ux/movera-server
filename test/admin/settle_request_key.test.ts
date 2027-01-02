import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepIdempotencyKeys } from "../../src/http/idempotency.js";
import { IDEMPOTENCY_KEY_TTL_MS } from "../../src/jobs/housekeeping.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, newKey, testWorld } from "../support/world.js";
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * TEN OF TEN, order 11: POST /admin/request-keys/settle says what became of an earlier request of the same admin, and a
 * key it lets go never runs later. Money is read from the rows, never from an answer.
 */
const SETTLE = "/admin/request-keys/settle";
const clock = { now: new Date("2026-11-20T10:00:00Z") };
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const ago = (ms: number) => new Date(clock.now.getTime() - ms);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOT_SENT = Symbol("the body has no sentAgoMs");
let database: TestDatabase;
let app: FastifyInstance;
let one: Awaited<ReturnType<typeof adminSession>>;
let two: Awaited<ReturnType<typeof adminSession>>;
let seq = 0;
const db = () => database.db;
const id = (prefix: string) => `${prefix}_settle${String(++seq).padStart(8, "0")}`;

const sum = async (q: ReturnType<typeof sql<{ n: string }>>) => Number((await q.execute(db())).rows[0]!.n);
const tripVersion = async (tripId: string) => (await db().selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).version;
const riderVersion = async (riderId: string) => (await db().selectFrom("riders").select("version").where("rider_id", "=", riderId).executeTakeFirstOrThrow()).version;
const rowOf = (adminId: string, key: string) => db().selectFrom("idempotency_keys").selectAll().where("actor", "=", "admin").where("subject_id", "=", adminId).where("key", "=", key).executeTakeFirst();
const moneyAudits = () => sum(sql<{ n: string }>`SELECT count(*) AS n FROM admin_audit WHERE action <> 'admin.request_key.settled'`);
const settledLines = async (key: string) => (await db().selectFrom("admin_audit").selectAll().where("action", "=", "admin.request_key.settled").where("target_id", "=", key).orderBy("at").execute());
const settle = (key: string, who = one, sentAgoMs: unknown = 0, more: object = {}) =>
  app.inject({ method: "POST", url: `/api/v1${SETTLE}`, headers: { ...who.headers, "content-type": "application/json" }, payload: { key, ...(sentAgoMs === NOT_SENT ? {} : { sentAgoMs }), ...more } as object });

async function ride() {
  const riderId = await insertRider(db());
  const driverId = await insertDriver(db());
  await db().updateTable("drivers").set({ zone_ids: ["Z001"], country: "SE" } as never).where("driver_id", "=", driverId).execute();
  const tripId = await insertTrip(db(), riderId, { status: "completed", driverId });
  await db()
    .updateTable("trips")
    .set({ zone_id: "Z001", currency: "SEK", fare_minor: 30_000, booked_fare_minor: 30_000, driver_earnings_minor: 24_000, commission_minor: 6_000, pickup_pay_minor: 0, driver_bonus_minor: 0, payment_method: "cash", payment_status: "captured", ended_at: clock.now } as never)
    .where("trip_id", "=", tripId)
    .execute();
  return { riderId, driverId, tripId };
}
type Command = { path: string; body: () => Promise<object>; moved: () => Promise<number>; amount: number };
const COMMANDS: Record<string, () => Promise<Command>> = {
  "refund of a part": async () => {
    const r = await ride();
    return { path: `/admin/trips/${r.tripId}/refund`, amount: 10_000, body: async () => ({ expectedVersion: await tripVersion(r.tripId), amount: sek(10_000), reason: "detour", reasonCode: "goodwill" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM refunds WHERE trip_id = ${r.tripId}`) };
  },
  "wallet credit": async () => {
    const r = await ride();
    return { path: `/admin/riders/${r.riderId}/wallet-credit`, amount: 5_000, body: async () => ({ expectedVersion: await riderVersion(r.riderId), amount: sek(5_000), reason: "long wait" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM wallet_entries WHERE rider_id = ${r.riderId}`) };
  },
  "driver pay": async () => {
    const r = await ride();
    return { path: `/admin/trips/${r.tripId}/driver-pay`, amount: 4_000, body: async () => ({ expectedVersion: await tripVersion(r.tripId), change: sek(4_000), reason: "long wait" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM earnings_entries WHERE trip_id = ${r.tripId} AND kind = 'adjustment'`) };
  },
  "driver bonus": async () => {
    const r = await ride();
    return { path: `/admin/trips/${r.tripId}/driver-bonus`, amount: 1_500, body: async () => ({ expectedVersion: await tripVersion(r.tripId), amount: sek(1_500), note: "thanks" }), moved: () => sum(sql`SELECT driver_bonus_minor AS n FROM trips WHERE trip_id = ${r.tripId}`) };
  },
  "driver paid Movera, a part": async () => {
    const r = await ride();
    await db().insertInto("payouts").values({ payout_id: id("pyt"), driver_id: r.driverId, zone_id: "Z001", currency: "SEK", amount_minor: -50_000, lines: "[]", trip_count: 1, source: "weekly", period_start: ago(9 * DAY), period_end: ago(2 * DAY), status: "pending", created_at: clock.now } as never).execute();
    const owed = async () => ((await call(app, "GET", "/admin/drivers-owing?limit=100", one.headers)).json().items as Array<{ driverId: string; owed: { amountMinor: number } }>).find((x) => x.driverId === r.driverId)!.owed.amountMinor;
    return { path: `/admin/drivers/${r.driverId}/paid-movera`, amount: 10_000, body: async () => ({ expectedOwed: sek(await owed()), amount: sek(10_000), reason: "swish received" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM earnings_entries WHERE driver_id = ${r.driverId} AND kind = 'paid_to_movera'`) };
  },
  "add or take money after a payout": async () => {
    const r = await ride();
    return { path: `/admin/drivers/${r.driverId}/payout-adjustments`, amount: 2_500, body: async () => ({ amount: sek(2_500), type: "correction", reason: "missing toll" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM payout_adjustments WHERE driver_id = ${r.driverId}`) };
  },
};
const post = async (c: Command, key: string, who = one, body?: object) => call(app, "POST", c.path, who.headers, body ?? { ...(await c.body()), approvalAware: true }, key);
const reused = (res: { statusCode: number; json: () => { code: string; reason: string } }) => {
  expect(res.statusCode).toBe(409);
  expect(res.json()).toMatchObject({ code: "conflict", reason: "idempotency_key_reused" });
};
/** Until a statement on the keys waits for another transaction: the settle really waits, it did not just answer late. */
async function waitsOnTheKey(): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const waiting = await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%idempotency_keys%' AND pid <> pg_backend_pid()`.execute(db());
    if (Number(waiting.rows[0]!.n) > 0) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error("no statement waited for the request in flight");
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  one = await adminSession(app, db(), "super", { now: clock.now });
  two = await adminSession(app, db(), "super", { now: clock.now });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  await db().updateTable("admin_approval_settings").set({ on_switch: false }).execute();
});

describe("settle a request key", () => {
  it("R1: a request that ran: the very first answer, and nothing moves again", async () => {
    const c = await COMMANDS["wallet credit"]!();
    const key = newKey();
    const first = await post(c, key);
    expect(first.statusCode, first.body).toBeLessThan(300);
    const audits = await moneyAudits();
    const res = await settle(key);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ outcome: "ran", status: first.statusCode, answer: first.body === "" ? null : first.json() });
    expect(await c.moved()).toBe(c.amount);
    expect(await moneyAudits()).toBe(audits);
    const lines = await settledLines(key);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ admin_id: one.adminId, detail: { outcome: "ran", method: "POST", route: `/api/v1${c.path}` } });
  });

  it("R2: a key never seen: never_ran, and the late first request is refused", async () => {
    const c = await COMMANDS["wallet credit"]!();
    const key = newKey();
    const audits = await moneyAudits();
    const res = await settle(key);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ outcome: "never_ran" });
    reused(await post(c, key));
    expect(await c.moved()).toBe(0);
    expect(await moneyAudits()).toBe(audits);
    expect((await settledLines(key)).map((l) => l.detail)).toEqual([{ outcome: "never_ran" }]);
  });

  for (const end of ["commits", "rolls back"] as const) {
    it(`R3: the first request is still in flight: settle waits; it ${end}`, async () => {
      const c = await COMMANDS["wallet credit"]!();
      const key = newKey();
      // The rider's row is held, so the real command stands still inside its own transaction, its key already claimed.
      const riderId = c.path.split("/")[3]!;
      const body = { ...(await c.body()), approvalAware: true };
      const holder = await database.pool.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM riders WHERE rider_id = $1 FOR UPDATE", [riderId]);
      // "rolls back": the command is refused by its own version check once it goes on.
      if (end === "rolls back") await holder.query("UPDATE riders SET version = version + 1 WHERE rider_id = $1", [riderId]);
      const first = post(c, key, one, body);
      let settled: Awaited<ReturnType<typeof settle>> | undefined;
      let asked: Promise<void> | undefined;
      try {
        for (let i = 0; i < 200; i += 1) {
          const held = await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`.execute(db());
          if (Number(held.rows[0]!.n) > 0) break;
          await new Promise((done) => setTimeout(done, 25));
        }
        asked = Promise.resolve(settle(key)).then((res) => void (settled = res));
        await waitsOnTheKey();
        expect(settled).toBeUndefined();
      } finally {
        await holder.query("COMMIT");
        holder.release();
        await asked;
      }
      const answered = await first;
      if (end === "commits") {
        expect(answered.statusCode, answered.body).toBeLessThan(300);
        expect(settled!.json()).toEqual({ outcome: "ran", status: answered.statusCode, answer: answered.json() });
        expect(await c.moved()).toBe(c.amount);
      } else {
        expect(answered.statusCode).toBe(409);
        expect(settled!.json()).toEqual({ outcome: "never_ran" });
        reused(await post(c, key));
        expect(await c.moved()).toBe(0);
      }
    });
  }

  it("R4: over the limit: ran with the waiting request, and no second one is filed", async () => {
    await db().updateTable("admin_approval_settings").set({ on_switch: true, max_minor: JSON.stringify({ SEK: 100 }) } as never).execute();
    const c = await COMMANDS["wallet credit"]!();
    const key = newKey();
    const before = await sum(sql`SELECT count(*) AS n FROM approvals`);
    const first = await post(c, key);
    expect(first.statusCode, first.body).toBe(202);
    const res = await settle(key);
    expect(res.json()).toEqual({ outcome: "ran", status: 202, answer: first.json() });
    expect(res.json().answer).toMatchObject({ status: "pending_approval", approvalId: expect.any(String) });
    expect(await sum(sql`SELECT count(*) AS n FROM approvals`)).toBe(before + 1);
    expect(await c.moved()).toBe(0);
  });

  it("R5: another admin's key: never_ran for the one who asks only, and nothing of the answer is shown", async () => {
    const c = await COMMANDS["wallet credit"]!();
    const key = newKey();
    const first = await post(c, key);
    const stored = await rowOf(one.adminId, key);
    // Without an age nothing is taken, and the other admin's row is not looked at.
    expect((await settle(key, two, NOT_SENT)).json()).toEqual({ outcome: "too_old" });
    const other = await settle(key, two);
    expect(other.json()).toEqual({ outcome: "never_ran" });
    expect((await settle(key, two)).json()).toEqual({ outcome: "let_go" });
    expect(await rowOf(one.adminId, key)).toEqual(stored);
    expect((await settle(key)).json()).toEqual({ outcome: "ran", status: first.statusCode, answer: first.json() });
  });

  it("R6: sent too long ago, or without an age that can be read: too_old, nothing written", async () => {
    const limit = IDEMPOTENCY_KEY_TTL_MS - HOUR;
    const cases: Array<[string, unknown, string]> = [
      ["one ms over the limit", limit + 1, "too_old"],
      ["missing", NOT_SENT, "too_old"],
      ["null", null, "too_old"],
      ["not a number", "1000", "too_old"],
      ["not a whole number", 1000.5, "too_old"],
      ["negative", -1, "too_old"],
      ["at the limit", limit, "never_ran"],
      ["now", 0, "never_ran"],
    ];
    for (const [name, sentAgoMs, outcome] of cases) {
      const key = newKey();
      const res = await settle(key, one, sentAgoMs);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(200);
      expect(res.json(), name).toEqual({ outcome });
      expect((await rowOf(one.adminId, key)) !== undefined, name).toBe(outcome === "never_ran");
      expect(await settledLines(key), name).toHaveLength(outcome === "never_ran" ? 1 : 0);
    }
    // Neighbour: the row is still there although the age says too old: the row is the truth.
    const c = await COMMANDS["wallet credit"]!();
    const key = newKey();
    const first = await post(c, key);
    expect((await settle(key, one, 2 * DAY)).json()).toEqual({ outcome: "ran", status: first.statusCode, answer: first.json() });
  });

  it("R6: the page's clock is 3 h ahead, the request ran and its key is swept, asked 25 h after: too_old", async () => {
    const c = await COMMANDS["wallet credit"]!();
    const key = newKey();
    expect((await post(c, key)).statusCode).toBeLessThan(300);
    await db().updateTable("idempotency_keys").set({ created_at: ago(25 * HOUR) }).where("key", "=", key).execute();
    await sweepIdempotencyKeys(db(), ago(IDEMPOTENCY_KEY_TTL_MS));
    expect(await rowOf(one.adminId, key)).toBeUndefined();
    // The clock time such a page would have sent (22 h ago by the server's clock) is sent too, and counts for nothing.
    const res = await settle(key, one, 25 * HOUR, { sentAt: ago(22 * HOUR).toISOString() });
    expect(res.json()).toEqual({ outcome: "too_old" });
    expect(await rowOf(one.adminId, key)).toBeUndefined();
    expect(await c.moved()).toBe(c.amount);
  });

  it("R7: asked twice: a request that ran says the same; a key let go stays let go", async () => {
    const c = await COMMANDS["wallet credit"]!();
    const ran = newKey();
    await post(c, ran);
    const answers = [await settle(ran), await settle(ran), await settle(ran)].map((r) => r.json());
    expect(answers[0].outcome).toBe("ran");
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    const never = newKey();
    expect((await settle(never)).json()).toEqual({ outcome: "never_ran" });
    expect((await settle(never)).json()).toEqual({ outcome: "let_go" });
    expect((await settle(never)).json()).toEqual({ outcome: "let_go" });
  });

  it("R7: two at the same moment: one lets the key go, the other says so", async () => {
    const key = newKey();
    const both = (await Promise.all([settle(key), settle(key)])).map((r) => r.json().outcome).sort();
    expect(both).toEqual(["let_go", "never_ran"]);
  });

  describe("R8: each money command", () => {
    for (const [name, make] of Object.entries(COMMANDS)) {
      it(`${name}: the answer was lost: ran`, async () => {
        const c = await make();
        const key = newKey();
        const first = await post(c, key);
        expect(first.statusCode, first.body).toBeLessThan(300);
        expect((await settle(key)).json()).toEqual({ outcome: "ran", status: first.statusCode, answer: first.body === "" ? null : first.json() });
        expect(await c.moved()).toBe(c.amount);
      });
      it(`${name}: it never arrived: never_ran, the late one is refused, the new one moves once`, async () => {
        const c = await make();
        const key = newKey();
        const late = { ...(await c.body()), approvalAware: true };
        expect((await settle(key)).json()).toEqual({ outcome: "never_ran" });
        const again = await post(c, newKey());
        expect(again.statusCode, again.body).toBeLessThan(300);
        reused(await post(c, key, one, late));
        expect(await c.moved()).toBe(c.amount);
      });
    }
  });

  it("who may ask: a signed-in admin of any role for their own keys; the key is checked as the header is", async () => {
    const finance = await adminSession(app, db(), "finance", { now: clock.now });
    expect((await settle(newKey(), finance)).json()).toEqual({ outcome: "never_ran" });
    expect((await app.inject({ method: "POST", url: `/api/v1${SETTLE}`, payload: { key: newKey() } })).statusCode).toBe(401);
    for (const key of ["short", "x".repeat(129)]) {
      const res = await settle(key);
      expect(res.statusCode, key).toBe(400);
    }
  });
});
