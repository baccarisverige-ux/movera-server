import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeRouteServer, type FakeRouteServer } from "../support/fakeRouteServer.js";
import { FAR, roadWorld, type RoadWorld } from "../support/roadLines171.js";

/** contract.json#ownTurns: without the address of the route server everything is as before, also with the switch on; the old name OSRM_URL is never read. */
let fake: FakeRouteServer;
let w: RoadWorld;
beforeAll(async () => {
  fake = await fakeRouteServer();
  w = await roadWorld({ env: { OWN_ROUTES_URL: "", OSRM_URL: fake.url } });
  const live = await w.database.db.selectFrom("config_live").select("document").where("doc", "=", "dispatch").where("zone_id", "=", "Z001").executeTakeFirstOrThrow();
  await w.database.db.updateTable("config_live").set({ document: JSON.stringify({ ...(live.document as object), ownTurns: { on: true } }) }).where("doc", "=", "dispatch").where("zone_id", "=", "Z001").execute();
});
afterAll(async () => {
  await w.close();
  await fake.close();
});
beforeEach(async () => {
  await w.reset();
});

describe("no address of the own route server", () => {
  it("the answer is the one of before with who made the line, nothing is asked and nothing is kept", async () => {
    const { tripId } = await w.accepted();
    const body = (await w.nav(FAR)) as unknown as Record<string, unknown> & { routes: Array<Record<string, unknown>> };
    expect(body).toMatchObject({ code: "Ok", source: "stored", waypoints: [], routedBy: "google" });
    expect(body.routes[0]!["legs"]).toEqual([]);
    expect(fake.state.asks).toHaveLength(0);
    const { turn_line } = (await w.database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as unknown as { turn_line: unknown };
    expect(turn_line).toBeNull();
  });
});
