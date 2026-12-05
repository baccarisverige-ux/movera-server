import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLEANUP_BIOMETRIC_TOKEN_HISTORY, CLEANUP_SENTRY_VIEWS, ensureHousekeepingTimers, housekeepingHandlers } from "../../src/jobs/housekeeping.js";
import { MAX_ATTEMPTS, TimerWorker, UNKNOWN_KIND_GRACE_MS, backoffMs, type TimerHandler } from "../../src/jobs/timers.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Owner 2026-12-04 (Rules plan/errors-2026-12-04/README.md, group 1): prod logged "No handler for timer kind
 * cleanup_biometric_token_history" (2026-12-03 10:58:27-34, attempts 1-4) and "... cleanup_sentry_views" (13:15:18-25).
 * Both kinds ARE registered (housekeepingHandlers). The lines came from the OLD pod of a rolling deploy: the new pod
 * starts, books every housekeeping kind due now (ensureHousekeepingTimers), and the old pod (code without that kind)
 * still runs its worker for ~2 min, takes the new row and records a failure. This test plays that overlap.
 */

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});
beforeEach(async () => {
  await database.db.deleteFrom("timers").execute();
});

const NOW = new Date("2026-12-03T10:58:27Z");
const NEW_KINDS = [CLEANUP_BIOMETRIC_TOKEN_HISTORY, CLEANUP_SENTRY_VIEWS];

function oldPodHandlers(): Record<string, TimerHandler> {
  const old = { ...housekeepingHandlers };
  for (const kind of NEW_KINDS) delete old[kind];
  return old;
}

describe("rolling deploy: an older copy never fails a timer kind it does not know yet", () => {
  it("both kinds are registered in this version", () => {
    for (const kind of NEW_KINDS) expect(housekeepingHandlers[kind]).toBeTypeOf("function");
  });

  it("the old pod leaves a freshly booked unknown kind untouched (no 'No handler' failure); the new pod runs it", async () => {
    const warnings: unknown[] = [];
    const logger = { warn: (...args: unknown[]) => void warnings.push(args), error: (...args: unknown[]) => void warnings.push(args) };
    const clock = { now: NOW };
    // New pod starts: books every housekeeping kind due now.
    await ensureHousekeepingTimers(database.db, NOW);
    // Old pod (code before the two kinds) is still running its worker.
    const oldPod = new TimerWorker(database.db, { handlers: oldPodHandlers(), logger, clock: () => clock.now });
    await oldPod.runDue(100);
    const rows = await database.db.selectFrom("timers").select(["kind", "attempts", "last_error"]).where("kind", "in", NEW_KINDS).orderBy("kind").execute();
    console.log(`rolling-deploy proof: rows after the old pod ran ${JSON.stringify(rows)}; warnings ${JSON.stringify(warnings).slice(0, 300)}`);
    expect(rows.map((r) => [r.kind, r.attempts, r.last_error])).toEqual(NEW_KINDS.slice().sort().map((k) => [k, 0, null]));
    expect(JSON.stringify(warnings)).not.toContain("No handler");
    // New pod: runs them (each books its next run an hour later).
    const newPod = new TimerWorker(database.db, { handlers: housekeepingHandlers, logger, clock: () => clock.now });
    await newPod.runDue(100);
    const after = await database.db.selectFrom("timers").select(["kind", "attempts", "due_at"]).where("kind", "in", NEW_KINDS).execute();
    expect(after).toHaveLength(2);
    for (const row of after) {
      expect(row.attempts).toBe(0);
      expect(new Date(row.due_at).getTime()).toBe(NOW.getTime() + 3_600_000);
    }
  });

  it("a kind still unhandled long after it was due is a real missing handler: it fails as before (and parks, alerted)", async () => {
    const warnings: string[] = [];
    const logger = { warn: (...args: unknown[]) => void warnings.push(JSON.stringify(args)), error: (...args: unknown[]) => void warnings.push(JSON.stringify(args)) };
    await database.db.insertInto("timers").values({ kind: "no_such_kind_probe", ref_id: "all", due_at: new Date(NOW.getTime() - 15 * 60_000) }).execute();
    const worker = new TimerWorker(database.db, { handlers: {}, logger, clock: () => NOW });
    await worker.runOne();
    const row = await database.db.selectFrom("timers").select(["attempts", "last_error"]).where("kind", "=", "no_such_kind_probe").executeTakeFirstOrThrow();
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain("No handler for timer kind no_such_kind_probe");
  });

  // Fable NO-GO on 91aa610: the grace was measured from due_at, which every failure moves forward, so a truly missing
  // handler parked at ~82 min. The grace is for the FIRST attempt only.
  it("a missing handler: no attempt before exactly 10 min, then fails and parks after the normal backoff (~12 min)", async () => {
    const logger = { warn: () => undefined, error: () => undefined };
    const t0 = NOW.getTime();
    await database.db.insertInto("timers").values({ kind: "missing_probe", ref_id: "all", due_at: NOW }).execute();
    const clock = { now: NOW };
    const worker = new TimerWorker(database.db, { handlers: {}, logger, clock: () => clock.now });
    const attempts = async () => (await database.db.selectFrom("timers").select("attempts").where("kind", "=", "missing_probe").executeTakeFirstOrThrow()).attempts;
    clock.now = new Date(t0 + UNKNOWN_KIND_GRACE_MS - 1);
    await worker.runOne();
    expect(await attempts()).toBe(0);
    let parkedAt: number | null = null;
    const firstAt: number[] = [];
    for (let s = UNKNOWN_KIND_GRACE_MS / 1000; s <= 90 * 60 && parkedAt === null; s++) {
      clock.now = new Date(t0 + s * 1000);
      // a fresh worker each second: no per-copy skip list in the way
      const w = new TimerWorker(database.db, { handlers: {}, logger, clock: () => clock.now });
      await w.runOne();
      const row = await database.db.selectFrom("timers").select(["attempts", "due_at"]).where("kind", "=", "missing_probe").executeTakeFirstOrThrow();
      if (row.attempts > firstAt.length) firstAt.push(s);
      if (row.attempts >= MAX_ATTEMPTS && !Number.isFinite(new Date(row.due_at).getTime())) parkedAt = s;
    }
    console.log(`park proof: attempt times (s) ${JSON.stringify(firstAt)}; parked at ${parkedAt} s`);
    expect(firstAt[0]).toBe(UNKNOWN_KIND_GRACE_MS / 1000);
    let expected = UNKNOWN_KIND_GRACE_MS;
    for (let a = 1; a < MAX_ATTEMPTS; a++) expected += backoffMs(a);
    expect(parkedAt).toBe(expected / 1000);
    expect(parkedAt!).toBeLessThan(13 * 60);
  });

  it("a second attempt (attempts > 0) is never given the grace again", async () => {
    const logger = { warn: () => undefined, error: () => undefined };
    await database.db.insertInto("timers").values({ kind: "missing_probe2", ref_id: "all", due_at: NOW, attempts: 1 }).execute();
    await new TimerWorker(database.db, { handlers: {}, logger, clock: () => NOW }).runOne();
    const row = await database.db.selectFrom("timers").select(["attempts", "last_error"]).where("kind", "=", "missing_probe2").executeTakeFirstOrThrow();
    expect(row.attempts).toBe(2);
    expect(row.last_error).toContain("No handler");
  });
});
