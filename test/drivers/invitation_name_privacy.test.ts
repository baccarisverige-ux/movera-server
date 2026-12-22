import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { recordVatAnswer, signup } from "../support/seed.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * contract.json#driverOnboarding.fleetInvitations.privacy (owner G2-D5.5 "Name after he accepts"): until the invited
 * driver accepts, the fleet's owner sees only the number he invited: no name and no driver id, in any channel,
 * the answer to a refused call included. A driver's own request may show his name.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-10-26T09:00:00Z") };
type Headers = Record<string, string>;
let owner: Headers, anna: Headers, bo: Headers;
let admin: { headers: Headers; adminId: string };
let fleetId: string, fleetCode: string, ownerId: string, annaId: string;
const PHONE = TEST_PHONES[1]!;
const pushed: Array<{ title: string; body: string; data: unknown }> = [];

const details = (firstName: string, lastName: string, extra: Record<string, unknown> = {}) =>
  signup({ firstName, lastName, dateOfBirth: "1985-03-12", email: `${firstName.toLowerCase()}@example.se`, country: "SE", cityId: "stockholm_lan", language: "sv", accountType: "driver", termsAccepted: true, ...extra } as never);

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  owner = (await signIn(app, TEST_PHONES[0]!, "driver")).headers;
  anna = (await signIn(app, PHONE, "driver")).headers;
  bo = (await signIn(app, TEST_PHONES[2]!, "driver")).headers;
  admin = await adminSession(app, database.db, "super", { now: clock.now });
  ownerId = (await call(app, "POST", "/driver/onboarding", owner, details("Olle", "Owner", { accountType: "fleet", company: { name: "Test Taxi AB", orgNumber: "556677-8899", address: "Gatan 1" } }))).json().driverId;
  annaId = (await call(app, "POST", "/driver/onboarding", anna, details("Anna", "Lind"))).json().driverId;
  await call(app, "POST", "/driver/onboarding", bo, details("Bo", "Ek"));
  const fleet = (await call(app, "GET", "/driver/fleet", owner)).json().fleet;
  fleetId = fleet.fleetId;
  expect((await call(app, "POST", "/driver/vehicles", owner, { make: "Volvo", model: "V60", color: "Black", seats: 4, year: 2022, plate: "FNC 200", fuel: "hybrid" })).statusCode).toBe(201);
  await recordVatAnswer(database.db, fleetId);
  fleetCode = (await call(app, "POST", `/admin/fleets/${fleetId}/review`, admin.headers, { expectedVersion: fleet.version, decision: "approved" })).json().code;
  await database.db.insertInto("push_devices").values({ token: "owner-phone", actor: "driver", subject_id: ownerId, session_id: null, provider: "fcm", platform: "android", app_version: null, locale: null, updated_at: clock.now }).execute();
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(async () => {
  await database.db.deleteFrom("fleet_invitations").execute();
  await database.db.deleteFrom("notifications").execute();
  await database.db.deleteFrom("sms_outbox").execute();
  pushed.length = 0;
});

const invite = async () => {
  const res = await call(app, "POST", "/driver/fleet/invite", owner, { phone: PHONE });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { invitationId: string };
};
const ask = async () => {
  const res = await call(app, "POST", "/driver/fleet/join", anna, { code: fleetCode, ownerName: "Olle Owner", ownerEmail: "olle@example.se" });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as { invitationId: string };
};
const adminCancels = async (id: string) => {
  const res = await call(app, "POST", `/admin/fleets/${fleetId}/invitations/${id}/cancel`, admin.headers);
  expect(res.statusCode, res.body).toBe(200);
};
const push = async () => {
  await new PushDispatcher(database.db, { async send(m) { pushed.push(m as never); return "sent"; } }, { clock: () => clock.now, sleep: async () => {} }).sweep();
  return pushed.filter((m) => (m as unknown as { token: string }).token === "owner-phone");
};
const bell = async () => (await call(app, "GET", "/notifications", owner)).json().items as Array<{ title: string; body: string; data?: Record<string, unknown> }>;
/** The invited driver's name or id anywhere in what the owner got. */
const nameless = (seen: unknown) => expect(JSON.stringify(seen)).not.toMatch(new RegExp(`Anna|Lind|${annaId}`));

describe("Movera cancels an invitation the owner sent", () => {
  it("the owner's notice shows the number, never the name", async () => {
    await adminCancels((await invite()).invitationId);
    const items = await bell();
    expect(items).toHaveLength(1);
    nameless(items);
    expect(`${items[0]!.title} ${items[0]!.body}`).toContain(PHONE);
  });
  it("nor do the languages kept in the saved row", async () => {
    await adminCancels((await invite()).invitationId);
    nameless(await database.db.selectFrom("notifications").select(["title", "body", "data"]).where("subject_id", "=", ownerId).execute());
  });
  it("the push on the owner's phone shows the number, never the name", async () => {
    await adminCancels((await invite()).invitationId);
    const mine = await push();
    expect(mine).toHaveLength(1);
    nameless(mine);
    expect(`${mine[0]!.title} ${mine[0]!.body}`).toContain(PHONE);
  });
  it("no SMS to the owner; no SMS at all holds the name", async () => {
    await adminCancels((await invite()).invitationId);
    const sms = await database.db.selectFrom("sms_outbox").select(["phone", "text"]).execute();
    expect(sms.map((m) => m.phone)).toEqual([PHONE]);
    nameless(sms);
  });
});

describe("the owner reads that Movera withdrew it, in his language", () => {
  const SENTENCES = {
    sv: [`Movera återkallade inbjudan till ${PHONE}.`, "Movera återkallade förfrågan från Anna Lind."],
    fr: [`Movera a annulé l’invitation envoyée au ${PHONE}.`, "Movera a annulé la demande envoyée par Anna Lind."],
    en: [`Movera withdrew the invitation to ${PHONE}.`, "Movera withdrew the request from Anna Lind."],
  };
  it.each(["en", "fr", "sv"] as const)("%s: his own invitation, and a driver's request", async (language) => {
    await database.db.updateTable("drivers").set({ language }).where("driver_id", "=", ownerId).execute();
    const read = async () => (await bell()).find((n) => n.data?.["status"] === "cancelled")!.body;
    await adminCancels((await invite()).invitationId);
    expect(await read()).toBe(SENTENCES[language][0]);
    await database.db.deleteFrom("notifications").execute();
    await adminCancels((await ask()).invitationId);
    expect(await read()).toBe(SENTENCES[language][1]);
  });
});

describe("the owner's own screens", () => {
  it("the answer to the invitation, the fleet page and the invitation list show the number only, before and after the cancel", async () => {
    const sent = await invite();
    nameless(sent);
    for (const path of ["/driver/fleet", "/driver/fleet/invitations"]) {
      const res = await call(app, "GET", path, owner);
      nameless(res.json());
      expect(res.body, path).toContain(PHONE);
    }
    await adminCancels(sent.invitationId);
    for (const path of ["/driver/fleet", "/driver/fleet/invitations"]) nameless((await call(app, "GET", path, owner)).json());
  });
  it.each(["accept", "decline"])("%s on his own open invitation is refused without the name", async (step) => {
    const { invitationId } = await invite();
    const res = await call(app, "POST", `/driver/fleet/invitations/${invitationId}/${step}`, owner);
    expect(res.json()).toMatchObject({ code: "forbidden", reason: "not_receiver", projection: { invitationId, status: "pending", phone: PHONE } });
    nameless(res.json());
  });
  it.each(["accept", "decline", "cancel"])("%s on his own closed invitation is refused without the name", async (step) => {
    const { invitationId } = await invite();
    await adminCancels(invitationId);
    const res = await call(app, "POST", `/driver/fleet/invitations/${invitationId}/${step}`, owner);
    expect(res.json()).toMatchObject({ code: "invalid_transition", reason: "invitation_closed", projection: { invitationId, status: "cancelled", phone: PHONE } });
    nameless(res.json());
  });
});

describe("the invited driver", () => {
  it.each(["accept", "decline", "cancel"])("%s after it closed: the same refusal as before, with his own view", async (step) => {
    const { invitationId } = await invite();
    await adminCancels(invitationId);
    const res = await call(app, "POST", `/driver/fleet/invitations/${invitationId}/${step}`, anna);
    expect(res.json()).toMatchObject({ code: "invalid_transition", reason: "invitation_closed", projection: { invitationId, status: "cancelled", driverId: annaId } });
    expect(res.body).not.toContain(PHONE);
  });
});

describe("somebody who is neither the driver nor the owner", () => {
  const cases = [["accept", "not_receiver"], ["decline", "not_receiver"], ["cancel", "not_sender"]] as const;
  for (const state of ["open", "closed"] as const) {
    it.each(cases)(`%s on an invitation that is ${state}: a plain refusal (%s), nothing of the invitation`, async (step, reason) => {
      const { invitationId } = await invite();
      if (state === "closed") await adminCancels(invitationId);
      const res = await call(app, "POST", `/driver/fleet/invitations/${invitationId}/${step}`, bo);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: "forbidden", reason });
      expect(res.json()).not.toHaveProperty("projection");
      nameless(res.json());
      for (const secret of [PHONE, fleetId, ownerId, "Test Taxi"]) expect(res.body).not.toContain(secret);
    });
  }
});

describe("the driver's own request", () => {
  it("cancelled by Movera: his name may stay in the owner's notice", async () => {
    await adminCancels((await ask()).invitationId);
    expect((await bell()).map((n) => n.body).join("\n")).toContain("Anna Lind");
  });
});
