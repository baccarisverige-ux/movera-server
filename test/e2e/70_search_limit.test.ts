import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetLiveDocuments } from "../../src/config/service.js";
import { END, NO_END, ROUND } from "../../src/dispatch/runtime/shared.js";
import { scheduleTimer } from "../../src/jobs/timers.js";
import { PLACEHOLDER_CARD_ID } from "../../src/promotions/cards.js";
import { bookAndAccept, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * The search limit (owner 2026-12-22: "We need to make a limit for the search so it close automatically"; it replaces N2
 * of 2026-11-05, "search keeps going until the rider cancels"). A ride "now" with no driver ends by itself after
 * DispatchDocument.searchStopAfterMin (per zone, default 15, 5 to 120), app open or closed. Rule 36: written BEFORE the
 * fix. The tests whose name starts with "guard:" hold today and must keep holding; all others are red today.
 */
const LIMIT = 15 * 60;
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let driver: Driver;
let owner: Admin;

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, now: new Date("2026-11-06T09:00:00Z") });
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  await owner.get("/admin/promotions/cards"); // makes the ready-made placeholder card
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("status", "in", ["requested", "searching", "offered", "accepted"]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await sim.db.deleteFrom("timers").where("kind", "in", ["dispatch_round", "search_step", "search_end"]).execute();
  owner = await sim.admin("super");
  await setDispatch({});
  await offline();
});

/** The zone's rules; searchStopAfterMin is absent (= the default) until the setting's own tests write it. */
const setDispatch = (extra: Json) => sim.publish(owner, "dispatch", "Z001", (d) => ({ ...d, start: { mode: "exclusive" }, neighbours: { on: false, zoneIds: [] }, ...extra }));
const offline = () => sim.db.updateTable("drivers").set({ online_status: "offline" }).execute();
const online = async () => {
  await sim.db.updateTable("drivers").set({ online_status: "online", last_free_at: sim.clock.now }).where("driver_id", "=", driver.id).execute();
  await driver.moveTo(PLACES.nearSergels);
};
const row = (tripId: string) => sim.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
const status = async (tripId: string) => (await row(tripId)).status as string;
const OPEN = /^(searching|offered)$/;
const timersOf = async (tripId: string) => (await sim.db.selectFrom("timers").select("kind").where("ref_id", "like", `${tripId}%`).where("kind", "in", ["dispatch_round", "search_end", "search_step"]).execute()).map((t) => t.kind);
/** Moves the clock without running timers. */
const jump = (seconds: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000));
/** The driver gets this trip's offer now (a round is due at once). */
async function offerNow(tripId: string): Promise<Json> {
  await online();
  await sim.db.transaction().execute((trx) => scheduleTimer(trx, { kind: ROUND, refId: tripId, dueAt: sim.clock.now, payload: {} }));
  await sim.tick();
  const offer = await driver.offerFor(tripId);
  if (!offer) throw new Error("setup: the driver got no offer");
  return offer;
}

describe("the end after the default 15 minutes", () => {
  it("still searching at 14:50; expired at 15:00 with nobody asking (the app is closed)", async () => {
    const { tripId } = await rider.book();
    await sim.advance(LIMIT - 10);
    expect(await status(tripId)).toMatch(OPEN);
    await sim.advance(15);
    expect(await status(tripId)).toBe("expired");
  });

  it("no fee, the end time is written, no search timer is left, and 'We keep searching' is not shown any more", async () => {
    const { tripId } = await rider.book();
    await sim.advance(LIMIT + 5);
    const trip = await row(tripId);
    expect(trip.status).toBe("expired");
    expect(trip.ended_at, "the card job releases a hold only when ended_at is set").not.toBeNull();
    expect(trip.ended_by_command).toBe("expire");
    expect([trip.driver_earnings_minor, trip.commission_minor, trip.pickup_pay_minor].map(Number)).toEqual([0, 0, 0]);
    expect(await sim.db.selectFrom("rider_fees").select("trip_id").where("trip_id", "=", tripId).execute()).toEqual([]);
    expect(await timersOf(tripId)).toEqual([]);
    const seen = await rider.trip(tripId);
    expect(seen.cancellation?.fee ?? null).toBeNull();
    expect(seen.searchStep?.kind ?? null).not.toBe("no_driver_nearby");
  });

  it("the rider gets the 'no driver found' push once, has no active ride, and can book again", async () => {
    const { tripId } = await rider.book();
    await sim.advance(LIMIT + 60);
    const moments = (await sim.db.selectFrom("notifications").select("data").where("trip_id", "=", tripId).where("audience", "=", "rider").execute()).map((n) => (n.data as Json | null)?.["moment"]);
    expect(moments.filter((m) => m === "no_driver_found")).toHaveLength(1);
    expect((await rider.get("/rider/trips/active")).status, "204 = no active ride").toBe(204);
    const again = await rider.book();
    expect(await status(again.tripId)).toMatch(OPEN);
  });

  it("an offer that is open at the end is taken back (withdrawn, never counted as missed); the driver cannot take it", async () => {
    const { tripId } = await rider.book();
    await sim.advance(LIMIT - 5);
    const offer = await offerNow(tripId);
    await sim.advance(5);
    expect(await status(tripId)).toBe("expired");
    expect((await sim.db.selectFrom("offers").select("status").where("offer_id", "=", offer["offerId"]).executeTakeFirstOrThrow()).status).toBe("withdrawn");
    expect(await driver.offerFor(tripId)).toBeUndefined();
    expect((await driver.accept(offer)).status).toBe(409);
  });

  it("answering 'Keep waiting' does not move the end", async () => {
    const { tripId } = await rider.book();
    await sim.advance(6 * 60);
    expect((await rider.command(tripId, "keep-waiting", { answer: "wait" })).status).toBe(200);
    await sim.advance(LIMIT - 6 * 60 - 10);
    expect(await status(tripId)).toMatch(OPEN);
    await sim.advance(15);
    expect(await status(tripId)).toBe("expired");
  });

  it("guard: the 'busy' step and maxWaitMin still do not end it earlier", async () => {
    await setDispatch({ radius: { steps: [3, 5, 8], maxWaitMin: 6 } });
    const { tripId } = await rider.book();
    await sim.advance(LIMIT - 30);
    expect(await status(tripId)).toMatch(OPEN);
  });
});

describe("a driver and the end at the same moment", () => {
  /** An offer that is still open past the limit, so only the trip's lock decides who wins. */
  async function openAtTheLimit(): Promise<{ tripId: string; offer: Json }> {
    const { tripId } = await rider.book();
    await sim.advance(LIMIT - 5);
    const offer = await offerNow(tripId);
    await sim.db.updateTable("offers").set({ expires_at: new Date(sim.clock.now.getTime() + 60_000) }).where("offer_id", "=", offer["offerId"]).execute();
    jump(5);
    return { tripId, offer };
  }

  it("the end first: the accept is refused (409) and the ride stays expired", async () => {
    const { tripId, offer } = await openAtTheLimit();
    await sim.tick();
    const accept = await driver.accept(offer);
    expect([await status(tripId), accept.status]).toEqual(["expired", 409]);
  });

  it("guard: the driver first: the ride is his, and the end never takes it from him", async () => {
    const { tripId, offer } = await openAtTheLimit();
    expect((await driver.accept(offer)).status).toBe(200);
    await sim.advance(120);
    expect(await status(tripId)).toBe("accepted");
    expect(await timersOf(tripId)).not.toContain(END);
  });

  it("guard: both at once: exactly one of the two wins", async () => {
    const { tripId, offer } = await openAtTheLimit();
    const [accept] = await Promise.all([driver.accept(offer), sim.tick()]);
    await sim.advance(5);
    expect([["accepted", 200], ["expired", 409]]).toContainEqual([await status(tripId), accept.status]);
  });
});

describe("when the clock starts", () => {
  it("a new search after the driver cancels gets the whole 15 minutes again, and then ends too", async () => {
    await online();
    const { tripId } = await bookAndAccept(sim, rider, driver);
    await sim.advance(60);
    const back = await driver.command(tripId, "cancel", { reasonCode: "rider_not_at_pickup" });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await status(tripId)).toMatch(OPEN);
    await offline();
    await sim.advance(LIMIT - 10);
    expect(await status(tripId)).toMatch(OPEN);
    await sim.advance(15);
    expect(await status(tripId)).toBe("expired");
  });

  it("searches that already run at the release (end in year 9999, no end timer) end too: 20 hours old = at once", async () => {
    const { tripId } = await rider.book();
    await sim.advance(5);
    const longAgo = new Date(sim.clock.now.getTime() - 20 * 3_600_000);
    await sim.db.updateTable("searches").set({ started_at: longAgo, end_at: NO_END }).where("trip_id", "=", tripId).execute();
    await sim.db.updateTable("trips").set({ search_started_at: longAgo }).where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("timers").where("kind", "=", END).where("ref_id", "=", tripId).execute();
    await sim.advance(60);
    expect(await status(tripId)).toBe("expired");
  });
});

describe("the setting of the zone (DispatchDocument.searchStopAfterMin)", () => {
  afterEach(() => setDispatch({ searchStopAfterMin: 15 }));

  it("the number saved in the admin decides when a new search ends: 30 = not at 15, but at 30 minutes", async () => {
    await setDispatch({ searchStopAfterMin: 30 });
    const { tripId } = await rider.book();
    await sim.advance(30 * 60 - 10);
    expect(await status(tripId)).toMatch(OPEN);
    await sim.advance(15);
    expect(await status(tripId)).toBe("expired");
  });

  it("5 minutes works too, and a search that already runs keeps the number it started with", async () => {
    await setDispatch({ searchStopAfterMin: 5 });
    const { tripId } = await rider.book();
    await setDispatch({ searchStopAfterMin: 60 });
    await sim.advance(5 * 60 + 5);
    expect(await status(tripId)).toBe("expired");
  });

  it("a number outside 5 to 120, or not whole, is refused with 400; 5 and 120 are saved", async () => {
    const save = async (searchStopAfterMin: unknown) => {
      const draft = await owner.get("/admin/config/dispatch?zoneId=Z001");
      return (await owner.put("/admin/config/dispatch", { zoneId: "Z001", expectedVersion: draft.body["version"], document: { ...draft.body["document"], searchStopAfterMin } })).status;
    };
    const answers: Record<string, number> = {};
    for (const v of [4, 121, 7.5, "15", 5, 120]) answers[JSON.stringify(v)] = await save(v);
    expect(answers).toEqual({ "4": 400, "121": 400, "7.5": 400, '"15"': 400, "5": 200, "120": 200 });
  });
});

describe("money that was set aside", () => {
  it("the wallet part: nothing is taken, and it counts for the next ride", async () => {
    await sim.db.insertInto("rider_wallets").values({ rider_id: rider.id, currency: "SEK", balance_minor: 5_000 } as never).onConflict((oc) => oc.columns(["rider_id", "currency"] as never).doUpdateSet({ balance_minor: 5_000 } as never)).execute();
    const { tripId } = await rider.book();
    expect(Number((await row(tripId)).wallet_applied_minor)).toBe(5_000);
    await sim.advance(LIMIT + 5);
    expect(await status(tripId)).toBe("expired");
    const wallet = await sim.db.selectFrom("rider_wallets").select("balance_minor").where("rider_id", "=", rider.id).where("currency", "=", "SEK").executeTakeFirstOrThrow();
    expect(Number(wallet.balance_minor)).toBe(5_000);
    expect(await sim.db.selectFrom("wallet_entries").select("entry_id").where("trip_id", "=", tripId).execute()).toEqual([]);
    const next = await rider.book();
    expect(Number((await row(next.tripId)).wallet_applied_minor)).toBe(5_000);
    await sim.db.updateTable("rider_wallets").set({ balance_minor: 0 }).where("rider_id", "=", rider.id).execute();
  });

  it("the promotion part goes back to the promotion", async () => {
    const document = JSON.stringify({ promotions: { enabled: true }, moveraCredit: { enabled: true } });
    await sql`INSERT INTO config_live (doc, zone_id, version, document, published_at, published_by) VALUES ('country_rules', 'standard-SE', 1, ${document}, now(), NULL)
      ON CONFLICT (doc, zone_id) DO UPDATE SET document = config_live.document || ${document}::jsonb`.execute(sim.db);
    forgetLiveDocuments();
    const made = await owner.post("/admin/promotions", {
      country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", names: { sv: "Höst", en: "Autumn", fr: "Automne" }, texts: { sv: "20 %", en: "20 %", fr: "20 %" }, cardId: PLACEHOLDER_CARD_ID,
      audience: "everyone", percentOff: 20, capMinor: 5000, ridesPerRider: 2, budgetMinor: 100000, startsLocal: "2026-10-01T00:00", endsLocal: "2026-11-30T00:00",
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const start = await owner.post(`/admin/promotions/${made.body["promotionId"]}/start`, { expectedVersion: made.body["version"] });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const holds = async (tripId: string) => (await sql<{ state: string }>`SELECT state FROM promotion_holds WHERE trip_id = ${tripId}`.execute(sim.db)).rows.map((h) => h.state);
    const { tripId } = await rider.book();
    expect(await holds(tripId), "setup: the ride holds the discount").toEqual(["held"]);
    await sim.advance(LIMIT + 5);
    expect(await status(tripId)).toBe("expired");
    expect(await holds(tripId)).toEqual(["released"]);
    const promo = (await sql<{ held_minor: string }>`SELECT held_minor FROM promotions WHERE promotion_id = ${made.body["promotionId"]}`.execute(sim.db)).rows[0]!;
    expect(Number(promo.held_minor)).toBe(0);
  });
});
