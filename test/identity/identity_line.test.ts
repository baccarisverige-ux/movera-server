import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { contract } from "../../src/contract/contract.js";
import { sweepSignUpReminders } from "../../src/drivers/reminders.js";
import { readEnv } from "../../src/env.js";
import { standInProvider } from "../../src/identity/provider.js";
import { ATTESTATION_MAX_BYTES, CHALLENGE_SECONDS, FRAME_LABELS, FRAMES, MAX_FAILURES, MAX_STARTS_PER_DAY, REASON, STEPS } from "../../src/identity/words.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { approveDriverDocuments } from "../support/seed.js";
import { call, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * Job 33: the sign-up line of info_session (contract.json#driverOnboarding.identityCheck.line, v0.18.237 and v0.18.240) and
 * the 'Finish your sign-up' reminder (v0.18.243). An app that does not know a line never gets it.
 */
const words = (contract as unknown as { driverOnboarding: { identityCheck: Record<string, never> & { defaults: Record<string, unknown>; errors: Record<string, string>; steps: string[]; frameLabels: string[]; line: { checkingSince: string } } } }).driverOnboarding.identityCheck;
const NEW = "0.18.240";
const MIDDLE = ["0.18.237", "0.18.239"];
const OLD = ["0.18.236", undefined];
const FILES = ["driving_license", "taxi_driver_license", "profile_photo"];
let database: TestDatabase;
let app: FastifyInstance;
let admin: Record<string, string>;
let H: Record<string, string>;
let driverId = "";
const clock = { now: new Date("2026-12-22T09:00:00Z") };
const tick = (ms = 1000) => (clock.now = new Date(clock.now.getTime() + ms));

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock, { identity: standInProvider() });
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  H = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  driverId = (await database.db.selectFrom("drivers").select("driver_id").where("phone", "=", TEST_PHONES[0]!).executeTakeFirstOrThrow()).driver_id;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
/** Every file of his is approved: only info_session is left. */
beforeEach(async () => {
  tick();
  await sql`DELETE FROM identity_sessions`.execute(database.db);
  await sql`DELETE FROM identity_check_settings`.execute(database.db);
  await database.db.deleteFrom("sign_up_reminders").execute();
  await database.db.deleteFrom("notifications").execute();
  await database.db.deleteFrom("documents").execute();
  await database.db.updateTable("drivers").set({ country: "SE", zone_ids: ["Z001"], account_status: "on_hold", account_type: "driver", created_at: new Date(clock.now.getTime() - 3 * 86_400_000) }).where("driver_id", "=", driverId).execute();
  await approveDriverDocuments(database.db, driverId, ["terms", ...FILES]);
});

const turn = async (enabled: boolean, country = "SE") => expect((await call(app, "PUT", `/admin/identity/settings/${country}`, admin, { enabled })).statusCode).toBe(200);
let n = 0;
/** A judged scan, as finishSession stores it. */
async function scan(result: "ready" | "retry" | "sent_to_support", reason: "scan_ready" | "three_failures" | "no_attestation" | null) {
  tick();
  await sql`INSERT INTO identity_sessions (session_id, driver_id, provider, provider_session_id, steps, expires_at, result, review_reason, created_at, judging_at, finished_at)
    VALUES (${`idv_line_${++n}`}, ${driverId}, 'stand_in', ${`p${n}`}, ARRAY['right','left','up','down'], ${clock.now}, ${result}, ${reason}, ${clock.now}, ${clock.now}, ${clock.now})`.execute(database.db);
  tick();
}
const mark = async (decision: "approved" | "rejected") => expect((await call(app, "POST", `/admin/drivers/${driverId}/documents/info_session/check`, admin, { decision, note: "The face was dark" })).statusCode).toBe(200);
type Line = { kind: string; documentType?: string } & Record<string, unknown>;
async function lines(version: string | undefined, server = app): Promise<{ session: Line[]; kinds: string[]; blocksOnline: number }> {
  const res = await call(server, "GET", "/driver/reminders", { ...H, ...(version ? { "x-contract-version": version } : {}) });
  expect(res.statusCode, res.body).toBe(200);
  const items = res.json().items as Line[];
  return { session: items.filter((i) => i.documentType === "info_session"), kinds: items.map((i) => i.kind), blocksOnline: res.json().blocksOnline };
}
const WAITING = { kind: "info_session_waiting", level: "waiting", scope: "driver", documentType: "info_session", status: "waiting_for_movera", fix: { target: "info_session", contentSlot: "driver-info-session" } };
const NEEDED = { kind: "info_session_needed", level: "blocks_online", scope: "driver", documentType: "info_session", status: "needed", fix: { target: "info_session" } };
const CHECKING = { kind: "info_session_checking", level: "waiting", scope: "driver", documentType: "info_session", status: "waiting_for_movera" };
const reminded = async () => {
  await sweepSignUpReminders(database.db, clock.now);
  return (await database.db.selectFrom("notifications").select("kind").where("subject_id", "=", driverId).where("kind", "=", "finish_sign_up").execute()).length;
};

describe("the words of the identity check are the contract's", () => {
  it("numbers, turns, labels and error reasons", () => {
    expect(words.defaults).toEqual({ enabled: false, maxFailures: MAX_FAILURES, challengeSeconds: CHALLENGE_SECONDS, frames: FRAMES, attestationMaxBytes: ATTESTATION_MAX_BYTES, maxStartsPerDay: MAX_STARTS_PER_DAY });
    expect(words.steps).toEqual([...STEPS]);
    expect([...words.frameLabels].sort()).toEqual([...FRAME_LABELS].sort());
    expect(Object.keys(words.errors).sort()).toEqual(Object.values(REASON).sort());
    expect(words.line.checkingSince).toBe(NEW);
  });
});

describe("the info_session line", () => {
  it("the check is off: as today for every app, also with an old scan", async () => {
    await scan("ready", "scan_ready");
    for (const v of [NEW, ...MIDDLE, ...OLD]) expect((await lines(v)).session).toEqual([WAITING]);
  });

  it("on, no scan yet: needed for apps from 0.18.237; older apps as today", async () => {
    await turn(true);
    for (const v of [NEW, ...MIDDLE]) {
      const got = await lines(v);
      expect(got.session).toEqual([NEEDED]);
      expect(got.kinds).not.toContain("account_not_active");
    }
    for (const v of OLD) expect((await lines(v)).session).toEqual([WAITING]);
  });

  it("on, a failed try with tries left: still needed", async () => {
    await turn(true);
    await scan("retry", null);
    await scan("retry", null);
    expect((await lines(NEW)).session).toEqual([NEEDED]);
  });

  it.each([["ready", "scan_ready"], ["sent_to_support", "three_failures"], ["sent_to_support", "no_attestation"]] as const)("a scan waits for a person (%s, %s): checking for apps from 0.18.240, waiting for older apps, never 'everything is sent'", async (result, reason) => {
    await turn(true);
    await scan(result, reason);
    const got = await lines(NEW);
    expect(got.session).toEqual([CHECKING]);
    expect(got.kinds).not.toContain("account_not_active");
    for (const v of [...MIDDLE, ...OLD]) {
      const older = await lines(v);
      expect(older.session).toEqual([WAITING]);
      expect(older.kinds).not.toContain("account_not_active");
    }
  });

  it("rejected: the note as today; the fix opens the scan only for apps from 0.18.237 while the check is on", async () => {
    await turn(true);
    await scan("ready", "scan_ready");
    await mark("rejected");
    const today = { target: "document", documentType: "info_session", scope: "driver" };
    for (const v of [NEW, ...MIDDLE]) expect((await lines(v)).session).toMatchObject([{ kind: "document_rejected", status: "rejected", reviewNote: "The face was dark", fix: { target: "info_session" } }]);
    for (const v of OLD) expect((await lines(v)).session[0]!.fix).toEqual(today);
    await turn(false);
    expect((await lines(NEW)).session[0]!.fix).toEqual(today);
  });

  it("rejected and a newer scan waits for a person: the waiting line wins over the old rejection; a failed new try does not", async () => {
    await turn(true);
    await scan("ready", "scan_ready");
    await mark("rejected");
    await scan("retry", null);
    expect((await lines(NEW)).session).toMatchObject([{ kind: "document_rejected" }]);
    await scan("ready", "scan_ready");
    const got = await lines(NEW);
    expect(got.session).toEqual([{ ...CHECKING, documentId: expect.any(String) }]);
    expect(got.kinds).not.toContain("account_not_active");
    for (const v of MIDDLE) expect((await lines(v)).session).toEqual([{ ...WAITING, documentId: expect.any(String) }]);
    // An app from before the scan, or the check turned off: as today.
    for (const v of OLD) expect((await lines(v)).session).toMatchObject([{ kind: "document_rejected" }]);
    await turn(false);
    expect((await lines(NEW)).session).toMatchObject([{ kind: "document_rejected" }]);
  });

  it("approved: no line", async () => {
    await turn(true);
    await mark("approved");
    const got = await lines(NEW);
    expect(got.session).toEqual([]);
    expect(got.kinds).toContain("account_not_active");
  });

  it("on in another country, or no provider connected: as today", async () => {
    await turn(true, "FR");
    expect((await lines(NEW)).session).toEqual([WAITING]);
    await turn(true);
    const bare = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: WORLD_JWT_SECRET }), logger: false, db: database.db, clock: () => clock.now, identity: null });
    try {
      expect((await lines(NEW, bare)).session).toEqual([WAITING]);
    } finally {
      await bare.close();
    }
  });
});

describe("'Finish your sign-up'", () => {
  it("off: none when only the session is left (Movera acts)", async () => {
    expect(await reminded()).toBe(0);
  });
  it("on and the scan is needed: sent, as for any missing step; after a failed try too", async () => {
    await turn(true);
    await scan("retry", null);
    expect(await reminded()).toBe(1);
  });
  it("on and a scan waits for a person: none when nothing else is missing; a paper missing is still the driver's to do: sent", async () => {
    await turn(true);
    await scan("ready", "scan_ready");
    expect(await reminded()).toBe(0);
    await database.db.deleteFrom("documents").where("type", "=", "driving_license").execute();
    expect(await reminded()).toBe(1);
  });
  it("on and the session was rejected: sent until he scans again, then none", async () => {
    await turn(true);
    await scan("ready", "scan_ready");
    await mark("rejected");
    expect(await reminded()).toBe(1);
    await database.db.deleteFrom("sign_up_reminders").execute();
    await database.db.deleteFrom("notifications").execute();
    await scan("ready", "scan_ready");
    expect(await reminded()).toBe(0);
  });
  it("on and the session is approved: none; a paper missing: sent, as today", async () => {
    await turn(true);
    await mark("approved");
    expect(await reminded()).toBe(0);
    await database.db.deleteFrom("documents").where("type", "=", "driving_license").execute();
    expect(await reminded()).toBe(1);
  });
});
