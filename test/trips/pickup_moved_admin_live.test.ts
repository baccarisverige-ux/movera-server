import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLACES, Sim, type Json, type Rider } from "../e2e/harness.js";

/**
 * Row LIVE-11 (order M8, planner M): a rider moves the pickup; the admin's live line (admin_live_events, the stream the
 * Trips list of an open admin page listens to) must say the ride changed, so the list shows the new address at once.
 * Proof first: red on server main 0d0e5f62, because only status, driver, zone or payment state changes publish
 * (migrations/0067_admin_live_events.sql admin_live_trips) and movePickup changes none of them.
 */
let sim: Sim;
let rider: Rider;

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  await sim.driver(0, PLACES.nearSergels);
});
afterAll(async () => {
  await sim.stop();
});

const liveRows = async (tripId: string, after: number) =>
  (await sql<{ sequence: string; type: string }>`SELECT sequence, type FROM admin_live_events WHERE entity_id = ${tripId} AND sequence > ${after} ORDER BY sequence`.execute(sim.db)).rows.map((r) => r.type);
const lastSequence = async () => Number((await sql<{ n: string | null }>`SELECT max(sequence) AS n FROM admin_live_events`.execute(sim.db)).rows[0]?.n ?? 0);

describe("LIVE-11: a moved pickup reaches the admin's live line", () => {
  it("the rider moves the pickup about 50 m: one trip.changed for the ride on the admin's live line", async () => {
    const id = (await rider.book()).tripId;
    const trip = await sim.db.selectFrom("trips").select(["pickup", "version"]).where("trip_id", "=", id).executeTakeFirstOrThrow();
    const pickup = trip.pickup as Json & { lat: number; lng: number };
    const before = await lastSequence();
    const moved = await rider.send("PATCH", `/trips/${id}`, { expectedVersion: trip.version, pickup: { ...pickup, lat: pickup.lat + 0.0004 } });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await sim.db.selectFrom("trip_events").select("kind").where("trip_id", "=", id).where("kind", "=", "pickup_moved").execute(), "setup: the move is written").toHaveLength(1);
    expect(await liveRows(id, before), "the admin's live line is told").toEqual(["trip.changed"]);
  });
});
