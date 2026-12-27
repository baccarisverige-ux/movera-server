import { expect } from "vitest";
import type { LatLng } from "../../src/maps/routing.js";
import { fakeRouteServer } from "./fakeRouteServer.js";
import { eastDeg, FAR, roadWorld } from "./roadLines171.js";

/** The road-line world (roadLines171.ts) with a pretend own route server and its address set, for contract.json#ownTurns. */
type Step = Record<string, unknown> & { maneuver: Record<string, unknown> };
export type Answer = { code: string; source: string; routedBy: string; routes: Array<{ distance: number; duration: number; geometry: { coordinates: [number, number][] }; legs: Array<Record<string, unknown> & { steps: Step[] }> }> };
export const ON = { ownTurns: { on: true } };
/** The only way to switch the turns off (contract.json#ownTurns.setting: missing = on). */
export const OFF = { ownTurns: { on: false } };
export type TurnsWorld = Awaited<ReturnType<typeof turnsWorld>>;

export async function turnsWorld() {
  const fake = await fakeRouteServer();
  const w = await roadWorld({ env: { OWN_ROUTES_URL: fake.url } });
  const dispatch = async (fields: Record<string, unknown>) => {
    const live = await w.database.db.selectFrom("config_live").select("document").where("doc", "=", "dispatch").where("zone_id", "=", "Z001").executeTakeFirstOrThrow();
    const { ownTurns: _own, liveTraffic: _traffic, ...rest } = live.document as Record<string, unknown>;
    await w.database.db.updateTable("config_live").set({ document: JSON.stringify({ ...rest, ...fields }) }).where("doc", "=", "dispatch").where("zone_id", "=", "Z001").execute();
  };
  const offRouteKm = async (km: number | undefined) => {
    const live = await w.database.db.selectFrom("config_live").select("document").where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").executeTakeFirstOrThrow();
    const doc = live.document as Record<string, unknown>;
    await w.database.db.updateTable("config_live").set({ document: JSON.stringify({ ...doc, rideCheck: { ...(doc["rideCheck"] as object), ...(km === undefined ? { offRouteKm: 2 } : { offRouteKm: km }) } }) }).where("doc", "=", "driver_app_config").where("zone_id", "=", "Z001").execute();
  };
  const nav = async (from: LatLng, to: LatLng = w.NORRMALM) => (await w.nav(from, to)) as unknown as Answer;
  const row = (tripId: string) => w.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow();
  const kept = async (tripId: string) => ((await row(tripId)) as unknown as { turn_line: { leg: string; maker: string; line: string | null } | null }).turn_line;
  /** On our pretend road, `metres` further east of it, at this height. */
  const road = (lat: number, metres = 0): LatLng => ({ lat, lng: FAR.lng + eastDeg(fake.state.east + metres) });
  const isToday = (body: Answer) => {
    expect(body.routedBy).toBe("google");
    expect(body.routes[0]!.legs).toEqual([]);
    expect(body.routes[0]!.geometry.coordinates.length).toBeGreaterThanOrEqual(2);
  };
  const isOwn = (body: Answer) => {
    expect(body.routedBy).toBe("own");
    expect(body.routes[0]!.legs.flatMap((leg) => leg.steps).length).toBeGreaterThan(1);
    expect(body.routes[0]!.geometry.coordinates.length).toBeGreaterThan(2);
  };
  /** Before every test: the switch on, Ride Check's distance as it is, a fresh ride. */
  const reset = async () => {
    fake.reset();
    await dispatch(ON);
    await offRouteKm(undefined);
    await w.reset();
  };
  const close = async () => {
    await w.close();
    await fake.close();
  };
  return { ...w, w, fake, dispatch, offRouteKm, nav, row, kept, road, isToday, isOwn, reset, close };
}
