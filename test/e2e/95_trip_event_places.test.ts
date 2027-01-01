import http from "node:http";
import type { AddressInfo } from "node:net";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONFIG_CHANNEL } from "../../src/config/service.js";
import { TRIP_EVENTS_CHANNEL, appendTripEvent, type NewTripEvent } from "../../src/db/tripLog.js";
import { HOUSEKEEPING_BATCH, ensureHousekeepingTimers, housekeepingHandlers } from "../../src/jobs/housekeeping.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { ADMIN_EVENTS_CHANNEL } from "../../src/realtime/adminEvents.js";
import { NotificationHub } from "../../src/realtime/hub.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase } from "../support/db.js";
import { roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call } from "../support/world.js";

/**
 * contract.json#liveDrivers.traceKeepDays: the car's places are kept 30 days. The trip events of kind location hold a
 * copy of them (each GPS batch, and the ETA tick with the road line from the car): that copy follows the same rule. The
 * event itself stays: its sequence, time and ETA seconds.
 */
const KIND = "cleanup_trip_event_places";
const DAY = 86_400_000;
type Json = Record<string, unknown>;
type Row = { sequence: string; kind: string; occurred_at: Date; eta_seconds: number | null; location: unknown; eta: Json | null; whole: string; version_of_row: string };

let w: RoadWorld;
let hub: NotificationHub;
let base: string;

beforeAll(async () => {
  const database = await freshDatabase();
  hub = new NotificationHub(database.url, [TRIP_EVENTS_CHANNEL, CONFIG_CHANNEL, ADMIN_EVENTS_CHANNEL]);
  await hub.start();
  w = await roadWorld({ hub, database });
  await w.app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(w.app.server.address() as AddressInfo).port}/api/v1`;
});
afterAll(async () => {
  await w.close();
  await hub.stop();
});

const db = () => w.database.db;
const rowsOf = async (tripId: string) =>
  (await sql<Row>`SELECT sequence::text, kind, occurred_at, eta_seconds, location, eta, to_jsonb(e)::text AS whole, xmin::text || ctid::text AS version_of_row FROM trip_events e WHERE trip_id = ${tripId} ORDER BY e.sequence`.execute(db())).rows;
const append = (event: NewTripEvent) => db().transaction().execute((trx) => appendTripEvent(trx, event));

/** The places the car sends on the ride: none of them is the pickup or the drop-off. */
const CAR = {
  coming: { lat: 59.33917, lng: 18.06613 },
  atPickup: { lat: 59.33273, lng: 18.06517 },
  onTrip: { lat: 59.32381, lng: 18.06919 },
  atDropoff: { lat: 59.31447, lng: 18.07337 },
};
const marksOf = (rows: Row[], start: { lat: number }) => [
  ...[start, ...Object.values(CAR)].map((p) => String(p.lat)),
  // The road lines drawn from the car to the pickup.
  ...rows.flatMap((r) => { const line = r.eta?.["legRoute"] as { target: string; polyline: string } | undefined; return line?.target === "pickup" ? [JSON.stringify(line.polyline).slice(1, -1)] : []; }),
];

/** A whole ride through the real server: GPS batches, ETA ticks, a chat text, a ride paid in the car. */
async function ride() {
  await w.reset();
  const { tripId, version } = await w.accepted();
  const ok = (res: { statusCode: number; body: string; json: () => Json }) => {
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json();
  };
  let v = ok(await w.step(tripId, "head-to-pickup", version))["version"] as number;
  ok(await call(w.app, "POST", `/trips/${tripId}/messages`, w.rider(), { text: "By the door" }));
  await w.moveTo(CAR.coming);
  await w.advance(30);
  await w.moveTo(CAR.atPickup);
  await w.advance(30);
  v = ok(await w.step(tripId, "arrive", v))["version"] as number;
  await w.advance(20);
  v = ok(await w.step(tripId, "board", v))["version"] as number;
  v = ok(await w.step(tripId, "start", v))["version"] as number;
  await w.advance(5);
  for (let i = 0; i < 3; i++) {
    await w.moveTo({ lat: CAR.onTrip.lat, lng: CAR.onTrip.lng + i / 1000 });
    await w.advance(30);
  }
  await w.moveTo(CAR.atDropoff);
  const preview = ok(await call(w.app, "GET", `/driver/trips/${tripId}/complete-preview`, w.driver.headers));
  v = (ok(await call(w.app, "GET", `/trips/${tripId}`, w.driver.headers)))["version"] as number;
  const done = ok(await call(w.app, "POST", `/trips/${tripId}/complete`, w.driver.headers, { expectedVersion: v, previewId: preview["previewId"], cashCollected: preview["cashDue"] }));
  expect(done["status"]).toBe("completed");
  const rows = await rowsOf(tripId);
  const places = rows.filter((r) => r.kind === "location");
  // The set-up is a real one: many places, more than one road line.
  expect(places.length).toBeGreaterThan(8);
  expect(places.every((r) => r.location !== null)).toBe(true);
  expect(places.filter((r) => r.eta?.["legRoute"]).length).toBeGreaterThan(1);
  return { tripId, rows, marks: marksOf(rows, { lat: 59.3443 }) };
}

/** The server's own clean-ups, each through its timer, at `now`. */
async function cleanAt(now: Date, kinds?: string[]) {
  await db().deleteFrom("timers").execute();
  await ensureHousekeepingTimers(db(), now);
  if (kinds) await db().deleteFrom("timers").where("kind", "not in", kinds).execute();
  const errors: unknown[] = [];
  await new TimerWorker(db(), { handlers: housekeepingHandlers, logger: { warn: () => undefined, error: (data, message) => errors.push([message, data]) }, clock: () => now }).runDue();
  expect(errors).toEqual([]);
}
const lastEventAt = (rows: Row[]) => Math.max(...rows.map((r) => r.occurred_at.getTime()));

/** GET /trips/{id}/events, every page. */
async function readAll(tripId: string, headers: Record<string, string>) {
  const items: Json[] = [];
  for (let after = "0"; ; ) {
    const res = await call(w.app, "GET", `/trips/${tripId}/events?after=${after}&limit=200`, headers);
    expect(res.statusCode, res.body).toBe(200);
    items.push(...(res.json().items as Json[]));
    if (res.json().nextCursor === null) return items;
    after = res.json().nextCursor as string;
  }
}

function replay(tripId: string, headers: Record<string, string>, count: number): Promise<Json[]> {
  return new Promise((resolve, reject) => {
    const out: Json[] = [];
    const req = http.get(`${base}/trips/${tripId}/events?after=0`, { headers: { ...headers, accept: "text/event-stream" } }, (res) => {
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        for (let cut = buffer.indexOf("\n\n"); cut !== -1; cut = buffer.indexOf("\n\n")) {
          const data = buffer.slice(0, cut).split("\n").find((l) => l.startsWith("data: "));
          buffer = buffer.slice(cut + 2);
          if (data) out.push(JSON.parse(data.slice(6)) as Json);
        }
        if (out.length >= count) {
          clearTimeout(stop);
          req.destroy();
          resolve(out);
        }
      });
    });
    const stop = setTimeout(() => {
      req.destroy();
      resolve(out);
    }, 8000);
    req.on("error", (error) => (out.length >= count ? undefined : reject(error)));
  });
}

/** Signed in again: the clock ran a month. */
async function people() {
  await w.reset();
  return { rider: w.rider(), driver: w.driver.headers, admin: (await adminSession(w.app, db(), "super", { now: w.clock.now })).headers };
}

describe("the car's places in the trip events, 30 days after", () => {
  it("N2 and N1: nothing is emptied at 29 days; at 31 days no event holds a place or a road line, and every event is still there", async () => {
    const { tripId, rows } = await ride();
    await cleanAt(new Date(rows[0]!.occurred_at.getTime() + 29 * DAY));
    expect(await rowsOf(tripId)).toEqual(rows);

    await cleanAt(new Date(lastEventAt(rows) + 31 * DAY));
    const after = await rowsOf(tripId);
    const kept = (list: Row[]) => list.map((r) => ({ sequence: r.sequence, kind: r.kind, occurred_at: r.occurred_at, eta_seconds: r.eta_seconds }));
    expect(kept(after)).toEqual(kept(rows));
    expect(after.filter((r) => r.location !== null)).toEqual([]);
    expect(after.filter((r) => r.eta?.["legRoute"])).toEqual([]);
    // What the ETA says besides the line (seconds, metres, target, source) stays as it was.
    const withoutLine = (eta: Json | null) => { if (eta === null) return null; const { legRoute: _l, ...rest } = eta; void _l; return rest; };
    expect(after.map((r) => r.eta)).toEqual(rows.map((r) => withoutLine(r.eta)));
  });

  it("N3, N8 and N9: nobody reads a place of the old ride, in the list or the replay, and no column holds one", async () => {
    const { tripId, rows, marks } = await ride();
    // Control: the marks are found before the clean-up.
    for (const mark of marks) expect(rows.some((r) => r.whole.includes(mark)), mark).toBe(true);
    w.clock.now = new Date(lastEventAt(rows) + 31 * DAY);
    await cleanAt(w.clock.now);
    const who = await people();

    const hits = (items: unknown[]) => items.flatMap((item) => marks.filter((mark) => JSON.stringify(item).includes(mark)));
    for (const headers of [who.rider, who.driver, who.admin]) {
      const items = await readAll(tripId, headers);
      expect(items.map((e) => String(e["sequence"]))).toEqual(rows.map((r) => r.sequence));
      expect(items.filter((e) => "location" in e)).toEqual([]);
      expect(hits(items)).toEqual([]);
      const sent = await replay(tripId, headers, rows.length);
      expect(sent.map((e) => String(e["sequence"]))).toEqual(rows.map((r) => r.sequence));
      expect(sent.map((e) => e["kind"])).toEqual(rows.map((r) => r.kind));
      expect(hits(sent)).toEqual([]);
    }
    const left = (await rowsOf(tripId)).flatMap((r) => marks.filter((mark) => r.whole.includes(mark)).map((mark) => `${r.kind} ${r.sequence} ${mark}`));
    expect(left).toEqual([]);
  });

  it("N4: every other event of an old ride is the same row as before, to the byte", async () => {
    const { tripId } = await ride();
    const version = 99;
    await append({ tripId, kind: "call_ringing", version, occurredAt: w.clock.now, call: { callId: "call_n4", state: "ringing" } });
    await append({ tripId, kind: "call_signal", version, occurredAt: w.clock.now, call: { callId: "call_n4", signal: { type: "ice" } } });
    await append({ tripId, kind: "rider_cancelled", version, occurredAt: w.clock.now, cancelFee: { amountMinor: 5000, currency: "SEK" } });
    const others = async () => (await rowsOf(tripId)).filter((r) => r.kind !== "location");
    const before = await others();
    expect(new Set(before.map((r) => r.kind)).size).toBeGreaterThanOrEqual(5);
    await cleanAt(new Date(w.clock.now.getTime() + 31 * DAY));
    expect(await others()).toEqual(before);
    // And the location events of this ride were done in the same run.
    expect((await rowsOf(tripId)).filter((r) => r.location !== null)).toEqual([]);
  });

  it("N5: a booked ride accepted 40 days before its pickup is not touched", async () => {
    const { tripId } = await ride();
    // Its events without the drive: what a ride holds from the booking and the accept.
    await db().deleteFrom("trip_events").where("trip_id", "=", tripId).where("kind", "=", "location").execute();
    await db().updateTable("trips").set({ status: "accepted", scheduled_at: new Date(w.clock.now.getTime() + 40 * DAY), ended_at: null }).where("trip_id", "=", tripId).execute();
    const whole = async () => ({ trip: (await sql<{ t: string }>`SELECT to_jsonb(t)::text AS t FROM trips t WHERE trip_id = ${tripId}`.execute(db())).rows, events: await rowsOf(tripId) });
    const before = await whole();
    expect(before.events.length).toBeGreaterThan(3);
    await cleanAt(new Date(w.clock.now.getTime() + 39 * DAY), [KIND]);
    expect(await whole()).toEqual(before);
  });
});

describe("the clean-up itself", () => {
  const OLD = new Date("2026-03-01T12:00:00Z");
  const now = new Date("2026-05-01T12:00:00Z");
  /** `n` old location events straight in the table, on an ended ride. */
  async function seed(n: number) {
    await cleanAt(new Date(w.clock.now.getTime() + 60 * DAY), [KIND]);
    const tripId = (await db().selectFrom("trips").select("trip_id").where("status", "=", "completed").executeTakeFirstOrThrow()).trip_id;
    await db().deleteFrom("trip_events").where("event_id", "like", "evt_seed_%").execute();
    await sql`INSERT INTO trip_events (trip_id, sequence, event_id, kind, version, occurred_at, location, eta_seconds, eta)
      SELECT ${tripId}, 1000000 + g, 'evt_seed_' || g, 'location', 1, ${OLD}::timestamptz + g * interval '1 second', '{"lat":59.3,"lng":18.1}'::jsonb, 60, '{"etaSeconds":60,"target":"pickup","legRoute":{"target":"pickup","polyline":"abc"}}'::jsonb FROM generate_series(1, ${n}) g`.execute(db());
  }
  const left = async () => Number((await sql<{ n: string }>`SELECT count(*)::text AS n FROM trip_events WHERE event_id LIKE 'evt_seed_%' AND (location IS NOT NULL OR eta::text LIKE '%legRoute%')`.execute(db())).rows[0]!.n);
  const kept = async () => Number((await sql<{ n: string }>`SELECT count(*)::text AS n FROM trip_events WHERE event_id LIKE 'evt_seed_%' AND eta_seconds = 60`.execute(db())).rows[0]!.n);
  const nextRun = async () => (await db().selectFrom("timers").select("due_at").where("kind", "=", KIND).executeTakeFirstOrThrow()).due_at.getTime();

  it("N6: more events than one batch: the next run, 5 seconds later, goes on; with nothing left it changes nothing and comes back in an hour", async () => {
    await seed(HOUSEKEEPING_BATCH + 700);
    await cleanAt(now, [KIND]);
    expect(await left()).toBe(700);
    expect(await nextRun()).toBe(now.getTime() + 5_000);
    // The oldest went first.
    expect((await sql<{ n: string }>`SELECT min(sequence)::text AS n FROM trip_events WHERE event_id LIKE 'evt_seed_%' AND location IS NOT NULL`.execute(db())).rows[0]!.n).toBe(String(1_000_000 + HOUSEKEEPING_BATCH + 1));
    await cleanAt(new Date(now.getTime() + 5_000), [KIND]);
    expect(await left()).toBe(0);
    expect(await kept()).toBe(HOUSEKEEPING_BATCH + 700);
    expect(await nextRun()).toBe(now.getTime() + 5_000 + 3_600_000);
    const versions = async () => (await sql<{ h: string }>`SELECT md5(string_agg(xmin::text || ctid::text, ',' ORDER BY trip_id, sequence)) AS h FROM trip_events`.execute(db())).rows[0]!.h;
    const before = await versions();
    await cleanAt(new Date(now.getTime() + 10_000), [KIND]);
    expect(await versions()).toBe(before);
  });

  it("N7: two runs at the same moment: no error, no wait for each other, each event done once", async () => {
    await seed(2_000);
    await db().deleteFrom("timers").execute();
    await sql`CREATE TABLE n7_updates (sequence bigint NOT NULL)`.execute(db());
    await sql`CREATE FUNCTION n7_log() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO n7_updates VALUES (NEW.sequence); RETURN NEW; END $$`.execute(db());
    await sql`CREATE TRIGGER n7_log AFTER UPDATE ON trip_events FOR EACH ROW EXECUTE FUNCTION n7_log()`.execute(db());
    try {
      const run = () => db().transaction().execute((trx) => housekeepingHandlers[KIND]!(trx, { kind: KIND, refId: "all", firedAt: now } as never));
      await Promise.all([run(), run()]);
      expect(await left()).toBe(0);
      const done = (await sql<{ n: string; once: string }>`SELECT count(*)::text AS n, count(DISTINCT sequence)::text AS once FROM n7_updates`.execute(db())).rows[0]!;
      expect(done).toEqual({ n: "2000", once: "2000" });
    } finally {
      await sql`DROP TRIGGER n7_log ON trip_events`.execute(db());
      await sql`DROP FUNCTION n7_log()`.execute(db());
      await sql`DROP TABLE n7_updates`.execute(db());
    }
  });

  it("an event is never half done: no road line stands without its place, before, after a run that stops in the middle, and after the next one", async () => {
    const half = async () => Number((await sql<{ n: string }>`SELECT count(*)::text AS n FROM trip_events WHERE location IS NULL AND eta::text LIKE '%legRoute%'`.execute(db())).rows[0]!.n);
    // The server's own writers on a whole ride.
    const { rows } = await ride();
    expect(rows.filter((r) => r.eta?.["legRoute"] && r.location === null)).toEqual([]);
    await seed(1_000);
    expect(await half()).toBe(0);
    // The run breaks at its 500th event.
    await sql`CREATE FUNCTION half_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.sequence = 1000500 THEN RAISE EXCEPTION 'stopped in the middle'; END IF; RETURN NEW; END $$`.execute(db());
    await sql`CREATE TRIGGER half_stop BEFORE UPDATE ON trip_events FOR EACH ROW EXECUTE FUNCTION half_stop()`.execute(db());
    const run = () => db().transaction().execute((trx) => housekeepingHandlers[KIND]!(trx, { kind: KIND, refId: "all", firedAt: now } as never));
    try {
      await db().deleteFrom("timers").execute();
      await expect(run()).rejects.toThrow("stopped in the middle");
    } finally {
      await sql`DROP TRIGGER half_stop ON trip_events`.execute(db());
      await sql`DROP FUNCTION half_stop()`.execute(db());
    }
    expect(await left()).toBe(1_000);
    expect(await half()).toBe(0);
    await run();
    expect(await left()).toBe(0);
    expect(await half()).toBe(0);
  });
});
