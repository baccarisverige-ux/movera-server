/* global process, console, fetch, performance, Buffer, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, URL */
// Job 1 "Fast dispatch" load test — PRIVATE local copy only, never a live server.
//
//   LOADTEST_ADMIN_URL="postgres://movera:movera@localhost/movera?host=/var/tmp/movera-pg" \
//   node tools/loadtest/dispatch-load.mjs --dist dist --db movera_loadtest_job1 --drivers 300 --riders 4000 \
//        --steps 50,75,100,200,400 --seconds 90 --spikes 800,1200 --spike-seconds 45 --out /tmp/load-result.json \
//        --i-know-this-drops movera_loadtest_job1
//
// Guards (global plan step 59, tools/loadtest/guards.mjs) run before anything else and exit 2 with "LOADTEST GUARD: …":
//   (a) the admin url must point at localhost / 127.0.0.1 / *.test (or exactly MOVERA_LOADTEST_ALLOW_HOST) and --db must be
//       movera_loadtest_<name>; (b) the database is dropped (before and after the run) only with
//       --i-know-this-drops <that exact name>, otherwise an existing database is refused and the new one is kept;
//   (c) the started server gets an allow-list of variables, never a copy of this environment, and all output is redacted;
//   (d) --drivers, --riders and --seconds are required and capped (HARD_MAX in guards.mjs) unless --unsafe-max.
//
// It makes a NEW database, migrates it with the server build, writes the
// contract sample settings for Z001 (Stockholm), seeds drivers (online, inside Z001) and riders with sessions straight
// in the database, starts that build on 127.0.0.1 and drives traffic at each step's rate: rider quotes + bookings
// (≈ 0.8 trips/min per req/s, as the 2026-11-04 stress test), driver GPS, offer lists, accept / decline, rider map,
// trip reads, admin live map. A spike step is followed by a "rest" step at 100 req/s (recovery while load goes on).
// Measured per step: request → first offer (offers.sent_at − trips.created_at, from the database), HTTP p95 and status
// counts, overdue timers (sampled), offer-feed (SSE) delay for 20 drivers. The test passes when the first-offer p95 is
// under --target-ms (5000) at every non-spike step up to 200 req/s. The database is dropped at the end only with
// --i-know-this-drops (and not with --keep).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { checkLimits, checkTarget, dropAllowed, LoadtestGuardError, redact, serverEnv } from "./guards.mjs";

// Every refused run prints one line and exits 2 before any database or server is touched.
process.on("uncaughtException", (e) => {
  if (e instanceof LoadtestGuardError) {
    console.error(redact(e.message));
    process.exit(2);
  }
  console.error(redact(e?.stack ?? String(e)));
  process.exit(1);
});

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const DIST = path.resolve(arg("dist", "dist"));
const DB = arg("db", "movera_loadtest_job1");
const PORT = Number(arg("port", "18181"));
const TARGET_MS = Number(arg("target-ms", "5000"));
const OUT = arg("out", "");
const KEEP = process.argv.includes("--keep");
// S4b (owner 2026-12-23): the busiest hour with the whole ride at the same moment. After an accept the ride is finished
// (head to pickup, arrive, board, start, complete), or cancelled by the rider (part of them in the same instant as the
// accept), or cancelled by the driver; part of the accepts are a double tap (the same accept sent twice at once). The
// timer job runs in the started server as always. At the end it reads, from the database: double accepts, stuck rides,
// statements slower than 200 ms (pg_stat_statements, when the server has it), lock waits (sampled) and deadlocks.
const S4B = process.argv.includes("--s4b") || process.argv.includes("--card");
// Card round (owner 2026-12-23): 80% of the rides are card rides (hold at booking, capture at the end, release on a
// cancel, an extra hold on a route change). Stripe is FAKED in the started server (tools/loadtest/fakeStripe.mjs, loaded
// with --import; dummy test-mode values only switch the card code on, no real key exists here). Checks: captures twice,
// captured above the fare, holds left open on ended rides, money rows written twice, calls the fake did not know.
const CARD = process.argv.includes("--card");
const FAKE_STRIPE_PORT = PORT + 1;
const ADMIN_URL = process.env.LOADTEST_ADMIN_URL;
checkTarget(ADMIN_URL, DB, process.env); // guard (a)
const MAY_DROP = dropAllowed(process.argv, DB); // guard (b)
const LIMITS = checkLimits({
  // guard (d)
  drivers: arg("drivers"),
  riders: arg("riders"),
  seconds: arg("seconds"),
  spikeSeconds: arg("spike-seconds"),
  steps: arg("steps", "50,100,200").split(",").filter(Boolean),
  spikes: (arg("spikes", "") || "").split(",").filter(Boolean),
  unsafeMax: process.argv.includes("--unsafe-max"),
});
const { STEPS, SPIKES, SECONDS, SPIKE_SECONDS, DRIVERS, RIDERS } = { STEPS: LIMITS.steps, SPIKES: LIMITS.spikes, SECONDS: LIMITS.seconds, SPIKE_SECONDS: LIMITS.spikeSeconds, DRIVERS: LIMITS.drivers, RIDERS: LIMITS.riders };
const urlFor = (db) => {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${db}`;
  return u.toString();
};
const JWT = "load-test-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
const B = `http://127.0.0.1:${PORT}/api/v1`;
const imp = (p) => import(path.join(DIST, p));

/* ------------------------------------------------------------ database + seed */
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
if (MAY_DROP) await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
else if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [DB])).rowCount) {
  await admin.end();
  throw new LoadtestGuardError(`database "${DB}" exists; pass --i-know-this-drops ${DB} to drop and recreate it`);
}
await admin.query(`CREATE DATABASE ${DB}`);
const { createPool, createDb } = await imp("db/db.js");
const { migrate } = await imp("db/migrate.js");
const { seedDriver } = await imp("drivers/service.js");
const { startSession } = await imp("auth/service.js");
const { signAccessToken } = await imp("auth/jwt.js");
const { newId } = await imp("ids.js");
const { createAdmin } = await imp("admin/auth.js");
const { permissionsOf } = await imp("admin/permissions.js");
const { CONTRACTS_DIR } = await imp("contract/contract.js");
const pool = createPool(urlFor(DB), 5);
await migrate(pool);
const db = createDb(pool);
const t0 = new Date();
const sample = (n) => fs.readFileSync(`${CONTRACTS_DIR}/fixtures/config/${n}.json`, "utf8");
for (const doc of ["dispatch", "pricing", "driver_app_config", "rider_app_config"]) {
  const file = { dispatch: "dispatch_document", pricing: "pricing_document", driver_app_config: "driver_app_config", rider_app_config: "rider_app_config" }[doc];
  let document = sample(file);
  if (CARD && doc === "rider_app_config") document = JSON.stringify({ ...JSON.parse(document), paymentMethods: ["cash", "card"], cardPayments: { ...(JSON.parse(document).cardPayments ?? {}), on: true, holdPercent: 20 } });
  await db.insertInto("config_live").values({ doc, zone_id: "Z001", version: 1, document, published_at: t0, published_by: null }).onConflict((c) => c.columns(["doc", "zone_id"]).doNothing()).execute();
}
const CENTER = { lat: 59.3326, lng: 18.0649 };
const near = (r = 0.03) => ({ lat: CENTER.lat + (Math.random() - 0.5) * 2 * r, lng: CENTER.lng + (Math.random() - 0.5) * 4 * r });
const drivers = [];
for (let i = 0; i < DRIVERS; i++) {
  const phone = `+4670${String(9000000 + i).slice(-7)}`;
  const made = await db.transaction().execute((trx) => seedDriver(trx, { phone, firstName: `Load ${i}`, make: "Volvo", model: "V60", year: 2022, color: "Black", plate: `LD${String(i).padStart(4, "0")}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, t0));
  const s = await db.transaction().execute((trx) => startSession(trx, { jwtSecret: JWT }, { actor: "driver", subjectId: made.driverId, zones: ["Z001"] }, { ip: "127.0.0.1", userAgent: "load" }, t0, 24 * 3600_000));
  drivers.push({ id: made.driverId, token: signAccessToken({ sub: made.driverId, actor: "driver", sid: s.sessionId, zones: ["Z001"] }, JWT, 12 * 3600, t0), at: near() });
}
await db.updateTable("drivers").set({ online_status: "online", online_since: t0, last_free_at: t0 }).execute();
const riders = [];
for (let i = 0; i < RIDERS; i++) {
  const id = newId("rdr", t0.getTime());
  await db.insertInto("riders").values({ rider_id: id, phone: `+4673${String(1000000 + i).slice(-7)}`, first_name: `Load r${i}`, status: "active", language: "sv" }).execute();
  const s = await db.transaction().execute((trx) => startSession(trx, { jwtSecret: JWT }, { actor: "rider", subjectId: id, zones: [] }, { ip: "127.0.0.1", userAgent: "load" }, t0, 24 * 3600_000));
  if (CARD) {
    // A saved card and its Stripe customer, as after the rider added a card in the app (the fake Stripe knows any id).
    await db.insertInto("rider_stripe_customers").values({ rider_id: id, customer_id: `cus_load_${i}`, created_at: t0 }).execute();
    await db.insertInto("rider_cards").values({ payment_method_id: `pm_load_${i}`, rider_id: id, brand: "visa", last4: "4242", created_at: t0, removed_at: null, consent_at: t0 }).execute();
  }
  riders.push({ id, pm: `pm_load_${i}`, token: signAccessToken({ sub: id, actor: "rider", sid: s.sessionId, zones: [] }, JWT, 12 * 3600, t0), busyUntil: 0 });
}
const { adminId } = await createAdmin(db, { email: "load-admin@movera.test", name: "Load", role: "super" }, t0);
const perms = permissionsOf("super");
const as = await db.transaction().execute((trx) => startSession(trx, { jwtSecret: JWT }, { actor: "admin", subjectId: adminId, zones: ["*"], role: "super", perms }, {}, t0, 24 * 3600_000));
const adminToken = signAccessToken({ sub: adminId, actor: "admin", sid: as.sessionId, zones: ["*"], role: "super", perms }, JWT, 12 * 3600, t0);
console.log(`seeded ${drivers.length} drivers, ${riders.length} riders`);

let result_s4b = null;
/** The card round's end checks: the fake Stripe's state against the database. */
async function cardChecks(one, ended) {
  const st = await (await fetch(`http://127.0.0.1:${FAKE_STRIPE_PORT}/state`)).json();
  const byTrip = new Map();
  for (const p of st.intents) if (p.tripId) byTrip.set(p.tripId, [...(byTrip.get(p.tripId) ?? []), p]);
  const trips = await one("SELECT trip_id, status, payment_method, fare_minor, card_state FROM trips WHERE trip_id = ANY($1)", [[...byTrip.keys()]]);
  const over = [];
  const openOnEnded = [];
  const twoCaptured = [];
  for (const t of trips) {
    const list = byTrip.get(t.trip_id) ?? [];
    const captured = list.filter((p) => p.status === "succeeded");
    const received = captured.reduce((sum, p) => sum + p.received - p.refunded, 0);
    if (t.fare_minor !== null && received > Number(t.fare_minor)) over.push({ trip: t.trip_id, status: t.status, fare: Number(t.fare_minor), captured: received });
    if (captured.length > 1) twoCaptured.push({ trip: t.trip_id, status: t.status, captures: captured.map((p) => [p.purpose, p.received]) });
    if (ended.includes(t.status)) for (const p of list) if (p.status === "requires_capture") openOnEnded.push({ trip: t.trip_id, status: t.status, intent: p.id, purpose: p.purpose, amount: p.amount });
  }
  return {
    stripeCalls: st.calls,
    holdsMade: st.holdsMade,
    intentsByStatus: st.intents.reduce((o, p) => ((o[p.status] = (o[p.status] ?? 0) + 1), o), {}),
    intentCapturedTwice: Object.entries(st.captureAttempts).filter(([, k]) => k > 1).length,
    captureRefusedByStripe: st.captureRefused.length,
    captureRefusedSample: st.captureRefused.slice(0, 5),
    cancelAfterCapture: st.cancelAfterCapture.length,
    rideCapturedAboveFare: over,
    rideWithTwoCapturedIntents: twoCaptured.slice(0, 10),
    rideWithTwoCapturedIntentsCount: twoCaptured.length,
    holdsOpenOnEndedRides: openOnEnded.slice(0, 10),
    holdsOpenOnEndedRidesCount: openOnEnded.length,
    holdRowsOpenOnEndedRides: await one(`SELECT h.status, count(*)::int AS n FROM trip_card_holds h JOIN trips t ON t.trip_id = h.trip_id WHERE h.status IN ('held', 'to_release') AND t.status = ANY($1) GROUP BY h.status`, [ended]),
    cardStateAtEnd: await one("SELECT status, card_state, count(*)::int AS n FROM trips WHERE payment_method = 'card' GROUP BY 1, 2 ORDER BY 3 DESC"),
    cardOpsPending: await one("SELECT kind, count(*)::int AS n FROM card_ops WHERE status = 'pending' GROUP BY kind"),
    cardAlerts: await one("SELECT split_part(alert_key, ':', 1) AS kind, count(*)::int AS n FROM card_alerts GROUP BY 1"),
    cardDebts: await one("SELECT status, count(*)::int AS n FROM rider_card_debts GROUP BY status"),
  };
}
/* ------------------------------------------------------------ server */
// Card round: the fake Stripe module sets its own dummy test-mode values inside the server (guard (c) never passes a
// key); the tool only names the port of the fake's state.
const FAKE_KEYS = CARD ? { FAKE_STRIPE_PORT: String(FAKE_STRIPE_PORT) } : {};
const server = spawn(process.execPath, [...(CARD ? ["--import", path.resolve("tools/loadtest/fakeStripe.mjs")] : []), path.join(DIST, "main.js")], {
  // guard (c): allow-listed inherited variables only, never a copy of this process's environment
  env: serverEnv(process.env, { DATABASE_URL: urlFor(DB), PORT: String(PORT), HOST: "127.0.0.1", MOVERA_ENV: "development", JWT_SECRET: JWT, MIGRATE_ON_START: "false", LOG_LEVEL: "warn", OSRM_URL: "", FIREBASE_SERVICE_ACCOUNT: "", ...FAKE_KEYS }),
  stdio: ["ignore", "ignore", "pipe"],
});
let serverErr = "";
server.stderr.on("data", (c) => (serverErr = (serverErr + c).slice(-4000)));
for (let i = 0; i < 120; i++) {
  try {
    if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) break;
  } catch { /* sample or stream lost: skip */ }
  await sleep(500);
}

/* ------------------------------------------------------------ traffic */
let phase = "warmup";
const M = {};
const P = () => (M[phase] ??= { http: {}, status: {}, trips: [], overdue: [], feed: [], sent: 0 });
let key = 0;
async function call(token, method, p, body, ep) {
  const t = performance.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10_000);
  let status = 0;
  let json = null;
  try {
    const r = await fetch(B + p, { method, signal: ctl.signal, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `load-${Date.now()}-${key++}-abcdefghijkl` }, body: body ? JSON.stringify(body) : undefined });
    status = r.status;
    json = await r.json().catch(() => null);
  } catch {
    status = 0;
  }
  clearTimeout(timer);
  const m = P();
  m.sent++;
  (m.http[ep] ??= []).push(performance.now() - t);
  m.status[status] = (m.status[status] ?? 0) + 1;
  if (S4B) ((m.byEndpoint ??= {})[ep] ??= {})[status] = (m.byEndpoint[ep][status] ?? 0) + 1;
  return { status, json };
}
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const myTrips = [];
async function bookOne() {
  const now = Date.now();
  const r = riders.find((x) => x.busyUntil < now);
  if (!r) return;
  r.busyUntil = now + 600_000;
  const pickup = { address: "Load pickup", ...near(0.02) };
  const dropoff = { address: "Load dropoff", ...near(0.03) };
  const q = await call(r.token, "POST", "/quotes", { pickup, dropoff, stops: [], categoryIds: ["economy"] }, "POST /quotes");
  const quote = q.json?.quotes?.[0];
  if (!quote) return;
  const card = CARD && Math.random() < 0.8;
  const t = await call(r.token, "POST", "/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup, dropoff, stops: [], kind: "live", paymentMethod: card ? "card" : "cash", ...(card ? { paymentMethodId: r.pm } : {}) }, card ? "POST /trips card" : "POST /trips");
  if (t.json?.tripId) {
    P().trips.push(t.json.tripId);
    myTrips.push({ id: t.json.tripId, rider: r, at: Date.now() });
  }
}
async function driverAct() {
  const d = pick(drivers);
  const x = Math.random();
  if (x < 0.55) {
    d.at = { lat: d.at.lat + (Math.random() - 0.5) * 0.001, lng: d.at.lng + (Math.random() - 0.5) * 0.001 };
    return call(d.token, "POST", "/driver/location", { fixes: [{ ...d.at, accuracy: 5, measuredAt: new Date().toISOString() }] }, "POST /driver/location");
  }
  const list = await call(d.token, "GET", "/driver/offers", null, "GET /driver/offers");
  const offer = list.json?.items?.[0];
  if (!offer) return;
  if (S4B && Math.random() < 0.7) return s4bAccept(d, offer);
  if (Math.random() < 0.5) {
    const a = await call(d.token, "POST", `/offers/${offer.offerId}/accept`, { expectedVersion: offer.version }, "POST accept");
    if (a.status === 200) {
      // The rider cancels 15 s later so the driver is free again (cancel inside the free minutes).
      setTimeout(async () => {
        const trip = await call(adminToken, "GET", `/admin/trips/${offer.tripId}`, null, "GET admin trip");
        const v = trip.json?.version ?? trip.json?.trip?.version;
        const r = myTrips.find((m) => m.id === offer.tripId)?.rider;
        if (r && v) await call(r.token, "POST", `/trips/${offer.tripId}/cancel`, { expectedVersion: v, reasonCode: "plans_changed" }, "POST rider cancel");
        if (r) r.busyUntil = 0;
      }, 15_000);
    }
  } else await call(d.token, "POST", `/offers/${offer.offerId}/decline`, { expectedVersion: offer.version, reasonCode: "too_far" }, "POST decline");
}
/* ------------------------------------------------------------ S4b: the whole ride, at the same moment */
const S = { flows: {}, outcome: {}, lockWaitsMax: 0, lockWaits: [] };
const count = (o, k) => (o[k] = (o[k] ?? 0) + 1);
const tripOf = async (token, tripId) => (await call(token, "GET", `/trips/${tripId}`, null, "GET trip")).json;
async function step(d, tripId, p, body = {}) {
  const t = await tripOf(d.token, tripId);
  if (!t?.version) return { status: 0 };
  return call(d.token, "POST", `/trips/${tripId}/${p}`, { ...body, expectedVersion: t.version }, `POST ${p}`);
}
async function s4bAccept(d, offer) {
  const rider = myTrips.find((m) => m.id === offer.tripId)?.rider;
  const accept = () => call(d.token, "POST", `/offers/${offer.offerId}/accept`, { expectedVersion: offer.version }, "POST accept");
  const x = Math.random();
  let a;
  if (x < 0.1) {
    // Double tap: the same accept twice at once (two keys, as two taps).
    count(S.flows, "double_tap");
    const [one, two] = await Promise.all([accept(), accept()]);
    a = one.status === 200 ? one : two;
    if (one.status === 200 && two.status === 200) count(S.outcome, "double_tap_both_200");
  } else if (x < 0.25 && rider) {
    // The rider cancels in the same instant as the accept.
    count(S.flows, "accept_and_rider_cancel_at_once");
    const t = await tripOf(rider.token, offer.tripId);
    const [acc, can] = await Promise.all([accept(), t?.version ? call(rider.token, "POST", `/trips/${offer.tripId}/cancel`, { expectedVersion: t.version, reasonCode: "plans_changed" }, "POST rider cancel") : { status: 0 }]);
    count(S.outcome, `race_accept_${acc.status}_cancel_${can.status}`);
    if (acc.status !== 200 || can.status === 200) return void (rider.busyUntil = 0);
    a = acc; // the accept won: the ride goes on as any other
  } else a = await accept();
  if (a.status !== 200) return void count(S.outcome, `accept_${a.status}`);
  const y = Math.random();
  if (y < 0.2 && rider) {
    count(S.flows, "rider_cancel_after_accept");
    await sleep(Math.random() * 3000);
    const t = await tripOf(rider.token, offer.tripId);
    const c = t?.version ? await call(rider.token, "POST", `/trips/${offer.tripId}/cancel`, { expectedVersion: t.version, reasonCode: "plans_changed" }, "POST rider cancel") : { status: 0 };
    rider.busyUntil = 0;
    return void count(S.outcome, `rider_cancel_${c.status}`);
  }
  if (y < 0.3) {
    count(S.flows, "driver_cancel_before_start");
    await sleep(Math.random() * 3000);
    if (rider && Math.random() < 0.4) {
      // The rider and the driver cancel in the same instant.
      count(S.flows, "rider_and_driver_cancel_at_once");
      const t = await tripOf(d.token, offer.tripId);
      if (!t?.version) return void (rider.busyUntil = 0);
      const [dc, rc] = await Promise.all([
        call(d.token, "POST", `/trips/${offer.tripId}/cancel`, { expectedVersion: t.version, reasonCode: "vehicle_issue_before_start" }, "POST cancel"),
        call(rider.token, "POST", `/trips/${offer.tripId}/cancel`, { expectedVersion: t.version, reasonCode: "plans_changed" }, "POST rider cancel"),
      ]);
      rider.busyUntil = 0;
      return void count(S.outcome, `both_cancel_driver_${dc.status}_rider_${rc.status}`);
    }
    const c = await step(d, offer.tripId, "cancel", { reasonCode: "vehicle_issue_before_start" });
    if (rider) rider.busyUntil = 0;
    return void count(S.outcome, `driver_cancel_${c.status}`);
  }
  count(S.flows, "finish");
  const trip = await tripOf(d.token, offer.tripId);
  const pickup = trip?.pickup ?? trip?.trip?.pickup;
  const dropoff = trip?.dropoff ?? trip?.trip?.dropoff;
  const fix = (at) => call(d.token, "POST", "/driver/location", { fixes: [{ lat: at.lat, lng: at.lng, accuracy: 5, measuredAt: new Date().toISOString() }] }, "POST /driver/location");
  for (const p of ["head-to-pickup", "arrive", "board", "start", "complete"]) {
    if (CARD && p === "complete" && rider && Math.random() < 0.25) {
      // The rider changes the route (a dearer drop-off: an extra hold on a card ride), part in the same instant as the
      // driver's complete.
      count(S.flows, "route_change");
      const t = await tripOf(rider.token, offer.tripId);
      const q = t?.version ? await call(rider.token, "POST", `/trips/${offer.tripId}/route-quote`, { expectedVersion: t.version, dropoff: { address: "Bromma", lat: 59.3544, lng: 17.9415 }, stops: [] }, "POST route-quote") : null;
      if (q?.json?.routeQuoteId) {
        const t2 = await tripOf(rider.token, offer.tripId);
        const change = () => call(rider.token, "PATCH", `/trips/${offer.tripId}`, { expectedVersion: t2?.version, routeQuoteId: q.json.routeQuoteId }, "PATCH route");
        if (Math.random() < 0.4) {
          count(S.flows, "route_change_at_complete");
          const [c, done] = await Promise.all([change(), step(d, offer.tripId, "complete")]);
          count(S.outcome, `route_${c.status}_complete_${done.status}`);
          if (rider) rider.busyUntil = 0;
          return void (done.status === 200 && count(S.outcome, "completed"));
        }
        const c = await change();
        count(S.outcome, `route_change_${c.status}`);
      } else count(S.outcome, `route_quote_${q?.status ?? 0}`);
    }
    if (p === "arrive" && pickup) await fix(pickup);
    if (p === "complete" && dropoff) await fix(dropoff);
    await sleep(500 + Math.random() * 1500);
    let r;
    if (p === "complete" && Math.random() < 0.25) {
      // Double tap on complete: the same command twice at once (two keys).
      count(S.flows, "complete_double_tap");
      const t = await tripOf(d.token, offer.tripId);
      const both = await Promise.all([0, 1].map(() => call(d.token, "POST", `/trips/${offer.tripId}/complete`, { expectedVersion: t?.version }, "POST complete")));
      if (both.every((b) => b.status === 200)) count(S.outcome, "complete_double_tap_both_200");
      r = both.find((b) => b.status === 200) ?? both[0];
    } else r = await step(d, offer.tripId, p);
    if (r.status === 409 && (p === "arrive" || p === "complete") && (pickup || dropoff)) {
      // One more fix a moment later (a GPS jump may be filtered), then once more.
      await sleep(1500);
      await fix(p === "arrive" ? pickup : dropoff);
      r = await step(d, offer.tripId, p);
      if (r.status === 200) count(S.outcome, `${p}_after_second_fix`);
    }
    if (r.status !== 200) {
      count(S.outcome, `${p}_${r.status}${r.json?.reason ? `_${r.json.reason}` : ""}`);
      // The tool leaves no ride half done: the driver cancels it (before start) so the end check sees only the server's.
      if (["head-to-pickup", "arrive", "board"].includes(p)) await step(d, offer.tripId, "cancel", { reasonCode: "other_before_start" });
      if (rider) rider.busyUntil = 0;
      return;
    }
  }
  if (rider) rider.busyUntil = 0;
  count(S.outcome, "completed");
}

async function riderAct() {
  const r = pick(riders);
  if (Math.random() < 0.7) return call(r.token, "GET", `/rider/nearby-vehicles?lat=${CENTER.lat}&lng=${CENTER.lng}`, null, "GET nearby");
  const t = pick(myTrips.length ? myTrips : [{ id: "trp_none", rider: r }]);
  return call(t.rider.token, "GET", `/trips/${t.id}`, null, "GET trip");
}
async function oneRequest() {
  const bookShare = (0.8 / 60) / 2; // ≈ 0.8 trips / min per req/s, 2 requests per booking
  const x = Math.random();
  if (x < bookShare * 2) return bookOne();
  if (x < 0.62) return driverAct();
  if (x < 0.99) return riderAct();
  return call(adminToken, "GET", "/admin/live/drivers", null, "GET admin live drivers");
}
async function runStep(name, rate, seconds) {
  phase = name;
  P();
  const end = Date.now() + seconds * 1000;
  const sampler = setInterval(async () => {
    try {
      const r = await pool.query("SELECT count(*)::int AS n FROM timers WHERE due_at < now() - interval '2 seconds'");
      P().overdue.push(r.rows[0].n);
    } catch { /* sample or stream lost: skip */ }
  }, 5000);
  const lockSampler = S4B
    ? setInterval(async () => {
        try {
          const r = await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted");
          S.lockWaitsMax = Math.max(S.lockWaitsMax, r.rows[0].n);
          if (r.rows[0].n > 0) S.lockWaits.push(r.rows[0].n);
        } catch { /* sample lost: skip */ }
      }, 500)
    : null;
  const inflight = new Set();
  let next = performance.now();
  while (Date.now() < end) {
    next += 1000 / rate;
    const p = oneRequest().catch(() => undefined);
    inflight.add(p);
    p.finally(() => inflight.delete(p));
    const wait = next - performance.now();
    if (wait > 0) await sleep(wait);
  }
  clearInterval(sampler);
  if (lockSampler) clearInterval(lockSampler);
  console.log(`${name} done (${P().sent} requests, ${inflight.size} still running)`);
}
// Offer feed (SSE) for 20 drivers: delay = received − occurredAt (same machine clock).
void drivers.slice(0, 20).map((d) =>
  (async () => {
    try {
      const r = await fetch(`${B}/driver/offers/stream`, { headers: { authorization: `Bearer ${d.token}`, accept: "text/event-stream" } });
      let buf = "";
      for await (const chunk of r.body) {
        buf += Buffer.from(chunk).toString();
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split("\n").find((l) => l.startsWith("data:"));
          if (!data) continue;
          try {
            const e = JSON.parse(data.slice(5));
            if (e.kind === "offer_created" && e.occurredAt) P().feed.push(Date.now() - Date.parse(e.occurredAt));
          } catch { /* sample or stream lost: skip */ }
        }
      }
    } catch { /* sample or stream lost: skip */ }
  })(),
);
let deadlocksBefore = 0;
let statements = false;
if (S4B) {
  try {
    await pool.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
    await pool.query("SELECT pg_stat_statements_reset()");
    statements = true;
  } catch { /* the server has no pg_stat_statements: slow statements are not measured */ }
  deadlocksBefore = (await pool.query("SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()")).rows[0].n;
}
const plan = [...STEPS.map((r) => [`s${r}`, r, SECONDS])];
for (const s of SPIKES) plan.push([`spike${s}`, s, SPIKE_SECONDS], [`rest_after_${s}`, 100, SECONDS]);
for (const [name, rate, seconds] of plan) await runStep(name, rate, seconds);
phase = "drain";
await sleep(S4B ? 90_000 : 20_000); // S4b: the rides in flight end, the offers and their timers run out
// Card round: card rides are settled (capture / release) by the card job, once a minute. Wait until it has caught up
// (nothing held on an ended ride, at the fake Stripe or in the database) or 25 minutes, and keep the timeline: a hold
// still open after that is left open, not merely late.
const cardDrain = [];
if (CARD) {
  const t0d = Date.now();
  for (;;) {
    const [{ trips, rows }] = (await pool.query(`SELECT (SELECT count(*)::int FROM trips WHERE card_state = 'held' AND ended_at IS NOT NULL) AS trips,
      (SELECT count(*)::int FROM trip_card_holds h JOIN trips t ON t.trip_id = h.trip_id WHERE h.status IN ('held', 'to_release') AND t.ended_at IS NOT NULL) AS rows`)).rows;
    const st = await (await fetch(`http://127.0.0.1:${FAKE_STRIPE_PORT}/state`)).json();
    cardDrain.push({ s: Math.round((Date.now() - t0d) / 1000), endedRidesHeld: trips, holdRowsOpenOnEnded: rows, stripeOpen: st.intents.filter((p) => p.status === "requires_capture").length });
    if ((trips === 0 && rows === 0) || Date.now() - t0d > 25 * 60_000) break;
    await sleep(15_000);
  }
  console.error(`card drain: ${JSON.stringify(cardDrain.at(-1))} after ${cardDrain.length} looks`);
}

if (S4B) {
  const one = async (text, params = []) => (await pool.query(text, params)).rows;
  const ended = ["completed", "cancelled_by_rider", "cancelled_by_driver", "cancelled_by_admin", "cancelled_by_system", "no_show", "expired", "failed"];
  result_s4b = {
    flows: S.flows,
    outcome: S.outcome,
    // Double accepts: one trip claimed by two offers; a trip whose driver is not the one whose offer was claimed; a driver
    // on two live rides at once (not ended, not a planned or a next ride).
    // A trip claimed again after a driver's cancel went back to dispatch is normal (the old offer stays claimed): a double
    // accept is two claims with no return to searching between them.
    tripsClaimedAgainAfterSearch: (await one("SELECT count(*)::int AS n FROM (SELECT trip_id FROM offers WHERE status = 'claimed' GROUP BY trip_id HAVING count(*) > 1) x"))[0].n,
    doubleAccepts: await one(`SELECT o1.trip_id, o1.driver_id AS first, o2.driver_id AS second, o1.answered_at AS first_at, o2.answered_at AS second_at
                                FROM offers o1 JOIN offers o2 ON o2.trip_id = o1.trip_id AND o2.offer_id <> o1.offer_id AND o2.status = 'claimed' AND o2.answered_at >= o1.answered_at
                               WHERE o1.status = 'claimed'
                                 AND NOT EXISTS (SELECT 1 FROM trip_events e WHERE e.trip_id = o1.trip_id AND e.occurred_at >= o1.answered_at AND e.occurred_at <= o2.answered_at AND e.projection->>'status' = 'searching')`),
    liveTripDriverWithoutClaim: await one("SELECT t.trip_id, t.driver_id, t.status FROM trips t WHERE t.status IN ('accepted','driver_to_pickup','arrived','rider_onboard','in_trip') AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.trip_id = t.trip_id AND o.driver_id = t.driver_id AND o.status = 'claimed')"),
    driversOnTwoLiveRides: await one("SELECT driver_id, array_agg(trip_id) AS trips, array_agg(status) AS statuses FROM trips WHERE driver_id IS NOT NULL AND status IN ('accepted','driver_to_pickup','arrived','rider_onboard','in_trip') GROUP BY driver_id HAVING count(*) > 1"),
    // Stuck rides: not ended, older than 3 minutes, with no timer for them.
    statusesAtEnd: await one(`SELECT status, count(*)::int AS n FROM trips GROUP BY status ORDER BY 2 DESC`),
    stuck: await one(`SELECT t.status, count(*)::int AS n, min(t.trip_id) AS example FROM trips t WHERE t.status <> ALL($1) AND t.updated_at < now() - interval '3 minutes' AND NOT EXISTS (SELECT 1 FROM timers x WHERE x.ref_id = t.trip_id) GROUP BY t.status`, [ended]),
    // Paid twice: a trip with more than one ride earning (kind trip) for its driver.
    tripsEarnedTwice: await one("SELECT trip_id, count(*)::int AS n FROM earnings_entries WHERE kind = 'trip' GROUP BY trip_id HAVING count(*) > 1"),
    completedWithoutEarning: (await one("SELECT count(*)::int AS n FROM trips t WHERE t.status = 'completed' AND NOT EXISTS (SELECT 1 FROM earnings_entries e WHERE e.trip_id = t.trip_id AND e.kind = 'trip')"))[0].n,
    offersOpenAfterEnd: await one(`SELECT count(*)::int AS n FROM offers o JOIN trips t ON t.trip_id = o.trip_id WHERE o.status = 'open' AND t.status = ANY($1)`, [ended]),
    timersOverdueAtEnd: (await one("SELECT count(*)::int AS n FROM timers WHERE due_at < now() - interval '5 seconds'"))[0].n,
    ...(CARD ? { cardDrainFirst: cardDrain[0], cardDrainLast: cardDrain.at(-1), cardDrain: cardDrain.filter((_, i) => i % 4 === 0), ...(await cardChecks(one, ended)) } : {}),
    lockWaitsMax: S.lockWaitsMax,
    lockWaitSamples: S.lockWaits.length,
    deadlocks: (await one("SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()"))[0].n - deadlocksBefore,
    slowStatements: statements
      ? await one(`SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 240) AS query, calls::int, round(mean_exec_time)::int AS mean_ms, round(max_exec_time)::int AS max_ms
                     FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND max_exec_time > 200
                    ORDER BY max_exec_time DESC LIMIT 25`)
      : "not measured (no pg_stat_statements)",
  };
}

/* ------------------------------------------------------------ results */
const q = (a, p) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
};
const result = { when: new Date().toISOString(), dist: DIST, drivers: DRIVERS, riders: RIDERS, steps: {}, ...(S4B ? { s4b: result_s4b } : {}) };
for (const [name, rate] of plan) {
  const m = M[name];
  if (!m) continue;
  let first = [];
  let none = 0;
  if (m.trips.length) {
    const rows = await pool.query(
      `SELECT t.trip_id, t.created_at, min(o.sent_at) AS first FROM trips t LEFT JOIN offers o ON o.trip_id = t.trip_id WHERE t.trip_id = ANY($1) GROUP BY t.trip_id, t.created_at`,
      [m.trips],
    );
    for (const r of rows.rows) {
      if (r.first) first.push(new Date(r.first).getTime() - new Date(r.created_at).getTime());
      else none++;
    }
  }
  const all = Object.values(m.http).flat();
  result.steps[name] = {
    targetRps: rate,
    realRps: Math.round(m.sent / (name.startsWith("spike") ? SPIKE_SECONDS : SECONDS)),
    requests: m.sent,
    status: m.status,
    trips: m.trips.length,
    tripsWithoutOffer: none,
    firstOfferMs: { p50: q(first, 50), p95: q(first, 95), max: q(first, 100) },
    httpMs: { p50: q(all, 50), p95: q(all, 95) },
    ...(m.byEndpoint ? { statusByEndpoint: m.byEndpoint } : {}),
    perEndpointP95: Object.fromEntries(Object.entries(m.http).map(([k, v]) => [k, q(v, 95)])),
    timersOverdueMax: m.overdue.length ? Math.max(...m.overdue) : 0,
    offerFeedMs: { p50: q(m.feed, 50), p95: q(m.feed, 95) },
  };
}
const gated = Object.entries(result.steps).filter(([n, s]) => n.startsWith("s") && s.targetRps <= 200);
result.pass = gated.length > 0 && gated.every(([, s]) => s.firstOfferMs.p95 !== null && s.firstOfferMs.p95 < TARGET_MS && s.tripsWithoutOffer === 0);
console.log(JSON.stringify(result, null, 2));
if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
server.kill("SIGTERM");
await sleep(1000);
if (serverErr && process.env.LOADTEST_SHOW_STDERR) console.error(redact(serverErr));
await db.destroy();
if (MAY_DROP && !KEEP) await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
else console.log(`database ${DB} kept (${KEEP ? "--keep" : `drop it with --i-know-this-drops ${DB} on the next run`})`);
await admin.end();
process.exit(result.pass ? 0 : 1);
