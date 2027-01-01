import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TEST_CODE } from "../../src/auth/service.js";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { OFFER_PUSH } from "../../src/dispatch/offerPush.js";
import { notify } from "../../src/notifications/service.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import type { PushMessage, PushSender, SendResult } from "../../src/push/fcm.js";
import { Driver, fakeOsrm, PLACES, Rider, Sim } from "../e2e/harness.js";

/** v0.18.353 (contract.json#auth.devices.note): a push goes only to a phone whose sign-in is alive. */
let sim: Sim;
let closeRoad: () => Promise<void>;
let dispatcher: PushDispatcher;
let sent: PushMessage[];
let answer: SendResult;
const labels = new Map<string, string>();

beforeEach(async () => {
  const osrm = await fakeOsrm({ distance: 8000, duration: 1080 });
  closeRoad = () => osrm.close();
  sim = await Sim.start({ osrmUrl: osrm.url });
  sent = [];
  answer = "sent";
  labels.clear();
  const sender: PushSender = { send: async (m) => { sent.push(m); return answer; } };
  dispatcher = new PushDispatcher(sim.db, sender, { clock: () => sim.clock.now });
});
afterEach(async () => {
  await dispatcher.stop();
  await sim.stop();
  await closeRoad();
});

type Person = Driver | Rider;
async function register(who: Person, label: string, token: string = randomUUID()): Promise<string> {
  labels.set(token, label);
  const res = await who.post("/push/devices", { token, provider: "fcm", platform: "android" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return token;
}
const later = (seconds: number) => { sim.clock.now = new Date(sim.clock.now.getTime() + seconds * 1000); };
/** What the sweep sent, as "phone: kind", sorted. */
async function pushes(): Promise<string[]> {
  sent.length = 0;
  await dispatcher.sweep();
  return sent.map((m) => `${labels.get(m.token)}: ${m.data["kind"]}`).sort();
}
const audience = (who: Person) => (who instanceof Driver ? "driver" as const : "rider" as const);
const write = (who: Person, kind: string, extra: { bell?: boolean } = {}) =>
  sim.db.transaction().execute((trx) => notify(trx, { audience: audience(who), subjectId: who.id, kind, title: "Title", body: "Body", ...extra }, sim.clock.now));
/** A support message for the account, and who gets it. */
async function message(who: Person): Promise<string[]> {
  await write(who, "movera_message");
  return pushes();
}
async function again(who: Person): Promise<Person> {
  const app = audience(who);
  const phone = TEST_PHONES[app === "driver" ? 1 : 3]!; // the one driver and rider these tests sign in again
  const session = await sim.signIn(phone, app);
  const next = app === "driver" ? new Driver(sim, phone, session) : new Rider(sim, phone, session);
  next.id = who.id;
  return next;
}
async function reuseRefreshToken(who: Person): Promise<void> {
  const refresh = (t: string) => sim.request("POST", "/auth/refresh", undefined, { refreshToken: t }, { key: null });
  const first = await refresh(who.session.refreshToken);
  expect((await refresh(first.body["refreshToken"])).status).toBe(200);
  expect((await refresh(who.session.refreshToken)).body["reason"]).toBe("refresh_token_reused");
}
async function changePhone(who: Person, phone: string): Promise<void> {
  // Every test number has an account here; this one is made free first.
  await sim.db.updateTable("riders").set({ phone: `${phone}9` }).where("phone", "=", phone).execute();
  const start = await who.post("/account/phone/change", { phone });
  const ok = await who.post("/account/phone/verify", { phone, sessionId: start.body["sessionId"], code: TEST_CODE });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
}
async function changeEmail(who: Person): Promise<void> {
  const start = await who.post("/account/email/change", { email: "new@example.com" });
  const challengeId = start.body["challengeId"] as string;
  await sim.db.updateTable("email_changes").set({ code_sha256: createHash("sha256").update(`${challengeId}:4242`).digest("hex") }).where("challenge_id", "=", challengeId).execute();
  const ok = await who.post("/account/email/verify", { challengeId, code: "4242" });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
}
const addresses = async (who: Person) => (await sim.db.selectFrom("push_devices").select("token").where("subject_id", "=", who.id).execute()).map((r) => labels.get(r.token)).sort();

describe("a driver signs in on another phone", () => {
  it("N1 N7: the old phone gets the one warning; a message and an offer of the same second, and everything later, do not reach it", async () => {
    const old = await sim.driver(1, null);
    await register(old, "OLD");
    later(60);
    await write(old, "movera_message"); // written just before the sign-in ends, sent just after
    const next = (await again(old)) as Driver;
    await write(old, "movera_message");
    await write(old, "new_offer", { bell: false });
    expect(await pushes()).toEqual(["OLD: signed_in_elsewhere"]);
    expect(await addresses(old)).toEqual([]);
    await register(next, "NEW");
    expect(await message(old)).toEqual(["NEW: movera_message"]);
    // A later warning about another event is not for the phone that left before.
    later(60);
    await changePhone(next, TEST_PHONES[5]!);
    expect(await pushes()).toEqual(["NEW: phone_changed"]);
  });

  it("N1: a later warning does not reach the old phone, also when its own warning was never sent", async () => {
    const old = await sim.driver(1, null);
    await register(old, "OLD");
    later(60);
    const next = await again(old);
    await sim.db.updateTable("notifications").set({ pushed_at: sim.clock.now }).where("subject_id", "=", old.id).execute();
    await register(next, "NEW");
    later(60);
    await write(old, "signed_in_elsewhere");
    await write(old, "phone_changed");
    expect(await pushes()).toEqual(["NEW: phone_changed", "NEW: signed_in_elsewhere"]);
  });

  it("N8: a real ride offer and an incoming call go only to the new phone", async () => {
    const old = await sim.driver(1, null);
    await register(old, "OLD");
    later(60);
    const next = (await again(old)) as Driver;
    await register(next, "NEW");
    // The old phone's sign-in is over but its warning has not gone out: its address is still stored.
    await next.goOnline(PLACES.nearSergels);
    const rider = await sim.rider(0);
    const { tripId } = await rider.book();
    await sim.tick();
    const offer = await next.offerFor(tripId);
    const offered = await pushes();
    expect(offered.filter((p) => p.startsWith("OLD"))).toEqual(["OLD: signed_in_elsewhere"]);
    expect(offered).toContain(`NEW: ${OFFER_PUSH.kind}`);
    expect((await next.accept(offer!)).status).toBe(200);
    const call = await rider.post(`/trips/${tripId}/call`, {});
    expect(call.status, JSON.stringify(call.body)).toBe(200);
    const got = await pushes();
    expect(got.filter((p) => p.startsWith("OLD"))).toEqual([]);
    expect(got).toContain("NEW: call_ringing");
  });
});

describe("the same phone signs in again with Face ID", () => {
  it("the ended sign-in loses its address without a warning; the phone registers again and gets pushes", async () => {
    const old = await sim.driver(1, null);
    const deviceId = randomUUID();
    const enrolled = await old.post("/auth/biometric/enroll", { deviceId, platform: "ios", kind: "face" });
    expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(201);
    const faceId = async (biometricToken: string) => {
      later(5);
      const res = await sim.request("POST", "/auth/biometric/refresh", undefined, { deviceId, biometricToken }, { key: null });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const phone = new Driver(sim, TEST_PHONES[1]!, { accessToken: res.body["accessToken"], refreshToken: res.body["refreshToken"] });
      phone.id = old.id;
      return { phone, biometricToken: res.body["biometricToken"] as string };
    };
    const first = await faceId(enrolled.body["biometricToken"]);
    await pushes();
    const token = await register(first.phone, "PHONE");
    const second = await faceId(first.biometricToken);
    expect(await addresses(old)).toEqual([]);
    expect(await message(old)).toEqual([]);
    await register(second.phone, "PHONE", token);
    expect(await message(old)).toEqual(["PHONE: movera_message"]);
  });
});

describe("a sign-in the server ended, or that ran out", () => {
  for (const app of ["driver", "rider"] as const) {
    it(`N2 (${app}): a refresh token used twice: nothing more, the address is gone; N11: unregister still answers 200`, async () => {
      const who = app === "driver" ? await sim.driver(1, null) : await sim.rider(0);
      const token = await register(who, "PHONE");
      expect(await message(who)).toEqual(["PHONE: movera_message"]);
      await reuseRefreshToken(who);
      expect(await addresses(who)).toEqual([]);
      expect(await message(who)).toEqual([]);
      expect((await who.post("/push/devices/unregister", { token })).status).toBe(200);
      const next = await again(who);
      await register(next, "PHONE", token);
      expect(await message(who)).toEqual(["PHONE: movera_message"]);
    });
  }

  it("N3: a sign-in that ran out gets nothing; after a new sign-in on the same phone pushes come again", async () => {
    const old = await sim.driver(1, null);
    const token = await register(old, "PHONE");
    const row = await sim.db.selectFrom("auth_sessions").select("expires_at").where("subject_id", "=", old.id).executeTakeFirstOrThrow();
    sim.clock.now = new Date(row.expires_at.getTime() - 1000);
    expect(await message(old)).toEqual(["PHONE: movera_message"]);
    later(1);
    expect(await message(old)).toEqual([]);
    const next = await again(old);
    await register(next, "PHONE", token);
    expect(await message(old)).toEqual(["PHONE: movera_message"]);
  });
});

describe("the phone number or e-mail is changed (N5)", () => {
  for (const [kind, change] of [["phone_changed", (w: Person) => changePhone(w, TEST_PHONES[5]!)], ["email_changed", changeEmail]] as const) {
    it(`${kind}: the other phone gets that one warning and nothing after it`, async () => {
      const other = await sim.rider(0);
      await register(other, "OTHER");
      const me = await again(other);
      await register(me, "MINE");
      later(60);
      await change(me);
      await write(me, "movera_message");
      expect(await pushes()).toEqual([`MINE: ${kind}`, "MINE: movera_message", `OTHER: ${kind}`].sort());
      expect(await addresses(me)).toEqual(["MINE"]);
      expect(await message(me)).toEqual(["MINE: movera_message"]);
    });
  }

  for (const [kind, change] of [["phone_changed", (w: Person) => changePhone(w, TEST_PHONES[5]!)], ["email_changed", changeEmail]] as const) {
    it(`${kind}: a phone whose sign-in had already run out before the change gets nothing, and its address goes`, async () => {
      const other = await sim.rider(0);
      await register(other, "OTHER");
      const { expires_at: end } = await sim.db.selectFrom("auth_sessions").select("expires_at").where("subject_id", "=", other.id).executeTakeFirstOrThrow();
      sim.clock.now = new Date(end.getTime() - 60_000);
      const me = await again(other);
      await register(me, "MINE");
      later(60); // OTHER's sign-in runs out this very moment
      await change(me);
      expect(await pushes()).toEqual([`MINE: ${kind}`]);
      expect(await addresses(me)).toEqual(["MINE"]);
    });
  }

  it("signed_in_elsewhere: a phone whose sign-in had already run out is not warned", async () => {
    const old = await sim.driver(1, null);
    await register(old, "OLD");
    const { expires_at: end } = await sim.db.selectFrom("auth_sessions").select("expires_at").where("subject_id", "=", old.id).executeTakeFirstOrThrow();
    sim.clock.now = end;
    const next = await again(old);
    await register(next, "NEW");
    await pushes();
    expect(sent.filter((m) => labels.get(m.token) === "OLD")).toEqual([]);
    expect(await message(old)).toEqual(["NEW: movera_message"]);
  });

  it("exactly these kinds reach a phone whose sign-in just ended; a new kind must be named here", async () => {
    const { WARNS_THE_SIGNED_OUT_PHONE } = await import("../../src/push/devices.js");
    expect(WARNS_THE_SIGNED_OUT_PHONE).toEqual({ signed_in_elsewhere: "signed_in_elsewhere", phone_changed: "account_changed", email_changed: "account_changed" });
  });
});

describe("as on main", () => {
  it("N4: a rider signed in on two phones gets the push on both", async () => {
    const one = await sim.rider(0);
    await register(one, "ONE");
    const two = await again(one);
    await register(two, "TWO");
    expect(await message(one)).toEqual(["ONE: movera_message", "TWO: movera_message"]);
  });

  it("N6: a shared phone: after A signs out and B signs in, only B's pushes reach it", async () => {
    const a = await sim.rider(0);
    const token = await register(a, "SHARED");
    expect((await a.post("/auth/sign-out", {})).status).toBeLessThan(300);
    const b = await sim.rider(1);
    await register(b, "SHARED", token);
    expect(await message(a)).toEqual([]);
    expect(await message(b)).toEqual(["SHARED: movera_message"]);
  });

  it("N10: an address the push service refuses is removed", async () => {
    const who = await sim.rider(0);
    await register(who, "PHONE");
    answer = "dead_token";
    await message(who);
    expect(await addresses(who)).toEqual([]);
  });

  it("an address without a sign-in is still sent to", async () => {
    const who = await sim.driver(1, null);
    const token = await register(who, "PHONE");
    await sim.db.updateTable("push_devices").set({ session_id: null }).where("token", "=", token).execute();
    expect(await message(who)).toEqual(["PHONE: movera_message"]);
  });
});
