import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * One message from staff is one row in the admin log: who, to whom, in which ticket, and the zone of that ticket. The
 * support chat and the zone rule both changed the lines around it (src/chat/admin.ts), so the number of rows is held here.
 */
let database: TestDatabase;
let app: Awaited<ReturnType<typeof testWorld>>;
const clock = { now: new Date("2026-12-20T08:00:00Z") };
type Session = Awaited<ReturnType<typeof adminSession>>;
let owner: Session;
let sweden: Session;
let paris: Session;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  owner = await adminSession(app, database.db, "super", { now: clock.now });
  sweden = await adminSession(app, database.db, "ops", { now: clock.now, zoneIds: ["Z001", "ARN"] });
  paris = await adminSession(app, database.db, "ops", { now: clock.now, zoneIds: ["FR-PC"] });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(() => {
  clock.now = new Date(clock.now.getTime() + 60_000);
});

const driverIn = async (zones: string[]) => {
  const id = await insertDriver(database.db);
  await database.db.updateTable("drivers").set({ zone_ids: zones }).where("driver_id", "=", id).execute();
  return id;
};
const rows = (action: string, targetId: string) =>
  database.db.selectFrom("admin_audit").select(["admin_id", "target_type", "zone_id", "detail"]).where("action", "=", action).where("target_id", "=", targetId).orderBy("audit_id").execute();
const write = async (who: Session, kind: "drivers" | "riders", id: string) => {
  const res = await call(app, "POST", `/admin/${kind}/${id}/message`, who.headers, { text: "Hej" });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().ticketId as string;
};

describe("one message from staff is exactly one row in the admin log", () => {
  it("to a driver, in a new ticket: the zone of the new ticket", async () => {
    const id = await driverIn(["FR-PC", "ARN"]);
    const ticketId = await write(sweden, "drivers", id);
    expect(await rows("driver.message", id)).toEqual([{ admin_id: sweden.adminId, target_type: "driver", zone_id: "ARN", detail: { ticketId } }]);
  });

  it("to a driver, in his open ticket: one more row, with the zone the ticket already has", async () => {
    const id = await driverIn(["FR-PC", "Z001"]);
    const ticketId = await write(owner, "drivers", id);
    clock.now = new Date(clock.now.getTime() + 60_000);
    expect(await write(sweden, "drivers", id)).toBe(ticketId);
    expect(await rows("driver.message", id)).toEqual([
      { admin_id: owner.adminId, target_type: "driver", zone_id: "FR-PC", detail: { ticketId } },
      { admin_id: sweden.adminId, target_type: "driver", zone_id: "FR-PC", detail: { ticketId } },
    ]);
  });

  it("to a rider: one row", async () => {
    const id = await insertRider(database.db);
    const ticketId = await write(owner, "riders", id);
    expect(await rows("rider.message", id)).toMatchObject([{ admin_id: owner.adminId, target_type: "rider", detail: { ticketId } }]);
  });

  it("a message that is refused writes none", async () => {
    const id = await driverIn(["Z001"]);
    expect((await call(app, "POST", `/admin/drivers/${id}/message`, paris.headers, { text: "Hej" })).statusCode).toBe(403);
    expect(await rows("driver.message", id)).toEqual([]);
  });
});
