import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { purgeOldMessages } from "../../src/trips/messages.js";
import { bookAndAccept, drive, fakeOsrm, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "./harness.js";

/**
 * contract.json#inAppCalls.signalling: call set-up data is relayed live to the two sides of the call and is not kept after
 * the call ends. The call's events stay, so the event numbers stay whole.
 */
let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let rider: Rider;
let a: Driver;
let b: Driver;
let owner: Admin;
let tripId = "";
beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  owner = await sim.owner();
  rider = await sim.rider(0);
  a = await sim.driver(1, null);
  b = await sim.driver(2, null);
}, 60_000);
afterAll(async () => {
  await sim?.stop();
  await osrm?.close();
});
const offline = async (d: Driver) => void (await sim.db.updateTable("drivers").set({ online_status: "offline" }).where("driver_id", "=", d.id).execute());
beforeEach(async () => {
  await sim.db.updateTable("trips").set({ status: "cancelled_by_admin" }).where("status", "not in", ["completed", "cancelled_by_admin"]).execute();
  await sim.db.updateTable("offers").set({ status: "withdrawn" }).where("status", "=", "open").execute();
  await offline(a);
  await offline(b);
  await sim.advance(5);
  await a.goOnline(PLACES.nearSergels);
  ({ tripId } = await bookAndAccept(sim, rider, a));
  await drive(a, tripId, "driver_to_pickup");
});

const candidate = (host: string) => ({ type: "ice", candidate: { candidate: `candidate:1 1 udp 1 ${host} 50001 typ host` } });
const ring = async (who: Rider | Driver) => {
  const res = await who.post(`/trips/${tripId}/call`, {});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body["callId"] as string;
};
const signal = async (who: Rider | Driver, callId: string, host: string) => expect((await who.post(`/calls/${callId}/signal`, candidate(host))).status).toBe(202);
const events = async (who: Rider | Driver | Admin) => (await who.get(`/trips/${tripId}/events?after=0&limit=500`)).body["items"] as Json[];
const signals = async (who: Rider | Driver | Admin) => (await events(who)).filter((e) => e["signal"]).map((e) => [e["signal"].callId, e["signal"].candidate.candidate.split(" ")[4]]);
const settle = () => new Promise((r) => setTimeout(r, 300));
const stored = async () => (await sim.db.selectFrom("trip_events").select(["kind", "call"]).where("trip_id", "=", tripId).where("kind", "=", "call_signal").execute()).map((r) => r.call !== null);
const liveCall = async () => {
  const callId = await ring(rider);
  await signal(rider, callId, "host-of-rider");
  expect((await a.post(`/calls/${callId}/answer`, {})).status).toBe(200);
  await signal(a, callId, "host-of-driver");
  return callId;
};

describe("call set-up data lives as long as its call", () => {
  it("N9 a stream that drops in the middle of a live call gets that call's signals again", async () => {
    const before = Math.max(...(await events(rider)).map((e) => e["sequence"] as number));
    const s = await sim.stream(`/trips/${tripId}/events?after=${before}`, a.token);
    const callId = await liveCall();
    await s.waitFor((e) => e.data["signal"]?.from === "driver");
    const again = await sim.stream(`/trips/${tripId}/events?after=${before}`, a.token);
    await again.waitFor((e) => e.data["signal"]?.from === "driver");
    for (const stream of [s, again]) {
      expect(stream.events.filter((e) => e.data["signal"]).map((e) => e.data["signal"].from)).toEqual(["rider", "driver"]);
      stream.close();
    }
    expect(await signals(rider)).toEqual([[callId, "host-of-rider"], [callId, "host-of-driver"]]);
  });

  it.each([["hung up", "hangup"], ["declined", "declined"], ["failed", "failed"]])("the call is %s: gone from every read and from the database, the events stay", async (_name, reason) => {
    const callId = await liveCall();
    expect((await rider.post(`/calls/${callId}/end`, { reason })).status).toBe(200);
    for (const who of [rider, a, owner]) expect(await signals(who)).toEqual([]);
    expect(await stored()).toEqual([false, false]);
    const list = await events(rider);
    expect(list.filter((e) => String(e["kind"]).startsWith("call_")).map((e) => e["kind"])).toEqual(["call_ringing", "call_signal", "call_answered", "call_signal", "call_ended"]);
    expect(list.map((e) => e["sequence"])).toEqual(list.map((_, i) => i + 1));
    const s = await sim.stream(`/trips/${tripId}/events?after=0`, a.token);
    await settle();
    s.close();
    expect(s.events.filter((e) => e.data["signal"])).toEqual([]);
    // N11: staff's call list is unchanged.
    const log = (await owner.get(`/admin/trips/${tripId}/calls`)).body["items"] as Json[];
    expect(log.map((c) => [c["callId"], c["state"], c["endedReason"]])).toEqual([[callId, "ended", reason]]);
  });

  it("N10 two calls on one ride: only the signals of the one that is live", async () => {
    const first = await liveCall();
    await a.post(`/calls/${first}/end`, { reason: "hangup" });
    const second = await ring(a);
    await signal(a, second, "host-second");
    for (const who of [rider, a]) expect(await signals(who)).toEqual([[second, "host-second"]]);
  });
});

/** Staff give the ride to driver B, who takes it from his own offer. */
async function toB() {
  await offline(a);
  const moved = await owner.tripCommand(tripId, "reassign", { expectedVersion: (await owner.trip(tripId))["version"], reasonCode: "admin_operational", note: "x" });
  expect(moved.status).toBe(200);
  await b.goOnline(PLACES.nearSergels);
  let offer: Json | undefined;
  for (let i = 0; i < 12 && !offer; i++) {
    await sim.tick();
    offer = await b.offerFor(tripId);
    if (!offer) await sim.advance(5);
  }
  expect((await b.accept(offer!)).status).toBe(200);
}
const callState = async (callId: string) => {
  const row = await sim.db.selectFrom("trip_calls").select(["state", "ended_reason"]).where("call_id", "=", callId).executeTakeFirstOrThrow();
  return [row.state, row.ended_reason];
};

describe("a call that is still going on when the ride changes driver", () => {
  it("is not the new driver's: he reads none of it and can neither answer, end nor signal it; the rider still can end it", async () => {
    const callId = await liveCall();
    await toB();
    const s = await sim.stream(`/trips/${tripId}/events?after=0`, b.token);
    await signal(rider, callId, "late-host-of-rider");
    for (const [path, body] of [["answer", {}], ["end", { reason: "hangup" }], ["signal", candidate("host-of-b")]] as const) {
      const res = await b.post(`/calls/${callId}/${path}`, body);
      expect([path, res.status, res.body["reason"]]).toEqual([path, 404, "call_not_found"]);
    }
    // A hidden event keeps its kind, number and time, nothing else.
    const hidden = (await events(b)).filter((e) => e["kind"] === "call_signal");
    expect(hidden.length).toBe(1);
    expect(Object.keys(hidden[0]!).sort()).toEqual(["eventId", "kind", "occurredAt", "sequence", "serverTime", "tripId", "version"]);
    expect((await rider.post(`/calls/${callId}/end`, { reason: "hangup" })).status).toBe(200);
    await settle();
    s.close();
    expect(JSON.stringify(s.events)).not.toContain("host-of");
    expect(JSON.stringify(await events(b))).not.toContain(callId);
    // His own call with the rider works.
    const own = await ring(b);
    await signal(b, own, "host-of-b");
    expect(await signals(b)).toEqual([[own, "host-of-b"]]);
  });

  it.each(["rider", "new driver"])("N15 the %s calls while the old call was never ended: it goes through, the old one is ended", async (from) => {
    const old = await liveCall();
    await toB();
    const mine = await ring(from === "rider" ? rider : b);
    expect(await callState(old)).toEqual(["ended", "hangup"]);
    expect((await events(rider)).filter((e) => e["kind"] === "call_ended").map((e) => e["call"].callId)).toEqual([old]);
    expect(await stored()).toEqual([false, false]);
    // The call of the present driver is never ended that way: a second start is still busy.
    const again = await rider.post(`/trips/${tripId}/call`, {});
    expect([again.status, again.body["reason"]]).toEqual([409, "call_busy"]);
    expect((await callState(mine))[0]).toBe("ringing");
  });

  it("N16 the old driver can no longer signal, answer or end the old call", async () => {
    const old = await liveCall();
    await toB();
    for (const [path, body] of [["signal", candidate("late-host-of-a")], ["answer", {}], ["end", { reason: "hangup" }]] as const) expect((await a.post(`/calls/${old}/${path}`, body)).status).toBe(404);
    expect(await stored()).toEqual([true, true]);
  });

  it("staff open the call list: the old call is ended there too; a call of the present driver is left alone", async () => {
    const old = await liveCall();
    const list = async () => ((await owner.get(`/admin/trips/${tripId}/calls`)).body["items"] as Json[]).map((c) => [c["callId"], c["state"]]);
    expect(await list()).toEqual([[old, "answered"]]);
    await toB();
    expect(await list()).toEqual([[old, "ended"]]);
  });
});

describe("the daily clean-up is the second lock", () => {
  const leaveOne = async (callId: string) =>
    void (await sim.db.updateTable("trip_events").set({ call: JSON.stringify({ callId, from: "rider", ...candidate("left-over") }) }).where("trip_id", "=", tripId).where("kind", "=", "call_signal").execute());
  const purge = (days: number) => sim.db.transaction().execute((trx) => purgeOldMessages(trx, new Date(sim.clock.now.getTime() + days * 86_400_000)));

  it("N13 a ride with a safety case: staff keep the chat, the call data goes all the same", async () => {
    expect((await rider.post(`/trips/${tripId}/messages`, { text: "kept with the case" })).status).toBe(201);
    const callId = await liveCall();
    await rider.post(`/calls/${callId}/end`, { reason: "hangup" });
    await leaveOne(callId);
    await sim.db.insertInto("incidents").values({ incident_id: "inc_setup_data_1", kind: "sos", severity: "high", status: "open", raised_by: "rider", zone_id: "Z001", trip_id: tripId, rider_id: rider.id, opened_at: sim.clock.now, updated_at: sim.clock.now } as never).execute();
    await purge(400);
    expect(await stored()).toEqual([false, false]);
    expect(((await owner.get(`/trips/${tripId}/messages`)).body["items"] as Json[]).map((m) => m["text"])).toEqual(["kept with the case"]);
  });

  it("N14 twice, and on two copies at once: the same end, no error; a live call is left alone", async () => {
    const over = await liveCall();
    await rider.post(`/calls/${over}/end`, { reason: "hangup" });
    await leaveOne(over);
    await Promise.all([purge(1), purge(1)]);
    await purge(1);
    expect(await stored()).toEqual([false, false]);
    const live = await ring(rider);
    await signal(rider, live, "host-live");
    await purge(1);
    expect(await signals(a)).toEqual([[live, "host-live"]]);
  });
});
