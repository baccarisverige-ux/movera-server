import { Writable } from "node:stream";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { buildApp } from "../../src/app.js";
import { bookAndAccept, Driver, fakeOsrm, newKey, PLACES, Sim, type Admin, type Rider, type Stream } from "../e2e/harness.js";

/**
 * Ride check: the reason and the answers are sent and stored (contract v0.18.285, contract.json#safety.rideCheck.details,
 * silentCaseReasons; owner Q3 2026-12-11). Every answer is kept on the check and shown to the admin; "wrong place", "asked
 * to leave", "the car broke down" and own words open the trip's one case without the alarm; I need help carries the reason on its case.
 */

let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;
let safety: Admin;
let finance: Admin;
let dispatcher: Admin;
let feeds: { safety: Stream; finance: Stream };
type Details = Record<string, unknown>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url, env: { RIDE_CHECK_APP_MAX_PER_TRIP: "5" } });
  rider = await sim.rider(0);
  a = await sim.driver(1, PLACES.nearSergels);
  safety = await sim.admin("safety", ["Z001"]);
  finance = await sim.admin("finance");
  dispatcher = await sim.admin("dispatcher", ["Z001"]);
  feeds = { safety: await sim.stream("/admin/incidents/stream", safety.token), finance: await sim.stream("/admin/incidents/stream", finance.token) };
});
afterAll(async () => {
  await sim.stop();
  await osrm.close();
});
afterEach(async () => {
  const active = await rider.get("/rider/trips/active");
  const tripId = active.status === 200 ? (active.body["tripId"] as string | undefined) : undefined;
  if (tripId) {
    const version = (await dispatcher.get(`/admin/trips/${tripId}`)).body["version"];
    await dispatcher.post(`/admin/trips/${tripId}/cancel`, { expectedVersion: version, reasonCode: "admin_other", note: "clean-up" });
  }
  await sim.advance(5);
  await a.moveTo(PLACES.nearSergels);
});

const send = (who: Rider | Driver, tripId: string, checkId: string, answer?: "ok" | "need_help", details?: Details, key?: string) =>
  who.post(`/${who instanceof Driver ? "driver" : "rider"}/trips/${tripId}/ride-check`, { checkId, trigger: "long_stop", at: sim.clock.now.toISOString(), ...(answer ? { answer } : {}), ...(details ? { details } : {}) }, key);
const cases = async (tripId: string) => (await safety.get(`/admin/incidents?kind=ride_check&tripId=${tripId}`)).body["items"] as Json[];
const rows = async (tripId: string) => (await safety.get(`/admin/ride-checks?tripId=${tripId}`)).body["items"] as Json[];
const escalations = async (id: string) => Number((await sim.db.selectFrom("timers").select(sql<string>`count(*)`.as("n")).where("kind", "=", "incident_escalate").where("ref_id", "=", id).executeTakeFirstOrThrow()).n);

const LEFT = { reasonCode: "asked_to_leave", answers: [{ questionId: "car_safe_place", optionId: "not_sure" }], note: "Left me by the bridge" };

describe("ride check details: stored and shown", () => {
  it("the rider was asked to leave: one silent case with the reason, the answers and the words; sent again it stays one", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    await send(rider, tripId, "d-left");
    const key = newKey("rc");
    const res = await send(rider, tripId, "d-left", "ok", LEFT, key);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ checkId: "d-left", tripId, answer: "ok", incidentId: expect.stringMatching(/^inc_/) });
    expect(Object.keys(res.body).sort()).toEqual(["answer", "checkId", "detailsStored", "incidentId", "receivedAt", "tripId"]);
    const id = res.body["incidentId"] as string;
    const opened = await feeds.safety.waitFor((e) => e.data["kind"] === "incident_opened" && e.data["incident"]["incidentId"] === id);
    expect(opened.data["incident"]).toMatchObject({ kind: "ride_check", alarm: false, raisedBy: "rider", tripId, rideCheck: { checkId: "d-left", trigger: "long_stop", by: "rider", answer: "reported", answeredAt: expect.any(String), ...LEFT } });
    expect((await rows(tripId))[0]).toMatchObject({ checkId: "d-left", side: "rider", answer: "ok", incidentId: id, ...LEFT });

    // The same request again and the same check again: nothing new, no new version.
    expect((await send(rider, tripId, "d-left", "ok", LEFT, key)).body).toEqual(res.body);
    expect((await send(rider, tripId, "d-left", "ok", LEFT)).body["incidentId"]).toBe(id);
    expect(await cases(tripId)).toHaveLength(1);
    expect((await cases(tripId))[0]!["version"]).toBe(1);
    // Never the alarm, never escalated.
    expect(await escalations(id)).toBe(0);
    await sim.advance(130);
    expect((await cases(tripId))[0]).toMatchObject({ alarm: false, status: "open", version: 1 });
    expect((await cases(tripId))[0]!["escalatedAt"]).toBeUndefined();
    // Solved: the same check sent once more opens no second case.
    await safety.post(`/admin/incidents/${id}/resolve`, { expectedVersion: 1, note: "Spoke with the rider" });
    expect((await send(rider, tripId, "d-left", "ok", LEFT)).status).toBe(200);
    expect(await cases(tripId)).toHaveLength(1);
  });

  it("wrong place from the driver's side opens a silent case too", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const res = await send(a, tripId, "d-wrong", "ok", { reasonCode: "wrong_place" });
    expect(res.status).toBe(200);
    const [only] = await cases(tripId);
    expect(only).toMatchObject({ incidentId: res.body["incidentId"], alarm: false, raisedBy: "driver", rideCheck: { by: "driver", answer: "reported", reasonCode: "wrong_place" } });
    expect(only!["rideCheck"]).not.toHaveProperty("note");
    expect(only!["rideCheck"]).not.toHaveProperty("answers");
  });

  it("the car broke down opens a silent case", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const res = await send(rider, tripId, "d-broke", "ok", { reasonCode: "car_broke_down", answers: [{ questionId: "car_safe_place", optionId: "yes" }] });
    const [only] = await cases(tripId);
    expect(only).toMatchObject({ incidentId: res.body["incidentId"], alarm: false, raisedBy: "rider", rideCheck: { answer: "reported", reasonCode: "car_broke_down", answers: [{ questionId: "car_safe_place", optionId: "yes" }] } });
    expect(await escalations(only!["incidentId"] as string)).toBe(0);
  });

  it("something else: a silent case only when the person wrote words, also when they come later on the same check", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    expect((await send(rider, tripId, "d-else", "ok", { reasonCode: "something_else" })).body["incidentId"]).toBeUndefined();
    expect((await send(rider, tripId, "d-else", "ok", { reasonCode: "something_else", note: "   " })).body["incidentId"]).toBeUndefined();
    expect(await cases(tripId)).toEqual([]);
    const res = await send(rider, tripId, "d-else", "ok", { reasonCode: "something_else", note: "He drives strangely" });
    const list = await cases(tripId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ incidentId: res.body["incidentId"], alarm: false, rideCheck: { answer: "reported", reasonCode: "something_else", note: "He drives strangely" } });
    expect(await escalations(list[0]!["incidentId"] as string)).toBe(0);
    await send(rider, tripId, "d-else", "ok", { reasonCode: "something_else", note: "He drives strangely" });
    expect(await cases(tripId)).toHaveLength(1);
  });

  it("the receipt says detailsStored only when details of this check are stored", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    expect((await send(rider, tripId, "s-1")).body).not.toHaveProperty("detailsStored");
    expect((await send(rider, tripId, "s-1", "ok")).body).not.toHaveProperty("detailsStored");
    expect((await send(rider, tripId, "s-1", "ok", { reasonCode: "Not A Code!" })).body).not.toHaveProperty("detailsStored");
    expect((await send(rider, tripId, "s-1", "ok", { reasonCode: "asked_for_route" })).body["detailsStored"]).toBe(true);
    expect((await send(rider, tripId, "s-1", "ok")).body["detailsStored"]).toBe(true);
    // Over the cap (5): the newest check answers for another one, so it never says these details are stored.
    for (let n = 2; n <= 5; n++) await send(rider, tripId, `s-${n}`, "ok", { reasonCode: "asked_for_route" });
    const over = await send(rider, tripId, "s-6", "ok", { reasonCode: "asked_to_stop" });
    expect(over.body["checkId"]).toBe("s-5");
    expect(over.body).not.toHaveProperty("detailsStored");
    // Without a row the words are kept only on the case they opened; a case with other words keeps those.
    expect((await send(rider, tripId, "s-7", "need_help", { reasonCode: "accident" })).body["detailsStored"]).toBe(true);
    expect((await send(rider, tripId, "s-8", "ok", LEFT)).body).not.toHaveProperty("detailsStored");
  });

  it("the driver's car problem, and a reason this server does not know: stored and in the admin's list, no case", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    expect((await send(rider, tripId, "d-car", "ok", { reasonCode: "asked_to_stop", note: "Smoke" })).body["incidentId"]).toBeUndefined();
    expect((await send(a, tripId, "d-problem", "ok", { reasonCode: "car_problem" })).body["incidentId"]).toBeUndefined();
    expect((await send(rider, tripId, "d-new", "ok", { reasonCode: "lost_in_tunnel_2" })).status).toBe(200);
    expect((await send(rider, tripId, "d-plain", "ok")).status).toBe(200);
    const list = await rows(tripId);
    expect(list.find((r) => r["checkId"] === "d-car")).toMatchObject({ answer: "ok", reasonCode: "asked_to_stop", note: "Smoke" });
    expect(list.find((r) => r["checkId"] === "d-new")).toMatchObject({ answer: "ok", reasonCode: "lost_in_tunnel_2" });
    const plain = list.find((r) => r["checkId"] === "d-plain")!;
    for (const k of ["reasonCode", "answers", "note"]) expect(plain).not.toHaveProperty(k);
    expect(await cases(tripId)).toEqual([]);
  });

  it("I need help carries the reason; the words from the close come onto the same case; a send without details changes none", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const res = await send(rider, tripId, "d-acc", "need_help", { reasonCode: "accident", answers: [{ questionId: "anyone_hurt", optionId: "yes" }] });
    const id = res.body["incidentId"] as string;
    expect((await cases(tripId))[0]).toMatchObject({ incidentId: id, alarm: true, rideCheck: { answer: "need_help", reasonCode: "accident", answers: [{ questionId: "anyone_hurt", optionId: "yes" }] } });
    // The close: the same check, now with the person's own words; the follow-up answers stay.
    expect((await send(rider, tripId, "d-acc", "ok", { reasonCode: "accident", note: "  My arm hurts  " })).body).toMatchObject({ answer: "need_help", incidentId: id });
    const after = (await cases(tripId))[0]!;
    expect(after).toMatchObject({ alarm: true, version: 2, rideCheck: { answer: "need_help", reasonCode: "accident", answers: [{ questionId: "anyone_hurt", optionId: "yes" }], note: "My arm hurts" } });
    await send(rider, tripId, "d-acc", "need_help");
    expect((await cases(tripId))[0]).toEqual(after);
    expect((await rows(tripId))[0]).toMatchObject({ answer: "need_help", reasonCode: "accident", note: "My arm hurts" });
    // Another reason on the same check: the newest details replace the old ones.
    await send(rider, tripId, "d-acc", "need_help", { reasonCode: "someone_hurt" });
    const other = (await cases(tripId))[0]!["rideCheck"] as Json;
    expect(other).toMatchObject({ reasonCode: "someone_hurt", answer: "need_help" });
    expect(other).not.toHaveProperty("answers");
    expect(other).not.toHaveProperty("note");
  });

  it("a silent case that then gets I need help rings and escalates, with the new reason", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const id = (await send(rider, tripId, "d-s1", "ok", LEFT)).body["incidentId"] as string;
    const help = await send(rider, tripId, "d-s1", "need_help", { reasonCode: "feel_unsafe" });
    expect(help.body).toMatchObject({ answer: "need_help", incidentId: id });
    expect(await cases(tripId)).toHaveLength(1);
    expect((await cases(tripId))[0]).toMatchObject({ incidentId: id, alarm: true, raisedBy: "rider", rideCheck: { answer: "need_help", reasonCode: "feel_unsafe" } });
    expect(await escalations(id)).toBe(1);
  });

  it("no answer first, then the report: the same case reads the report and stays silent", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    await send(rider, tripId, "d-late");
    await sim.advance(125);
    const [silent] = await cases(tripId);
    expect(silent).toMatchObject({ alarm: false, raisedBy: "system", rideCheck: { answer: "no_answer" } });
    expect((await send(rider, tripId, "d-late", "ok", LEFT)).body["incidentId"]).toBe(silent!["incidentId"]);
    expect(await cases(tripId)).toHaveLength(1);
    const now = (await cases(tripId))[0]!;
    expect(now).toMatchObject({ alarm: false, raisedBy: "rider", version: 2, rideCheck: { checkId: "d-late", answer: "reported", lateAnswer: "ok", shownAt: expect.any(String), ...LEFT } });
    expect(await escalations(now["incidentId"] as string)).toBe(0);
  });

  it("no answer first, then another reason: the case keeps No answer with the late OK and the reason", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    await send(rider, tripId, "d-late2");
    await sim.advance(125);
    await send(rider, tripId, "d-late2", "ok", { reasonCode: "asked_to_stop", note: "Needed a shop" });
    expect((await cases(tripId))[0]).toMatchObject({ alarm: false, rideCheck: { answer: "no_answer", lateAnswer: "ok", reasonCode: "asked_to_stop", note: "Needed a shop" } });
  });

  it("a no-answer case that already rings (the zone's noAnswerAlarm): a report keeps the alarm, I need help says who and why", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    await send(rider, tripId, "d-loud");
    await sim.advance(125);
    const id = (await cases(tripId))[0]!["incidentId"] as string;
    await sim.db.updateTable("incidents").set({ alarm: true }).where("incident_id", "=", id).execute();
    await send(rider, tripId, "d-loud", "ok", LEFT);
    expect((await cases(tripId))[0]).toMatchObject({ incidentId: id, alarm: true, rideCheck: { answer: "reported", reasonCode: "asked_to_leave" } });
    await send(a, tripId, "d-loud-help", "need_help", { reasonCode: "accident" });
    expect(await cases(tripId)).toHaveLength(1);
    expect((await cases(tripId))[0]).toMatchObject({ incidentId: id, alarm: true, raisedBy: "driver", rideCheck: { checkId: "d-loud-help", by: "driver", answer: "need_help", reasonCode: "accident" } });
  });

  it("a no-answer case the admin closed: the report that comes after it opens a case of its own", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    await send(rider, tripId, "d-closed");
    await sim.advance(125);
    const first = (await cases(tripId))[0]!;
    await safety.post(`/admin/incidents/${first["incidentId"]}/dismiss`, { expectedVersion: 1 });
    const res = await send(rider, tripId, "d-closed", "ok", LEFT);
    expect(res.body["incidentId"]).not.toBe(first["incidentId"]);
    expect(await cases(tripId)).toHaveLength(2);
    expect((await cases(tripId)).find((c) => c["incidentId"] === first["incidentId"])).toMatchObject({ status: "dismissed", rideCheck: { answer: "no_answer" } });
  });

  it("both sides report: one case, both in the list; a report never quiets an alarm", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const id = (await send(rider, tripId, "d-r", "ok", LEFT)).body["incidentId"];
    expect((await send(a, tripId, "d-d", "ok", { reasonCode: "wrong_place" })).body["incidentId"]).toBe(id);
    expect(await cases(tripId)).toHaveLength(1);
    expect((await cases(tripId))[0]).toMatchObject({ rideCheck: { checkId: "d-r", reasonCode: "asked_to_leave" } });
    expect((await rows(tripId)).map((r) => [r["side"], r["reasonCode"], r["incidentId"]]).sort()).toEqual([["driver", "wrong_place", id], ["rider", "asked_to_leave", id]]);
    await send(a, tripId, "d-help", "need_help", { reasonCode: "accident" });
    await send(rider, tripId, "d-r2", "ok", { reasonCode: "wrong_place" });
    expect(await cases(tripId)).toHaveLength(1);
    expect((await cases(tripId))[0]).toMatchObject({ alarm: true, rideCheck: { checkId: "d-help", answer: "need_help", reasonCode: "accident" } });
  });

  it("over the app-check cap no row is added, but a report and I need help still reach the case with their reason", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    for (let n = 0; n < 5; n++) await send(rider, tripId, `cap-${n}`, "ok");
    const plain = await send(rider, tripId, "cap-x", "ok", { reasonCode: "asked_for_route" });
    expect(plain.body).toMatchObject({ checkId: "cap-4" });
    const report = await send(rider, tripId, "cap-left", "ok", LEFT);
    expect(report.body).toMatchObject({ checkId: "cap-left", answer: "ok", incidentId: expect.stringMatching(/^inc_/) });
    expect((await cases(tripId))[0]).toMatchObject({ alarm: false, rideCheck: { checkId: "cap-left", answer: "reported", ...LEFT } });
    const help = await send(rider, tripId, "cap-help", "need_help", { reasonCode: "accident", note: "Help" });
    expect(help.body["incidentId"]).toBe(report.body["incidentId"]);
    expect((await cases(tripId))[0]).toMatchObject({ alarm: true, rideCheck: { checkId: "cap-help", answer: "need_help", reasonCode: "accident", note: "Help" } });
    expect(await rows(tripId)).toHaveLength(5);
  });
});

describe("ride check details: an answer is never lost, the words stay private", () => {
  it("details outside the limits never refuse I need help: a long note is cut, a bad part is left out", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const long = "\u{1F697}".repeat(300);
    const res = await send(rider, tripId, "bad-1", "need_help", { reasonCode: "Not A Code!", answers: [...Array.from({ length: 8 }, (_, i) => ({ questionId: `q_${i}`, optionId: "yes" })), "x"], note: long });
    expect(res.status).toBe(200);
    const rc = (await cases(tripId))[0]!["rideCheck"] as Json;
    expect(rc["answer"]).toBe("need_help");
    expect(rc).not.toHaveProperty("reasonCode");
    expect(rc["answers"]).toHaveLength(6);
    expect([...(rc["note"] as string)]).toHaveLength(280);
    for (const [n, details] of [{ reasonCode: "accident", note: "a\u0000b\ud800" }, null, "text", { reasonCode: 5, answers: "x", note: 9 }].entries()) {
      expect((await send(a, tripId, `bad-d${n}`, "need_help", details as never)).status, String(n)).toBe(200);
    }
    // The characters the database refuses are replaced, the words around them are stored.
    expect((await rows(tripId)).find((r) => r["checkId"] === "bad-d0")).toMatchObject({ reasonCode: "accident", note: "a b\u{FFFD}" });
  });

  it("an escalated case goes to every admin, the note only to those who may read cases", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const id = (await send(rider, tripId, "p-1", "need_help", { reasonCode: "accident", note: "Very private words" })).body["incidentId"];
    await sim.advance(125);
    const mine = (e: { data: Json }) => e.data["kind"] === "incident_escalated" && e.data["incident"]["incidentId"] === id;
    expect((await feeds.safety.waitFor(mine)).data["incident"]["rideCheck"]).toMatchObject({ reasonCode: "accident", note: "Very private words" });
    const everyone = (await feeds.finance.waitFor(mine)).data["incident"];
    expect(everyone["rideCheck"]).toMatchObject({ answer: "need_help", reasonCode: "accident" });
    expect(JSON.stringify(everyone)).not.toContain("private words");
    // The same on the polling page, with and without a cursor.
    for (const path of ["/admin/incidents/stream", "/admin/incidents/stream?after=1&limit=200"]) {
      const page = await finance.get(path);
      expect(JSON.stringify(page.body)).toContain(id);
      expect(JSON.stringify(page.body)).not.toContain("private words");
      expect(JSON.stringify((await safety.get(path)).body)).toContain("private words");
    }
    expect((await finance.get(`/admin/ride-checks?tripId=${tripId}`)).status).toBe(403);
    // Not in the admin alert, the audit rows, a notice or a stored trip event; not in what the other side sees.
    for (const table of ["admin_alerts_live", "admin_audit", "notifications", "trip_events", "admin_live_events"]) {
      const found = await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(table)} t WHERE t::text LIKE '%private words%'`.execute(sim.db);
      expect([table, found.rows[0]!.n]).toEqual([table, 0]);
    }
    expect(JSON.stringify((await a.get(`/trips/${tripId}`)).body)).not.toContain("private words");
  });

  it("the server log never holds the note", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(String(chunk)), done()) });
    const app = await buildApp({ env: sim.env, logger: { stream }, db: sim.db, clock: () => sim.clock.now });
    try {
      const post = (payload: Json) => app.inject({ method: "POST", url: `/api/v1/rider/trips/${tripId}/ride-check`, headers: { authorization: `Bearer ${rider.token}`, "idempotency-key": newKey("log") }, payload });
      const body = { checkId: "log-1", trigger: "long_stop", at: sim.clock.now.toISOString(), answer: "ok", details: { ...LEFT, note: "Secret bridge words" } };
      expect((await post(body)).statusCode).toBe(200);
      expect((await post({ ...body, trigger: "nope" })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
    expect(lines.join("")).toContain("ride-check");
    expect(lines.join("")).not.toContain("Secret bridge");
  });

  it("the erase of the account removes the person's words from the check, the case and its feed; the other side's stay", async () => {
    const { tripId } = await bookAndAccept(sim, rider, a);
    const one = (await send(rider, tripId, "e-r", "ok", { ...LEFT, note: "Rider words" })).body["incidentId"] as string;
    await safety.post(`/admin/incidents/${one}/resolve`, { expectedVersion: 1 });
    const two = (await send(a, tripId, "e-d", "need_help", { reasonCode: "accident", note: "Driver words" })).body["incidentId"] as string;
    await safety.post(`/admin/incidents/${two}/resolve`, { expectedVersion: 1 });
    await a.command(tripId, "cancel", { reasonCode: "car_problem" }).catch(() => undefined);
    // Every open case and ride of the rider ends, then 31 days pass after the request.
    await sim.db.updateTable("incidents").set({ status: "resolved" }).where("status", "in", ["open", "investigating"]).execute();
    await sim.db.updateTable("trips").set({ status: "cancelled_by_rider", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
    await sim.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    await sim.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 3, document: JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } }), published_at: sim.clock.now, published_by: null }).execute();
    await sim.db.updateTable("riders").set({ deletion_requested_at: sim.clock.now }).where("rider_id", "=", rider.id).execute();
    expect(await eraseDueAccounts(sim.db, new Date(sim.clock.now.getTime() + 31 * 86_400_000))).toEqual({ due: 1, erased: 1 });
    const holds = async (words: string) => {
      const out: Record<string, number> = {};
      for (const table of ["ride_checks", "incidents", "incident_events"]) out[table] = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(table)} t WHERE t::text LIKE ${`%${words}%`}`.execute(sim.db)).rows[0]!.n;
      return out;
    };
    expect(await holds("Rider words")).toEqual({ ride_checks: 0, incidents: 0, incident_events: 0 });
    expect(await holds("Left me by the bridge")).toEqual({ ride_checks: 0, incidents: 0, incident_events: 0 });
    const left = await holds("Driver words");
    expect(left["ride_checks"]).toBe(1);
    expect(left["incidents"]).toBe(1);
    expect(left["incident_events"]).toBeGreaterThan(0);
    // The reason stays (it is the safety case, not the person's words).
    expect((await sim.db.selectFrom("incidents").select("ride_check").where("incident_id", "=", one).executeTakeFirstOrThrow()).ride_check).toMatchObject({ answer: "reported", reasonCode: "asked_to_leave" });
  });
});
