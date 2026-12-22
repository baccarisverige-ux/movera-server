import { sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepAlerts } from "../../src/alerts/detector.js";
import { contract } from "../../src/contract/contract.js";
import { ensureSupportChores, runSupportChores, SUPPORT_CHORES, supportChoresHandler } from "../../src/support/chores.js";
import { bookAndAccept, drive, fakeOsrm, Sim, type Json, type Rider } from "../e2e/harness.js";

/**
 * SAFETY (review of plan job 19, S-contract): freeing chats and sending silence messages is a job of its own. A slow or
 * failing one never delays or stops the alert sweep that raises an SOS.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  const owner = await sim.owner();
  const s = (await owner.get("/admin/support/settings?country=SE")).body;
  const defaults = (contract as unknown as { supportDesk: { autoMessages: { defaults: Json[] } } }).supportDesk.autoMessages.defaults;
  expect((await owner.put("/admin/support/settings", { country: "SE", expectedRev: s["rev"], topics: s["topics"], autoMessages: defaults.map((m) => ({ ...m, on: true })) })).status).toBe(200);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("support chores and the SOS alert", () => {
  it("a chore that hangs does not delay the SOS alert; a chore that fails does not stop it", async () => {
    const driver = await sim.driver(0);
    const { tripId } = await bookAndAccept(sim, rider, driver);
    await drive(driver, tripId, "driver_to_pickup");
    expect((await rider.post(`/rider/trips/${tripId}/sos`, { at: sim.clock.now.toISOString() })).status).toBeLessThan(300);
    const sos = async () => (await sim.db.selectFrom("admin_alerts_live").select("kind").where("state", "=", "open").execute()).map((r) => r.kind);
    const holder = new pg.Client({ connectionString: sim.database.url });
    await holder.connect();
    try {
      // Only the chores use this table: while it is locked they hang.
      await holder.query("BEGIN; LOCK TABLE ticket_auto_sent IN ACCESS EXCLUSIVE MODE");
      const run = (what: typeof sweepAlerts | typeof runSupportChores) =>
        sim.db.transaction().execute(async (trx) => {
          await sql`SET LOCAL statement_timeout = '1500ms'`.execute(trx);
          await what(trx, sim.clock.now);
        });
      await expect(run(runSupportChores)).rejects.toThrow(/statement timeout/);
      await sim.db.deleteFrom("admin_alerts_live").execute();
      const at = Date.now();
      await run(sweepAlerts);
      expect(Date.now() - at).toBeLessThan(1000);
      expect((await sos()).some((k) => k.includes("sos"))).toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
  });

  it("its own timer row, booked again every 30 seconds", async () => {
    await ensureSupportChores(sim.db, sim.clock.now);
    await ensureSupportChores(sim.db, sim.clock.now);
    const rows = () => sim.db.selectFrom("timers").select(["ref_id", "due_at"]).where("kind", "=", SUPPORT_CHORES).execute();
    expect(await rows()).toEqual([{ ref_id: "all", due_at: sim.clock.now }]);
    await sim.db.deleteFrom("timers").where("kind", "=", SUPPORT_CHORES).execute();
    await sim.db.transaction().execute((trx) => supportChoresHandler(trx, { timerId: "1", kind: SUPPORT_CHORES, refId: "all", dueAt: sim.clock.now, firedAt: sim.clock.now, payload: {}, attempts: 0 } as never));
    expect(await rows()).toEqual([{ ref_id: "all", due_at: new Date(sim.clock.now.getTime() + 30_000) }]);
  });
});
