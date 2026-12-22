import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { cacheLiveDocuments, forgetLiveDocuments } from "../../src/config/service.js";
import { dispatchHandlers, FeedQueue, ROUND, runRound } from "../../src/dispatch/runtime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { scheduleTimer, TimerWorker } from "../../src/jobs/timers.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld } from "../support/world.js";

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
const clock = { now: new Date("2026-10-24T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const words = JSON.parse(readFileSync(new URL("./comeback.words.json", import.meta.url), "utf8")) as { as: string[]; defaults: Record<string, unknown>; ranges: Record<string, number[]>; keptKey: string };
const SPOTS = { A: { lat: 59.3335, lng: 18.0655 }, B: { lat: 59.336, lng: 18.07 }, C: { lat: 59.34, lng: 18.075 } };
const drivers: Record<"A" | "B" | "C", { id: string; headers: Record<string, string> }> = {} as never;
let rider: Record<string, string>;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await database.db.insertInto("config_live").values({ doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify(sample("dispatch_document")), published_at: clock.now, published_by: null }).execute();
  await database.db.insertInto("config_live").values({ doc: "driver_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("driver_app_config")), published_at: clock.now, published_by: null }).execute();
  worker = new TimerWorker(database.db, { handlers: dispatchHandlers, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const phones = { A: TEST_PHONES[1]!, B: TEST_PHONES[2]!, C: TEST_PHONES[3]! };
  for (const key of ["A", "B", "C"] as const) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: phones[key], firstName: `Driver ${key}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `TCB00${key}`, categoryIds: ["economy"], zoneIds: ["Z001", "Z002"] }, clock.now),
    );
    drivers[key] = { id: made.driverId, headers: {} };
  }
});
afterAll(async () => {
  cacheLiveDocuments(0);
  await app.close();
  await database.drop();
});

beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  for (const key of ["A", "B", "C"] as const) {
    drivers[key].headers = (await signIn(app, ({ A: TEST_PHONES[1], B: TEST_PHONES[2], C: TEST_PHONES[3] } as const)[key]!, "driver")).headers;
    await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now }).where("driver_id", "=", drivers[key].id).execute();
    await call(app, "POST", "/driver/location", drivers[key].headers, { fixes: [{ ...SPOTS[key], accuracy: 5, measuredAt: clock.now.toISOString() }] });
  }
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "expired"]).execute();
  await database.db.deleteFrom("timers").execute();
  await database.db.deleteFrom("offers").execute();
});

async function book(): Promise<string> {
  const quote = (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] })).json().quotes[0];
  const trip = (await call(app, "POST", "/trips", rider, { quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash" })).json();
  return trip.tripId as string;
}

/**
 * Job 34 A1 (owner 2026-12-22 "the offer comes back"): DispatchDocument.reoffer steers the server rounds. No setting =
 * today's rounds (the "today" tests hold before and after). A at 0.3 km, B at 0.6 km, C at 1.1 km from the pickup (A
 * ranks first). Decided: "others first" counts only drivers who got the ride AFTER the no; when nobody else can be asked
 * he may come back (the waiting time still applies); "Ask one driver at most" and the search limit always win.
 */
type Key = "A" | "B" | "C";
/** answerSec: seconds from the offer to his no (default 1). */
type Pass = { key: Key; kind: "radar" | "exclusive"; status?: "declined" | "expired"; agoSec: number; answerSec?: number };

async function search(doc: Record<string, unknown>, state: Record<string, unknown>, passes: Pass[]): Promise<string> {
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "expired"]).execute();
  await database.db.deleteFrom("offers").execute();
  const tripId = await book();
  await database.db.deleteFrom("timers").execute();
  await database.db.deleteFrom("offers").where("trip_id", "=", tripId).execute();
  const trip = await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  let n = 0;
  for (const p of passes) {
    n++;
    const at = new Date(clock.now.getTime() - p.agoSec * 1000);
    await database.db.insertInto("offers").values({
      offer_id: `ofr_cb_${tripId}_${n}`, trip_id: tripId, driver_id: drivers[p.key].id, kind: p.kind, status: p.status ?? "declined", round: n, group_id: null, reason_code: null,
      currency: trip.currency, fare_minor: Number(trip.fare_minor), driver_earnings_minor: 0, pickup_pay_minor: 0, pickup_meters: 500, pickup_eta_seconds: 60,
      sent_at: at, expires_at: new Date(at.getTime() + 15_000), answered_at: new Date(at.getTime() + (p.answerSec ?? 1) * 1000), decline_reason: null, rider_rating: null, driver_on_trip: false,
    }).execute();
  }
  await database.db.updateTable("searches").set({ document: JSON.stringify({ ...sample("dispatch_document"), ...doc }), state: JSON.stringify(state), rounds: n, started_at: new Date(clock.now.getTime() - 600_000) }).where("trip_id", "=", tripId).execute();
  await database.db.updateTable("trips").set({ status: "searching" }).where("trip_id", "=", tripId).execute();
  return tripId;
}

async function round(tripId: string): Promise<{ open: Array<{ who: Key; kind: string }>; dueInSec: number | null }> {
  await database.db.transaction().execute((trx) => scheduleTimer(trx, { kind: ROUND, refId: tripId, dueAt: clock.now, payload: {} }));
  await worker.runDue();
  const rows = await database.db.selectFrom("offers").select(["driver_id", "kind"]).where("trip_id", "=", tripId).where("status", "=", "open").execute();
  const who = (id: string) => (Object.keys(drivers) as Key[]).find((k) => drivers[k].id === id)!;
  const timer = await database.db.selectFrom("timers").select("due_at").where("kind", "=", "dispatch_round").where("ref_id", "=", tripId).executeTakeFirst();
  return { open: rows.map((r) => ({ who: who(r.driver_id), kind: r.kind })).sort((a, b) => a.who.localeCompare(b.who)), dueInSec: timer ? (timer.due_at.getTime() - clock.now.getTime()) / 1000 : null };
}

/** His phone sends its place again (a silent phone is left out of the rounds after 35 s). */
const here = (key: Key) => call(app, "POST", "/driver/location", drivers[key].headers, { fixes: [{ ...SPOTS[key], accuracy: 5, measuredAt: clock.now.toISOString() }] });
const offline = (key: Key) => database.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", drivers[key].id).execute();
const ALL = ["A", "B", "C"] as const;
/** The widest step, repeating, every driver already asked as Exclusive: the round is a Radar round to everyone in range. */
const REPEAT = () => ({ cur: "radar", step: 2, tried: 0, asked: ALL.map((k) => drivers[k].id), switched: ["radar", "exclusive"], repeat: true });
const radarTo = (keys: Key[]) => keys.map((who) => ({ who, kind: "radar" }));

describe("the offer comes back: the rounds", () => {
  it("today (no reoffer): a driver who declined the Exclusive gets the trip on Radar", async () => {
    const t = await search({}, REPEAT(), [{ key: "A", kind: "exclusive", agoSec: 30 }]);
    expect((await round(t)).open).toEqual(radarTo(["A", "B", "C"]));
  });

  it("defaults written out (Yes, Yes, either, no others, no wait) = today", async () => {
    const t = await search({ reoffer: { afterExclusive: true, afterRadar: true, as: "either", othersFirst: { on: false, drivers: 2 }, waitSeconds: 0 } }, REPEAT(), [{ key: "A", kind: "exclusive", agoSec: 30 }, { key: "B", kind: "radar", status: "expired", agoSec: 20 }]);
    expect((await round(t)).open).toEqual(radarTo(["A", "B", "C"]));
  });

  it("afterExclusive No: a driver who declined or ignored the Exclusive never sees it again (not on Radar)", async () => {
    const t = await search({ reoffer: { afterExclusive: false } }, REPEAT(), [{ key: "A", kind: "exclusive", agoSec: 30 }, { key: "B", kind: "exclusive", status: "expired", agoSec: 20 }]);
    expect((await round(t)).open).toEqual(radarTo(["C"]));
  });

  it("afterRadar No: a Radar decliner is left out of later Radar rounds; an Exclusive decliner still comes back", async () => {
    const t = await search({ reoffer: { afterRadar: false } }, REPEAT(), [{ key: "A", kind: "exclusive", agoSec: 30 }, { key: "B", kind: "radar", agoSec: 20 }]);
    expect((await round(t)).open).toEqual(radarTo(["A", "C"]));
  });

  it("waitSeconds: not before the wait since his pass; the next round is due when it ends; then he comes back", async () => {
    const doc = { reoffer: { waitSeconds: 60 } };
    const early = await search(doc, REPEAT(), [{ key: "A", kind: "radar", agoSec: 21 }]);
    expect((await round(early)).open).toEqual(radarTo(["B", "C"]));
    const late = await search(doc, REPEAT(), [{ key: "A", kind: "radar", agoSec: 62 }]);
    expect((await round(late)).open).toEqual(radarTo(["A", "B", "C"]));
  });

  it("waitSeconds: when only waiting drivers are left the round wakes at the end of the wait (not later)", async () => {
    const t = await search({ reoffer: { waitSeconds: 30 }, radar: { on: true, drivers: 5, seconds: 120, then: "widen_then_exclusive" } }, REPEAT(), ALL.map((key) => ({ key, kind: "radar" as const, agoSec: 21 })));
    const r = await round(t);
    expect(r.open).toEqual([]);
    expect(r.dueInSec).toBe(10); // passed at -20 s (answered 1 s after sending), + 30 s
  });

  it("othersFirst: N other drivers must get the trip after his pass before it comes back", async () => {
    const doc = { reoffer: { othersFirst: { on: true, drivers: 2 } } };
    const one = await search(doc, REPEAT(), [{ key: "A", kind: "radar", agoSec: 40 }, { key: "B", kind: "radar", status: "expired", agoSec: 30 }]);
    // Only B got it after A: A waits; B has nobody after him: B waits too.
    expect((await round(one)).open).toEqual(radarTo(["C"]));
    const two = await search(doc, REPEAT(), [{ key: "A", kind: "radar", agoSec: 40 }, { key: "B", kind: "radar", agoSec: 30 }, { key: "C", kind: "radar", agoSec: 20 }]);
    expect((await round(two)).open).toEqual(radarTo(["A"]));
  });

  it("reaskLimit wins: at the limit he never comes back, whatever reoffer says", async () => {
    const t = await search({ reaskLimit: 2, reoffer: { afterExclusive: true, afterRadar: true, as: "radar" } }, REPEAT(), [{ key: "A", kind: "exclusive", agoSec: 50 }, { key: "A", kind: "radar", agoSec: 30 }]);
    expect((await round(t)).open).toEqual(radarTo(["B", "C"]));
  });

  it("as radar: a Radar decliner is not asked as Exclusive (today he may be)", async () => {
    const state = { cur: "exclusive", step: 0, tried: 0, asked: [], switched: [], repeat: false };
    const today = await search({}, state, [{ key: "A", kind: "radar", agoSec: 30 }]);
    expect((await round(today)).open).toEqual([{ who: "A", kind: "exclusive" }]);
    const t = await search({ reoffer: { as: "radar" } }, state, [{ key: "A", kind: "radar", agoSec: 30 }]);
    expect((await round(t)).open).toEqual([{ who: "B", kind: "exclusive" }]);
  });

  it("as exclusive: an Exclusive decliner is asked Exclusive again at once with Radar off (today: the ask-again wait first)", async () => {
    const radarOff = { radar: { on: false, drivers: 5, seconds: 15, then: "widen_then_exclusive" } };
    const state = { cur: "exclusive", step: 2, tried: 0, asked: ALL.map((k) => drivers[k].id), switched: [], repeat: true };
    const today = await search(radarOff, state, [{ key: "A", kind: "exclusive", agoSec: 30 }]);
    expect((await round(today)).open).toEqual([]);
    const t = await search({ ...radarOff, reoffer: { as: "exclusive" } }, state, [{ key: "A", kind: "exclusive", agoSec: 30 }]);
    expect((await round(t)).open).toEqual([{ who: "A", kind: "exclusive" }]);
  });

  it("as exclusive: he is not shown the trip on Radar", async () => {
    const t = await search({ reoffer: { as: "exclusive" } }, { ...REPEAT(), asked: [drivers.B.id, drivers.C.id] }, [{ key: "A", kind: "radar", agoSec: 30 }]);
    // Repeat round: A (not asked as Exclusive before; and a comeback) gets the Exclusive, never the Radar.
    expect((await round(t)).open).toEqual([{ who: "A", kind: "exclusive" }]);
  });

  /** C stands too far for the zone's widest step (8 km) but inside the far step. */
  const farAway = (key: Key) => database.db.updateTable("driver_locations").set({ lat: 59.4155, lng: 18.0655 }).where("driver_id", "=", drivers[key].id).execute();
  const others = (drivers: number, more: Record<string, unknown> = {}) => ({ reoffer: { othersFirst: { on: true, drivers }, ...more } });

  it("others first: drivers asked at the same moment do not count for each other", async () => {
    const t = await search(others(1), REPEAT(), [{ key: "A", kind: "radar", agoSec: 40 }, { key: "B", kind: "radar", agoSec: 40, answerSec: 3 }]);
    expect((await round(t)).open).toEqual(radarTo(["C"]));
  });

  it("others first: a driver who got the ride before his no does not count, one who got it after does", async () => {
    const before = await search(others(1), REPEAT(), [{ key: "A", kind: "radar", agoSec: 40, answerSec: 9 }, { key: "B", kind: "radar", agoSec: 35 }]);
    expect((await round(before)).open).toEqual(radarTo(["C"]));
    const after = await search(others(1), REPEAT(), [{ key: "A", kind: "radar", agoSec: 40, answerSec: 4 }, { key: "B", kind: "radar", agoSec: 36 }]);
    expect((await round(after)).open).toEqual(radarTo(["A", "C"]));
  });

  it("others first: when nobody else can be asked he may come back (all said no in the same Radar round)", async () => {
    const t = await search(others(3), REPEAT(), ALL.map((key) => ({ key, kind: "radar" as const, agoSec: 20 })));
    expect((await round(t)).open).toEqual(radarTo(["A", "B", "C"]));
  });

  it("others first: he comes back alone when he is the only driver", async () => {
    await offline("B");
    await offline("C");
    const t = await search(others(2), REPEAT(), [{ key: "A", kind: "radar", agoSec: 20 }]);
    expect((await round(t)).open).toEqual(radarTo(["A"]));
  });

  it("others first: when nobody new is left, the one with the most others after him comes first, not the last to say no", async () => {
    const state = { cur: "exclusive", step: 2, tried: 0, asked: ALL.map((k) => drivers[k].id), switched: ["radar"], repeat: true };
    const doc = others(5, { as: "exclusive" });
    const t = await search({ ...doc, reaskLimit: 5 }, state, [{ key: "B", kind: "exclusive", agoSec: 60 }, { key: "C", kind: "exclusive", agoSec: 45 }, { key: "A", kind: "exclusive", agoSec: 30 }]);
    expect((await round(t)).open).toEqual([{ who: "B", kind: "exclusive" }]);
  });

  it("others first: a driver in the far step is asked before he comes back", async () => {
    await farAway("C");
    const t = await search(others(3), REPEAT(), [{ key: "A", kind: "radar", agoSec: 40 }, { key: "B", kind: "radar", agoSec: 40 }]);
    const open = (await round(t)).open.map((o) => o.who);
    expect(open).toEqual(["C"]);
  });

  it("nobody else: the waiting time still applies, and the next round is due when it ends", async () => {
    const doc = { ...others(3, { waitSeconds: 30 }), radar: { on: true, drivers: 5, seconds: 120, then: "widen_then_exclusive" } };
    const t = await search(doc, REPEAT(), ALL.map((key) => ({ key, kind: "radar" as const, agoSec: 21 })));
    expect(await round(t)).toEqual({ open: [], dueInSec: 10 });
    clock.now = new Date(clock.now.getTime() + 10_000);
    expect((await round(t)).open).toEqual(radarTo(["A", "B", "C"]));
  });

  it("nobody else, Radar off, either: he is asked again after the ask-again wait, as today", async () => {
    await offline("B");
    await offline("C");
    const radarOff = { radar: { on: false, drivers: 5, seconds: 15, then: "widen_then_exclusive" }, exclusive: { ...sample("dispatch_document").exclusive, reaskAfterSeconds: 40 } };
    const state = { cur: "exclusive", step: 2, tried: 0, asked: [drivers.A.id], switched: [], repeat: true };
    for (const doc of [radarOff, { ...radarOff, ...others(2) }]) {
      await here("A");
      const t = await search(doc, state, [{ key: "A", kind: "exclusive", agoSec: 30 }]);
      expect(await round(t)).toEqual({ open: [], dueInSec: 40 });
      clock.now = new Date(clock.now.getTime() + 40_000);
      await here("A");
      expect((await round(t)).open).toEqual([{ who: "A", kind: "exclusive" }]);
    }
  });

  it("nobody else: a No (never again) still wins", async () => {
    const t = await search(others(3, { afterRadar: false }), REPEAT(), ALL.map((key) => ({ key, kind: "radar" as const, agoSec: 20 })));
    expect((await round(t)).open).toEqual([]);
  });

  it("Ask one driver at most wins: at 1, nobody comes back, also when nobody else is left", async () => {
    const t = await search({ reaskLimit: 1, ...others(1) }, REPEAT(), ALL.map((key) => ({ key, kind: "radar" as const, agoSec: 20 })));
    expect((await round(t)).open).toEqual([]);
  });

  it("the search limit wins: a wait never goes past the end, and at the end nobody comes back", async () => {
    const t = await search({ reoffer: { waitSeconds: 600 }, radar: { on: true, drivers: 5, seconds: 120, then: "widen_then_exclusive" } }, REPEAT(), ALL.map((key) => ({ key, kind: "radar" as const, agoSec: 21 })));
    await database.db.updateTable("searches").set({ end_at: new Date(clock.now.getTime() + 50_000) }).where("trip_id", "=", t).execute();
    expect(await round(t)).toEqual({ open: [], dueInSec: 50 });
    clock.now = new Date(clock.now.getTime() + 50_000);
    expect((await round(t)).open).toEqual([]);
    const trip = await database.db.selectFrom("trips").select("status").where("trip_id", "=", t).executeTakeFirstOrThrow();
    expect(trip.status).toBe("expired");
  });

  it("a wrong stored value reads as its default (the round does not fail)", async () => {
    const t = await search({ reoffer: { as: "phone", waitSeconds: "60", othersFirst: 4 } }, REPEAT(), [{ key: "A", kind: "radar", agoSec: 20 }]);
    expect((await round(t)).open).toEqual(radarTo(["A", "B", "C"]));
  });

  it("the sure-wait short cut waits exactly like the full read", async () => {
    const doc = { ...others(3, { waitSeconds: 100 }), radar: { on: true, drivers: 5, seconds: 60, then: "widen_then_exclusive" } };
    const seen = [];
    for (const readFactsAlways of [false, true]) {
      const t = await search(doc, { ...REPEAT(), far: true }, [{ key: "A", kind: "radar", agoSec: 71 }, { key: "B", kind: "radar", agoSec: 40 }, { key: "C", kind: "radar", agoSec: 40 }]);
      const queue = new FeedQueue();
      await database.db.transaction().execute((trx) => runRound(trx, t, clock.now, queue, { readFactsAlways }));
      const row = await database.db.selectFrom("searches").select(["state", "rounds"]).where("trip_id", "=", t).executeTakeFirstOrThrow();
      const timer = await database.db.selectFrom("timers").select("due_at").where("kind", "=", "dispatch_round").where("ref_id", "=", t).executeTakeFirstOrThrow();
      seen.push({ ...row, due: (timer.due_at.getTime() - clock.now.getTime()) / 1000 });
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]!.due).toBe(30);
  });
});

describe("the offer comes back: from the admin's save to the driver", () => {
  const save = async (admin: Record<string, string>, change: (d: Record<string, unknown>) => Record<string, unknown>, more: Record<string, unknown> = {}) => {
    const draft = (await call(app, "GET", "/admin/config/dispatch?zoneId=Z001", admin)).json();
    return call(app, "PUT", "/admin/config/dispatch", admin, { expectedVersion: draft.version, zoneId: "Z001", document: change(structuredClone(draft.document)), ...more });
  };
  const without = (d: Record<string, unknown>) => {
    const { reoffer: _out, ...rest } = d;
    return rest;
  };

  it("wrong values are refused with 400 and nothing is saved; right ones are saved", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const [low, high] = words.ranges["othersFirst.drivers"] as [number, number];
    const [wLow, wHigh] = words.ranges.waitSeconds as [number, number];
    const bad: unknown[] = [
      null, true, "either", [],
      { afterExclusive: "no" }, { afterExclusive: null }, { afterRadar: 1 }, { as: "phone" }, { as: null },
      { othersFirst: true }, { othersFirst: null }, { othersFirst: { on: true } }, { othersFirst: { drivers: 2 } }, { othersFirst: { on: "yes", drivers: 2 } },
      { othersFirst: { on: true, drivers: low - 1 } }, { othersFirst: { on: false, drivers: high + 1 } }, { othersFirst: { on: true, drivers: 1.5 } }, { othersFirst: { on: true, drivers: "2" } },
      { waitSeconds: wLow - 1 }, { waitSeconds: wHigh + 1 }, { waitSeconds: 0.5 }, { waitSeconds: "60" }, { waitSeconds: null },
    ];
    for (const reoffer of bad) {
      const res = await save(admin, (d) => ({ ...d, reoffer }));
      expect({ reoffer, status: res.statusCode, reason: res.json().error?.details?.reason ?? res.json().reason ?? res.json().error?.reason }).toMatchObject({ reoffer, status: 400, reason: "invalid_document" });
    }
    expect((await call(app, "GET", "/admin/config/dispatch?zoneId=Z001", admin)).json().document.reoffer).toBeUndefined();
    const good: unknown[] = [{}, words.defaults, ...words.as.map((as) => ({ as })), { othersFirst: { on: true, drivers: low } }, { othersFirst: { on: true, drivers: high } }, { waitSeconds: wLow }, { waitSeconds: wHigh }];
    for (const reoffer of good) {
      const res = await save(admin, (d) => ({ ...d, reoffer }));
      expect(res.statusCode).toBe(200);
      expect(res.json().document.reoffer).toEqual(reoffer);
    }
  });

  it("a save from an old admin keeps the setting; removeKeys takes it away", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    const reoffer = { afterExclusive: true, afterRadar: false, as: "exclusive", othersFirst: { on: true, drivers: 3 }, waitSeconds: 45 };
    expect((await save(admin, (d) => ({ ...d, reoffer }))).statusCode).toBe(200);
    const old = await save(admin, without);
    expect(old.statusCode).toBe(200);
    expect(old.json().document.reoffer).toEqual(reoffer);
    expect(old.json().keptKeys).toContain(words.keptKey);
    const removed = await save(admin, without, { removeKeys: [words.keptKey] });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().document.reoffer).toBeUndefined();
  });

  it("whole way: saved and published in the admin, a real decline, others first, then he gets it back", async () => {
    const admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
    await offline("C");
    const saved = await save(admin, (d) => ({ ...d, start: { mode: "exclusive" }, reoffer: { as: "exclusive", othersFirst: { on: true, drivers: 1 }, waitSeconds: 0 } }));
    expect(saved.statusCode).toBe(200);
    const published = await call(app, "POST", "/admin/config/dispatch/publish", admin, { expectedVersion: saved.json().version, zoneId: "Z001" });
    expect(published.statusCode).toBe(200);
    forgetLiveDocuments();
    const tripId = await book();
    const got: string[] = [];
    for (let i = 0; i < 3; i++) {
      await database.db.transaction().execute((trx) => scheduleTimer(trx, { kind: ROUND, refId: tripId, dueAt: clock.now, payload: {} }));
      await worker.runDue();
      const offer = await database.db.selectFrom("offers").select(["offer_id", "driver_id", "kind"]).where("trip_id", "=", tripId).where("status", "=", "open").executeTakeFirstOrThrow();
      const who = ALL.find((k) => drivers[k].id === offer.driver_id)!;
      got.push(`${who} ${offer.kind}`);
      clock.now = new Date(clock.now.getTime() + 3000);
      expect((await call(app, "POST", `/offers/${offer.offer_id}/decline`, drivers[who].headers, { expectedVersion: 1 })).statusCode).toBe(200);
    }
    expect(got).toEqual(["A exclusive", "B exclusive", "A exclusive"]);
  });
});
