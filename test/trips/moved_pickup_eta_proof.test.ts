import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DISPATCH } from "../../src/dispatch/engine.js";
import { eastDeg, FAR, roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call, NORRMALM } from "../support/world.js";

/**
 * Row L-MOVED-ETA-JUMP, order M32 step 1 (proof only, no change in src): where the first, too low pickup time after a
 * moved pickup comes from. Live traffic on (Google's road time, the fake of roadLines171).
 * The move empties the stored time and road (src/trips/service.ts movePickup: eta_route: null, eta: null). Until the next
 * ETA tick has Google's answer for the new pickup, every read of the trip takes etaForRead (src/trips/eta.ts:180-188): no
 * fresh stored time, so estimateEta (eta.ts:49-52): the straight line x dispatch's road factor at dispatch's pickup speed,
 * source "estimate". Google's road time comes back with the next tick.
 */
const MOVED = { address: "250 m east", lat: NORRMALM.lat, lng: NORRMALM.lng + eastDeg(250) };
type Eta = { etaSeconds: number; distanceMeters: number; source: string };
let w: RoadWorld;
beforeAll(async () => {
  w = await roadWorld();
  await w.reset();
  await w.setRoadLines({});
});
afterAll(async () => {
  await w.close();
});
const read = async (tripId: string) => (await call(w.app, "GET", `/trips/${tripId}`, w.rider())).json() as { version: number; eta?: Eta };

describe("M32 step 1: the pickup time in the first seconds after a moved pickup", () => {
  it("before: Google's road time; right after the move: the straight-line estimate; after the next tick: Google's road time", async () => {
    const { tripId } = await w.accepted();
    await w.moveTo(FAR);
    await w.advance(30);
    const before = (await read(tripId)).eta!;
    const res = await call(w.app, "PATCH", `/trips/${tripId}`, w.rider(), { expectedVersion: (await read(tripId)).version, pickup: MOVED });
    expect(res.statusCode, res.body).toBe(200);
    const stored = await w.database.db.selectFrom("trips").select(["eta", "eta_route"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const first = (await read(tripId)).eta!;
    await w.moveTo(FAR);
    await w.advance(30);
    const after = (await read(tripId)).eta!;
    console.log("M32:", JSON.stringify({ before, storedAfterMove: stored, first, after, roadFactor: DISPATCH.score.roadFactor, pickupKmh: DISPATCH.score.pickupKmh }));
    expect(before.source, "before the move: Google's road time").toBe("google");
    expect([stored.eta, stored.eta_route], "the move empties the stored time and road").toEqual([null, null]);
    expect(first.source, "right after the move: the straight-line estimate (eta.ts etaForRead -> estimateEta)").toBe("estimate");
    expect(after.source, "after the next tick: Google's road time for the new pickup").toBe("google");
  });
});
