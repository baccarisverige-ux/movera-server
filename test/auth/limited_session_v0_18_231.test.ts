import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type { ProviderVerifier } from "../../src/auth/provider.js";
import { TEST_CODE } from "../../src/auth/service.js";
import { contract } from "../../src/contract/contract.js";
import { bookAndAccept, drive, fakeOsrm, newKey, PLACES, Sim, until, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";
import { BANK_DETAILS_OPS, contractOps, serverRoutes } from "../e2e/routeMatrix.js";

/**
 * Contract v0.18.231 (contract.json#riderModeration.limitedSession): a blocked rider may write to support inside the app
 * and nothing else; the ride he is in when he is blocked is not cut off. Plan job 19, S-contract step 4.
 */
const RULES = (contract as unknown as { riderModeration: { limitedSession: { open: string[]; limits: { maxOpenTickets: number; messagesPerDay: number }; runningRide: { open: string[] } } } }).riderModeration.limitedSession;
const REFUSED = [403, "account_suspended"];

let sim: Sim;
let osrm: Awaited<ReturnType<typeof fakeOsrm>>;
let copy: FastifyInstance;
let rider: Rider;
let other: Rider;
let driver: Driver;
let owner: Admin;

const google: ProviderVerifier = {
  provider: "google",
  verify: async (idToken) => ({ subject: idToken, email: undefined, firstName: undefined, lastName: undefined }),
};
const moderate = async (level: "none" | "warning" | "paused" | "banned", who: Rider = rider) => {
  const { version } = await sim.db.selectFrom("riders").select("version").where("rider_id", "=", who.id).executeTakeFirstOrThrow();
  const res = await owner.post(`/admin/riders/${who.id}/moderation`, { expectedVersion: version, level, reason: "Unpaid fees", ...(level === "paused" ? { pauseDays: 7 } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const answer = (r: { status: number; body: Json }) => [r.status, r.body["reason"]];
const post = async (path: string, body: Json, headers: Record<string, string> = {}) => {
  const r = await copy.inject({ method: "POST", url: `/api/v1${path}`, headers, payload: body });
  return { status: r.statusCode, body: r.body ? (r.json() as Json) : {} };
};
async function smsSignIn(phone: string, extra: Json = {}, headers: Record<string, string> = {}, appName = "rider") {
  const c = await post("/auth/otp/request", { phone, app: appName });
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  return post("/auth/otp/verify", { phone, sessionId: c.body["sessionId"], code: TEST_CODE, ...extra }, headers);
}
/** Turns Face ID on for a phone of the rider: its token. */
async function enrol(deviceId: string): Promise<string> {
  await rider.get("/rider/profile");
  const made = await rider.post("/auth/biometric/enroll", { deviceId, platform: "ios", kind: "face" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body["biometricToken"] as string;
}
const noTickets = async () => {
  await sql`DELETE FROM ticket_messages USING support_tickets t WHERE t.ticket_id = ticket_messages.ticket_id AND t.rider_id = ${rider.id}`.execute(sim.db);
  await sim.db.deleteFrom("support_tickets").where("rider_id", "=", rider.id).execute();
};
const get = (path: string, token: string) => sim.request("GET", path, token);

beforeAll(async () => {
  osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  sim = await Sim.start({ osrmUrl: osrm.url });
  copy = await buildApp({ env: sim.env, logger: false, db: sim.db, clock: () => sim.clock.now, hub: sim.hub, providers: { google } });
  rider = await sim.rider(0);
  other = await sim.rider(1);
  driver = await sim.driver(0);
  owner = await sim.owner();
});
afterAll(async () => {
  await copy.close();
  await sim.stop();
  await osrm.close();
});
afterEach(async () => {
  await moderate("none");
  await sim.advance(61);
});

describe("sign-in with limitedSession", () => {
  it("SMS: limited tokens for a paused or banned rider; without the field 403 as before; no change for others", async () => {
    for (const level of ["paused", "banned"] as const) {
      await moderate(level);
      for (const extra of [{}, { limitedSession: false }]) {
        const old = await smsSignIn(rider.login, extra);
        expect(answer(old)).toEqual(REFUSED);
        expect(old.body["projection"]).toMatchObject({ level, reason: "Unpaid fees" });
        await sim.advance(61);
      }
      const res = await smsSignIn(rider.login, { limitedSession: true });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ limited: true, actor: "rider", isNewRider: false });
      expect((await get("/support/topics", res.body["accessToken"])).status).toBe(200);
      expect(answer(await get("/promotions/mine", res.body["accessToken"]))).toEqual(REFUSED);
      await sim.advance(61);
    }
    const free = await smsSignIn(other.login, { limitedSession: true });
    expect(free.status).toBe(200);
    expect(free.body).not.toHaveProperty("limited");
    const d = await smsSignIn(driver.login, { limitedSession: true }, {}, "driver");
    expect(d.status).toBe(200);
    expect(d.body).not.toHaveProperty("limited");
    driver.session = { accessToken: d.body["accessToken"], refreshToken: d.body["refreshToken"] };
    expect((await smsSignIn(other.login, { limitedSession: "yes" })).status).toBe(400);
  });

  it("a wrong code is still a wrong code, and a closed account still answers account_closed", async () => {
    await moderate("banned");
    expect(answer(await smsSignIn(rider.login, { limitedSession: true, code: "0000" }))).toEqual([400, "invalid_otp_code"]);
    await sim.advance(61);
    await sim.db.updateTable("riders").set({ deletion_requested_at: sim.clock.now }).where("rider_id", "=", rider.id).execute();
    try {
      expect(answer(await smsSignIn(rider.login, { limitedSession: true }))).toEqual([403, "account_closed"]);
    } finally {
      await sim.db.updateTable("riders").set({ deletion_requested_at: null }).where("rider_id", "=", rider.id).execute();
    }
  });

  it("Apple / Google: a limited session for a linked blocked rider; a link token is not used up and links nothing", async () => {
    const need = await post("/auth/provider", { provider: "google", idToken: "g-limited", app: "rider", limitedSession: true });
    const linkToken = need.body["linkToken"] as string;
    expect(need.body["code"]).toBe("PHONE_REQUIRED");
    await moderate("banned");
    const viaPhone = await smsSignIn(rider.login, { limitedSession: true, linkToken });
    expect([viaPhone.status, viaPhone.body["limited"]]).toEqual([200, true]);
    expect(await sim.db.selectFrom("auth_provider_links").select("subject_id").where("provider_subject", "=", "g-limited").execute()).toEqual([]);
    await moderate("none");
    await sim.advance(61);
    expect((await smsSignIn(rider.login, { linkToken })).status).toBe(200);
    await moderate("banned");
    expect(answer(await post("/auth/provider", { provider: "google", idToken: "g-limited", app: "rider" }))).toEqual(REFUSED);
    const res = await post("/auth/provider", { provider: "google", idToken: "g-limited", app: "rider", limitedSession: true });
    expect([res.status, res.body["limited"]]).toEqual([200, true]);
  });

  it("Face ID: limited tokens; enrolling is refused; no other phone's Face ID is ended by it", async () => {
    const deviceId = `dev_${randomBytes(12).toString("hex")}`;
    const made = await rider.post("/auth/biometric/enroll", { deviceId, platform: "ios", kind: "face" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await moderate("banned");
    expect(answer(await post("/auth/biometric/refresh", { deviceId, biometricToken: made.body["biometricToken"] }))).toEqual(REFUSED);
    const res = await post("/auth/biometric/refresh", { deviceId, biometricToken: made.body["biometricToken"], limitedSession: true });
    expect([res.status, res.body["limited"], typeof res.body["biometricToken"]]).toEqual([200, true, "string"]);
    expect(answer(await sim.request("POST", "/auth/biometric/enroll", res.body["accessToken"], { deviceId, platform: "ios", kind: "face" }))).toEqual(REFUSED);
    await moderate("none");
    const back = await post("/auth/biometric/refresh", { deviceId, biometricToken: res.body["biometricToken"], limitedSession: true });
    expect(back.status).toBe(200);
    expect(back.body).not.toHaveProperty("limited");
  });

  it("a stolen phone: the SMS or Google sign-in of a blocked rider ends the other phones' Face ID like any sign-in; this phone's stays", async () => {
    const phone = () => `dev_${randomBytes(12).toString("hex")}`;
    const live = async () => (await sim.db.selectFrom("biometric_devices").select("device_id").where("subject_id", "=", rider.id).where("revoked_at", "is", null).execute()).map((r) => r.device_id);
    await sim.db.deleteFrom("biometric_devices").where("subject_id", "=", rider.id).execute();
    for (const by of ["sms", "google"] as const) {
      const [mine, stolen] = [phone(), phone()];
      const token = (await enrol(mine)) && (await enrol(stolen));
      expect((await live()).sort()).toEqual([mine, stolen].sort());
      await moderate("paused");
      const headers = { "x-movera-device": mine };
      const res = by === "sms" ? await smsSignIn(rider.login, { limitedSession: true }, headers) : await post("/auth/provider", { provider: "google", idToken: "g-limited", app: "rider", limitedSession: true }, headers);
      expect([res.status, res.body["limited"]], by).toEqual([200, true]);
      expect(await live(), by).toEqual([mine]);
      // Also after the block ends.
      await moderate("none");
      expect((await post("/auth/biometric/refresh", { deviceId: stolen, biometricToken: token, limitedSession: true })).status, by).toBe(401);
      await sim.db.deleteFrom("biometric_devices").where("subject_id", "=", rider.id).execute();
      await sim.advance(61);
    }
  });
});

describe("the server decides, on every request", () => {
  it("the closed list: every other rider route of the server is refused before it reads anything", async () => {
    // Read from the server and the contract, so a new route is refused until the contract opens it.
    // Contract 0.18.318 (contract.json#zones.ownNames): an admin call the contract copy does not list yet; remove it with the copy.
    // Contract 0.18.312 (contract.json#payoutById): an admin call the contract copy does not list yet; remove it with the copy.
    // v0.18.306: two routes of the admin panel. Remove them here when the contract copy has them.
    const ops = contractOps({
      ...BANK_DETAILS_OPS,
      "GET /admin/zones/names": { actors: ["admin"] },
      "GET /admin/payouts/:payoutId": { actors: ["admin"], permission: "finance.read" },
      "GET /admin/tickets/:ticketId/context": { actors: ["admin"], permission: "support.reply" },
      "GET /admin/tickets/:ticketId/context/reports": { actors: ["admin"], permission: "support.reply" },
      "POST /admin/tickets/:ticketId/note": { actors: ["admin"], permission: "support.reply" }, // v0.18.317
      "POST /support/tickets/:ticketId/solved": { actors: ["rider", "driver"] }, // 0.18.323, and the four of the admin
      "GET /admin/support/ai": { actors: ["admin"], permission: "settings.edit" },
      "PUT /admin/support/ai": { actors: ["admin"], permission: "settings.edit" },
      "POST /admin/support/ai/testers": { actors: ["admin"], permission: "settings.edit" },
      "POST /admin/support/ai/testers/remove": { actors: ["admin"], permission: "settings.edit" },
    });
    // 0.18.345: the solved route of 0.18.323 is read from the contract copy, as the server reads it (no hand-named line).
    expect(RULES.open).toContain("POST /support/tickets/{ticketId}/solved");
    const open = new Set([...RULES.open, ...RULES.runningRide.open.filter((r) => !r.includes("{"))].map((r) => r.replace(/\{(\w+)\}/g, ":$1")));
    await rider.get("/rider/profile"); // a token older than 15 minutes is refreshed first, like the app
    await moderate("banned");
    let refused = 0;
    for (const route of serverRoutes(sim)) {
      const op = ops.get(route);
      if (op?.public || op?.optionalAuth || !(op?.actors ?? ["rider"]).includes("rider")) continue;
      const [method, path] = route.split(" ") as [string, string];
      if (route === "POST /auth/sign-out") continue;
      const res = await sim.request(method, path.replace(/:\w+/g, "x1"), rider.token, {});
      if (open.has(route)) expect(res.body["reason"], route).not.toBe("account_suspended");
      else {
        expect(answer(res), route).toEqual(REFUSED);
        expect(res.body["projection"], route).toMatchObject({ level: "banned" });
        refused += 1;
      }
    }
    expect(open.has("GET /rider/trips/active")).toBe(true);
    expect(refused).toBeGreaterThan(50);
    expect((await get("/rider/profile", rider.token)).body).toMatchObject({ status: "suspended", moderation: { level: "banned" } });
  });

  it("blocked: the session he has is limited at once; block ended or pause over: a full one again, no new sign-in", async () => {
    expect((await rider.get("/promotions/mine")).status).toBe(200);
    await moderate("paused");
    expect(answer(await get("/promotions/mine", rider.token))).toEqual(REFUSED);
    const again = await sim.request("POST", "/auth/refresh", undefined, { refreshToken: rider.session.refreshToken }, { key: null });
    expect([again.status, again.body["limited"]]).toEqual([200, true]);
    rider.session = { accessToken: again.body["accessToken"], refreshToken: again.body["refreshToken"] };
    // The pause is over, the hourly sweep has not run yet.
    await sql`UPDATE riders SET moderation_until = ${sim.clock.now} WHERE rider_id = ${rider.id}`.execute(sim.db);
    expect((await get("/promotions/mine", rider.token)).status).toBe(200);
    await moderate("warning");
    expect((await get("/promotions/mine", rider.token)).status).toBe(200);
    const full = await sim.request("POST", "/auth/refresh", undefined, { refreshToken: rider.session.refreshToken }, { key: null });
    expect(full.body).not.toHaveProperty("limited");
    rider.session = { accessToken: full.body["accessToken"], refreshToken: full.body["refreshToken"] };
  });

  it("a block written by hand bites within 5 seconds; sign-out works", async () => {
    const extra = (await smsSignIn(rider.login)).body["accessToken"] as string;
    expect((await get("/promotions/mine", extra)).status).toBe(200);
    await sim.db.updateTable("riders").set({ status: "suspended", moderation_level: "banned" }).where("rider_id", "=", rider.id).execute();
    sim.clock.now = new Date(sim.clock.now.getTime() + 5000);
    expect(answer(await get("/promotions/mine", extra))).toEqual(REFUSED);
    expect((await sim.request("POST", "/auth/sign-out", extra, {})).status).toBe(204);
    expect((await get("/support/topics", extra)).status).toBe(401);
  });
});

describe("his open streams", () => {
  it.each(["paused", "banned"] as const)("end at once when he is %s, also on a session blocked on another copy; other people's stay open", async (level) => {
    // Like the app: a token older than 15 minutes is refreshed first.
    for (const who of [rider, other]) await who.get("/rider/profile");
    const mine = await sim.stream("/rider/config/stream?zoneId=Z001", rider.token);
    const theirs = await sim.stream("/rider/config/stream?zoneId=Z001", other.token);
    expect([mine.status, theirs.status]).toEqual([200, 200]);
    await moderate(level);
    expect(await until(() => mine.ended, 5000)).toBe(true);
    expect(theirs.ended).toBe(false);
    theirs.close();
    const again = await sim.stream("/rider/config/stream?zoneId=Z001", rider.token);
    expect(again.status).toBe(403);
  });
});

describe("support while blocked", () => {
  const open = (text: string) => rider.post("/support/tickets", { category: "help", subject: "Blocked", text });

  it("at most 3 open tickets, at most 20 messages in 24 hours; not for a rider who is not blocked", async () => {
    await noTickets();
    await moderate("banned");
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await open(`t${i}`);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      ids.push(r.body["ticketId"]);
    }
    // The same ticket sent again is still the first one, not a fourth.
    expect((await open("t0")).body["ticketId"]).toBe(ids[0]);
    expect(answer(await open("t3"))).toEqual([409, "support_ticket_limit"]);
    // A ticket Movera opened does not count; a solved one neither.
    await sim.db.updateTable("support_tickets").set({ origin: "movera", opened_by: "admin", visible_to_person: true }).where("ticket_id", "=", ids[0]!).execute();
    const third = await open("t4");
    expect(third.status).toBe(201);
    await sim.db.updateTable("support_tickets").set({ status: "resolved" }).where("ticket_id", "=", ids[1]!).execute();
    expect((await open("t5")).status).toBe(201);

    const id = third.body["ticketId"] as string;
    const say = (text: string) => rider.post(`/support/tickets/${id}/messages`, { text });
    for (let i = 5; i < 20; i += 1) expect((await say(`m${i}`)).status, `message ${i + 1}`).toBe(201);
    const res = await sim.request("POST", `/support/tickets/${id}/messages`, rider.token, { text: "one more" }, { key: newKey() });
    expect(answer(res)).toEqual([429, "support_message_limit"]);
    const wait = Number(res.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(23 * 3600);
    expect(wait).toBeLessThanOrEqual(24 * 3600);
    // The first text of a ticket is a message too.
    await sim.db.updateTable("support_tickets").set({ status: "resolved" }).where("rider_id", "=", rider.id).where("ticket_id", "!=", id).execute();
    expect(answer(await open("t6"))).toEqual([429, "support_message_limit"]);
    // One message is older than 24 hours: one more may be sent.
    await sql`UPDATE ticket_messages SET at = at - interval '25 hours' WHERE message_id = (SELECT m.message_id FROM ticket_messages m JOIN support_tickets t USING (ticket_id) WHERE t.rider_id = ${rider.id} AND m.sender = 'rider' ORDER BY m.at LIMIT 1)`.execute(sim.db);
    expect((await say("again")).status).toBe(201);
    expect(answer(await say("and again"))).toEqual([429, "support_message_limit"]);
    await moderate("none");
    expect((await say("free again")).status).toBe(201);
  });

  it("two messages at the same moment: only one takes the last place", async () => {
    await noTickets();
    await moderate("banned");
    const a = (await open("p1")).body["ticketId"] as string;
    const b = (await open("p2")).body["ticketId"] as string;
    for (let i = 2; i < 19; i += 1) expect((await rider.post(`/support/tickets/${a}/messages`, { text: `m${i}` })).status).toBe(201);
    const both = await Promise.all([a, b].map((t) => rider.post(`/support/tickets/${t}/messages`, { text: "last" })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 429]);
  });

  it("support sees that he is blocked, and the answer reaches his ticket", async () => {
    await noTickets();
    await moderate("banned");
    const id = (await open("why?")).body["ticketId"] as string;
    expect((await owner.get(`/admin/tickets/${id}`)).body["person"]).toMatchObject({ blocked: true });
    expect((await owner.post(`/admin/tickets/${id}/reply`, { text: "Because of the fees." })).status).toBe(200);
    expect(JSON.stringify((await rider.get(`/support/tickets/${id}`)).body)).toContain("Because of the fees.");
    expect((await rider.post("/push/devices", { token: "tok-limited-1", provider: "fcm", platform: "android" })).status).toBe(200);
  });
});

describe("the ride he is in", () => {
  it("keeps its stream, chat, call, PIN and SOS, for that ride only, and ends with the ride", async () => {
    await driver.goOnline(PLACES.nearSergels);
    const { tripId } = await bookAndAccept(sim, rider, driver, { pickup: PLACES.sergels });
    await drive(driver, tripId, "driver_to_pickup");
    const live = await rider.events(tripId);
    expect(live.status).toBe(200);
    await moderate("banned");
    // Contract 0.18.235: an app that starts again finds the ride.
    const active = await rider.get("/rider/trips/active");
    expect([active.status, active.body["tripId"], active.body["status"]]).toEqual([200, tripId, "driver_to_pickup"]);
    for (const path of [`/trips/${tripId}`, `/rides/${tripId}`, `/trips/${tripId}/events`, `/trips/${tripId}/messages`]) expect((await rider.get(path)).status, path).toBe(200);
    expect((await rider.get(`/trips/${tripId}/pin`)).body["reason"]).not.toBe("account_suspended");
    expect((await rider.post(`/trips/${tripId}/messages`, { text: "I am here" })).status).toBe(201);
    for (const path of [`/trips/${tripId}/call`, `/trips/${tripId}/end-early`, `/rider/trips/${tripId}/ride-check`]) expect((await rider.post(path, {})).body["reason"], path).not.toBe("account_suspended");
    expect((await rider.post(`/rider/trips/${tripId}/sos`, { at: sim.clock.now.toISOString() })).status).toBeLessThan(300);
    // Another route under the same ride, another ride, and a new ride stay closed.
    expect(answer(await rider.get(`/trips/${tripId}/receipt`))).toEqual(REFUSED);
    expect(answer(await rider.post(`/trips/${tripId}/rating`, { stars: 5 }))).toEqual(REFUSED);
    expect(answer(await rider.get("/trips/trp_other0000000000"))).toEqual(REFUSED);
    expect(answer(await rider.quote())).toEqual(REFUSED);

    await drive(driver, tripId, "in_trip");
    await live.reach("in_trip");
    expect(live.ended).toBe(false);
    await driver.moveTo(PLACES.medborgar);
    expect((await driver.command(tripId, "complete")).status).toBe(200);
    // The last news of the ride arrives, then the stream ends; now the ride is closed too.
    await live.reach("completed");
    expect(await until(() => live.ended, 5000)).toBe(true);
    expect(answer(await rider.get(`/trips/${tripId}`))).toEqual(REFUSED);
    // SAFETY: far from the destination, the driver has just ended the ride: SOS and the ride check still work.
    await sim.advance(60);
    const at = sim.clock.now.toISOString();
    const sos = await rider.post(`/rider/trips/${tripId}/sos`, { at });
    expect(sos.status, JSON.stringify(sos.body)).toBe(200);
    expect(answer(await rider.post(`/rider/trips/${tripId}/ride-check`, {}))).not.toEqual(REFUSED);
    // Their own ride only, and only as long as for any rider: the route's own time rule answers.
    await sql`UPDATE trips SET rider_id = ${other.id} WHERE trip_id = ${tripId}`.execute(sim.db);
    expect(answer(await rider.post(`/rider/trips/${tripId}/sos`, { at }))).toEqual(REFUSED);
    await sql`UPDATE trips SET rider_id = ${rider.id} WHERE trip_id = ${tripId}`.execute(sim.db);
    await sql`UPDATE trips SET ended_at = ended_at - interval '1 day' WHERE trip_id = ${tripId}`.execute(sim.db);
    const late = await rider.post(`/rider/trips/${tripId}/sos`, { at: sim.clock.now.toISOString() });
    expect([late.status, late.body["code"]]).toEqual([409, "invalid_transition"]);
    // No ride is going: 204, never 403.
    expect((await rider.get("/rider/trips/active")).status).toBe(204);
  });

  // Contract 0.18.245 (Fable 3, safety): what a rider needs DURING a ride. The list is written here on purpose: the server reads the contract.
  const RIDE_CALLS = [
    "POST /rider/trips/{tripId}/share", "GET /rider/trips/{tripId}/share", "DELETE /rider/trips/{tripId}/share",
    "POST /trips/{tripId}/keep-waiting", "GET /rider/trips/{tripId}/driver-profile", "GET /rider/trips/{tripId}/driver-photo",
    "PUT /trips/{tripId}/live-location", "POST /trips/{tripId}/on-the-way",
    "GET /trips/{tripId}/messages/options", "POST /trips/{tripId}/messages/translate", "GET /trips/{tripId}/path",
  ];
  /** Money, the route and the price, and what comes after a ride. */
  const STAYS_CLOSED = [
    "PATCH /trips/{tripId}", "POST /trips/{tripId}/route-quote", "POST /trips/{tripId}/route-change/withdraw",
    "POST /trips/{tripId}/raise-price", "POST /trips/{tripId}/upgrade-quote", "POST /trips/{tripId}/upgrade", "POST /trips/{tripId}/reschedule",
    "POST /trips/{tripId}/cancel-reason", "POST /trips/{tripId}/rating", "POST /trips/{tripId}/tip", "GET /trips/{tripId}/receipt", "GET /trips/{tripId}/invoice", "GET /trips/{tripId}/invoice.pdf",
  ];
  const ask = async (route: string, tripId: string, body: Json = {}): Promise<{ status: number; body: Json }> => {
    const [method, path] = route.split(" ") as [string, string];
    if (path.endsWith("/driver-photo")) {
      // The answer is a picture, not JSON.
      const res = await fetch(`${sim.base}${path.replace("{tripId}", tripId)}`, { headers: { authorization: `Bearer ${rider.token}` } });
      return { status: res.status, body: res.headers.get("content-type")?.startsWith("image/") ? {} : ((await res.json()) as Json) };
    }
    return sim.request(method, path.replace("{tripId}", tripId), rider.token, method === "GET" ? undefined : body);
  };

  it("0.18.245: the contract's list for a going ride is exactly the old calls and the new ones, and every one is a route of the server", () => {
    const before = ["GET /rider/trips/active", "GET /trips/{tripId}", "GET /rides/{rideId}", "GET /trips/{tripId}/events", "GET /trips/{tripId}/pin", "GET /trips/{tripId}/messages", "POST /trips/{tripId}/messages", "POST /trips/{tripId}/call", "POST /trips/{tripId}/cancel", "POST /rides/{rideId}/cancel", "POST /trips/{tripId}/end-early", "POST /rider/trips/{tripId}/sos", "POST /rider/trips/{tripId}/ride-check"];
    expect([...RULES.runningRide.open].sort()).toEqual([...before, ...RIDE_CALLS].sort());
    const served = new Set(serverRoutes(sim).map((r) => r.replace(/:\w+/g, "*")));
    for (const route of [...RIDE_CALLS, ...STAYS_CLOSED]) expect(served.has(route.replace(/\{\w+\}/g, "*")), route).toBe(true);
  });

  it("0.18.245: during the ride the new calls are open for their own ride, closed for another rider's, and closed when it has ended", async () => {
    const { tripId } = await rider.book();
    const { tripId: theirs } = await other.book();
    try {
      await sim.db.updateTable("trips").set({ driver_id: driver.id, status: "in_trip" }).where("trip_id", "=", tripId).execute();
      await moderate("banned");
      for (const route of RIDE_CALLS) {
        expect(answer(await ask(route, tripId)), route).not.toEqual(REFUSED);
        expect(answer(await ask(route, theirs)), `${route}, another rider's ride`).toEqual(REFUSED);
      }
      for (const route of STAYS_CLOSED) expect(answer(await ask(route, tripId)), route).toEqual(REFUSED);
      await sim.db.updateTable("trips").set({ status: "completed", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
      for (const route of [...RIDE_CALLS, ...STAYS_CLOSED]) expect(answer(await ask(route, tripId)), `${route}, the ride has ended`).toEqual(REFUSED);
    } finally {
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "in", [tripId, theirs]).execute();
    }
  });

  it("0.18.245: a blocked rider can share the ride with someone, see the link and stop it", async () => {
    const { tripId } = await rider.book();
    try {
      await sim.db.updateTable("trips").set({ driver_id: driver.id, status: "in_trip" }).where("trip_id", "=", tripId).execute();
      await moderate("paused");
      const made = await ask("POST /rider/trips/{tripId}/share", tripId);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect(made.body["url"]).toContain("/s/");
      const list = await ask("GET /rider/trips/{tripId}/share", tripId);
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).toContain(made.body["shareId"]);
      expect((await ask("DELETE /rider/trips/{tripId}/share", tripId)).status).toBe(204);
    } finally {
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "=", tripId).execute();
    }
  });

  it("0.18.246: the list of booked rides holds only their own that have not started, and is open only when asked for as such", async () => {
    const list = async (query: string) => rider.get(`/rider/trips${query}`);
    const ids = async (query: string) => {
      const res = await list(query);
      expect(res.status, `${query} ${JSON.stringify(res.body)}`).toBe(200);
      return (res.body["items"] as Json[]).map((i) => i["tripId"] as string);
    };
    const made: string[] = [];
    try {
      const shown: string[] = [];
      const booked = { kind: "scheduled", scheduled_at: new Date(sim.clock.now.getTime() + 86_400_000) } as const;
      const rows = [
        [{ ...booked, status: "requested" }, true],
        [{ ...booked, status: "searching" }, true],
        [{ ...booked, status: "offered" }, true],
        [{ ...booked, status: "accepted", reservation: JSON.stringify({ held: true }) }, true],
        [{ ...booked, status: "accepted", reservation: JSON.stringify({ held: false }) }, false],
        [{ ...booked, status: "driver_to_pickup" }, false],
        [{ ...booked, status: "completed", ended_at: sim.clock.now }, false],
        [{ ...booked, status: "cancelled_by_rider", ended_at: sim.clock.now }, false],
        [{ status: "completed", ended_at: sim.clock.now }, false],
      ] as const;
      // One ride at a time (v0.18.364): every ride is booked first, each parked as ended; their states are set after.
      for (const _ of rows) {
        const { tripId } = await rider.book();
        made.push(tripId);
        await sim.db.updateTable("trips").set({ status: "completed" }).where("trip_id", "=", tripId).execute();
      }
      for (const [i, [set, open]] of rows.entries()) {
        await sim.db.updateTable("trips").set(set).where("trip_id", "=", made[i]!).execute();
        if (open) shown.unshift(made[i]!);
      }
      const { tripId: theirs } = await other.book();
      made.push(theirs);
      await sim.db.updateTable("trips").set({ ...booked, status: "requested" }).where("trip_id", "=", theirs).execute();
      expect((await ids("?limit=50")).filter((id) => made.includes(id)), "not blocked: every ride of their own").toHaveLength(9);
      await moderate("banned");
      expect((await ids("?kind=scheduled")).sort()).toEqual([...shown].sort());
      // What more is asked only makes the list smaller.
      expect(await ids("?kind=scheduled&status=completed")).toEqual([]);
      expect(await ids("?kind=scheduled&status=requested&status=completed")).toHaveLength(1);
      expect(await ids("?kind=scheduled&limit=1")).toHaveLength(1);
      for (const query of ["", "?kind=live", "?status=requested", "?limit=50", "?kind=live&kind=scheduled", "?kind=scheduled&kind=live"]) expect(answer(await list(query)), query).toEqual(REFUSED);
      expect(answer(await other.get("/rider/trips")), "a rider who is not blocked").not.toEqual(REFUSED);
    } finally {
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "in", made).execute();
    }
  });

  it("0.18.246: the rider's own booked ride that has not started can be read and cancelled, nothing else", async () => {
    const booked = (RULES as unknown as { bookedRide: { open: string[] } }).bookedRide.open;
    const mine = ["GET /rides/{rideId}", "GET /trips/{tripId}", "POST /rides/{rideId}/cancel", "POST /trips/{tripId}/cancel"];
    expect([...booked].sort()).toEqual(mine);
    const { tripId } = await rider.book();
    const { tripId: theirs } = await other.book();
    const book = (id: string, set: Json) => sim.db.updateTable("trips").set({ kind: "scheduled", scheduled_at: new Date(sim.clock.now.getTime() + 5 * 3600_000), ...set } as never).where("trip_id", "=", id).execute();
    const run = (route: string, id: string, body: Json = {}) => ask(route.replace("{rideId}", "{tripId}"), id, body);
    try {
      await book(theirs, { status: "requested" });
      await moderate("banned");
      const states: [string, Json][] = [
        ["requested", { status: "requested", driver_id: null }], ["searching", { status: "searching", driver_id: null }], ["offered", { status: "offered", driver_id: null }],
        ["held by a driver", { status: "accepted", driver_id: driver.id, reservation: JSON.stringify({ held: true }) }],
      ];
      for (const [name, set] of states) {
        await book(tripId, set);
        for (const route of mine.filter((r) => r.startsWith("GET"))) {
          expect((await run(route, tripId)).status, `${name}: ${route}`).toBe(200);
          expect(answer(await run(route, theirs)), `${name}: ${route}, another rider's ride`).toEqual(REFUSED);
        }
        // Without a body the cancel is a bad request: the rider got in, and the ride stays for the next state.
        for (const route of mine.filter((r) => r.startsWith("POST"))) {
          expect((await run(route, tripId, { expectedVersion: "x" })).status, `${name}: ${route}`).toBe(400);
          expect(answer(await run(route, theirs)), `${name}: ${route}, another rider's ride`).toEqual(REFUSED);
        }
        const closed = [...new Set([...RULES.runningRide.open, ...STAYS_CLOSED])].filter((r) => r.includes("{") && !mine.includes(r) && !/\/(sos|ride-check)$/.test(r));
        for (const route of closed) expect(answer(await run(route, tripId)), `${name}: ${route}`).toEqual(REFUSED);
      }
      // A booked ride that has ended: closed.
      for (const status of ["completed", "cancelled_by_rider", "expired", "draft"]) {
        await book(tripId, { status, driver_id: null });
        for (const route of mine) expect(answer(await run(route, tripId)), `${status}: ${route}`).toEqual(REFUSED);
      }
      // The real cancel, by the normal rules.
      await book(tripId, { status: "requested", driver_id: null, reservation: null });
      const { version } = await sim.db.selectFrom("trips").select("version").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
      const done = await run("POST /trips/{tripId}/cancel", tripId, { expectedVersion: version, reasonCode: "plans_changed" });
      expect([done.status, done.body["status"]], JSON.stringify(done.body)).toEqual([200, "cancelled_by_rider"]);
      expect(answer(await run("GET /trips/{tripId}", tripId))).toEqual(REFUSED);
    } finally {
      await sim.db.updateTable("trips").set({ status: "cancelled_by_admin", ended_at: sim.clock.now }).where("trip_id", "in", [tripId, theirs]).execute();
    }
  });

  it("a search he started goes on and can be stopped; a booked ride counts only when the driver is on the way", async () => {
    const { tripId } = await rider.book();
    await moderate("banned");
    expect((await rider.get(`/trips/${tripId}`)).status).toBe(200);
    const set = (v: Json) => sim.db.updateTable("trips").set(v as never).where("trip_id", "=", tripId).execute();
    const before = await sim.db.selectFrom("trips").select(["kind", "status", "reservation"]).where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const at = new Date(sim.clock.now.getTime() + 3600_000);
    for (const [status, held, open] of [["searching", false, false], ["accepted", true, false], ["accepted", false, true], ["driver_to_pickup", false, true], ["in_trip", false, true]] as const) {
      // A driver who set off leaves this step in the ride's log.
      if (status === "driver_to_pickup") await sql`UPDATE trip_events SET projection = jsonb_set(projection, '{status}', '"driver_to_pickup"') WHERE trip_id = ${tripId}`.execute(sim.db);
      await set({ kind: "scheduled", scheduled_at: at, status, reservation: JSON.stringify({ held }) });
      expect((await rider.get(`/trips/${tripId}/messages`)).body["reason"] === "account_suspended", `${status} held ${held}`).toBe(!open);
      const active = await rider.get("/rider/trips/active");
      expect([active.status, active.body["tripId"]], `active, ${status} held ${held}`).toEqual(open ? [200, tripId] : [204, undefined]);
    }
    await set({ kind: before.kind, scheduled_at: null, status: before.status, reservation: before.reservation === null ? null : JSON.stringify(before.reservation) });
    const trip = (await rider.get(`/trips/${tripId}`)).body;
    expect((await rider.post(`/trips/${tripId}/cancel`, { expectedVersion: trip["version"], reasonCode: "plans_changed" })).status).toBe(200);
    expect(answer(await rider.get(`/trips/${tripId}`))).toEqual(REFUSED);
  });
});
