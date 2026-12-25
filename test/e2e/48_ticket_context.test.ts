import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * v0.18.306 (contract.json#ticketContext, owner 2026-12-25): the ride and the persons beside a support ticket. Two reads
 * for staff who may open that ticket, and only for its own ride and persons; every part says what it is; every read is logged.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let other: Rider;
let driver: Driver;
let agent: Admin;
let elsewhere: Admin;
let ops: Admin;
let owner: Admin;
let tripId: string;
let otherTrip: string;
let ticketId: string;
let driverTicket: string;
let noRide: string;

const WORDS = "The driver took a long way round.";
const SECRET_NOTE = "closing words of the safety desk";
const context = (who: Admin, id: string) => who.get(`/admin/tickets/${id}/context`);
const reports = (who: Admin, id: string) => who.get(`/admin/tickets/${id}/context/reports`);
const ok = async (res: Promise<{ status: number; body: Json }>): Promise<Json> => {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const write = async (who: Rider | Driver, category: string, text: string, ride?: string): Promise<string> => {
  const res = await who.post("/support/tickets", { category, subject: category, text, ...(ride ? { tripId: ride } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["ticketId"] as string;
};
const ride = async (who: Rider): Promise<string> => {
  await driver.moveTo(PLACES.nearSergels);
  const { tripId: id } = await bookAndAccept(sim, who, driver);
  await drive(driver, id, "in_trip");
  await sim.advance(300);
  await driver.moveTo(PLACES.medborgar);
  const done = await driver.command(id, "complete");
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  await sim.advance(5);
  return id;
};
const logs = (action: string) => sim.db.selectFrom("admin_audit").selectAll().where("action", "=", action).orderBy("at").execute();

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
  agent = await sim.admin("support", ["Z001"]);
  elsewhere = await sim.admin("support", ["Z999"]);
  ops = await sim.admin("ops", ["Z001"]);
  tripId = await ride(rider);
  otherTrip = await ride(other);
  const at = sim.clock.now;
  const db = sim.db;
  await db.updateTable("riders").set({ first_name: "Rita", email: "rita.private@movera.test", rating_sum: 9, rating_count: 2 }).where("rider_id", "=", rider.id).execute();
  await db.updateTable("riders").set({ first_name: "Olle" }).where("rider_id", "=", other.id).execute();
  await db.updateTable("drivers").set({ first_name: "Dan", last_name: "Hemligsson", email: "dan.private@movera.test", personal_number: "199001019999", taxi_license_number: "TAXI-SECRET-1",
    address_street: "Hemgatan 1", address_postal_code: "11111", address_city: "Hemstad", rating_sum: 7, rating_count: 2 } as never).where("driver_id", "=", driver.id).execute();
  const rate = (id: string, rater: "rider" | "driver", stars: number, comment: string | null) =>
    db.insertInto("ratings").values({ trip_id: id, rater, stars, comment, at }).onConflict((c) => c.columns(["trip_id", "rater"]).doUpdateSet({ stars, comment })).execute();
  await rate(tripId, "rider", 2, "Drove too fast.");
  await rate(tripId, "driver", 5, "Very kind.");
  await rate(otherTrip, "rider", 5, "Good ride.");
  await rate(otherTrip, "driver", 1, "Olle was late.");
  await db.insertInto("incidents").values({ incident_id: "inc_ctx1", trip_id: tripId, kind: "sos", severity: "critical", status: "resolved", raised_by: "rider", zone_id: "Z001", rider_id: rider.id, driver_id: driver.id,
    position: JSON.stringify({ lat: 59.123456, lng: 18.123456, at: at.toISOString() }), opened_at: at, updated_at: at, resolved_at: at, resolution: SECRET_NOTE }).execute();
  await db.insertInto("ride_checks").values({ trip_id: tripId, side: "rider", check_id: "chk1", trigger: "long_stop", subject_id: rider.id, shown_at: at, answer: "need_help", answered_at: at, created_at: at }).execute();
  await db.insertInto("refunds").values({ refund_id: "ref_ctx1", trip_id: tripId, rider_id: rider.id, currency: "SEK", amount_minor: 1500, reason: "goodwill", status: "done", approval_id: null, destination: "wallet",
    reason_code: "goodwill", driver_entry_id: null, payout_status: null, paid_by: null, created_by: owner.id, created_at: at }).execute();
  await db.insertInto("blocked_pairs").values({ pair_id: "pair_ctx1", rider_id: rider.id, driver_id: driver.id, blocked_by: "rider", reason: null, trip_id: tripId, admin_id: null, at, removed_at: null, removed_by: null }).execute();
  expect((await owner.post(`/admin/trips/${tripId}/notes`, { text: "Rider called us." })).status).toBeLessThan(300);
  expect((await owner.post(`/admin/trips/${tripId}/flag`, { flagged: true, reason: "look again" })).status).toBeLessThan(300);
  ticketId = await write(rider, "ride_dispute", WORDS, tripId);
  await sim.advance(30);
  driverTicket = await write(driver, "help", "The app is slow.", otherTrip);
  noRide = await write(other, "account", "How do I change my name?");
}, 60_000);
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});

describe("0.18.306: who may read, and what is logged", () => {
  it("a support agent reads the ride and both persons of the ticket", async () => {
    const body = await ok(context(agent, ticketId));
    expect(body["ride"]).toMatchObject({ state: "present", tripId, status: "completed" });
    expect(body["rider"]).toMatchObject({ state: "present", riderId: rider.id, firstName: "Rita" });
    expect(body["driver"]).toMatchObject({ state: "present", driverId: driver.id, firstName: "Dan" });
  });

  it("both reads are refused as the ticket is: another zone, no such ticket, no right, a rider and a driver", async () => {
    for (const read of [context, reports]) {
      const zone = await read(elsewhere, ticketId);
      expect([zone.status, zone.body["reason"]]).toEqual([403, "zone_out_of_scope"]);
      const gone = await read(agent, "tkt_nosuchticket");
      expect([gone.status, gone.body["reason"]]).toEqual([404, "ticket_not_found"]);
      const viewer = await read(await sim.admin("viewer", ["Z001"]), ticketId);
      expect([viewer.status, viewer.body["reason"]]).toEqual([403, "missing_permission"]);
      expect((await read(rider as unknown as Admin, ticketId)).status).toBe(403);
      expect((await read(driver as unknown as Admin, ticketId)).status).toBe(403);
    }
  });

  it("no id can be sent along: another ride or person in the call changes nothing", async () => {
    const plain = await ok(context(agent, ticketId));
    const tried = await ok(agent.get(`/admin/tickets/${ticketId}/context?tripId=${otherTrip}&riderId=${other.id}`));
    expect([tried["ride"]["tripId"], tried["rider"]["riderId"]]).toEqual([plain["ride"]["tripId"], plain["rider"]["riderId"]]);
    expect(JSON.stringify(tried)).not.toContain(other.id);
  });

  it("every read writes one log row with the ticket, its zone and the ids, never the content; a refused read writes none", async () => {
    for (const [read, action] of [[context, "support.ticket_context_viewed"], [reports, "support.ticket_reports_viewed"]] as const) {
      const before = (await logs(action)).length;
      await ok(read(agent, ticketId));
      await read(elsewhere, ticketId);
      const rows = await logs(action);
      expect(rows.length).toBe(before + 1);
      const row = rows.find((r) => r.target_id === ticketId && r.admin_id === agent.id)!;
      expect(row).toMatchObject({ admin_id: agent.id, target_type: "ticket", target_id: ticketId, zone_id: "Z001" });
      expect(row.detail).toMatchObject({ tripId, riderId: rider.id, driverId: driver.id });
      for (const word of ["Rita", "Dan", WORDS, "Drove too fast"]) expect(JSON.stringify(row.detail)).not.toContain(word);
    }
  });
});

describe("0.18.306: only who may open the conversation (contract 0.18.308)", () => {
  const colleagueSees = async (who: Admin, id: string) => {
    const seen = [];
    for (const read of [context, reports]) {
      const res = await read(who, id);
      seen.push(res.status === 200 ? 200 : [res.status, res.body["reason"], res.body["details"]]);
      if (res.status !== 200) expect(JSON.stringify(res.body)).not.toMatch(/Rita|Olle|"Dan"|trp_/);
    }
    return seen;
  };

  it("held: the holder and a Super admin read it, a colleague is refused with the holder's first name; the refused read is not logged as a read", async () => {
    const holder = await sim.admin("support", ["Z001"]);
    await sim.db.updateTable("admins").set({ first_name: "Anna" }).where("admin_id", "=", holder.id).execute();
    const id = await write(other, "payment", "I paid twice.", otherTrip);
    expect(await colleagueSees(agent, id)).toEqual([200, 200]);
    expect((await holder.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
    const refused = [403, "ticket_held_by_other", ["holder:Anna"]];
    const before = (await logs("support.ticket_context_viewed")).length + (await logs("support.ticket_reports_viewed")).length;
    expect(await colleagueSees(agent, id)).toEqual([refused, refused]);
    expect(await colleagueSees(ops, id)).toEqual([refused, refused]);
    expect((await logs("support.ticket_context_viewed")).length + (await logs("support.ticket_reports_viewed")).length).toBe(before);
    expect(await colleagueSees(holder, id)).toEqual([200, 200]);
    expect(await colleagueSees(owner, id)).toEqual([200, 200]);
    // Ended: who took part and a Super admin; nobody else.
    expect((await holder.post(`/admin/tickets/${id}/solve`, {})).status).toBe(200);
    const ended = [403, "ticket_held_by_other", ["ended"]];
    expect(await colleagueSees(agent, id)).toEqual([ended, ended]);
    expect(await colleagueSees(holder, id)).toEqual([200, 200]);
    expect(await colleagueSees(owner, id)).toEqual([200, 200]);
  });
});

describe("0.18.306: the ride", () => {
  it("safety, ride check, refund, reviews both ways, flag, note", async () => {
    const r = (await ok(context(agent, ticketId)))["ride"];
    // The conversation is free: the safety part is a Super admin's until somebody takes it.
    const safety = (await ok(context(owner, ticketId)))["ride"];
    expect(safety["safetyCases"]).toMatchObject({ state: "present", items: [{ incidentId: "inc_ctx1", kind: "sos", status: "resolved", raisedBy: "rider" }] });
    expect(safety["rideChecks"]).toMatchObject({ state: "present", items: [{ checkId: "chk1", trigger: "long_stop", answer: "need_help", side: "rider" }] });
    expect(r["refunds"]).toMatchObject({ state: "present", items: [{ refundId: "ref_ctx1", amount: { amountMinor: 1500, currency: "SEK" }, status: "done", reasonCode: "goodwill" }] });
    expect(r["cleaningClaim"]).toEqual({ state: "none" });
    expect((r["reviews"]["items"] as Json[]).map((x) => [x["from"], x["stars"], x["comment"]]).sort()).toEqual([["driver", 5, "Very kind."], ["rider", 2, "Drove too fast."]]);
    expect(r["flag"]).toMatchObject({ state: "present", reason: "look again" });
    expect(r["notes"]).toMatchObject({ state: "present", items: [{ text: "Rider called us." }] });
    expect(r["earlierDrivers"]).toEqual({ state: "none" });
    expect(r["routeChanges"]).toEqual({ state: "none" });
  });

  it("driven km and minutes from the stored positions; when they are no longer kept it says so, and never the booked distance", async () => {
    const now = (await ok(context(agent, ticketId)))["ride"]["driven"];
    expect(now).toMatchObject({ state: "present", minutes: expect.any(Number), km: expect.any(Number) });
    expect(now["minutes"]).toBeGreaterThanOrEqual(5);
    const kept = await sim.db.selectFrom("trip_locations").selectAll().where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("trip_locations").where("trip_id", "=", tripId).execute();
    try {
      const gone = (await ok(context(agent, ticketId)))["ride"]["driven"];
      expect(gone).toMatchObject({ state: "not_readable", why: "not_kept", minutes: now["minutes"] });
      expect(gone["km"]).toBeUndefined();
    } finally {
      if (kept.length) await sim.db.insertInto("trip_locations").values(kept).execute();
    }
  });

  it("every route change with its own end, and the driver who left, on another ride", async () => {
    await driver.moveTo(PLACES.nearSergels);
    const { tripId: id } = await bookAndAccept(sim, other, driver);
    const change = async (dropoff: Json, answer: "accept" | "refuse") => {
      const quote = await other.post(`/trips/${id}/route-quote`, { expectedVersion: (await other.trip(id))["version"], dropoff, stops: [] });
      expect(quote.status, JSON.stringify(quote.body)).toBeLessThan(300);
      const asked = await other.send("PATCH", `/trips/${id}`, { expectedVersion: (await other.trip(id))["version"], routeQuoteId: quote.body["routeQuoteId"] });
      expect(asked.status, JSON.stringify(asked.body)).toBe(200);
      const said = await driver.command(id, `route-change/${answer}`, { changeId: asked.body["routeChange"]["changeId"] });
      expect(said.status, JSON.stringify(said.body)).toBe(200);
      await sim.advance(5);
    };
    await change({ ...PLACES.medborgar, lat: PLACES.medborgar.lat + 0.01 }, "refuse");
    await change({ ...PLACES.medborgar, lat: PLACES.medborgar.lat + 0.02 }, "accept");
    const left = await driver.command(id, "cancel", { reasonCode: "vehicle_issue_before_start" });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    const t = await write(other, "help", "Where is my car?", id);
    const body = await ok(context(agent, t));
    expect((body["ride"]["routeChanges"]["items"] as Json[]).map((c) => c["status"])).toEqual(["refused", "accepted"]);
    expect(body["ride"]["earlierDrivers"]).toMatchObject({ state: "present", items: [{ driverId: driver.id, firstName: "Dan", leftReason: "vehicle_issue_before_start" }] });
    expect(body["driver"]).toEqual({ state: "none" });
    await other.command(id, "cancel", { reasonCode: "plans_changed" });
    await sim.advance(5);
  });
});

describe("0.18.306: the persons", () => {
  it("the rider: state, rating with its number, rides, language, payment kinds, tickets, notes on the rides", async () => {
    const r = (await ok(context(agent, ticketId)))["rider"];
    expect(r["account"]).toMatchObject({ state: "present", level: "active" });
    expect(r["rating"]).toMatchObject({ state: "present", average: 4.5, count: 2 });
    expect(r["memberSince"]).toEqual(expect.any(String));
    expect(r["rides"]).toBe(1);
    expect(r["cancellations"]).toMatchObject({ state: "present", noShows: 0 });
    expect(r["payment"]).toMatchObject({ state: "present", savedCard: false, lastUsed: "cash" });
    expect(r["blockedPairs"]).toMatchObject({ state: "present", count: 1, withThisRide: true });
    expect(r["rideNotes"]).toMatchObject({ state: "present", count: 1 });
    expect(r["deletion"]).toEqual({ state: "none" });
  });

  it("the driver: state, last seen, car, papers as state and date, and the staff note of his last state", async () => {
    await sim.db.insertInto("admin_audit").values({ admin_id: owner.id, action: "driver.status", target_type: "driver", target_id: driver.id, zone_id: "Z001",
      detail: JSON.stringify({ from: "on_hold", to: "active", note: "Papers are fine now." }), at: sim.clock.now }).execute();
    const d = (await ok(context(agent, ticketId)))["driver"];
    expect(d["account"]).toMatchObject({ state: "present", status: "active", note: "Papers are fine now." });
    expect(d["lastSeenAt"]).toEqual(expect.any(String));
    expect(d["zoneIds"]).toContain("Z001");
    expect(d["rides"]).toBe(2);
    expect(d["car"]).toMatchObject({ state: "present", plate: expect.any(String), year: expect.any(Number) });
    expect(d["papers"]["state"]).toBe("present");
    for (const p of d["papers"]["items"] as Json[]) expect(Object.keys(p).filter((k) => !["type", "status", "expiresOn"].includes(k))).toEqual([]);
  });

  it("what the driver is owed only with finance.read; else it says so", async () => {
    for (const who of [agent, ops]) expect((await ok(context(who, ticketId)))["driver"]["balance"]).toEqual({ state: "not_readable", why: "no_right" });
    expect((await ok(context(owner, ticketId)))["driver"]["balance"]).toMatchObject({ moveraOwes: { currency: "SEK" } });
  });

  it("never a phone, e-mail, home address, identity or licence number, card digits, position, or the safety desk's closing words", async () => {
    await sim.db.insertInto("rider_cards").values({ payment_method_id: "pm_ctx1", rider_id: rider.id, brand: "visa", last4: "4242", created_at: sim.clock.now } as never).execute();
    const phones = [...(await sim.db.selectFrom("riders").select("phone").execute()), ...(await sim.db.selectFrom("drivers").select("phone").execute())].map((p) => p.phone);
    const text = JSON.stringify([await ok(context(owner, ticketId)), await ok(reports(owner, ticketId))]);
    for (const secret of [...phones, "private@movera", "Hemligsson", "199001019999", "TAXI-SECRET-1", "Hemgatan", "4242", "visa", "59.123456", SECRET_NOTE]) expect(text).not.toContain(secret);
    expect((await ok(context(owner, ticketId)))["rider"]["payment"]).toMatchObject({ savedCard: true });
  });

  it("a ticket without a ride: only its own person; the ride and the driver are none", async () => {
    const body = await ok(context(agent, noRide));
    expect([body["ride"], body["driver"]]).toEqual([{ state: "none" }, { state: "none" }]);
    expect(body["rider"]).toMatchObject({ state: "present", riderId: other.id });
  });

  it("an erased person: a mark, no name", async () => {
    const at = sim.clock.now;
    await sim.db.updateTable("drivers").set({ erased_at: at, deletion_requested_at: at } as never).where("driver_id", "=", driver.id).execute();
    try {
      const body = await ok(context(agent, ticketId));
      expect(body["driver"]).toMatchObject({ erased: true, deletion: { state: "present", erasedAt: at.toISOString() } });
      expect(body["driver"]["firstName"]).toBeUndefined();
      expect(JSON.stringify([body, await ok(reports(agent, ticketId))])).not.toContain('"Dan"');
    } finally {
      await sim.db.updateTable("drivers").set({ erased_at: null, deletion_requested_at: null } as never).where("driver_id", "=", driver.id).execute();
    }
  });

  it("a part that cannot be read says so; the others are still answered", async () => {
    await sql`ALTER TABLE refunds RENAME TO refunds_away`.execute(sim.db);
    try {
      const r = (await ok(context(owner, ticketId)))["ride"];
      expect(r["refunds"]).toEqual({ state: "not_readable", why: "failed" });
      expect(r["safetyCases"]["state"]).toBe("present");
    } finally {
      await sql`ALTER TABLE refunds_away RENAME TO refunds`.execute(sim.db);
    }
  });
});

describe("0.18.306: what others reported about a person", () => {
  const kinds = (p: Json) => (p["reports"]["items"] as Json[] | undefined ?? []).map((x) => x["kind"]).sort();

  it("the driver: the rider's ticket, safety case, need help, low rating and block, each with who, the ride and the words", async () => {
    const d = (await ok(reports(owner, ticketId)))["driver"];
    expect(kinds(d)).toEqual(["block", "low_rating", "need_help", "ride_dispute", "safety_case"]);
    expect(d["reports"]["count"]).toBe(5);
    const by = (kind: string) => (d["reports"]["items"] as Json[]).find((x) => x["kind"] === kind)!;
    expect(by("ride_dispute")).toMatchObject({ from: "rider", fromFirstName: "Rita", tripId, words: WORDS, outcome: "open", ref: { type: "ticket", id: ticketId } });
    expect(by("low_rating")).toMatchObject({ stars: 2, words: "Drove too fast.", tripId, outcome: "not_kept" });
    expect(by("safety_case")).toMatchObject({ outcome: "ended", ref: { type: "incident", id: "inc_ctx1" } });
    expect(by("block")).toMatchObject({ from: "rider", outcome: "open" });
  });

  it("a report about another person never shows, nor what the person reported", async () => {
    const mine = (await ok(reports(owner, ticketId)))["rider"];
    expect(mine["reports"]).toEqual({ state: "none" });
    expect(JSON.stringify(mine)).not.toContain("Olle");
    const olle = (await ok(reports(agent, noRide)))["rider"];
    expect(kinds(olle)).toEqual(["low_rating"]);
    expect(olle["reports"]["items"][0]).toMatchObject({ from: "driver", fromFirstName: "Dan", words: "Olle was late." });
    expect(kinds((await ok(reports(agent, driverTicket)))["driver"])).not.toContain("help");
  });

  it("a low rating that staff hid stays in the list with the mark hidden; one that is shown has no mark", async () => {
    const line = async () => ((await ok(reports(agent, noRide)))["rider"]["reports"]["items"] as Json[]).find((x) => x["kind"] === "low_rating")!;
    expect("hidden" in (await line())).toBe(false);
    const hide = (hidden: boolean) => sim.db.updateTable("ratings").set({ hidden }).where("trip_id", "=", otherTrip).where("rater", "=", "driver").execute();
    await hide(true);
    try {
      expect(await line()).toMatchObject({ stars: 1, words: "Olle was late.", hidden: true });
    } finally {
      await hide(false);
    }
  });

  it("only the reporter's own first message, never the conversation", async () => {
    expect((await owner.post(`/admin/tickets/${ticketId}/reply`, { text: "Staff answer in the talk." })).status).toBe(200);
    expect((await rider.post(`/support/tickets/${ticketId}/messages`, { text: "A second message." })).status).toBeLessThan(300);
    const text = JSON.stringify(await ok(reports(owner, ticketId)));
    expect(text).toContain(WORDS);
    expect(text).not.toContain("Staff answer in the talk.");
    expect(text).not.toContain("A second message.");
    // The answer gave the ticket to the Super admin (0.18.308); he leaves it, so it is free again.
    expect((await owner.post(`/admin/tickets/${ticketId}/leave`, {})).status).toBe(200);
  });

  it("a report on a ride outside the admin's zones is left out, and the answer says that there is one", async () => {
    await sim.db.updateTable("trips").set({ zone_id: "Z002" }).where("trip_id", "=", otherTrip).execute();
    try {
      const olle = (await ok(reports(agent, noRide)))["rider"];
      expect(olle["reports"]).toMatchObject({ count: 0, items: [], outsideZones: true });
      expect(JSON.stringify(olle)).not.toContain("Olle was late.");
      expect(kinds((await ok(reports(owner, noRide)))["rider"])).toEqual(["low_rating"]);
    } finally {
      await sim.db.updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "=", otherTrip).execute();
    }
  });

  it("a report made while another driver had the ride is not put on the present driver", async () => {
    const accepted = (await sim.db.selectFrom("trips").select("accepted_at").where("trip_id", "=", tripId).executeTakeFirstOrThrow()).accepted_at!;
    await sim.db.updateTable("support_tickets").set({ created_at: new Date(accepted.getTime() - 60_000) }).where("ticket_id", "=", ticketId).execute();
    const kept = (await sim.db.selectFrom("support_tickets").select("created_at").where("ticket_id", "=", ticketId).executeTakeFirstOrThrow()).created_at;
    expect(kinds((await ok(reports(agent, ticketId)))["driver"])).not.toContain("ride_dispute");
    await sim.db.updateTable("support_tickets").set({ created_at: sim.clock.now }).where("ticket_id", "=", ticketId).execute();
    expect(kept.getTime()).toBeLessThan(accepted.getTime());
  });

  it("the rating with its spread and the written reviews; warnings and pauses in their own list with dates", async () => {
    const version = (await sim.db.selectFrom("riders").select("version").where("rider_id", "=", rider.id).executeTakeFirstOrThrow()).version;
    expect((await owner.post(`/admin/riders/${rider.id}/moderation`, { expectedVersion: version, level: "warning", reason: "Be on time." })).status).toBe(200);
    const body = await ok(reports(agent, ticketId));
    expect(body["driver"]["rating"]).toMatchObject({ state: "present", average: 3.5, count: 2, spread: { "5": 1, "4": 0, "3": 0, "2": 1, "1": 0 } });
    expect((body["driver"]["rating"]["reviews"] as Json[]).map((r) => [r["firstName"], r["stars"], r["words"]]).sort()).toEqual([["Olle", 5, "Good ride."], ["Rita", 2, "Drove too fast."]]);
    expect(body["driver"]["warnings"]).toEqual({ state: "none" });
    expect(body["rider"]["warnings"]).toMatchObject({ state: "present", count: 1, items: [{ kind: "warning", reason: "Be on time." }] });
  });
});

describe("0.18.306: the safety part (SOS, Ride Check) of the ride, for who holds the conversation", () => {
  const PARTS = ["safetyCases", "rideChecks"] as const;
  const HIDDEN = [{ state: "not_readable", why: "no_right" }, { state: "not_readable", why: "no_right" }];
  const safetyOf = async (who: Admin, id: string) => {
    await sim.advance(1); // each read has its own second in the log
    const r = (await ok(context(who, id)))["ride"];
    return PARTS.map((name) => r[name] as Json);
  };
  const shown = async (who: Admin, id: string) => {
    const seen = await safetyOf(who, id);
    expect(seen).toMatchObject([{ state: "present", items: [{ incidentId: "inc_ctx1" }] }, { state: "present", items: [{ checkId: "chk1" }] }]);
    expect(JSON.stringify(seen)).not.toMatch(/59\.12|closing words/);
  };
  const loggedParts = async (who: Admin, id: string) =>
    ((await logs("support.ticket_context_viewed")).filter((r) => r.admin_id === who.id && r.target_id === id).at(-1)!.detail as { parts: string[] }).parts.filter((p) => p.startsWith("ride."));
  const NAMED = ["ride.safetyCases", "ride.rideChecks"];

  let holder: Admin;
  let colleague: Admin;
  let id: string;
  beforeAll(async () => {
    holder = await sim.admin("support", ["Z001"]);
    colleague = await sim.admin("support", ["Z001"]);
    id = await write(rider, "payment", "I paid twice.", tripId);
  });

  it("question 1, a free conversation: hidden for support staff, shown to a Super admin; the log names the part only when it was shown", async () => {
    expect(await safetyOf(holder, id)).toEqual(HIDDEN);
    expect(await loggedParts(holder, id)).toEqual([]);
    await shown(owner, id);
    expect(await loggedParts(owner, id)).toEqual(NAMED);
  });

  it("the holder with the support role and a Super admin see it, and the log names it; a colleague who does not hold the conversation gets nothing", async () => {
    expect((await holder.post(`/admin/tickets/${id}/claim`, {})).status).toBe(200);
    await shown(holder, id);
    expect(await loggedParts(holder, id)).toEqual(NAMED);
    await shown(owner, id);
    const refused = await context(colleague, id);
    expect([refused.status, refused.body["reason"]]).toEqual([403, "ticket_held_by_other"]);
    // Holding this conversation shows nothing in another one on the same ride.
    expect(await safetyOf(holder, ticketId)).toEqual(HIDDEN);
  });

  it("question 2, an ended conversation: hidden for who held it, shown to a Super admin", async () => {
    expect((await holder.post(`/admin/tickets/${id}/solve`, {})).status).toBe(200);
    expect(await safetyOf(holder, id)).toEqual(HIDDEN);
    expect(await loggedParts(holder, id)).toEqual([]);
    await shown(owner, id);
  });

  it("question 3, a role that reads safety cases anyway (incidents.read): shown in a free conversation and in an ended one it took part in", async () => {
    await shown(ops, ticketId);
    const mine = await write(rider, "lost_item", "I left my bag.", tripId);
    expect((await ops.post(`/admin/tickets/${mine}/claim`, {})).status).toBe(200);
    expect((await ops.post(`/admin/tickets/${mine}/solve`, {})).status).toBe(200);
    await shown(ops, mine);
  });

  describe("question 4, the safety kinds in the reports about a person, also from another ride", () => {
    const SAFETY = ["safety_ticket", "safety_case", "need_help"];
    let about: string;
    const driverReports = async (who: Admin) => {
      await sim.advance(1);
      return (await ok(reports(who, about)))["driver"]["reports"] as Json;
    };
    const safetyLines = (p: Json) => (p["items"] as Json[]).filter((x) => SAFETY.includes(x["kind"] as string)).map((x) => [x["kind"], x["tripId"]]).sort();
    const ALL = () => [["need_help", tripId], ["safety_case", tripId], ["safety_ticket", tripId]];
    const loggedReports = async (who: Admin) => ((await logs("support.ticket_reports_viewed")).filter((r) => r.admin_id === who.id && r.target_id === about).at(-1)!.detail as { parts: string[] }).parts;

    beforeAll(async () => {
      await write(rider, "safety", "He drove through a red light.", tripId);
      // The conversation is about otherTrip; every safety line is of tripId.
      about = await write(driver, "lost_item", "I found a bag.", otherTrip);
    });

    it("free: left out for support staff, not counted, and the answer says that this kind is not shown; a Super admin and a role with incidents.read see them", async () => {
      const seen = await driverReports(holder);
      expect(safetyLines(seen)).toEqual([]);
      expect(seen["safetyHidden"]).toBe(true);
      expect(seen["count"]).toBe((seen["items"] as Json[]).length);
      expect((seen["items"] as Json[]).map((x) => x["kind"])).toEqual(expect.arrayContaining(["ride_dispute", "low_rating", "block"]));
      expect(JSON.stringify(seen)).not.toMatch(/red light|inc_ctx1/);
      expect(await loggedReports(holder)).toEqual(["rider", "driver"]);
      for (const who of [owner, ops]) {
        const all = await driverReports(who);
        expect(safetyLines(all)).toEqual(ALL());
        expect("safetyHidden" in all).toBe(false);
        expect(all["count"]).toBe((seen["count"] as number) + 3);
        expect(await loggedReports(who)).toEqual(["rider", "driver", "reports.safety"]);
      }
    });

    it("the mark says only that the kind is not shown, never that there is one: the same for a person without any", async () => {
      await sim.advance(1);
      const r = (await ok(reports(holder, about)))["rider"]["reports"] as Json;
      expect(r["safetyHidden"]).toBe(true);
      expect((r["items"] as Json[]).map((x) => x["kind"])).toEqual(["low_rating"]);
      expect((await ok(reports(holder, ticketId)))["rider"]["reports"]).toEqual({ state: "present", count: 0, items: [], safetyHidden: true });
      // A safety case outside his zones is not told either.
      await sim.db.updateTable("trips").set({ zone_id: "Z999" }).where("trip_id", "=", tripId).execute();
      try {
        const lines = await driverReports(holder);
        expect(lines["outsideZones"]).toBe(true); // his other reports on that ride
        await sim.db.updateTable("blocked_pairs").set({ blocked_by: "driver" }).where("trip_id", "=", tripId).execute();
        await sim.db.updateTable("ratings").set({ stars: 5 }).where("trip_id", "=", tripId).where("rater", "=", "rider").execute();
        await sim.db.updateTable("support_tickets").set({ category: "payment" }).where("trip_id", "=", tripId).where("category", "=", "ride_dispute").execute();
        expect("outsideZones" in (await driverReports(holder))).toBe(false);
      } finally {
        await sim.db.updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "=", tripId).execute();
        await sim.db.updateTable("blocked_pairs").set({ blocked_by: "rider" }).where("trip_id", "=", tripId).execute();
        await sim.db.updateTable("ratings").set({ stars: 2 }).where("trip_id", "=", tripId).where("rater", "=", "rider").execute();
        await sim.db.updateTable("support_tickets").set({ category: "ride_dispute" }).where("ticket_id", "=", ticketId).execute();
      }
    });

    it("the holder sees them; ended: a Super admin, not who held it", async () => {
      expect((await holder.post(`/admin/tickets/${about}/claim`, {})).status).toBe(200);
      expect(safetyLines(await driverReports(holder))).toEqual(ALL());
      expect(await loggedReports(holder)).toEqual(["rider", "driver", "reports.safety"]);
      expect((await holder.post(`/admin/tickets/${about}/solve`, {})).status).toBe(200);
      expect(safetyLines(await driverReports(holder))).toEqual([]);
      expect(safetyLines(await driverReports(owner))).toEqual(ALL());
    });
  });
});
