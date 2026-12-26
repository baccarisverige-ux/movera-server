import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TimerWorker } from "../../src/jobs/timers.js";
import { MOVERA_SEND, moveraSendHandler } from "../../src/support/moveraMessage.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";
import { call, testWorld } from "../support/world.js";

/**
 * Zone scope, four small ones (R11): an airport is changed only by an admin of its zone; "Done" on the review list only
 * by an admin of the person's country; a message from staff lands with the writing admin's own team; a dispatch-control
 * change (zone pause) is one audit row with its note.
 */
let database: TestDatabase;
let app: Awaited<ReturnType<typeof testWorld>>;
const clock = { now: new Date("2026-12-20T08:00:00Z") };
const quiet = { warn: () => {}, error: () => {}, info: () => {} };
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
  await database.db.updateTable("drivers").set({ zone_ids: zones, created_at: new Date("2026-01-01T00:00:00Z") }).where("driver_id", "=", id).execute();
  return id;
};
const ticketOf = (driverId: string) => database.db.selectFrom("support_tickets").selectAll().where("driver_id", "=", driverId).execute();
const auditOf = (action: string, targetId: string) => database.db.selectFrom("admin_audit").selectAll().where("action", "=", action).where("target_id", "=", targetId).orderBy("audit_id").execute();

describe("PUT /admin/airports/{airportId}: only an admin of the airport's zone", () => {
  const airport = async () => {
    const { airportId: _a, code: _c, version, updatedAt: _u, ...doc } = (await call(app, "GET", "/admin/airports/ARN", owner.headers)).json();
    return { ...doc, expectedVersion: version };
  };
  it("an admin of another zone: 403 zone_out_of_scope, also before the body is read, and nothing is saved", async () => {
    const res = await call(app, "PUT", "/admin/airports/ARN", paris.headers, await airport());
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().reason).toBe("zone_out_of_scope");
    expect((await call(app, "PUT", "/admin/airports/ARN", paris.headers, { broken: true })).json().reason).toBe("zone_out_of_scope");
    expect((await airport()).expectedVersion).toBe(0);
    expect(await auditOf("airport.save", "ARN")).toHaveLength(0);
  });
  it("an admin of the zone and a Super admin save as before", async () => {
    expect((await call(app, "PUT", "/admin/airports/ARN", sweden.headers, await airport())).statusCode).toBe(200);
    expect((await call(app, "PUT", "/admin/airports/ARN", owner.headers, await airport())).statusCode).toBe(200);
  });
});

describe("review list, Done: only an admin of the person's country", () => {
  const listed = async (country: string | null) => {
    const id = await driverIn(["Z001"]);
    await database.db.insertInto("review_people").values({ who: "driver", person_id: id, country, level: "review", average: 3.9, count: 6, since: clock.now, queued: true }).execute();
    return id;
  };
  const queued = async (id: string) => (await database.db.selectFrom("review_people").select("queued").where("person_id", "=", id).executeTakeFirstOrThrow()).queued;
  const done = (who: Session, id: string) => call(app, "POST", `/admin/reviews/queue/driver/${id}/done`, who.headers, { note: "Called" });

  it("another country's admin: 403 zone_out_of_scope, the person stays on the list, no audit row", async () => {
    const id = await listed("SE");
    const res = await done(paris, id);
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().reason).toBe("zone_out_of_scope");
    expect(await queued(id)).toBe(true);
    expect(await auditOf("reviews.done", id)).toHaveLength(0);
  });
  it("a person without a country: Super admins only, as in the list", async () => {
    const id = await listed(null);
    expect((await done(sweden, id)).json().reason).toBe("zone_out_of_scope");
    expect((await done(owner, id)).statusCode).toBe(200);
  });
  it("an admin with a zone in the country, and someone not on the list, as before", async () => {
    const id = await listed("SE");
    expect((await done(sweden, id)).statusCode).toBe(200);
    expect(await queued(id)).toBe(false);
    expect((await done(sweden, id)).json().reason).toBe("not_in_review");
  });
});

describe("a message from staff: the zone of its ticket", () => {
  const write = (who: Session, id: string) => call(app, "POST", `/admin/drivers/${id}/message`, who.headers, { text: "Hej" });

  it("a new ticket gets the first of the driver's zones that the writing admin covers", async () => {
    const id = await driverIn(["FR-PC", "ARN", "Z001"]);
    const res = await write(sweden, id);
    expect(res.statusCode, res.body).toBe(201);
    expect(await ticketOf(id)).toMatchObject([{ zone_id: "ARN", country: "SE" }]);
    expect(await auditOf("driver.message", id)).toMatchObject([{ zone_id: "ARN" }]);
    expect((await call(app, "GET", `/admin/tickets/${res.json().ticketId}`, sweden.headers)).statusCode).toBe(200);
  });
  it("a Super admin: the driver's first zone, as before", async () => {
    const id = await driverIn(["FR-PC", "Z001"]);
    expect((await write(owner, id)).statusCode).toBe(201);
    expect(await ticketOf(id)).toMatchObject([{ zone_id: "FR-PC", country: "FR" }]);
  });
  it("an open Movera ticket keeps its own zone, and the audit row names that zone", async () => {
    const id = await driverIn(["FR-PC", "Z001"]);
    await write(owner, id);
    clock.now = new Date(clock.now.getTime() + 60_000);
    expect((await write(sweden, id)).statusCode).toBe(201);
    expect(await ticketOf(id)).toMatchObject([{ zone_id: "FR-PC" }]);
    expect((await auditOf("driver.message", id)).map((a) => a.zone_id)).toEqual(["FR-PC", "FR-PC"]);
  });
  it("the same request with the same Idempotency-Key writes one message and one notice", async () => {
    const id = await driverIn(["Z001"]);
    const once = () => call(app, "POST", `/admin/drivers/${id}/message`, sweden.headers, { text: "Hej" }, "movera-one-key-00001");
    const first = await once();
    const again = await once();
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json().ticketId).toBe(first.json().ticketId);
    expect(await database.db.selectFrom("ticket_messages").select("text").where("ticket_id", "=", first.json().ticketId).execute()).toHaveLength(1);
    expect(await database.db.selectFrom("notifications").select("kind").where("subject_id", "=", id).execute()).toEqual([{ kind: "movera_message" }]);
  });
  it("a rider: the newest ride's zone that the writing admin covers", async () => {
    const id = await insertRider(database.db);
    const inParis = await insertTrip(database.db, id, { status: "completed" });
    const inSweden = await insertTrip(database.db, id, { status: "completed" });
    await database.db.updateTable("trips").set({ zone_id: "FR-PC", created_at: new Date("2026-12-02T00:00:00Z") }).where("trip_id", "=", inParis).execute();
    await database.db.updateTable("trips").set({ zone_id: "Z001", created_at: new Date("2026-12-01T00:00:00Z") }).where("trip_id", "=", inSweden).execute();
    expect((await call(app, "POST", `/admin/riders/${id}/message`, sweden.headers, { text: "Hej" })).statusCode).toBe(201);
    expect(await database.db.selectFrom("support_tickets").select(["zone_id", "country"]).where("rider_id", "=", id).execute()).toEqual([{ zone_id: "Z001", country: "SE" }]);
  });
  it("a send to several: each ticket gets the first zone the sending admin covers; a Super admin's the driver's first", async () => {
    const mixed = await driverIn(["FR-PC", "Z001"]);
    const other = await driverIn(["FR-PC", "Z001"]);
    const worker = new TimerWorker(database.db, { handlers: { [MOVERA_SEND]: moveraSendHandler }, logger: quiet as never, clock: () => clock.now });
    const bulk = (who: Session, id: string) => call(app, "POST", "/admin/drivers/messages", who.headers, { driverIds: [id], title: "Info", body: "Hej" });
    expect((await bulk(owner, other)).statusCode).toBe(202);
    // A stored send of an admin who covers Z001 and ARN.
    await database.db.insertInto("movera_sends").values({ send_id: "snd_scope", admin_id: sweden.adminId, all_drivers: false, driver_ids: [mixed], zone_ids: ["Z001", "ARN"], title: "Info", body: "Hej", queued: 1, created_at: clock.now }).execute();
    await database.db.transaction().execute((trx) => moveraSendHandler(trx, { refId: "snd_scope", firedAt: clock.now } as never));
    await worker.runDue();
    expect(await ticketOf(mixed)).toMatchObject([{ zone_id: "Z001", country: "SE" }]);
    expect(await ticketOf(other)).toMatchObject([{ zone_id: "FR-PC", country: "FR" }]);
  });
});

describe("PUT /admin/zones/{zoneId}/dispatch-control: one audit row", () => {
  const set = (body: object, key?: string) => call(app, "PUT", "/admin/zones/Z001/dispatch-control", sweden.headers, body, key);

  it("the zone, the new state and the note; a repeat of the same request adds none", async () => {
    const body = { expectedVersion: 0, paused: true, mode: null, note: "Storm" };
    expect((await set(body, "zone-pause-key-000001")).statusCode).toBe(200);
    expect((await set(body, "zone-pause-key-000001")).statusCode).toBe(200);
    const rows = await auditOf("dispatch.control", "Z001");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ admin_id: sweden.adminId, target_type: "zone", zone_id: "Z001", detail: { paused: true, mode: null, note: "Storm" } });
  });
  it("without a note the row has none; a refused change writes no row", async () => {
    expect((await set({ expectedVersion: 1, paused: false, mode: null })).statusCode).toBe(200);
    expect((await set({ expectedVersion: 1, paused: true, mode: null, note: "Stale" })).statusCode).toBe(409);
    const rows = await auditOf("dispatch.control", "Z001");
    expect(rows).toHaveLength(2);
    expect(rows[1]!.detail).toMatchObject({ paused: false, mode: null });
    expect(rows[1]!.detail).not.toHaveProperty("note");
  });
});
