/** The admin log says who paused a zone's dispatch or forced its mode (PUT /admin/zones/{zoneId}/dispatch-control). */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-25T09:00:00Z") };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

it("a pause, a forced mode, a resume and back to the rules each write one admin log row: who, zone, what and why", async () => {
  const ops = await adminSession(app, database.db, "ops", { now: clock.now });
  const put = async (body: Record<string, unknown>) => {
    clock.now = new Date(clock.now.getTime() + 1000);
    return call(app, "PUT", "/admin/zones/Z001/dispatch-control", ops.headers, body);
  };
  const changes = [
    { paused: true, mode: null, note: "Flood in the centre" },
    { paused: false, mode: null, note: "Roads are open" },
    { paused: false, mode: "radar", note: "Few drivers" },
    { paused: false, mode: null },
  ];
  let by = "";
  for (const [expectedVersion, change] of changes.entries()) {
    const res = await put({ expectedVersion, ...change });
    expect(res.statusCode, res.body).toBe(200);
    by = (res.json() as { by: string }).by;
  }
  // A change that is refused (a stale page) is not in the log.
  expect((await put({ expectedVersion: 0, paused: true, mode: null })).statusCode).toBe(409);

  const res = await call(app, "GET", "/admin/audit?action=dispatch.control", ops.headers);
  expect(res.statusCode, res.body).toBe(200);
  const rows = (res.json().items as Array<Record<string, unknown>>).reverse();
  expect(rows).toHaveLength(4);
  expect(rows).toMatchObject(changes.map((after) => ({ actor: "admin", actorId: by, action: "dispatch.control", targetType: "zone", targetId: "Z001", result: "committed", after })));
  expect(rows.map((row) => row["reason"])).toEqual(["Flood in the centre", "Roads are open", "Few drivers", undefined]);
  expect((await database.db.selectFrom("admin_audit").select("zone_id").where("action", "=", "dispatch.control").execute()).map((row) => row.zone_id)).toEqual(["Z001", "Z001", "Z001", "Z001"]);
});
