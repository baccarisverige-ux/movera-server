import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionCache } from "../../src/auth/sessionCache.js";
import { PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * TEN OF TEN, point 5 (J-5b): a command whose caller hangs up while the server still reads the sign-in is carried out all
 * the same, an SOS above all. Nothing here depends on luck or on time: the sign-in read is held by a lock, the caller's
 * line is cut, the server has seen that, and only then the lock is let go.
 */
let sim: Sim;
let rider: Rider;
let driver: Driver;
const lines = new Set<Socket>();

beforeAll(async () => {
  sim = await Sim.start();
  sim.app.server.on("connection", (line: Socket) => {
    lines.add(line);
    line.once("close", () => lines.delete(line));
  });
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  await sim?.stop();
});

/** Whether it happens within 4 seconds. */
async function happens(done: () => Promise<boolean> | boolean): Promise<boolean> {
  for (let i = 0; i < 400; i += 1) {
    if (await done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

/** Sends the command, cuts the line while the server waits for the sign-in row, then lets the server go on. */
async function sendAndHangUp(path: string, token: string, body: Json): Promise<void> {
  sessionCache.clear(); // the sign-in is not in this copy's memory
  const before = new Set(lines);
  const mine = () => [...lines].filter((line) => !before.has(line));
  const waiting = async () =>
    Number((await sql<{ n: string }>`select count(*) as n from pg_locks l join pg_class c on c.oid = l.relation where c.relname = 'auth_sessions' and not l.granted and l.database = (select oid from pg_database where datname = current_database())`.execute(sim.db)).rows[0]!.n);
  await sim.db.transaction().execute(async (trx) => {
    await sql`lock table auth_sessions in access exclusive mode`.execute(trx);
    const text = JSON.stringify(body);
    const { port } = sim.app.server.address() as AddressInfo;
    const call = http.request({ host: "127.0.0.1", port, method: "POST", path: `/api/v1${path}`, agent: false, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(text), "idempotency-key": `caller-gone-${path}` } });
    let answered = false;
    call.on("response", () => (answered = true));
    call.on("error", () => undefined); // the line is cut on purpose
    call.end(text);
    expect(await happens(async () => (await waiting()) > 0), "the sign-in read waits").toBe(true);
    expect(mine()).toHaveLength(1);
    call.destroy();
    expect(await happens(() => mine().length === 0), "the server sees that the caller is gone").toBe(true);
    expect(answered).toBe(false);
  });
}
const status = async (tripId: string) => (await sim.db.selectFrom("trips").select("status").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).status;

describe("the caller hangs up while the server reads the sign-in", () => {
  it("accepting an offer, both SOS buttons and the rider's cancel are carried out", async () => {
    const done: Record<string, boolean> = {};
    const { tripId } = await rider.book();
    await sim.tick();
    const offer = (await driver.offerFor(tripId))!;
    await sendAndHangUp(`/offers/${String(offer["offerId"])}/accept`, driver.token, { expectedVersion: offer["version"] });
    done["accept"] = await happens(async () => (await status(tripId)) === "accepted");
    // The ride must go on for the next commands, also where this one was lost.
    if (!done["accept"]) expect((await driver.accept((await driver.offerFor(tripId))!)).status).toBe(200);

    const incidents = async (by: "rider" | "driver") => Number((await sim.db.selectFrom("incidents").select((eb) => eb.fn.countAll().as("n")).where("trip_id", "=", tripId).where("raised_by", "=", by).executeTakeFirstOrThrow()).n);
    for (const [by, token] of [["rider", rider.token], ["driver", driver.token]] as const) {
      await sendAndHangUp(`/${by}/trips/${tripId}/sos`, token, { at: sim.clock.now.toISOString() });
      done[`${by} SOS`] = await happens(async () => (await incidents(by)) === 1);
      // A ride has one open SOS case, a second press joins it: closed here, so the next one opens its own.
      await sim.db.updateTable("incidents").set({ status: "resolved", resolved_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
    }

    const { version } = await sim.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    await sendAndHangUp(`/trips/${tripId}/cancel`, rider.token, { expectedVersion: version, reasonCode: "plans_changed" });
    done["cancel"] = await happens(async () => (await status(tripId)) === "cancelled_by_rider");
    expect(done).toEqual({ accept: true, "rider SOS": true, "driver SOS": true, cancel: true });
  }, 60_000);
});
