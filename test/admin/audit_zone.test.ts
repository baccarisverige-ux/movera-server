/** W1-18: an audit row says which zone it belongs to (AuditEntry.zoneId), when the row has one. */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-25T09:00:00Z") };
let sup: { headers: Record<string, string> };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = await adminSession(app, database.db, "super", { now: clock.now });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

async function publish(zoneIds: string[]) {
  clock.now = new Date(clock.now.getTime() + 1000);
  const res = await call(app, "POST", "/admin/content/help/publish", sup.headers, { zoneIds, title: "Help", text: { sv: "Hej", fr: "Bonjour", en: "Hello" } });
  expect(res.statusCode, res.body).toBe(200);
}
async function newest(headers: Record<string, string>) {
  const res = await call(app, "GET", "/admin/audit?action=content.publish", headers);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().items as Array<Record<string, unknown>>;
}

describe("GET /admin/audit: zoneId", () => {
  it("content published to one zone: the row carries that zone", async () => {
    await publish(["Z001"]);
    expect((await newest(sup.headers))[0]!["zoneId"]).toBe("Z001");
  });

  it("content published to two zones: the row has no zone, so there is no zoneId", async () => {
    await publish(["Z001", "Z003"]);
    expect((await newest(sup.headers))[0]).not.toHaveProperty("zoneId");
  });

  it("an admin of one zone still gets only the rows of his zone", async () => {
    await publish(["Z003"]);
    const one = await adminSession(app, database.db, "super", { now: clock.now, zoneIds: ["Z001"] });
    const rows = await newest(one.headers);
    expect(rows.map((r) => r["zoneId"])).toEqual(["Z001"]);
  });
});
