import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { cardFake } from "../payments/cardFake.js";
import { drive, fakeOsrm, newKey, PLACES, Sim, type Driver, type Json, type Res, type Rider } from "./harness.js";

/**
 * Contract v0.18.364 `bookLater.oneRideAtATime` (owner, 2 Jan 2027: one at a time): a ride now is refused exactly while
 * GET /rider/trips/active names the rider's booked ride, with the refusal the app already knows; nothing is written.
 */
const OVER = ["completed", "cancelled_by_rider", "cancelled_by_driver", "cancelled_by_admin", "cancelled_by_system", "no_show", "expired", "failed"] as const;
const fake = cardFake();
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let other: Rider;
let a: Driver;
let b: Driver;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-05T05:00:00Z"), stripe: fake.api });
  const owner = await sim.owner();
  await sim.publish(owner, "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card"], cardPayments: { on: true, holdPercent: 20 } }));
  rider = await sim.rider(0);
  other = await sim.rider(1);
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, PLACES.odenplan);
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", next_after_trip_id: null }).where("status", "not in", [...OVER]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await sim.db.deleteFrom("timers").where("kind", "like", "resv_%").execute();
  sim.clock.now = new Date(sim.clock.now.getTime() + 6 * 3600_000);
  await online(true);
  await a.moveTo(PLACES.nearSergels);
  await b.moveTo(PLACES.odenplan);
  await sim.tick();
  for (const r of [rider, other]) await r.get("/rider/profile"); // the clock jumped hours: the app refreshes its token first
});

const online = (on: boolean) => sim.db.updateTable("drivers").set({ online_status: on ? "online" : "offline", ...(on ? { offline_after_trip: false } : {}) }).where("driver_id", "in", [a.id, b.id]).execute();
const row = (id: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", id).executeTakeFirstOrThrow();
const inMin = (m: number) => new Date(sim.clock.now.getTime() + m * 60_000).toISOString();
async function jumpTo(at: string, plusSeconds = 0) {
  sim.clock.now = new Date(Date.parse(at) + plusSeconds * 1000);
  for (const d of [a, b]) await d.heartbeat();
  await sim.tick();
}
const trip = (quoteId: string, more: Json = {}) => ({ quoteId, categoryId: "economy", pickup: PLACES.sergels, dropoff: PLACES.medborgar, stops: [], kind: "live", paymentMethod: "cash", ...more });
async function quoteId(more: Json = {}): Promise<string> {
  const q = await rider.quote({ categoryIds: ["economy"], ...more });
  expect(q.status, JSON.stringify(q.body)).toBe(201);
  return q.body["quotes"][0].quoteId as string;
}
async function bookLater(minutes: number): Promise<{ id: string; at: string }> {
  const at = inMin(minutes);
  const res = await rider.post("/trips", trip(await quoteId({ kind: "scheduled", scheduledAt: at }), { kind: "scheduled", scheduledAt: at }));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body["tripId"] as string, at };
}
/** The booked ride's own search has started (30 min before the pickup). */
const searchStart = async (id: string) => jumpTo((await row(id)).reservation!["dispatchAt" as never] as string);
async function takenFromSearch(id: string, by: Driver[] = [a, b]): Promise<Driver> {
  for (let i = 0; i < 120; i += 1) {
    for (const d of by) {
      const offer = await d.offerFor(id);
      if (offer && (await d.accept(offer)).status === 200) return d;
    }
    await sim.advance(5);
  }
  throw new Error(`no driver took ${id}`);
}
/** Everything the database holds, table by table (what a request itself leaves behind is not in it). */
async function everything(): Promise<Record<string, string>> {
  const tables = (await sql<{ t: string }>`select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`.execute(sim.db)).rows.map((r) => r.t);
  const out: Record<string, string> = {};
  for (const t of tables) out[t] = (await sql<{ h: string }>`select count(*) || ':' || coalesce(md5(string_agg(md5(x::text), '' order by md5(x::text))), '') as h from ${sql.table(t)} x`.execute(sim.db)).rows[0]!.h;
  return out;
}
const refused = (r: Res) => {
  const { requestId, ...body } = r.body;
  expect(requestId).toBeTruthy();
  expect([r.status, body]).toEqual([409, { code: "conflict", message: "You already have a ride going.", reason: "active_trip_exists", retryable: false }]);
};
/** n requests wait for a row somebody else has. */
async function waitingForLock(n: number) {
  for (let i = 0; i < 400; i += 1) {
    const r = await sql<{ n: string }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(sim.db);
    if (Number(r.rows[0]!.n) >= n) return;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  throw new Error(`not ${n} waiting for a row`);
}
/** THE RULE: GET active names the booked ride if and only if a ride now is refused; a refusal writes nothing. */
async function check(booked: string, going: boolean, status: string) {
  expect((await row(booked)).status).toBe(status);
  const active = await rider.get("/rider/trips/active");
  const named = active.status === 200 && active.body["tripId"] === booked;
  const quote = await quoteId();
  const before = await everything();
  const now = await rider.post("/trips", trip(quote));
  expect({ named, answer: now.status }).toEqual({ named: going, answer: going ? 409 : 201 });
  if (!going) return now.body["tripId"] as string;
  refused(now);
  expect(await everything()).toEqual(before);
  return null;
}

describe("the walk through every state of a booked ride", () => {
  it("waiting, no driver yet", async () => {
    await check((await bookLater(3 * 1440)).id, false, "requested");
  });
  it("held by a driver from the list, days before", async () => {
    const { id } = await bookLater(3 * 1440);
    expect((await a.post(`/driver/reservations/${id}/accept`, {})).status).toBe(200);
    await check(id, false, "accepted");
  });
  it("held by a driver from the list, 5 minutes before the pickup, not driving yet", async () => {
    const { id, at } = await bookLater(300);
    expect((await a.post(`/driver/reservations/${id}/accept`, {})).status).toBe(200);
    await jumpTo(at, -5 * 60);
    await check(id, false, "accepted");
  });
  it("given back by its list driver, before its search", async () => {
    const { id } = await bookLater(300);
    expect((await a.post(`/driver/reservations/${id}/accept`, {})).status).toBe(200);
    expect((await a.post(`/driver/reservations/${id}/release`, { reasonCode: "scheduled_other" })).status).toBe(204);
    await check(id, false, "requested");
  });
  it("given back by its list driver before he drove, and searching", async () => {
    const { id } = await bookLater(180);
    expect((await a.post(`/driver/reservations/${id}/accept`, {})).status).toBe(200);
    expect((await a.post(`/driver/reservations/${id}/release`, { reasonCode: "scheduled_other" })).status).toBe(204);
    await online(false);
    await searchStart(id);
    await check(id, false, "searching");
  });
  it("held from the list, its driver drives to the pickup", async () => {
    const { id, at } = await bookLater(180);
    expect((await a.post(`/driver/reservations/${id}/accept`, {})).status).toBe(200);
    await jumpTo(at, -25 * 60);
    const start = await a.post(`/driver/reservations/${id}/start`, {});
    expect(start.status, JSON.stringify(start.body)).toBeLessThan(300);
    if ((await row(id)).status === "accepted") expect((await a.command(id, "head-to-pickup")).status).toBe(200);
    await check(id, true, "driver_to_pickup");
  });
  it("given back by a driver who was driving to the pickup: searched again", async () => {
    const { id } = await bookLater(180);
    await searchStart(id);
    const d = await takenFromSearch(id);
    await drive(d, id, "driver_to_pickup");
    await online(false);
    const back = await d.command(id, "cancel", { reasonCode: "scheduled_other" });
    expect(back.status, JSON.stringify(back.body)).toBeLessThan(300);
    await check(id, true, "searching");
  });
  it("searching", async () => {
    const { id } = await bookLater(180);
    await online(false);
    await searchStart(id);
    await check(id, true, "searching");
  });
  it("offered", async () => {
    const { id } = await bookLater(180);
    await searchStart(id);
    for (let i = 0; i < 60 && (await row(id)).status !== "offered"; i += 1) await sim.advance(5);
    await check(id, true, "offered");
  });
  it("accepted by a driver on a trip, as his next one", async () => {
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", b.id).execute();
    const live = await other.book();
    await sim.tick();
    expect((await a.accept((await a.offerFor(live.tripId))!)).status).toBe(200);
    await drive(a, live.tripId, "in_trip");
    const { id } = await bookLater(25);
    await a.moveTo({ lat: 59.318, lng: 18.0718 }); // most of his route is behind him
    await takenFromSearch(id, [a]);
    expect((await row(id)).reservation).toMatchObject({ held: true, listHeld: false });
    await check(id, true, "accepted");
  });
  for (const at of ["accepted", "driver_to_pickup", "arrived", "rider_onboard", "in_trip"] as const) {
    it(`taken from the search: ${at}`, async () => {
      const { id } = await bookLater(180);
      await searchStart(id);
      const d = await takenFromSearch(id);
      if (at !== "accepted") await drive(d, id, at);
      await check(id, true, at);
    });
  }
  it("its pickup time passed, still searching", async () => {
    const { id, at } = await bookLater(60);
    await online(false);
    await searchStart(id);
    await jumpTo(at, 5 * 60);
    await check(id, true, "searching");
  });
  it("its search ended without a driver", async () => {
    const { id, at } = await bookLater(60);
    await online(false);
    await searchStart(id);
    await jumpTo(at, 16 * 60);
    await sim.tick();
    await check(id, false, "expired");
  });
  it("cancelled by the rider while searching", async () => {
    const { id } = await bookLater(180);
    await online(false);
    await searchStart(id);
    expect((await rider.command(id, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    await check(id, false, "cancelled_by_rider");
  });
  it("completed", async () => {
    const { id } = await bookLater(180);
    await searchStart(id);
    const d = await takenFromSearch(id);
    await drive(d, id, "in_trip");
    await sim.advance(60);
    await d.moveTo(PLACES.medborgar);
    expect((await d.command(id, "complete")).status).toBe(200);
    await check(id, false, "completed");
  });
});

describe("what stays as it was", () => {
  const searching = async () => {
    const { id } = await bookLater(180);
    await online(false);
    await searchStart(id);
    return id;
  };
  it("a new booked ride while the booked ride is going, and while a ride now is going", async () => {
    await searching();
    await bookLater(3 * 1440);
    await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", [...OVER]).execute();
    await rider.book();
    await bookLater(3 * 1440);
  });
  it("another rider books a ride now", async () => {
    await searching();
    expect((await other.book()).res.status).toBe(201);
  });
  it("a ride now and a booked ride going side by side: GET active still names the ride now, a third one is refused the same way", async () => {
    const { id } = await bookLater(35);
    await online(false);
    const now = await rider.book();
    await searchStart(id);
    expect((await row(id)).status).toBe("searching");
    expect((await rider.get("/rider/trips/active")).body["tripId"]).toBe(now.tripId);
    refused(await rider.post("/trips", trip(await quoteId())));
  });
  it("a booked ride whose search starts and is taken while a ride now is live: both go on, GET active names the ride now first", async () => {
    const { id } = await bookLater(35);
    await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", a.id).execute();
    const now = await rider.book();
    await takenFromSearch(now.tripId, [b]);
    await drive(b, now.tripId, "driver_to_pickup");
    await sim.db.updateTable("drivers").set({ online_status: "online" }).where("driver_id", "=", a.id).execute();
    await searchStart(id);
    await takenFromSearch(id, [a]);
    const both = async () => [(await row(now.tripId)).status, (await row(id)).status];
    expect(await both()).toEqual(["driver_to_pickup", "accepted"]);
    const active = await rider.get("/rider/trips/active");
    expect([active.status, active.body["tripId"]]).toEqual([200, now.tripId]);
    await drive(a, id, "driver_to_pickup");
    await sim.advance(60);
    expect(await both()).toEqual(["driver_to_pickup", "driver_to_pickup"]);
    expect((await rider.get("/rider/trips/active")).body["tripId"]).toBe(now.tripId);
    // The ride now is over: the booked ride is the one the app is shown.
    await drive(b, now.tripId, "in_trip");
    await sim.advance(60);
    await b.moveTo(PLACES.medborgar);
    expect((await b.command(now.tripId, "complete")).status).toBe(200);
    expect(await both()).toEqual(["completed", "driver_to_pickup"]);
    expect((await rider.get("/rider/trips/active")).body["tripId"]).toBe(id);
  });
  it("the same key: a stored 201 is answered again while the booked ride is going; a refusal stores nothing", async () => {
    const { id } = await bookLater(180);
    await online(false);
    const key = newKey("one-ride");
    const body = trip(await quoteId());
    const first = await rider.post("/trips", body, key);
    expect(first.status).toBe(201);
    expect((await rider.command(first.body["tripId"] as string, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    await searchStart(id);
    const replay = await rider.post("/trips", body, key);
    expect([replay.status, replay.body["tripId"]]).toEqual([201, first.body["tripId"]]);

    const late = newKey("one-ride");
    const again = trip(await quoteId());
    refused(await rider.post("/trips", again, late));
    expect((await rider.command(id, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    expect((await rider.post("/trips", again, late)).status).toBe(201);
  });
  it("searching again after a ride now that ended uses the same road and gets the same answer", async () => {
    const { id } = await bookLater(180);
    await online(false);
    const now = await rider.book();
    expect((await rider.command(now.tripId, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    await searchStart(id);
    refused(await rider.post("/trips", trip(await quoteId())));
  });
});

describe("a card: nothing is held for a ride that is refused", () => {
  it("the card company is not called", async () => {
    const pm = `pm_card__${rider.id}`;
    const saved = await rider.post("/rider/cards", { paymentMethodId: pm, consent: true });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const { id } = await bookLater(180);
    await online(false);
    await searchStart(id);
    const quote = await quoteId();
    fake.calls.length = 0;
    const before = await everything();
    refused(await rider.post("/trips", trip(quote, { paymentMethod: "card", paymentMethodId: pm })));
    expect(fake.calls).toEqual([]);
    expect(await everything()).toEqual(before);
    // The same card books once the booked ride is over.
    expect((await rider.command(id, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    const ok = await rider.post("/trips", trip(quote, { paymentMethod: "card", paymentMethodId: pm }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(fake.calls.filter((c) => c.op === "hold")).toHaveLength(1);
  });
  // What is proven: the short FOR NO KEY UPDATE lock was given back before the booking went on. The key-share lock of the
  // trip's insert stays on the rider's row until the booking ends, as it always did.
  it("the booked ride ends between the card step and the booking: the card company is asked inside the booking, after the turn on the rider's row was given back", async () => {
    const pm = `pm_card__${rider.id}`;
    const { id } = await bookLater(180);
    await online(false);
    await searchStart(id);
    const quote = await quoteId();
    let free: string | undefined;
    fake.state.probe = async (op) => {
      if (op !== "hold") return;
      free = await sql`SELECT 1 FROM riders WHERE rider_id = ${rider.id} FOR NO KEY UPDATE NOWAIT`.execute(sim.db).then(() => "free", (e: Error) => e.message);
    };
    fake.calls.length = 0;
    try {
      let answer: Promise<Res> | undefined;
      await sim.db.transaction().execute(async (trx) => {
        await sql`SELECT 1 FROM quotes WHERE quote_id = ${quote} FOR UPDATE`.execute(trx); // the card step is over, the booking waits here
        answer = rider.post("/trips", trip(quote, { paymentMethod: "card", paymentMethodId: pm }));
        await waitingForLock(1);
        await sim.db.updateTable("trips").set({ status: "cancelled_by_rider", ended_at: sim.clock.now }).where("trip_id", "=", id).execute();
      });
      expect((await answer!).status).toBe(201);
      expect(fake.calls.filter((c) => c.op === "hold")).toHaveLength(1);
      expect(free).toBe("free");
    } finally {
      fake.state.probe = null;
    }
  });
});

describe("at the same moment", () => {
  it("two rides now: one ride, 10 rounds", async () => {
    for (let i = 0; i < 10; i += 1) {
      const quotes = [await quoteId(), await quoteId()];
      const both = await Promise.all(quotes.map((q) => rider.post("/trips", trip(q))));
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      refused(both.find((r) => r.status === 409)!);
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", [...OVER]).execute();
    }
  });
  /** Both requests wait for the rider's row; the one sent first goes first. */
  const inOrder = async (first: () => Promise<number>, second: () => Promise<number>): Promise<[number, number]> => {
    let both: [Promise<number>, Promise<number>] | undefined;
    await sim.db.transaction().execute(async (trx) => {
      await trx.selectFrom("riders").select("rider_id").where("rider_id", "=", rider.id).forUpdate().execute();
      const one = first();
      await waitingForLock(1);
      both = [one, second()];
      await waitingForLock(2);
    });
    return Promise.all(both!);
  };
  it("a ride now that is just ending and a new ride now: neither stops the other", async () => {
    for (const ends of ["rolled back", "committed"] as const) {
      await online(false);
      const going = await rider.book();
      const next = trip(await quoteId());
      let answer: Promise<Res> | undefined;
      const end = sim.db.transaction().execute(async (trx) => {
        // As every road that ends a ride: the trip first, the rider's row (her debt) after it.
        await trx.updateTable("trips").set({ status: "cancelled_by_rider", ended_at: sim.clock.now }).where("trip_id", "=", going.tripId).execute();
        answer = rider.post("/trips", next);
        await new Promise((ok) => setTimeout(ok, 300));
        await trx.selectFrom("riders").select("rider_id").where("rider_id", "=", rider.id).forUpdate().execute();
        if (ends === "rolled back") throw new Error("rolled back");
      });
      if (ends === "rolled back") await expect(end).rejects.toThrow("rolled back");
      else await end;
      refused(await answer!);
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", [...OVER]).execute();
    }
  });
  it("a booked ride whose search starts at booking and a ride now, on two servers: the second one sees the first", async () => {
    await online(false);
    const server2 = await buildApp({ env: sim.env, logger: false, db: sim.db, clock: () => sim.clock.now, hub: sim.hub });
    try {
      const at = inMin(20);
      const later = async () => trip(await quoteId({ kind: "scheduled", scheduledAt: at }), { kind: "scheduled", scheduledAt: at });
      const send = (payload: Json) => server2.inject({ method: "POST", url: "/api/v1/trips", headers: { authorization: `Bearer ${rider.token}`, "idempotency-key": newKey("one-ride") }, payload }).then((r) => r.statusCode);
      const here = (payload: Json) => rider.post("/trips", payload).then((r) => r.status);
      const [l1, n1] = [await later(), trip(await quoteId())];
      expect(await inOrder(() => here(l1), () => send(n1))).toEqual([201, 409]);
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", [...OVER]).execute();
      // The other order is as it was: a booked ride may be booked while a ride now is going.
      const [l2, n2] = [await later(), trip(await quoteId())];
      expect(await inOrder(() => send(n2), () => here(l2))).toEqual([201, 201]);
    } finally {
      await server2.close();
    }
  });
});

describe("with a promotion on every price (Movera credit on)", () => {
  let promotionId: string;
  beforeAll(async () => {
    const owner = await sim.admin("super");
    const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
    await sql`INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
      ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
    forgetLiveDocuments();
    await owner.get("/admin/promotions/cards");
    const names = { sv: "Test", en: "Test", fr: "Test" };
    const made = await owner.post("/admin/promotions", { country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names, texts: names, audience: "everyone", percentOff: 10, capMinor: 5000, ridesPerRider: 20, budgetMinor: 1_000_000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-12-30T00:00", cardId: PLACEHOLDER_CARD_ID });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    promotionId = made.body["promotionId"] as string;
    expect((await owner.post(`/admin/promotions/${promotionId}/start`, { expectedVersion: made.body["version"] })).status).toBe(200);
  });
  const discounted = async () => {
    const q = await rider.quote({ categoryIds: ["economy"] });
    expect(q.body["quotes"][0].appliedDiscount, JSON.stringify(q.body)).toBeTruthy();
    return q.body["quotes"][0].quoteId as string;
  };
  const holds = () => sim.db.selectFrom("promotion_holds" as never).select(sql<string>`count(*)`.as("n")).executeTakeFirstOrThrow().then((r) => Number((r as { n: string }).n));

  it("a refused ride now holds no discount and no credit: nothing is written", async () => {
    const { id } = await bookLater(180);
    await online(false);
    await searchStart(id);
    const quote = await discounted();
    const [before, held] = [await everything(), await holds()];
    refused(await rider.post("/trips", trip(quote)));
    expect(await everything()).toEqual(before);
    expect(await holds()).toBe(held);
    // The same price books, with its discount, once the booked ride is over.
    expect((await rider.command(id, "cancel", { reasonCode: "plans_changed" })).status).toBe(200);
    expect((await rider.post("/trips", trip(quote))).status).toBe(201);
    expect(await holds()).toBe(held + 1);
  });

  it("a ride that ends takes the promotion first and the rider's row after it: a ride now at that moment never stops it", async () => {
    await online(false);
    await bookLater(3 * 1440);
    const quote = await discounted();
    let answer: Promise<Res> | undefined;
    await sim.db.transaction().execute(async (trx) => {
      await sql`SELECT 1 FROM promotions WHERE promotion_id = ${promotionId} FOR UPDATE`.execute(trx);
      answer = rider.post("/trips", trip(quote));
      await waitingForLock(1);
      await sql`SET LOCAL lock_timeout = '500ms'`.execute(trx);
      await trx.selectFrom("riders").select("rider_id").where("rider_id", "=", rider.id).forUpdate().execute();
    });
    expect((await answer!).status).toBe(201);
  });
});
