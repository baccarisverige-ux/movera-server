/**
 * RED TESTS by L (account 2, Fable 1), server main 2ae0a5f1, 24 Dec 2026. Each fails on main today.
 * Put this file in movera-server test/drivers/ and run:  npx vitest run test/drivers/l_red_13_16_48_49.test.ts
 * R7 (routes 48, 49): blocked pairs without a zone check. (3B kept only the R7 part of L's file; R4 and R5 are 3A's.)
 */
import { signup } from "../support/seed.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-11-25T09:00:00Z") };
let sup: { headers: Record<string, string> };
let driverId = "";
let H: Record<string, string> = {};

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  sup = await adminSession(app, database.db, "super", { now: clock.now });
  H = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  const res = await call(app, "POST", "/driver/onboarding", H, signup({ firstName: "Sarah", lastName: "Benali", dateOfBirth: "1988-04-01", email: "sarah@example.fr", country: "FR", cityId: "paris", language: "fr", accountType: "driver", termsAccepted: true }));
  expect(res.statusCode, res.body).toBe(200);
  driverId = res.json().driverId;
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

/** A small PNG whose 21st byte tells the two files apart. */
const png = (fill: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, fill)]);
function upload(type: string, key: string, fill: number) {
  const b = "----l-red";
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="type"\r\n\r\n${type}\r\n`), Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="doc.png"\r\nContent-Type: image/png\r\n\r\n`), png(fill), Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: "POST", url: "/api/v1/driver/documents", headers: { ...H, "content-type": `multipart/form-data; boundary=${b}`, "idempotency-key": key }, payload });
}
const fileSeen = async (id: string) => (await app.inject({ method: "GET", url: `/api/v1/admin/documents/${id}/file`, headers: sup.headers })).rawPayload[20];
const statusOf = async (id: string) => (await database.db.selectFrom("documents").select("status").where("document_id", "=", id).executeTakeFirstOrThrow()).status;

describe("R7: blocked pairs keep to the admin's zones", () => {
  it("routes 48 and 49: an admin of another zone cannot list or remove a block", async () => {
    await signIn(app, TEST_PHONES[3]!, "rider");
    const rider = await database.db.selectFrom("riders").select("rider_id").executeTakeFirstOrThrow();
    // The driver and the rider belong to Z001; the admin below is limited to Z999.
    await database.db.updateTable("drivers").set({ zone_ids: ["Z001"] }).where("driver_id", "=", driverId).execute();
    await database.db.insertInto("blocked_pairs").values({ pair_id: "bp_l_red_1", rider_id: rider.rider_id, driver_id: driverId, blocked_by: "admin", reason: "red test", at: clock.now }).execute();
    for (const role of ["ops", "support", "safety"] as const) {
      const other = await adminSession(app, database.db, role, { now: clock.now, zoneIds: ["Z999"] });
      const list = await call(app, "GET", `/admin/blocked-pairs?driverId=${driverId}`, other.headers);
      // Today: 200 with the block of another zone in it (for every role that has the right).
      if (list.statusCode === 200) expect(list.json().items, `${role} list`).toEqual([]);
      const del = await call(app, "DELETE", `/admin/blocked-pairs/bp_l_red_1`, other.headers);
      // Today: 204 for a role with the right, and the block is gone.
      expect(del.statusCode, `${role} delete`).not.toBe(204);
    }
    expect((await database.db.selectFrom("blocked_pairs").select("removed_at").where("pair_id", "=", "bp_l_red_1").executeTakeFirstOrThrow()).removed_at).toBeNull();
  });
});
