import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { dispatchHandlers } from "../../src/dispatch/runtime.js";
import { seedDriver } from "../../src/drivers/service.js";
import { readEnv } from "../../src/env.js";
import { buildApp } from "../../src/app.js";
import { TimerWorker } from "../../src/jobs/timers.js";
import { rideHandlers } from "../../src/trips/ride.js";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { normaliseGuestName } from "../../src/trips/guestName.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertRider, insertTrip } from "../support/seed.js";
import { adminSession } from "../support/admin.js";
import { call, NORRMALM, SODERMALM, signIn, testWorld, WORLD_JWT_SECRET } from "../support/world.js";

/**
 * v0.18.205 (contract.json#guestBooking; Fable guest booking step 2): POST /trips takes an optional guestName (a ride
 * for someone else). Validated and normalised by contract.json#guestBooking.nameRules (cases in
 * contracts/fixtures/guest_booking.json), stored once on the trip, never changed, shown to the rider, to the driver
 * only from accept (where the account holder's first name is shown), to admins and on the receipt; never in logs or
 * notices; erased with the account.
 */

type Fx = { accepted: Array<{ in: string; stored: string }>; absent: unknown[]; rejected: unknown[] };
const FX = JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/guest_booking.json`, "utf8")) as Fx;
const GUEST = "Zubaida Quellwater";

let database: TestDatabase;
let app: FastifyInstance;
let worker: TimerWorker;
const clock = { now: new Date("2026-10-24T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const SPOTS = { A: { lat: 59.3335, lng: 18.0655 }, B: { lat: 59.336, lng: 18.07 } };
const drivers: Record<"A" | "B", { id: string; headers: Record<string, string> }> = {} as never;
let rider: Record<string, string>;
let admin: Record<string, string>;

async function setDispatch(extra: Record<string, unknown>) {
  await database.db.deleteFrom("config_live").where("doc", "=", "dispatch").where("zone_id", "=", "Z001").execute();
  await database.db.insertInto("config_live").values({ doc: "dispatch", zone_id: "Z001", version: 1, document: JSON.stringify({ ...sample("dispatch_document"), ...extra }), published_at: clock.now, published_by: null }).execute();
  forgetLiveDocuments();
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  await database.db.insertInto("config_live").values({ doc: "rider_app_config", zone_id: "Z001", version: 1, document: JSON.stringify(sample("rider_app_config")), published_at: clock.now, published_by: null }).execute();
  await setDispatch({});
  worker = new TimerWorker(database.db, { handlers: { ...dispatchHandlers, ...rideHandlers }, logger: { warn: () => undefined, error: (d, m) => console.error(m, d) }, clock: () => clock.now });
  const phones = { A: TEST_PHONES[1]!, B: TEST_PHONES[2]! };
  for (const key of ["A", "B"] as const) {
    const made = await database.db.transaction().execute((trx) =>
      seedDriver(trx, { phone: phones[key], firstName: `Driver ${key}`, make: "Volvo", model: "V60", year: 2021, color: "Black", plate: `GST00${key}`, categoryIds: ["economy"], zoneIds: ["Z001"] }, clock.now),
    );
    drivers[key] = { id: made.driverId, headers: {} };
  }
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

const fix = (at: { lat: number; lng: number }) => ({ fixes: [{ ...at, accuracy: 5, measuredAt: clock.now.toISOString() }] });
beforeEach(async () => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
  await database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "cancelled_by_driver", "no_show", "expired"]).execute();
  await database.db.deleteFrom("timers").execute();
  await database.db.deleteFrom("offers").execute();
  await setDispatch({});
  rider = (await signIn(app, TEST_PHONES[0]!, "rider")).headers;
  await database.db.updateTable("riders").set({ first_name: "Maria" }).where("phone", "=", TEST_PHONES[0]!).execute();
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  for (const key of ["A", "B"] as const) {
    drivers[key].headers = (await signIn(app, { A: TEST_PHONES[1], B: TEST_PHONES[2] }[key]!, "driver")).headers;
    await database.db.updateTable("drivers").set({ online_status: "online", last_free_at: clock.now, rating_sum: 0, rating_count: 0 }).where("driver_id", "=", drivers[key].id).execute();
    expect((await call(app, "POST", "/driver/location", drivers[key].headers, fix(SPOTS[key]))).statusCode).toBe(200);
  }
});

const quoteOf = async (extra: Record<string, unknown> = {}) =>
  (await call(app, "POST", "/quotes", rider, { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"], ...extra })).json().quotes[0];
const bodyOf = (quote: { quoteId: string }, extra: Record<string, unknown> = {}) => ({ quoteId: quote.quoteId, categoryId: "economy", pickup: NORRMALM, dropoff: SODERMALM, stops: [], kind: "live", paymentMethod: "cash", ...extra });
const stored = async (tripId: string) => (await database.db.selectFrom("trips").select("guest_name").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).guest_name;
const endAll = () => database.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin", "cancelled_by_rider", "expired"]).execute();

async function book(extra: Record<string, unknown> = {}) {
  const res = await call(app, "POST", "/trips", rider, bodyOf(await quoteOf(), extra));
  expect(res.statusCode, res.body).toBe(201);
  await worker.runDue();
  return res.json() as Record<string, unknown> & { tripId: string };
}
async function accepted(extra: Record<string, unknown> = { guestName: GUEST }) {
  const trip = await book(extra);
  const [offer] = (await call(app, "GET", "/driver/offers", drivers.A.headers)).json().items;
  expect(offer?.tripId).toBe(trip.tripId);
  // Before acceptance the driver sees no name: not the account holder's, not the guest's.
  expect(JSON.stringify(offer)).not.toContain(GUEST);
  expect(offer).not.toHaveProperty("guestName");
  const res = await call(app, "POST", `/offers/${offer.offerId}/accept`, drivers.A.headers, { expectedVersion: offer.version });
  expect(res.statusCode, res.body).toBe(200);
  return { tripId: trip.tripId, version: res.json().version as number };
}

describe("v0.18.205 guestName: the name rules (contract fixtures) on the real endpoint", () => {
  it("the reference rule agrees with every fixture", () => {
    for (const a of FX.accepted) expect(normaliseGuestName(a.in)).toEqual({ ok: true, value: a.stored });
    for (const r of FX.rejected) expect(normaliseGuestName(r).ok).toBe(false);
    expect(normaliseGuestName(null)).toEqual({ ok: true, value: null });
    expect(normaliseGuestName(undefined)).toEqual({ ok: true, value: null });
  });

  it("each accepted name books and the normalised value is stored and returned", async () => {
    for (const a of FX.accepted) {
      const trip = await book({ guestName: a.in });
      expect(trip["guestName"]).toBe(a.stored);
      expect(await stored(trip.tripId)).toBe(a.stored);
      await endAll();
    }
  });

  it("each rejected name is 400 invalid_request reason invalid_guest_name and books nothing", async () => {
    const quote = await quoteOf();
    for (const r of FX.rejected) {
      const res = await call(app, "POST", "/trips", rider, bodyOf(quote, { guestName: r }));
      expect(res.statusCode, JSON.stringify(r)).toBe(400);
      expect(res.json()).toMatchObject({ code: "invalid_request", reason: "invalid_guest_name" });
    }
    expect((await call(app, "GET", "/rider/trips/active", rider)).statusCode).not.toBe(200);
  });

  it("null and absent mean no guest: no guestName key anywhere", async () => {
    for (const extra of [{}, { guestName: null }]) {
      const trip = await book(extra);
      expect(trip).not.toHaveProperty("guestName");
      expect(await stored(trip.tripId)).toBeNull();
      await endAll();
    }
  });

  it("the switch off still takes a valid name; the rider config serves features.guestBooking (default on)", async () => {
    const on = (await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json();
    expect(on.features.guestBooking).toBe(true);
    await setDispatch({ guestBooking: { on: false } });
    expect((await call(app, "GET", "/rider/config?zoneId=Z001", rider)).json().features.guestBooking).toBe(false);
    const trip = await book({ guestName: GUEST });
    expect(trip["guestName"]).toBe(GUEST);
  });

  it("a booked ride (later) stores it too", async () => {
    const at = new Date(clock.now.getTime() + 3 * 3600_000).toISOString();
    const quote = await quoteOf({ kind: "scheduled", scheduledAt: at });
    const res = await call(app, "POST", "/trips", rider, bodyOf(quote, { kind: "scheduled", scheduledAt: at, guestName: GUEST }));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().guestName).toBe(GUEST);
    expect(await stored(res.json().tripId)).toBe(GUEST);
    // The open list (untaken rides) never shows a name.
    const open = (await call(app, "GET", "/driver/reservations?scope=open", drivers.A.headers)).json();
    expect(JSON.stringify(open)).not.toContain(GUEST);
    // Taken: the driver's own accepted list shows it beside the account holder's first name.
    const taken = await call(app, "POST", `/driver/reservations/${res.json().tripId}/accept`, drivers.A.headers, { expectedVersion: res.json().version });
    expect(taken.statusCode, taken.body).toBe(200);
    {
      const mine = (await call(app, "GET", "/driver/reservations?scope=accepted", drivers.A.headers)).json().items;
      const row = mine.find((x: { tripId: string }) => x.tripId === res.json().tripId);
      expect(row).toMatchObject({ guestName: GUEST, riderFirstName: "Maria" });
      const otherOpen = (await call(app, "GET", "/driver/reservations?scope=accepted", drivers.B.headers)).json();
      expect(JSON.stringify(otherOpen)).not.toContain(GUEST);
    }
  });
});

describe("v0.18.205 guestName: idempotency and immutability", () => {
  it("same key and same name = the same trip; same key and another name = 409, stored name unchanged", async () => {
    const quote = await quoteOf();
    const key = "guest-key-000000000001";
    const first = await call(app, "POST", "/trips", rider, bodyOf(quote, { guestName: GUEST }), key);
    const again = await call(app, "POST", "/trips", rider, bodyOf(quote, { guestName: GUEST }), key);
    expect(again.json()).toEqual(first.json());
    const other = await call(app, "POST", "/trips", rider, bodyOf(quote, { guestName: "Ali Omar" }), key);
    expect(other.statusCode).toBe(409);
    expect(await stored(first.json().tripId)).toBe(GUEST);
  });

  it("no endpoint changes it: PATCH, a reassign to another driver keeps it", async () => {
    const { tripId, version } = await accepted();
    await call(app, "PATCH", `/trips/${tripId}`, rider, { expectedVersion: version, guestName: "Ali Omar" });
    expect(await stored(tripId)).toBe(GUEST);
    const back = await call(app, "POST", `/admin/trips/${tripId}/reassign`, admin, { expectedVersion: version, reasonCode: "admin_driver_request", note: "Driver called" });
    expect(back.statusCode, back.body).toBe(200);
    expect(await stored(tripId)).toBe(GUEST);
    // The replaced driver no longer reads the trip at all.
    expect((await call(app, "GET", `/trips/${tripId}`, drivers.A.headers)).statusCode).toBe(404);
  });
});

describe("v0.18.205 guestName: who sees it", () => {
  it("rider (active, history, detail), driver from accept (trip, history), admin (list, detail), receipts; holder's first name unchanged", async () => {
    const { tripId } = await accepted();
    expect((await call(app, "GET", "/rider/trips/active", rider)).json().guestName).toBe(GUEST);
    expect((await call(app, "GET", `/trips/${tripId}`, rider)).json().guestName).toBe(GUEST);
    const drv = (await call(app, "GET", `/trips/${tripId}`, drivers.A.headers)).json();
    expect(drv.guestName).toBe(GUEST);
    expect(drv.rider.firstName).toBe("Maria");
    // Driver B was never given the ride.
    expect((await call(app, "GET", `/trips/${tripId}`, drivers.B.headers)).statusCode).toBe(404);
    expect((await call(app, "GET", `/admin/trips/${tripId}`, admin)).json().guestName).toBe(GUEST);
    const list = (await call(app, "GET", "/admin/trips?status=accepted", admin)).json();
    expect(list.items.find((t: { tripId: string }) => t.tripId === tripId)?.guestName).toBe(GUEST);
    // Ended and paid: history and receipts.
    await database.db.updateTable("trips").set({ status: "completed", ended_at: clock.now, payment_status: "captured" }).where("trip_id", "=", tripId).execute();
    expect((await call(app, "GET", "/rider/trips", rider)).json().items.find((t: { tripId: string }) => t.tripId === tripId)?.guestName).toBe(GUEST);
    expect((await call(app, "GET", "/driver/trips", drivers.A.headers)).json().items.find((t: { tripId: string }) => t.tripId === tripId)?.guestName).toBe(GUEST);
    for (const [url, who] of [[`/trips/${tripId}/receipt`, rider], [`/driver/trips/${tripId}/receipt`, drivers.A.headers], [`/admin/trips/${tripId}/receipt`, admin]] as const) {
      const r = await call(app, "GET", url, who);
      expect(r.statusCode, url + r.body).toBe(200);
      expect(r.json().guestName).toBe(GUEST);
    }
  });

  it("an ordinary trip has no guestName key in any read", async () => {
    const { tripId } = await accepted({});
    for (const [url, who] of [[`/trips/${tripId}`, rider], [`/trips/${tripId}`, drivers.A.headers], [`/admin/trips/${tripId}`, admin]] as const) {
      expect((await call(app, "GET", url, who)).json()).not.toHaveProperty("guestName");
    }
    await database.db.updateTable("trips").set({ status: "completed", ended_at: clock.now, payment_status: "captured" }).where("trip_id", "=", tripId).execute();
    expect((await call(app, "GET", `/trips/${tripId}/receipt`, rider)).json()).not.toHaveProperty("guestName");
  });

  it("the quote is unaffected: the same quote books with a guest at the quoted price", async () => {
    const quote = await quoteOf();
    const res = await call(app, "POST", "/trips", rider, bodyOf(quote, { guestName: GUEST }));
    expect(res.json().fare).toEqual(quote.total);
  });
});

describe("v0.18.205 guestName: privacy", () => {
  it("not in the request log, not in any notice or push row", async () => {
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
    const logged = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: WORLD_JWT_SECRET }), logger: { stream }, db: database.db, clock: () => clock.now });
    const q = await logged.inject({ method: "POST", url: "/api/v1/quotes", headers: { ...rider, "idempotency-key": "guest-log-quote-0000001" }, payload: { pickup: NORRMALM, dropoff: SODERMALM, stops: [], categoryIds: ["economy"] } });
    const quote = q.json().quotes[0];
    const r = await logged.inject({ method: "POST", url: "/api/v1/trips", headers: { ...rider, "idempotency-key": "guest-log-trip-00000001" }, payload: bodyOf(quote, { guestName: GUEST }) });
    expect(r.statusCode, r.body).toBe(201);
    const bad = await logged.inject({ method: "POST", url: "/api/v1/trips", headers: { ...rider, "idempotency-key": "guest-log-trip-00000002" }, payload: bodyOf(quote, { guestName: "Quellwater 2" }) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).not.toContain("Quellwater");
    await logged.close();
    expect(lines.join("")).not.toContain("Quellwater");
    await endAll();
    await accepted();
    await worker.runDue();
    const notices = await database.db.selectFrom("notifications").selectAll().execute();
    expect(JSON.stringify(notices)).not.toContain("Quellwater");
  });

  it("account erasure clears the guest name on that account's trips", async () => {
    const riderId = await insertRider(database.db);
    const tripId = await insertTrip(database.db, riderId, { status: "completed" });
    await database.db.updateTable("trips").set({ guest_name: GUEST, ended_at: new Date(clock.now.getTime() - 90 * 86400_000) }).where("trip_id", "=", tripId).execute();
    await database.db.updateTable("riders").set({ deletion_requested_at: new Date(clock.now.getTime() - 90 * 86400_000) }).where("rider_id", "=", riderId).execute();
    await database.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 3, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: clock.now, published_by: null }).execute();
    await eraseDueAccounts(database.db, clock.now);
    const erased = await database.db.selectFrom("riders").select("erased_at").where("rider_id", "=", riderId).executeTakeFirstOrThrow();
    expect(erased.erased_at).not.toBeNull();
    expect(await stored(tripId)).toBeNull();
  });
});

describe("v0.18.205 guestName: leave-now push and admin ride search (Fable review of #373)", () => {
  it("the driver's leave-now push of a guest ride carries the holder's first name only, never the guest's", async () => {
    const at = new Date(clock.now.getTime() + 2 * 3600_000).toISOString();
    const quote = await quoteOf({ kind: "scheduled", scheduledAt: at });
    const res = await call(app, "POST", "/trips", rider, bodyOf(quote, { kind: "scheduled", scheduledAt: at, guestName: GUEST }));
    expect(res.statusCode, res.body).toBe(201);
    const taken = await call(app, "POST", `/driver/reservations/${res.json().tripId}/accept`, drivers.A.headers, { expectedVersion: res.json().version });
    expect(taken.statusCode, taken.body).toBe(200);
    for (let i = 0; i < 24; i++) {
      clock.now = new Date(clock.now.getTime() + 5 * 60_000);
      await worker.runDue();
    }
    const pushes = await database.db.selectFrom("notifications").selectAll().where("kind", "=", "reservation_leave_now").where("trip_id", "=", res.json().tripId).execute();
    expect(pushes.length).toBeGreaterThan(0);
    const text = JSON.stringify(pushes);
    expect(text).toContain("Maria");
    expect(text).not.toContain("Quellwater");
  });

  it("q finds a ride by the guest's name and by the holder's name (partial, any case, any accents) and says which matched", async () => {
    const { tripId } = await accepted({ guestName: "Zoë Quellwater" });
    const find = async (q: string) => (await call(app, "GET", `/admin/trips?q=${encodeURIComponent(q)}`, admin)).json().items.find((t: { tripId: string }) => t.tripId === tripId);
    expect((await find("quellw"))?.searchMatch).toBe("guest_name");
    expect((await find("ZOE"))?.searchMatch).toBe("guest_name");
    expect((await find("zoë quell"))?.searchMatch).toBe("guest_name");
    expect((await find("mari"))?.searchMatch).toBe("holder_name");
    expect((await find(tripId))?.searchMatch).toBe("trip_id");
    expect(await find("Nobody Here")).toBeUndefined();
    // Without q, no searchMatch key.
    const plain = (await call(app, "GET", "/admin/trips?status=accepted", admin)).json().items.find((t: { tripId: string }) => t.tripId === tripId);
    expect(plain).not.toHaveProperty("searchMatch");
  });
});

describe("v0.18.205 guestName: admin chat list and ratings (Fable admin step)", () => {
  it("the chat list keeps the holder and marks a guest ride; an ordinary ride has no marker", async () => {
    const rowOf = async (tripId: string) => ((await call(app, "GET", "/admin/chats", admin)).json().items as Array<Record<string, unknown>>).find((r) => r["tripId"] === tripId);
    const guest = await book({ guestName: GUEST });
    await database.db.updateTable("trips").set({ status: "accepted", driver_id: drivers.A.id, rider_summary: JSON.stringify({ firstName: "Maria" }) }).where("trip_id", "=", guest.tripId).execute();
    expect((await call(app, "POST", `/trips/${guest.tripId}/messages`, rider, { text: "Hello" })).statusCode).toBeLessThan(300);
    const g = await rowOf(guest.tripId);
    expect(g).toMatchObject({ riderFirstName: "Maria", guestRide: true });
    expect(JSON.stringify(g)).not.toContain("Quellwater");
    await endAll();
    const plain = await book({});
    await database.db.updateTable("trips").set({ status: "accepted", driver_id: drivers.A.id, rider_summary: JSON.stringify({ firstName: "Maria" }) }).where("trip_id", "=", plain.tripId).execute();
    expect((await call(app, "POST", `/trips/${plain.tripId}/messages`, rider, { text: "Hi" })).statusCode).toBeLessThan(300);
    const p = await rowOf(plain.tripId);
    expect(p).toBeDefined();
    expect(p).not.toHaveProperty("guestRide");
  });

  it("a rating of a guest ride stays with the holder and carries guestName", async () => {
    const { tripId } = await accepted();
    await database.db.updateTable("trips").set({ status: "completed", ended_at: clock.now }).where("trip_id", "=", tripId).execute();
    await database.db.insertInto("ratings").values({ trip_id: tripId, rater: "driver", stars: 5, tags: [], comment: null, at: clock.now } as never).execute();
    const row = (await call(app, "GET", "/admin/ratings", admin)).json().items.find((r: { tripId: string }) => r.tripId === tripId);
    expect(row).toMatchObject({ riderName: "Maria", guestName: GUEST });
  });
});
