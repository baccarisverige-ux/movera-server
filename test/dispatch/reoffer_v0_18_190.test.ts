import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { cacheLiveDocuments } from "../../src/config/service.js";
import { dispatchHandlers, ROUND } from "../../src/dispatch/runtime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { scheduleTimer, TimerWorker } from "../../src/jobs/timers.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld } from "../support/world.js";

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
const clock = { now: new Date("2026-10-24T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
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
      seedDriver(trx, { phone: phones[key], firstName: `Driver ${key}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `TSW00${key}`, categoryIds: ["economy"], zoneIds: ["Z001", "Z002"] }, clock.now),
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
 * v0.18.190 (owner 2026-11-29 "Coming back to a driver", 2026-11-30 "Yes, build"; contract.json#dispatchReoffer):
 * DispatchDocument.reoffer really steers the server rounds. Missing reoffer = today's behaviour (checked first in each
 * pair). A at 0.3 km, B at 0.6 km, C at 1.1 km from the pickup (A ranks first).
 */
type Key = "A" | "B" | "C";
type Pass = { key: Key; kind: "radar" | "exclusive"; status?: "declined" | "expired"; agoSec: number };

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
      offer_id: `ofr_ro_${tripId}_${n}`, trip_id: tripId, driver_id: drivers[p.key].id, kind: p.kind, status: p.status ?? "declined", round: n, group_id: null, reason_code: null,
      currency: trip.currency, fare_minor: Number(trip.fare_minor), driver_earnings_minor: 0, pickup_pay_minor: 0, pickup_meters: 500, pickup_eta_seconds: 60,
      sent_at: at, expires_at: new Date(at.getTime() + 15_000), answered_at: new Date(at.getTime() + 1_000), decline_reason: null, rider_rating: null, driver_on_trip: false,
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

const ALL = ["A", "B", "C"] as const;
/** The widest step, repeating, every driver already asked as Exclusive: the round is a Radar round to everyone in range. */
const REPEAT = () => ({ cur: "radar", step: 2, tried: 0, asked: ALL.map((k) => drivers[k].id), switched: ["radar", "exclusive"], repeat: true });
const radarTo = (keys: Key[]) => keys.map((who) => ({ who, kind: "radar" }));

describe("v0.18.190 dispatch reoffer (coming back to a driver)", () => {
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
});
