import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, newKey, testWorld } from "../support/world.js";
vi.mock("../../src/drivers/bankApproved.js", () => import("../support/bankApproved.js"));

/**
 * TEN OF TEN, order 12: the version (or the sum owed) an admin sends is compared with the record under its lock. Money is
 * read from the rows. `row` is the record each command locks first: held here, so both requests are inside before one ends.
 */
const clock = { now: new Date("2026-11-20T10:00:00Z") };
const sek = (amountMinor: number) => ({ amountMinor, currency: "SEK" });
const DAY = 86_400_000;
const ago = (days: number) => new Date(clock.now.getTime() - days * DAY);
let database: TestDatabase;
let app: FastifyInstance;
let one: Awaited<ReturnType<typeof adminSession>>;
let two: Awaited<ReturnType<typeof adminSession>>;
let seq = 0;
const db = () => database.db;
type Answer = Awaited<ReturnType<typeof call>>;
type Lock = { table: "riders" | "trips" | "drivers"; column: "rider_id" | "trip_id" | "driver_id"; id: string };
type Command = { path: string; row: Lock; body: (amountMinor?: number) => Promise<Record<string, unknown>>; moved: () => Promise<number>; amount: number; stale: string };

const sum = async (q: ReturnType<typeof sql<{ n: string }>>) => Number((await q.execute(db())).rows[0]!.n);
const tripVersion = async (tripId: string) => (await db().selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).version;
const riderVersion = async (riderId: string) => (await db().selectFrom("riders").select("version").where("rider_id", "=", riderId).executeTakeFirstOrThrow()).version;
const tripRow = (id: string): Lock => ({ table: "trips", column: "trip_id", id });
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
const COMMANDS = {
  "refund of a part": async (): Promise<Command> => {
    const r = await ride();
    return { path: `/admin/trips/${r.tripId}/refund`, row: { table: "riders", column: "rider_id", id: r.riderId }, amount: 10_000, stale: "version_mismatch", body: async (n = 10_000) => ({ expectedVersion: await tripVersion(r.tripId), amount: sek(n), reason: "detour", reasonCode: "goodwill" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM refunds WHERE trip_id = ${r.tripId}`) };
  },
  "wallet credit": async (): Promise<Command> => {
    const r = await ride();
    return { path: `/admin/riders/${r.riderId}/wallet-credit`, row: { table: "riders", column: "rider_id", id: r.riderId }, amount: 5_000, stale: "version_mismatch", body: async (n = 5_000) => ({ expectedVersion: await riderVersion(r.riderId), amount: sek(n), reason: "long wait" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM wallet_entries WHERE rider_id = ${r.riderId}`) };
  },
  "driver pay": async (): Promise<Command> => {
    const r = await ride();
    return { path: `/admin/trips/${r.tripId}/driver-pay`, row: tripRow(r.tripId), amount: 4_000, stale: "version_mismatch", body: async (n = 4_000) => ({ expectedVersion: await tripVersion(r.tripId), change: sek(n), reason: "long wait" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM earnings_entries WHERE trip_id = ${r.tripId} AND kind = 'adjustment'`) };
  },
  "driver bonus": async (): Promise<Command> => {
    const r = await ride();
    return { path: `/admin/trips/${r.tripId}/driver-bonus`, row: tripRow(r.tripId), amount: 1_500, stale: "version_mismatch", body: async (n = 1_500) => ({ expectedVersion: await tripVersion(r.tripId), amount: sek(n), note: "thanks" }), moved: () => sum(sql`SELECT driver_bonus_minor AS n FROM trips WHERE trip_id = ${r.tripId}`) };
  },
  "driver paid Movera, a part": async (): Promise<Command> => {
    const r = await ride();
    await db().insertInto("payouts").values({ payout_id: `pyt_version${String(++seq).padStart(6, "0")}`, driver_id: r.driverId, zone_id: "Z001", currency: "SEK", amount_minor: -50_000, lines: "[]", trip_count: 1, source: "weekly", period_start: ago(9), period_end: ago(2), status: "pending", created_at: clock.now } as never).execute();
    return { path: `/admin/drivers/${r.driverId}/paid-movera`, row: { table: "drivers", column: "driver_id", id: r.driverId }, amount: 10_000, stale: "owed_changed", body: async (n = 10_000) => ({ expectedOwed: sek(50_000), amount: sek(n), reason: "swish received" }), moved: () => sum(sql`SELECT coalesce(sum(amount_minor),0) AS n FROM earnings_entries WHERE driver_id = ${r.driverId} AND kind = 'paid_to_movera'`) };
  },
};
const send = (c: Command, who: typeof one, body: object, key = newKey()) => call(app, "POST", c.path, who.headers, { approvalAware: true, ...body }, key);
/** Every request is sent while the record is held; it is let go only when all of them stand waiting inside the database. */
async function atOnce(row: Lock, requests: Array<() => Promise<Answer>>): Promise<Answer[]> {
  const holder = await database.pool.connect();
  let sent: Array<Promise<Answer>> = [];
  try {
    await holder.query("BEGIN");
    await holder.query(`SELECT 1 FROM ${row.table} WHERE ${row.column} = $1 FOR UPDATE`, [row.id]);
    sent = requests.map((request) => Promise.resolve(request()));
    for (let i = 0; ; i += 1) {
      if (await sum(sql`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) === requests.length) break;
      if (i === 200) throw new Error("the requests do not all wait for the record");
      await new Promise((done) => setTimeout(done, 25));
    }
  } finally {
    await holder.query("COMMIT");
    holder.release();
  }
  return Promise.all(sent);
}
/** One went through; the other has the refusal the admin page already knows. */
function oneOf(answers: Answer[], stale: string): Answer {
  const ok = answers.filter((a) => a.statusCode < 300);
  expect(ok.map((a) => a.statusCode), answers.map((a) => a.body).join("\n")).toHaveLength(1);
  const refused = answers.find((a) => a.statusCode >= 300)!;
  expect(refused.statusCode).toBe(409);
  expect(stale === "version_mismatch" ? refused.json().code : refused.json().reason).toBe(stale);
  expect(refused.json().projection).toBeTruthy();
  return ok[0]!;
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock, { env: { ADMIN_TOTP_KEY: randomBytes(32).toString("base64") } });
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
const limit = (minor: number) => db().updateTable("admin_approval_settings").set({ on_switch: true, max_minor: JSON.stringify({ SEK: minor }) } as never).execute();

describe("two admins, the same record, the same moment: the version is compared under the lock", () => {
  for (const [name, make] of Object.entries(COMMANDS)) {
    it(`${name}: one goes through, the other is asked to look again`, async () => {
      const c = await make();
      const body = await c.body();
      oneOf(await atOnce(c.row, [() => send(c, one, body), () => send(c, two, body)]), c.stale);
      expect(await c.moved()).toBe(c.amount);
    });
  }

  it("refund: two different amounts: the same", async () => {
    const c = await COMMANDS["refund of a part"]();
    const [a, b] = [await c.body(10_000), await c.body(7_000)];
    const ok = oneOf(await atOnce(c.row, [() => send(c, one, a), () => send(c, two, b)]), c.stale);
    expect(await c.moved()).toBe(ok.json().amount.amountMinor);
  });

  it("refund, without holding anything: 20 rounds, one each", async () => {
    for (let i = 0; i < 20; i += 1) {
      const c = await COMMANDS["refund of a part"]();
      const body = await c.body();
      oneOf(await Promise.all([send(c, one, body), send(c, two, body)]), c.stale);
      expect(await c.moved()).toBe(c.amount);
    }
  });

  it("refund: the same key twice at the same moment: the first answer twice, money once", async () => {
    const c = await COMMANDS["refund of a part"]();
    const body = await c.body();
    const key = newKey();
    const answers = await atOnce(c.row, [() => send(c, one, body, key), () => send(c, one, body, key)]);
    expect(answers.map((a) => a.statusCode)).toEqual([201, 201]);
    expect(answers[1]!.json()).toEqual(answers[0]!.json());
    expect(await c.moved()).toBe(c.amount);
  });

  it("refund: one after the other, the second with the new version, both go through", async () => {
    const c = await COMMANDS["refund of a part"]();
    expect((await send(c, one, await c.body())).statusCode).toBe(201);
    expect((await send(c, two, await c.body())).statusCode).toBe(201);
    expect(await c.moved()).toBe(2 * c.amount);
  });
});

describe("the second admin", () => {
  it("a refund approved LATER reads the ride as it is then, also when it moved since", async () => {
    await limit(100);
    const c = await COMMANDS["refund of a part"]();
    const asked = await send(c, one, await c.body());
    expect(asked.statusCode, asked.body).toBe(202);
    const pay = await COMMANDS["driver pay"]();
    await limit(1_000_000);
    const tripId = c.path.split("/")[3]!;
    const moved = await call(app, "POST", `/admin/trips/${tripId}/driver-pay`, two.headers, { ...(await pay.body()), expectedVersion: await tripVersion(tripId), approvalAware: true });
    expect(moved.statusCode, moved.body).toBe(200);
    const done = await call(app, "POST", `/admin/approvals/${asked.json().approvalId}/approve`, two.headers, { note: "ok" });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().status).toBe("approved");
    expect(await c.moved()).toBe(c.amount);
  });
});

describe("self-approved with the two-step code (no other admin could approve)", () => {
  it("refund: the version is compared under the lock too", async () => {
    const c = await COMMANDS["refund of a part"]();
    await db().updateTable("admins").set({ active: false }).where("admin_id", "!=", one.adminId).execute();
    try {
      const post = (path: string, body: object) => call(app, "POST", path, one.headers, body);
      const enrolled = await post("/admin/auth/totp/enrol", { password: "a long test password" });
      expect(enrolled.statusCode, enrolled.body).toBe(200);
      const code = () => totpCode(base32Decode(enrolled.json().secret as string), totpStep(clock.now));
      const confirmed = await post("/admin/auth/totp/enrol/confirm", { code: code() });
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      clock.now = new Date(clock.now.getTime() + 60_000);
      await limit(100);
      const body = await c.body();
      const recoveryCode = (confirmed.json().recoveryCodes as string[])[0]!;
      oneOf(await atOnce(c.row, [() => send(c, one, { ...body, secondFactor: { totpCode: code() } }), () => send(c, one, { ...body, secondFactor: { recoveryCode } })]), c.stale);
      expect(await c.moved()).toBe(c.amount);
      expect(await sum(sql`SELECT count(*) AS n FROM admin_audit WHERE action = 'trip.refund.self_approved_2fa' AND target_id = ${c.path.split("/")[3]!}`)).toBe(1);
    } finally {
      await db().updateTable("admins").set({ active: true }).execute();
    }
  });
});
