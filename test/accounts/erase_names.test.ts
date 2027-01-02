/**
 * contract v0.18.352 (contract.json#accountDeletion.erase): after an account is erased no stored copy names the rider, her
 * guest, or a driver's emergency contact. The guard is the search at the end: marked names go in through the real calls,
 * the account is erased, then every column of every table is read. Only what accountDeletion.kept lists may remain.
 */
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { sweepAlerts } from "../../src/alerts/detector.js";
import { housekeepingHandlers } from "../../src/jobs/housekeeping.js";
import { bookAndAccept, drive, fakeOsrm, newKey, PLACES, Sim, type Driver, type Json, type Rider } from "../e2e/harness.js";

const DAY = 86_400_000;
const RIDER = "Xenobia";
const RENAMED = "Yolandra";
const GUEST = "Guestilda";
const CONTACT = "Kontaktolina";
const CONTACT_PHONE = "+46709998833";

async function everywhere(sim: Sim, text: string): Promise<string[]> {
  const columns = await sql<{ t: string; c: string }>`SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
    JOIN pg_tables p ON p.schemaname = 'public' AND p.tablename = c.table_name WHERE c.table_schema = 'public' AND c.data_type <> 'bytea'`.execute(sim.db);
  const out: string[] = [];
  for (const { t, c } of columns.rows) {
    const n = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(t)} WHERE ${sql.ref(c)}::text ILIKE ${`%${text}%`}`.execute(sim.db)).rows[0]!.n;
    if (n > 0) out.push(`${t}.${c}`);
  }
  return out.sort();
}
/** contract.json#accountDeletion.kept: the receipt's recipient is a money record, and the debt record has her name. */
const notKept = (found: string[]) => found.filter((x) => x !== "trip_seller_snapshots.recipient" && x !== "kept_debts.first_name");
async function eraseSetting(sim: Sim, eraseEnabled: boolean) {
  await sim.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  await sim.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 99, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled, eraseAfterDays: 30 } }), published_at: sim.clock.now, published_by: null }).execute();
}
/** 31 days later, with the clean-ups that run every day (stored answers, traces). */
async function monthLater(sim: Sim): Promise<Date> {
  const later = new Date(sim.clock.now.getTime() + 31 * DAY);
  // Stored answers are dated by the database's own clock; here they get the test's.
  await sim.db.updateTable("idempotency_keys").set({ created_at: sim.clock.now }).execute();
  for (const [kind, run] of Object.entries(housekeepingHandlers)) {
    if (!kind.startsWith("cleanup_")) continue;
    await sim.db.transaction().execute((trx) => run(trx, { timerId: "1", kind, refId: "all", dueAt: later, firedAt: later, payload: {}, attempts: 0 } as never));
  }
  // No stored answer outlives its time, so none is left to hold a name when an account is erased.
  expect(await sim.db.selectFrom("idempotency_keys").select("key").execute()).toEqual([]);
  return later;
}
async function cancel(rider: Rider, tripId: string) {
  const trip = (await rider.trip(tripId)) as Json;
  if (/^(cancelled|expired)/.test(trip["status"])) return;
  const res = await rider.command(tripId, "cancel", { reasonCode: "plans_changed" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const sweep = (sim: Sim) => sim.db.transaction().execute((trx) => sweepAlerts(trx, sim.clock.now));
const rename = (sim: Sim, rider: Rider, first_name: string) => sim.db.updateTable("riders").set({ first_name }).where("rider_id", "=", rider.id).execute();
async function bookFor(rider: Rider, more: Json = {}, quoted: Json = {}): Promise<string> {
  const { sergels: pickup, medborgar: dropoff } = PLACES;
  const quote = (await rider.quote({ pickup, dropoff, categoryIds: ["economy"], ...quoted })).body["quotes"][0];
  const res = await rider.post("/trips", { quoteId: quote.quoteId, categoryId: "economy", pickup, dropoff, stops: [], kind: "live", paymentMethod: "cash", ...more });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["tripId"];
}
async function finish(sim: Sim, driver: Driver, tripId: string) {
  await drive(driver, tripId, "in_trip");
  await sim.advance(60);
  await driver.moveTo(PLACES.medborgar);
  expect((await driver.command(tripId, "complete", {})).status).toBe(200);
}

describe("a rider's account is erased", () => {
  let sim: Sim;
  let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
  let rider: Rider;
  let other: Rider;
  let driver: Driver;
  let owner: Awaited<ReturnType<Sim["owner"]>>;
  let guestRide = "";
  let otherRide = "";
  let later: Date;
  let before: Awaited<ReturnType<typeof picture>>;
  const counts: Json = {};

  const events = (tripId: string) => sim.db.selectFrom("trip_events").selectAll().where("trip_id", "=", tripId).orderBy("sequence").execute();
  const rowsOf = async (riderId: string) => {
    const trips = await sim.db.selectFrom("trips").selectAll().where("rider_id", "=", riderId).orderBy("trip_id").execute();
    const ids = trips.map((t) => t.trip_id);
    return { trips, events: await sim.db.selectFrom("trip_events").selectAll().where("trip_id", "in", ids).orderBy("trip_id").orderBy("sequence").execute() };
  };
  const moneyOf = async () => {
    const one = async (q: { execute: (db: Sim["db"]) => Promise<{ rows: unknown[] }> }) => (await q.execute(sim.db)).rows;
    return {
      earnings: await one(sql`SELECT * FROM earnings_entries ORDER BY 1`),
      fees: await one(sql`SELECT * FROM rider_fees ORDER BY 1`),
      trips: await one(sql`SELECT trip_id, fare_minor, booked_fare_minor, currency, payment_status, pickup, dropoff, stops, started_at, ended_at, driver_summary FROM trips ORDER BY 1`),
      receipts: await one(sql`SELECT * FROM trip_seller_snapshots ORDER BY 1`),
    };
  };
  const picture = async () => ({ hers: await rowsOf(rider.id), others: await rowsOf(other.id), money: await moneyOf() });

  beforeAll(async () => {
    osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
    sim = await Sim.start({ osrmUrl: osrm.url });
    [rider, other] = [await sim.rider(0), await sim.rider(1)];
    await rename(sim, rider, RIDER);
    await rename(sim, other, "Xenia");
    // No message is ever sent to a rider's own contacts (safety/incidents.ts: only a driver's SOS writes to contacts).
    expect((await rider.put("/rider/emergency-contacts", { items: [{ name: CONTACT, phone: CONTACT_PHONE }] })).status).toBe(200);

    // Cancelled before a driver came, after staff saw it wait.
    const waited = await bookFor(rider, { guestName: GUEST });
    await sim.advance(20 * 60);
    await sweep(sim);
    await cancel(rider, waited);

    driver = await sim.driver(1, PLACES.nearSergels);
    // A ride for a guest, with an SOS of the rider, which staff took.
    guestRide = await bookFor(rider, { guestName: GUEST });
    await sim.tick();
    expect((await driver.accept((await driver.offerFor(guestRide))!)).status).toBe(200);
    await drive(driver, guestRide, "in_trip");
    expect((await rider.post(`/rider/trips/${guestRide}/sos`, { at: sim.clock.now.toISOString() }, newKey("sos"))).status).toBe(200);
    await sweep(sim);
    await driver.moveTo(PLACES.medborgar);
    expect((await driver.command(guestRide, "complete", {})).status).toBe(200);
    await sim.db.updateTable("incidents").set({ status: "resolved" }).execute();
    await driver.moveTo(PLACES.nearSergels);

    // A ride without a guest, and a support ticket staff took; the alert's title is kept on staff's own record too.
    const plain = await bookFor(rider);
    await sim.tick();
    expect((await driver.accept((await driver.offerFor(plain))!)).status).toBe(200);
    await finish(sim, driver, plain);
    await driver.moveTo(PLACES.nearSergels);
    expect((await rider.post("/support/tickets", { category: "help", subject: "Help", text: "I need help." })).status).toBe(201);
    await sweep(sim);
    owner = await sim.owner();
    const ticket = await sim.db.selectFrom("admin_alerts_live").selectAll().where("kind", "=", "ticket_open").executeTakeFirstOrThrow();
    expect((await owner.post(`/admin/alerts/${ticket.alert_id}/take`, { kind: ticket.kind, level: ticket.level, title: ticket.title, since: ticket.since.toISOString() })).status).toBe(200);

    // Another rider's ride with the same driver.
    otherRide = await bookFor(other, { guestName: "Hedvigia" });
    await sim.tick();
    expect((await driver.accept((await driver.offerFor(otherRide))!)).status).toBe(200);
    await finish(sim, driver, otherRide);

    // She changes her name; then a booked ride, and the driver's "time to drive" notice.
    await rename(sim, rider, RENAMED);
    const scheduledAt = new Date(sim.clock.now.getTime() + 2 * 3600_000).toISOString();
    const booked = await bookFor(rider, { kind: "scheduled", scheduledAt }, { kind: "scheduled", scheduledAt });
    const version = ((await rider.trip(booked)) as Json)["version"];
    expect((await driver.post(`/driver/reservations/${booked}/accept`, { expectedVersion: version })).status).toBe(200);
    for (let i = 0; i < 24 && !(await sim.db.selectFrom("notifications").select("kind").where("kind", "=", "reservation_leave_now").executeTakeFirst()); i++) await sim.advance(300);
    await cancel(rider, booked);

    later = await monthLater(sim);
    // What the copies were: without this the search below would prove nothing.
    for (const [text, places] of [
      [RIDER, ["admin_alert_records.title", "admin_alerts_live.title", "admin_alerts_live.title_t", "trip_events.projection"]],
      [CONTACT, ["rider_phone_data.emergency_contacts"]],
      [CONTACT_PHONE.slice(1), ["rider_phone_data.emergency_contacts"]],
      [GUEST, ["trip_events.projection", "trips.guest_name"]],
      [RENAMED, ["notifications.data", "notifications.title", "riders.first_name", "trip_events.projection"]],
    ] as const) counts[text] = [places, await everywhere(sim, text)];
    before = await picture();

    expect((await rider.post("/account/deletion", {})).status).toBe(202);
  }, 120_000);
  afterAll(async () => {
    await sim.stop();
    await osrm.close();
  });

  it("control: the names are in the copies before the erase", () => {
    for (const [places, found] of Object.values(counts)) expect(found).toEqual(expect.arrayContaining([...places]));
  });

  it("N10 control: while the erase is off nothing is emptied", async () => {
    await eraseSetting(sim, false);
    expect(await eraseDueAccounts(sim.db, later)).toMatchObject({ erased: 0 });
    expect(await picture()).toEqual(before);
  });

  it("N9 control: an account held back by an open safety case is not emptied", async () => {
    await eraseSetting(sim, true);
    await sim.db.updateTable("incidents").set({ status: "open" }).where("trip_id", "=", guestRide).execute();
    expect(await eraseDueAccounts(sim.db, later)).toMatchObject({ erased: 0 });
    await sim.db.updateTable("incidents").set({ status: "resolved" }).where("trip_id", "=", guestRide).execute();
    expect(await picture()).toEqual(before);
  });

  it("N6 a run that fails half-way changes nothing of the account", async () => {
    await sql`CREATE FUNCTION no_erase() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.erased_at IS NOT NULL THEN RAISE EXCEPTION 'stop'; END IF; RETURN NEW; END $$`.execute(sim.db);
    await sql`CREATE TRIGGER no_erase BEFORE UPDATE ON riders FOR EACH ROW EXECUTE FUNCTION no_erase()`.execute(sim.db);
    await eraseDueAccounts(sim.db, later).catch(() => undefined);
    await sql`DROP TRIGGER no_erase ON riders`.execute(sim.db);
    expect((await sim.db.selectFrom("riders").select("erased_at").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).erased_at).toBeNull();
    expect(await picture()).toEqual(before);
  });

  it("N1, N5 two runs at once: no error, one end state, and none of her names is in any table", async () => {
    const runs = await Promise.allSettled([eraseDueAccounts(sim.db, later), eraseDueAccounts(sim.db, later)]);
    expect(runs.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    for (const text of [RIDER, RENAMED, GUEST, CONTACT, CONTACT_PHONE.slice(1)]) expect(notKept(await everywhere(sim, text)), text).toEqual([]);
    const after = await picture();
    expect(await eraseDueAccounts(sim.db, later)).toMatchObject({ erased: 0 });
    expect(await picture()).toEqual(after);
  });

  it("only the two names left her stored pictures: every other key, event and number is as it was", async () => {
    const { events: now } = await rowsOf(rider.id);
    const without = (p: unknown) => (p && typeof p === "object" ? Object.fromEntries(Object.entries(p).filter(([k]) => k !== "rider" && k !== "guestName")) : p);
    expect(now).toEqual(before.hers.events.map((e) => ({ ...e, projection: without(e.projection) })));
  });

  it("N2 the driver of the old ride reads the same events, without a name", async () => {
    const res = await driver.get(`/trips/${guestRide}/events?after=0&limit=200`);
    expect(res.status).toBe(200);
    expect((res.body["items"] as Json[]).length).toBeGreaterThan(5);
    for (const text of [RIDER, GUEST]) expect(JSON.stringify(res.body)).not.toContain(text);
  });

  it("the driver's notice and the staff alerts keep their text, with the words for a person without a name", async () => {
    const notice = await sim.db.selectFrom("notifications").select(["title", "data"]).where("kind", "=", "reservation_leave_now").executeTakeFirstOrThrow();
    expect(notice.title).not.toMatch(/·/);
    expect(notice.data).toMatchObject({ riderFirstName: "", texts: { title: { en: "Time to drive to pickup" } } });
    const titles = async (kind: string) => (await sim.db.selectFrom("admin_alerts_live").select(["title", "title_t"]).where("kind", "=", kind).execute());
    expect(await titles("sos")).toEqual([{ title: "SOS from Rider", title_t: { t: "SOS from {0}", a: ["Rider"], x: [0] } }]);
    expect((await titles("ticket_open")).map((a) => a.title)).toEqual(["Support ticket from Rider"]);
    expect((await sim.db.selectFrom("admin_alert_records").select("title").execute()).map((a) => a.title)).toEqual(["Support ticket from Rider"]);
  });

  it("N3 staff read the old ride without a name, with its price and places", async () => {
    const res = await owner.get(`/trips/${guestRide}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tripId: guestRide, pickup: { address: PLACES.sergels.address }, dropoff: { address: PLACES.medborgar.address } });
    for (const text of [RIDER, GUEST]) expect(JSON.stringify(res.body)).not.toContain(text);
  });

  it("N11 control: money, places, times and the driver's name on the rides are as they were", async () => {
    expect(await moneyOf()).toEqual(before.money);
  });

  it("N4 control: another rider's rides and pictures are not touched", async () => {
    expect(await rowsOf(other.id)).toEqual(before.others);
    expect(JSON.stringify(await events(otherRide))).toContain("Hedvigia");
  });
});

describe("a driver's account is erased", () => {
  let sim: Sim;
  let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
  let leaves: Driver;
  let stays: Driver;
  const SHARED = "+46709998877";
  const OWN = "+46709998866";
  const REMOVED = "+46709998855";
  const THEIRS = "+46709998844";
  const sent = async () => (await sim.db.selectFrom("sms_outbox").select(["phone", "text"]).where("kind", "=", "sos_contact").orderBy("sms_id").execute());
  const contacts = async (d: Driver, items: Array<{ name: string; phone: string }>) => expect((await d.put("/driver/emergency-contacts", { items })).status).toBe(200);
  const sos = async (d: Driver, tripId: string) => {
    expect((await d.post(`/driver/trips/${tripId}/sos`, { at: sim.clock.now.toISOString() }, newKey("sos"))).status).toBe(200);
    await sim.db.updateTable("incidents").set({ status: "resolved" }).execute();
  };

  async function world(sameMoment: boolean) {
    osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
    sim = await Sim.start({ osrmUrl: osrm.url });
    await sim.db.updateTable("riders").set({ first_name: "Anna" }).execute();
    leaves = await sim.driver(1, PLACES.nearSergels);
    const first = (await bookAndAccept(sim, await sim.rider(0), leaves)).tripId;
    stays = await sim.driver(2, PLACES.nearSergels);
    const second = (await bookAndAccept(sim, await sim.rider(1), stays)).tripId;
    await contacts(leaves, [{ name: "Kontaktina", phone: SHARED }, { name: "Kontaktus", phone: OWN }, { name: "Kontaktrix", phone: REMOVED }]);
    await contacts(stays, [{ name: "Delad", phone: SHARED }, { name: "Annan", phone: THEIRS }]);
    await sos(leaves, first);
    if (!sameMoment) await sim.advance(1);
    await sos(stays, second);
    expect(await sent()).toHaveLength(5);
    if (!sameMoment) await contacts(leaves, [{ name: "Kontaktina", phone: SHARED }, { name: "Kontaktus", phone: OWN }]);
    await finish(sim, leaves, first);
    await eraseSetting(sim, true);
    const later = await monthLater(sim);
    expect((await leaves.post("/driver/account/deletion", {})).status).toBe(202);
    expect((await eraseDueAccounts(sim.db, later)).erased).toBe(1);
  }
  const close = async () => {
    await sim.stop();
    await osrm.close();
  };

  it("N7, N8 the messages to his contacts go, also to one he removed; another driver's message to the same contact stays", async () => {
    await world(false);
    try {
      const rows = await sent();
      expect(rows.map((r) => r.phone)).toEqual([SHARED, THEIRS]);
      const name = (await sim.db.selectFrom("drivers").select("first_name").where("driver_id", "=", stays.id).executeTakeFirstOrThrow()).first_name;
      expect(rows[0]!.text).toContain(name);
      for (const text of ["Kontaktina", "Kontaktus", "Kontaktrix", OWN.slice(1), REMOVED.slice(1)]) expect(await everywhere(sim, text), text).toEqual([]);
    } finally {
      await close();
    }
  }, 120_000);

  it("two drivers press SOS in the same millisecond: his contacts' messages go, the other driver's own contact keeps its message", async () => {
    await world(true);
    try {
      expect((await sent()).map((r) => r.phone)).toEqual([THEIRS]);
    } finally {
      await close();
    }
  }, 120_000);
});
