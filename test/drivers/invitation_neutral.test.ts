import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { attachInvitesToNewDriver } from "../../src/drivers/invitations.js";
import type { SmsMessage } from "../../src/sms/sms.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, recordVatAnswer, signup } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * An invited number tells the fleet's owner nothing: POST /driver/fleet/invite answers every number with the same 201.
 * Whether the number has an account, is a fleet's owner, is in another fleet or belongs to another country is never in
 * the answer, in the owner's lists, or in the time the answer takes. Support sees the reason (cannotAccept, admins only).
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-10-26T09:00:00Z") };
type Headers = Record<string, string>;
let owner: Headers, admin: { headers: Headers; adminId: string };
let fleetId: string;
const sent: SmsMessage[] = [];
let hold: Promise<void> | null = null;
const sms = { name: "fake", send: async (m: SmsMessage) => { if (hold) await hold; sent.push(m); return "ref"; } };

const KINDS = ["no_account", "can_join", "other_fleet", "other_country", "fleet_account"] as const;
type Kind = (typeof KINDS)[number];
const phones = {} as Record<Kind, string>;
const ids = {} as Record<Kind, string>;

const driver = async (set: Record<string, unknown>) => {
  const id = await insertDriver(database.db);
  await database.db.updateTable("drivers").set({ account_type: "driver", country: "SE", zone_ids: ["Z001"], ...set } as never).where("driver_id", "=", id).execute();
  return { id, phone: (await database.db.selectFrom("drivers").select("phone").where("driver_id", "=", id).executeTakeFirstOrThrow()).phone };
};
const invite = (phone: string) => call(app, "POST", "/driver/fleet/invite", owner, { phone });
const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); };
const noticesOf = (id: string) => database.db.selectFrom("notifications").select(["title", "body"]).where("subject_id", "=", id).execute();
const adminInvitations = async () => (await call(app, "GET", `/admin/fleets/${fleetId}`, admin.headers)).json().invitations as Array<Record<string, unknown>>;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock, { sms } as never);
  owner = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  admin = await adminSession(app, database.db, "super", { now: clock.now });
  await call(app, "POST", "/driver/onboarding", owner, signup({ firstName: "Olle", lastName: "Owner", dateOfBirth: "1985-03-12", email: "olle@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "fleet", termsAccepted: true, company: { name: "Test Taxi AB", orgNumber: "556677-8899", address: "Gatan 1" } } as never));
  const fleet = (await call(app, "GET", "/driver/fleet", owner)).json().fleet;
  fleetId = fleet.fleetId;
  expect((await call(app, "POST", "/driver/vehicles", owner, { make: "Volvo", model: "V60", color: "Black", seats: 4, year: 2022, plate: "FNC 300", fuel: "hybrid" })).statusCode).toBe(201);
  await recordVatAnswer(database.db, fleetId);
  expect((await call(app, "POST", `/admin/fleets/${fleetId}/review`, admin.headers, { expectedVersion: fleet.version, decision: "approved" })).statusCode).toBe(200);
  const boss = await driver({ account_type: "fleet" });
  await database.db.insertInto("fleets").values({ fleet_id: "flt_other", name: "Other Taxi", org_number: "556677-0000", country: "SE", city_id: "stockholm_lan", zone_id: "Z001", owner_driver_id: boss.id, status: "approved", code: "MV-TNF27" }).execute();
  await database.db.updateTable("drivers").set({ fleet_id: "flt_other" }).where("driver_id", "=", boss.id).execute();
  const made = { can_join: await driver({}), other_fleet: await driver({ fleet_id: "flt_other" }), other_country: await driver({ country: "FR", zone_ids: [] }), fleet_account: boss };
  for (const [kind, d] of Object.entries(made)) { phones[kind as Kind] = d.phone; ids[kind as Kind] = d.id; }
  phones.no_account = "+46739999999";
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  hold = null;
  await database.db.deleteFrom("fleet_invitations").execute();
  await database.db.deleteFrom("notifications").execute();
  await database.db.deleteFrom("sms_outbox").execute();
  sent.length = 0;
});

describe("an invited number tells the owner nothing", () => {
  it("the five kinds of number get the same answer, and the same row in both of the owner's lists", async () => {
    const plain = (v: Record<string, unknown>) => JSON.stringify({ ...v, invitationId: "x", phone: "x" });
    const answers = [];
    for (const kind of KINDS) {
      const res = await invite(phones[kind]);
      expect(res.statusCode, `${kind} ${res.body}`).toBe(201);
      expect(res.json()).toMatchObject({ status: "pending", phone: phones[kind], direction: "owner_invite" });
      answers.push(plain(res.json()));
    }
    expect(new Set(answers).size).toBe(1);
    for (const items of [(await call(app, "GET", "/driver/fleet/invitations", owner)).json().items, (await call(app, "GET", "/driver/fleet", owner)).json().invitations]) {
      expect(items).toHaveLength(5);
      expect(new Set(items.map(plain))).toEqual(new Set(answers));
    }
  });

  it("a second invite of the same number is invite_pending for every kind", async () => {
    for (const kind of KINDS) {
      await invite(phones[kind]);
      const twice = await invite(phones[kind]);
      expect([twice.statusCode, twice.json().reason], kind).toEqual([409, "invite_pending"]);
      expect(twice.json().projection, kind).not.toHaveProperty("cannotAccept");
    }
  });

  it("a driver of another country and a fleet's owner get no notice, no SMS and no invitation; the others are told", async () => {
    for (const kind of KINDS) await invite(phones[kind]);
    await until(() => sent.length >= 3);
    await new Promise((r) => setTimeout(r, 60));
    expect(sent.map((m) => m.phone).sort()).toEqual([phones.no_account, phones.can_join, phones.other_fleet].sort());
    expect((await database.db.selectFrom("sms_outbox").select("phone").where("status", "=", "sent").execute()).length).toBe(3);
    for (const kind of ["can_join", "other_fleet"] as const) expect(await noticesOf(ids[kind]), kind).toHaveLength(1);
    for (const kind of ["other_country", "fleet_account"] as const) {
      expect(await noticesOf(ids[kind]), kind).toEqual([]);
      expect(await database.db.selectFrom("fleet_invitations").select("invitation_id").where("driver_id", "=", ids[kind]).execute(), kind).toEqual([]);
    }
  });

  it("the answer never waits for the SMS company, so its time tells nothing", async () => {
    let free = () => {};
    hold = new Promise((r) => { free = r; });
    try {
      const res = await Promise.race([invite(phones.can_join), new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
      expect(res?.statusCode).toBe(201);
      expect(sent).toEqual([]);
    } finally {
      free();
    }
    await until(() => sent.length === 1);
    expect(sent.map((m) => m.phone)).toEqual([phones.can_join]);
  });

  it("the same request sent twice sends one SMS", async () => {
    const once = { ...owner, "idempotency-key": "invite-neutral-replay-1" };
    const send = () => app.inject({ method: "POST", url: "/api/v1/driver/fleet/invite", headers: once, payload: { phone: phones.can_join } });
    const [first, again] = [await send(), await send()];
    expect(again.json()).toEqual(first.json());
    await until(() => sent.length === 1);
    await new Promise((r) => setTimeout(r, 60));
    expect(sent).toHaveLength(1);
  });

  it("a driver who asked first and has moved to another country since: the same neutral answer", async () => {
    const mover = await driver({});
    await database.db.insertInto("fleet_invitations").values({ invitation_id: "inv_mover", fleet_id: fleetId, direction: "driver_request", driver_id: mover.id, phone: null, expires_at: new Date(clock.now.getTime() + 86400_000), created_at: clock.now, updated_at: clock.now }).execute();
    await database.db.updateTable("drivers").set({ country: "FR", zone_ids: [] }).where("driver_id", "=", mover.id).execute();
    const res = await invite(mover.phone);
    expect([res.statusCode, res.json().status, res.json().direction]).toEqual([201, "pending", "owner_invite"]);
  });

  it("a driver who has not picked a country yet is told: he can still pick this one", async () => {
    const fresh = await driver({ country: null, zone_ids: [] });
    expect((await invite(fresh.phone)).statusCode).toBe(201);
    expect(await noticesOf(fresh.id)).toHaveLength(1);
    expect((await adminInvitations())[0]).not.toHaveProperty("cannotAccept");
  });

  it("the owner's own facts are still said: his number, his own driver", async () => {
    const mine = await driver({ fleet_id: fleetId });
    expect((await invite(TEST_PHONES[0]!)).json().reason).toBe("own_phone");
    expect((await invite(mine.phone)).json().reason).toBe("already_in_fleet");
  });
});

describe("support sees why an invitation cannot be accepted", () => {
  it("cannotAccept names the reason, for admins only", async () => {
    for (const kind of KINDS) await invite(phones[kind]);
    const reasons = Object.fromEntries((await adminInvitations()).map((i) => [i["phone"], i["cannotAccept"] ?? null]));
    expect(reasons).toEqual({ [phones.no_account]: null, [phones.can_join]: null, [phones.other_fleet]: "other_fleet", [phones.other_country]: "other_country", [phones.fleet_account]: "fleet_account" });
    for (const path of ["/driver/fleet/invitations", "/driver/fleet"]) expect((await call(app, "GET", path, owner)).body).not.toContain("cannotAccept");
  });

  it("an admin who accepts one is told the true reason, not that the number has no account", async () => {
    for (const [kind, reason] of [["other_country", "fleet_other_country"], ["fleet_account", "fleet_account"], ["no_account", "driver_not_signed_up"]] as const) {
      const { invitationId } = (await invite(phones[kind])).json();
      expect((await call(app, "POST", `/admin/fleets/${fleetId}/invitations/${invitationId}/accept`, admin.headers)).json().reason, kind).toBe(reason);
    }
  });

  it("an invitation saved unlinked whose driver could join now: the admin is not told the number has no account", async () => {
    // Saved unlinked (another country, nobody told); then his country is set to this fleet's: nothing is in the way any more.
    const { invitationId } = (await invite(phones.other_country)).json();
    await database.db.updateTable("drivers").set({ country: "SE", zone_ids: ["Z001"] }).where("driver_id", "=", ids.other_country).execute();
    try {
      const res = await call(app, "POST", `/admin/fleets/${fleetId}/invitations/${invitationId}/accept`, admin.headers);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: "conflict", reason: "invitation_not_linked", message: "This invitation can no longer be accepted: it was sent when the driver could not join this fleet. The fleet's owner must invite the driver again." });
      expect(res.body).not.toContain("no account");
      // Nothing changed: still pending, no driver linked, nothing told.
      expect(await database.db.selectFrom("fleet_invitations").select(["status", "driver_id"]).where("invitation_id", "=", invitationId).executeTakeFirstOrThrow()).toEqual({ status: "pending", driver_id: null });
      expect(await noticesOf(ids.other_country)).toEqual([]);
      // The fleet's owner reads the same row as for any number.
      for (const path of ["/driver/fleet/invitations", "/driver/fleet"]) expect((await call(app, "GET", path, owner)).body).not.toContain("invitation_not_linked");
    } finally {
      await database.db.updateTable("drivers").set({ country: "FR", zone_ids: [] }).where("driver_id", "=", ids.other_country).execute();
    }
  });
});

describe("an invitation nobody answered", () => {
  it("stays in the owner's lists as expired for 30 days, the same for every kind of number; the admin and the driver see only open ones", async () => {
    for (const kind of KINDS) await invite(phones[kind]);
    const move = (days: number) => database.db.updateTable("fleet_invitations").set({ created_at: new Date(clock.now.getTime() - (days + 7) * 86400_000), expires_at: new Date(clock.now.getTime() - days * 86400_000) }).execute();
    const lists = async () => [(await call(app, "GET", "/driver/fleet/invitations", owner)).json().items, (await call(app, "GET", "/driver/fleet", owner)).json().invitations] as Array<Array<Record<string, unknown>>>;
    await move(29);
    for (const items of await lists()) {
      expect(items.map((i) => i["phone"]).sort()).toEqual(KINDS.map((k) => phones[k]).sort());
      expect(new Set(items.map((i) => JSON.stringify({ ...i, invitationId: "x", phone: "x" }))).size).toBe(1);
      expect(items[0]).toMatchObject({ status: "expired" });
    }
    expect(await adminInvitations()).toEqual([]);
    expect((await call(app, "POST", "/driver/fleet/invite", owner, { phone: phones.other_country })).statusCode).toBe(201);
    await database.db.deleteFrom("fleet_invitations").where("status", "=", "pending").where("expires_at", ">", clock.now).execute();
    await move(31);
    for (const items of await lists()) expect(items).toEqual([]);
  });

  it("a driver's own request that ran out is not listed: only what the owner sent", async () => {
    await database.db.insertInto("fleet_invitations").values({ invitation_id: "inv_old_request", fleet_id: fleetId, direction: "driver_request", driver_id: ids.can_join, phone: null, expires_at: new Date(clock.now.getTime() - 86400_000), created_at: new Date(clock.now.getTime() - 8 * 86400_000), updated_at: clock.now }).execute();
    expect((await call(app, "GET", "/driver/fleet/invitations", owner)).json().items).toEqual([]);
  });
});

describe("the invited driver joins another fleet, or starts one", () => {
  const FAR = new Date("2026-11-20T09:00:00Z");
  const ownerRow = async () => (await call(app, "GET", "/driver/fleet/invitations", owner)).json().items as Array<Record<string, unknown>>;
  const signUp = async (phone: string, first: string) => {
    const session = await signIn(app, phone, "driver");
    const id = (await call(app, "POST", "/driver/onboarding", session.headers, signup({ firstName: first, lastName: "Ek", dateOfBirth: "1985-03-12", email: `${first}@example.se`, country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "driver", termsAccepted: true } as never))).json().driverId as string;
    return { headers: session.headers, id };
  };
  const checkGone = async (who: { headers: Headers; id: string }, invitationId: string, before: unknown, why: string, refusal: string) => {
    // The owner reads the very same row as before, until its normal end; then it is expired like every other.
    expect(await ownerRow()).toEqual([before]);
    expect((await call(app, "GET", "/driver/fleet", owner)).json().invitations).toEqual([before]);
    expect((await adminInvitations())[0]).toMatchObject({ invitationId, status: "pending", cannotAccept: why });
    expect((await call(app, "POST", `/admin/fleets/${fleetId}/invitations/${invitationId}/accept`, admin.headers)).json().reason).toBe(refusal);
    // The driver neither sees it nor can answer it.
    expect(JSON.stringify((await call(app, "GET", "/driver/fleet/invitations", who.headers)).json())).not.toContain(invitationId);
    for (const answer of ["accept", "decline"]) expect((await call(app, "POST", `/driver/fleet/invitations/${invitationId}/${answer}`, who.headers)).statusCode).toBe(403);
    const now = clock.now;
    clock.now = new Date(now.getTime() + 7 * 86400_000 + 1000);
    owner = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
    expect(await ownerRow()).toEqual([{ ...(before as object), status: "expired" }]);
    clock.now = now;
    owner = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  };

  it("joins another fleet: the owner's row does not change, the driver no longer has it", async () => {
    const who = await signUp(TEST_PHONES[3]!, "Cia");
    const invitationId = (await invite(TEST_PHONES[3]!)).json().invitationId as string;
    const [before] = await ownerRow();
    await database.db.insertInto("fleet_invitations").values({ invitation_id: "inv_theirs", fleet_id: "flt_other", direction: "owner_invite", driver_id: who.id, phone: TEST_PHONES[3]!, expires_at: FAR, created_at: clock.now, updated_at: clock.now }).execute();
    expect((await call(app, "POST", "/driver/fleet/invitations/inv_theirs/accept", who.headers)).statusCode).toBe(200);
    await checkGone(who, invitationId, before, "other_fleet", "already_in_fleet");
    // Out of that fleet again before the invitation ran out: it stays closed, and support reads why.
    expect((await call(app, "POST", "/driver/fleet/leave", who.headers)).statusCode).toBe(200);
    await checkGone(who, invitationId, before, "joined_other_fleet_since", "joined_other_fleet_since");
    // Also when the number is no longer the driver's; and a new account with that number does not get the closed one.
    await database.db.updateTable("drivers").set({ phone: "+46738111111" }).where("driver_id", "=", who.id).execute();
    expect((await adminInvitations())[0]).toMatchObject({ invitationId, cannotAccept: "joined_other_fleet_since" });
    await database.db.transaction().execute((trx) => attachInvitesToNewDriver(trx, ids.can_join, TEST_PHONES[3]!, clock.now));
    expect((await database.db.selectFrom("fleet_invitations").select("driver_id").where("invitation_id", "=", invitationId).executeTakeFirstOrThrow()).driver_id).toBeNull();
  });

  it("a number without an account is never called closed", async () => {
    await invite(phones.no_account);
    expect((await adminInvitations())[0]).not.toHaveProperty("cannotAccept");
  });

  it("starts an own fleet: the same", async () => {
    const who = await signUp(TEST_PHONES[4]!, "Dan");
    const invitationId = (await invite(TEST_PHONES[4]!)).json().invitationId as string;
    const [before] = await ownerRow();
    const { version } = (await call(app, "GET", "/driver/profile", who.headers)).json();
    expect((await call(app, "POST", "/driver/fleet/start-company", who.headers, { expectedVersion: version, company: { name: "Dans Taxi AB", orgNumber: "556611-2222", address: "Gatan 2" } })).statusCode).toBe(200);
    await checkGone(who, invitationId, before, "fleet_account", "fleet_account");
  });

  it("the driver's own request to another fleet is still closed, and so is a second row of the fleet that was joined", async () => {
    const who = await signUp(TEST_PHONES[5]!, "Eli");
    const row = (id: string, fleet: string, direction: "owner_invite" | "driver_request") => ({ invitation_id: id, fleet_id: fleet, direction, driver_id: who.id, phone: direction === "owner_invite" ? TEST_PHONES[5]! : null, expires_at: FAR, created_at: clock.now, updated_at: clock.now });
    await database.db.insertInto("fleet_invitations").values([row("inv_join", "flt_other", "owner_invite"), row("inv_join_2", "flt_other", "owner_invite"), row("inv_ask", fleetId, "driver_request")]).execute();
    expect((await call(app, "POST", "/driver/fleet/invitations/inv_join/accept", who.headers)).statusCode).toBe(200);
    const rows = await database.db.selectFrom("fleet_invitations").select(["invitation_id", "status"]).orderBy("invitation_id").execute();
    expect(rows).toEqual([{ invitation_id: "inv_ask", status: "cancelled" }, { invitation_id: "inv_join", status: "accepted" }, { invitation_id: "inv_join_2", status: "cancelled" }]);
  });
});

describe("20 invitations in 24 hours for one fleet", () => {
  it("the 21st is refused, the same for every kind of number; a day later it works again", async () => {
    for (let i = 0; i < 20; i++) expect((await invite(`+4673800${String(i).padStart(4, "0")}`)).statusCode).toBe(201);
    const refused = [];
    for (const kind of KINDS) {
      const res = await invite(phones[kind]);
      // ANSWERS-F 18:02: the wait is the Retry-After header (contract errors.shape has no retryAfterSeconds in the body).
      expect(Number(res.headers["retry-after"]), kind).toBeGreaterThan(0);
      const { requestId: _id, ...body } = res.json();
      refused.push(JSON.stringify(body));
      expect(body).toMatchObject({ code: "rate_limited", reason: "fleet_invite_limit", details: ["max=20"], message: "This fleet has sent 20 invitations in the last 24 hours. Try again later." });
    }
    expect(new Set(refused).size).toBe(1);
    const at = clock.now;
    clock.now = new Date(at.getTime() + 24 * 3600_000 + 1000);
    owner = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
    expect((await invite(phones.can_join)).statusCode).toBe(201);
    clock.now = at;
    owner = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  });
});

describe("no number saved on the invitation", () => {
  const bare = () => database.db.insertInto("fleet_invitations").values({ invitation_id: "inv_bare", fleet_id: fleetId, direction: "owner_invite", driver_id: ids.can_join, phone: null, expires_at: new Date(clock.now.getTime() + 86400_000), created_at: clock.now, updated_at: clock.now }).execute();
  const ownerNotice = async () => (await call(app, "GET", "/notifications", owner)).json().items[0].body as string;

  it("Movera withdraws it: a whole sentence, never 'the invitation to .'", async () => {
    await bare();
    expect((await call(app, "POST", `/admin/fleets/${fleetId}/invitations/inv_bare/cancel`, admin.headers)).statusCode).toBe(200);
    expect(await ownerNotice()).toBe("Movera återkallade inbjudan till den inbjudna föraren.");
  });

  it("the driver declines it: the owner does not read the driver's name", async () => {
    const bo = await signIn(app, TEST_PHONES[2]!, "driver");
    const boId = (await call(app, "POST", "/driver/onboarding", bo.headers, signup({ firstName: "Bo", lastName: "Ek", dateOfBirth: "1985-03-12", email: "bo@example.se", country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "driver", termsAccepted: true } as never))).json().driverId;
    await bare();
    await database.db.updateTable("fleet_invitations").set({ driver_id: boId }).where("invitation_id", "=", "inv_bare").execute();
    expect((await call(app, "POST", "/driver/fleet/invitations/inv_bare/decline", bo.headers)).statusCode).toBe(200);
    expect(await ownerNotice()).toBe("Den inbjudna föraren tackade nej till inbjudan.");
  });
});
