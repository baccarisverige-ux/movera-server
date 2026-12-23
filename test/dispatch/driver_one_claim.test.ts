import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";

/**
 * L-DRIVER-ONE-CLAIM (release session 2026-12-23, CRITICAL): the server's own lock. One driver never wins two live
 * rides: two accepts of two live offers at the same moment (two phones, an old app, a retry), exactly one wins. Real
 * local database, real HTTP. The single accept and "taken by another" stay as they are (below). The queue for the next
 * ride (an on-trip driver's Exclusive, queued or held) stays as it is: test/e2e/26_book_later.test.ts "job 5 (R28, owner
 * Q7 ...)", run with this file; the new booked-clash check skips it.
 */
let sim: Sim;
let r1: Rider;
let r2: Rider;
let owner: Admin;
let a: Driver;
let b: Driver;
const db = () => sim.db;
const liveOf = async (id: string) => (await db().selectFrom("trips").select(["trip_id", "status"]).where("driver_id", "=", id).where("kind", "=", "live").where("ended_at", "is", null).execute()).filter((t) => t.status !== "requested");

/** Two live rides, both on his Radar. */
async function twoOffers(): Promise<[Json, Json]> {
  const t1 = (await r1.book()).tripId;
  const t2 = (await r2.book()).tripId;
  await sim.tick();
  const o1 = await a.offerFor(t1);
  const o2 = await a.offerFor(t2);
  expect([o1?.["kind"], o2?.["kind"]], "setup: both on his Radar").toEqual(["radar", "radar"]);
  return [o1!, o2!];
}

beforeAll(async () => {
  sim = await Sim.start({});
  r1 = await sim.rider(0);
  r2 = await sim.rider(1);
  a = await sim.driver(1, PLACES.nearSergels);
  b = await sim.driver(2, PLACES.nearSergels);
  owner = await sim.owner();
  await sim.publish(owner, "dispatch", "Z001", (doc) => ({ ...doc, start: { ...(doc["start"] as Json | undefined), mode: "radar" }, radar: { ...(doc["radar"] as Json), on: true }, exclusive: { ...(doc["exclusive"] as Json), on: false } }));
});
afterAll(async () => {
  await sim.stop();
});
beforeEach(async () => {
  for (const t of await db().selectFrom("trips").select("trip_id").where("ended_at", "is", null).execute()) {
    const res = await owner.post(`/admin/trips/${t.trip_id}/cancel`, { reasonCode: "admin_other", note: "test", expectedVersion: (await owner.trip(t.trip_id))["version"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  await db().updateTable("drivers").set({ online_status: "online" }).where("driver_id", "in", [a.id, b.id]).execute();
  await a.moveTo(PLACES.nearSergels);
  await b.moveTo(PLACES.nearSergels);
});

describe("one driver, one live ride", () => {
  it("two accepts of two live rides at the same moment: exactly one wins, the other is refused as already on a trip", async () => {
    const [o1, o2] = await twoOffers();
    const answers = await Promise.all([a.accept(o1), a.accept(o2)]);
    const statuses = answers.map((x) => x.status).sort();
    expect(statuses, JSON.stringify(answers.map((x) => x.body))).toEqual([200, 409]);
    const refused = answers.find((x) => x.status === 409)!;
    expect(refused.body["reason"]).toBe("driver_on_trip");
    expect(await liveOf(a.id), "he holds ONE live ride").toHaveLength(1);
  });

  it("ten tries at once (two phones, retries with new keys): still one ride", async () => {
    const [o1, o2] = await twoOffers();
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => a.accept(i % 2 ? o1 : o2)));
    expect(await liveOf(a.id)).toHaveLength(1);
    expect(answers.filter((x) => x.status === 200).length, "every 200 names his one ride").toBeGreaterThanOrEqual(1);
    const won = (await liveOf(a.id))[0]!.trip_id;
    for (const x of answers.filter((y) => y.status === 200)) expect(x.body["tripId"]).toBe(won);
  });

  /** He holds a booked ride for later (taken on another phone after the live offer was sent). */
  async function holdsBooked(inMinutes: number) {
    const id = await insertTrip(db(), r2.id, { status: "accepted" });
    await db().updateTable("trips").set({ kind: "scheduled", driver_id: a.id, scheduled_at: new Date(sim.clock.now.getTime() + inMinutes * 60_000), duration_seconds: 1200, reservation: JSON.stringify({ held: true }) }).where("trip_id", "=", id).execute();
    return id;
  }

  it("a live accept that would now overlap the booked ride he holds is refused (reservation_clash), as at offer time", async () => {
    const t1 = (await r1.book()).tripId;
    await sim.tick();
    const offer = (await a.offerFor(t1))!;
    await holdsBooked(15);
    const res = await a.accept(offer);
    expect([res.status, res.body["reason"]], JSON.stringify(res.body)).toEqual([409, "reservation_clash"]);
    expect(await liveOf(a.id), "no live ride").toHaveLength(0);
  });

  it("stays: a booked ride held for much later does NOT count: the live accept wins", async () => {
    const t1 = (await r1.book()).tripId;
    await sim.tick();
    const offer = (await a.offerFor(t1))!;
    await holdsBooked(24 * 60);
    expect((await a.accept(offer)).status).toBe(200);
  });

  it("stays: a single accept wins", async () => {
    const [o1] = await twoOffers();
    expect((await a.accept(o1)).status).toBe(200);
    expect(await liveOf(a.id)).toHaveLength(1);
  });

  it("stays: another driver took it first: offer_claimed_elsewhere", async () => {
    const t1 = (await r1.book()).tripId;
    await sim.tick();
    const mine = (await a.offerFor(t1))!;
    const his = (await b.offerFor(t1))!;
    expect((await b.accept(his)).status).toBe(200);
    const late = await a.accept(mine);
    // As today: the offer moved on (version), shown as claimed_elsewhere.
    expect([late.status, late.body["code"], (late.body["projection"] as Json)["status"]]).toEqual([409, "version_mismatch", "claimed_elsewhere"]);
  });
});
