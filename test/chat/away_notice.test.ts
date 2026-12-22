import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { contract } from "../../src/contract/contract.js";
import { FcmSender, type PushMessage } from "../../src/push/fcm.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import { adminSession } from "../support/admin.js";
import { roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call } from "../support/world.js";

/** contract.json#chat.awayPush: a notice of a new ride chat message for a reader whose app is away. */
type Texts = Record<"sv" | "fr" | "en", string>;
type Side = "driver" | "rider";
const SPEC = (contract as unknown as { chat: { awayPush: { texts: { title: Texts; titleNoName: Record<Side, Texts>; titleSupport: Texts; body: Record<Side, Texts> } } } }).chat.awayPush;
const SECRET = "The gate code is 4711";

let w: RoadWorld;
let support: Record<string, string>;
let riderId: string;
let sent: PushMessage[];

beforeAll(async () => {
  w = await roadWorld();
  support = (await adminSession(w.app, w.database.db, "super", { now: w.clock.now })).headers;
});
afterAll(async () => {
  await w.close();
});
const people = async (rider: Record<string, unknown>, driver: Record<string, unknown>) => {
  if (Object.keys(rider).length > 0) await w.database.db.updateTable("riders").set(rider as never).where("rider_id", "=", riderId).execute();
  if (Object.keys(driver).length > 0) await w.database.db.updateTable("drivers").set(driver as never).where("driver_id", "=", w.driver.id).execute();
};
const switches = async (awayPush?: unknown) => {
  await w.database.db.deleteFrom("config_live").where("doc", "=", "country_rules").execute();
  await w.database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "Z001", version: 1, document: JSON.stringify({ chat: awayPush === undefined ? {} : { awayPush } }), published_at: w.clock.now, published_by: null }).execute();
};
/** One pass of the push sender; what reached the phones for this kind. */
const sweep = async () => {
  sent = [];
  await new PushDispatcher(w.database.db, { send: async (m) => (sent.push(m), "sent") }, { clock: () => w.clock.now, sleep: async () => {} }).sweep();
  return sent.filter((m) => m.data["kind"] === "trip_message");
};
beforeEach(async () => {
  await w.reset();
  support = (await adminSession(w.app, w.database.db, "super", { now: w.clock.now })).headers;
  const me = (await call(w.app, "GET", "/rider/profile", w.rider())).json() as { riderId: string };
  riderId = me.riderId;
  await people({ first_name: "Anna", language: "sv", consents: JSON.stringify({}) }, { first_name: "Karim", last_name: "Haddad", language: "en" });
  await w.database.db.deleteFrom("trip_stream_presence").execute();
  await w.database.db.deleteFrom("notifications").execute();
  await w.database.db.deleteFrom("push_devices").execute();
  for (const [actor, subject_id] of [["rider", riderId], ["driver", w.driver.id]] as const) {
    await w.database.db.insertInto("push_devices").values({ token: `tok-${actor}`, provider: "fcm", platform: "android", actor, subject_id, updated_at: w.clock.now } as never).execute();
  }
  await switches({ driver: true, rider: true });
});

const say = async (tripId: string, who: "rider" | "driver" | "support", text = SECRET) => {
  const res = await call(w.app, "POST", `/trips/${tripId}/messages`, who === "rider" ? w.rider() : who === "driver" ? w.driver.headers : support, { text });
  expect(res.statusCode, res.body).toBe(201);
};
const ride = async () => {
  const made = await w.accepted();
  await sweep();
  return made;
};
const open = (tripId: string, side: Side, seenAt = w.clock.now) =>
  w.database.db.insertInto("trip_stream_presence").values({ stream_id: `sse_${side}`, trip_id: tripId, actor: side, subject_id: side === "rider" ? riderId : w.driver.id, seen_at: seenAt }).execute();
const other = (side: Side) => (side === "driver" ? "rider" : "driver");

describe("a chat message while the reader's app is away", () => {
  it.each([
    ["driver", "New message from Anna", "movera-driver://trips/"],
    ["rider", "Nytt meddelande från Karim", "movera://trips/"],
  ] as const)("the %s gets one notice: the first name only, never the text", async (side, title, link) => {
    const { tripId } = await ride();
    await say(tripId, other(side));
    const got = await sweep();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ app: side, title, body: SPEC.texts.body[side][side === "driver" ? "en" : "sv"] });
    expect(got[0]!.data).toEqual({ tripId, kind: "trip_message", deepLink: `${link}${tripId}`, notificationId: expect.any(String) });
    const rows = await w.database.db.selectFrom("notifications").selectAll().where("kind", "=", "trip_message").execute();
    for (const secret of [SECRET, "4711", "Haddad"]) expect(JSON.stringify([got, rows])).not.toContain(secret);
    expect(rows.map((r) => [r.audience, r.bell])).toEqual([[side, false]]);
    const bell = (await call(w.app, "GET", "/notifications?limit=200", side === "rider" ? w.rider() : w.driver.headers)).json().items as { kind: string }[];
    expect(bell.filter((n) => n.kind === "trip_message")).toEqual([]);
  });

  it.each(["driver", "rider"] as const)("the %s's app is open on the ride: no notice; a stream not seen for 90 seconds counts as away", async (side) => {
    const { tripId } = await ride();
    await open(tripId, side);
    await say(tripId, other(side));
    expect(await sweep()).toEqual([]);
    await w.database.db.updateTable("trip_stream_presence").set({ seen_at: new Date(w.clock.now.getTime() - 90_001) }).execute();
    await say(tripId, other(side), "again");
    expect(await sweep()).toHaveLength(1);
  });

  it("each side has its own switch; off by default", async () => {
    const { tripId } = await ride();
    for (const [value, sides] of [[undefined, []], [{ driver: false, rider: false }, []], [{ driver: true }, ["driver"]], [{ rider: true }, ["rider"]], [{ driver: "yes", rider: 1 }, []]] as const) {
      await switches(value);
      w.wait(61);
      await say(tripId, "rider");
      await say(tripId, "driver");
      expect((await sweep()).map((m) => m.app), JSON.stringify(value)).toEqual(sides);
    }
  });

  it("at most one per 30 seconds for each ride and reader", async () => {
    const { tripId } = await ride();
    for (let i = 0; i < 4; i += 1) await say(tripId, "rider", `m${i}`);
    await say(tripId, "driver");
    expect((await sweep()).map((m) => m.app).sort()).toEqual(["driver", "rider"]);
    w.wait(29);
    await say(tripId, "rider");
    expect(await sweep()).toEqual([]);
    w.wait(1);
    await say(tripId, "rider");
    expect(await sweep()).toHaveLength(1);
  });

  it("two messages at the same moment: one notice", async () => {
    const { tripId } = await ride();
    await Promise.all([say(tripId, "rider", "a"), say(tripId, "support", "b")]);
    expect((await sweep()).filter((m) => m.app === "driver")).toHaveLength(1);
  });

  it("support's message goes to both sides as Movera support, each by its own switch", async () => {
    const { tripId } = await ride();
    await say(tripId, "support");
    expect((await sweep()).map((m) => [m.app, m.title]).sort()).toEqual([["driver", SPEC.texts.titleSupport.en], ["rider", SPEC.texts.titleSupport.sv]]);
    w.wait(31);
    await switches({ driver: false, rider: true });
    await say(tripId, "support");
    expect((await sweep()).map((m) => m.app)).toEqual(["rider"]);
  });

  it("in the reader's language, and without a first name", async () => {
    const { tripId } = await ride();
    for (const lang of ["sv", "fr", "en"] as const) {
      await people({ language: lang, first_name: "" }, { language: lang });
      w.wait(31);
      await say(tripId, "rider");
      await say(tripId, "driver");
      const got = await sweep();
      expect(got.map((m) => [m.app, m.title, m.body]).sort()).toEqual([
        ["driver", SPEC.texts.titleNoName.driver[lang], SPEC.texts.body.driver[lang]],
        ["rider", SPEC.texts.title[lang].replace("{name}", "Karim"), SPEC.texts.body.rider[lang]],
      ]);
    }
  });

  it("the rider's switch for ride updates does not stop it", async () => {
    const { tripId } = await ride();
    await people({ consents: JSON.stringify({ rideUpdates: false }) }, {});
    await say(tripId, "driver");
    expect((await sweep()).map((m) => m.app)).toEqual(["rider"]);
  });

  it("the automatic messages: on my way tells the driver; arrived tells the rider nothing extra", async () => {
    const { tripId, version } = await ride();
    const go = await w.step(tripId, "head-to-pickup", version);
    expect(go.statusCode, go.body).toBe(200);
    expect((await call(w.app, "POST", `/trips/${tripId}/on-the-way`, w.rider(), {})).statusCode).toBe(200);
    expect((await sweep()).map((m) => m.app)).toEqual(["driver"]);
    w.wait(61);
    await w.moveTo(w.NORRMALM);
    const at = await w.step(tripId, "arrive", (go.json() as { version: number }).version);
    expect(at.statusCode, at.body).toBe(200);
    expect(await w.database.db.selectFrom("trip_messages").select("auto").where("trip_id", "=", tripId).where("auto", "=", "arrived").execute()).toHaveLength(1);
    expect(await sweep()).toEqual([]);
  });

  it("looked at again when it is sent: not later than 10 minutes after the message", async () => {
    const { tripId } = await ride();
    await say(tripId, "rider");
    w.wait(600);
    expect(await sweep()).toEqual([]);
    await say(tripId, "rider");
    w.wait(599);
    expect(await sweep()).toHaveLength(1);
  });

  it("looked at again when it is sent: never after the ride has ended, nor to a driver who left it", async () => {
    for (const change of [{ status: "completed" }, { status: "cancelled_by_rider" }, { status: "searching", driver_id: null }] as const) {
      const { tripId } = await ride();
      await say(tripId, "rider");
      await say(tripId, "driver");
      const waiting = await w.database.db.selectFrom("notifications").select("audience").where("kind", "=", "trip_message").where("trip_id", "=", tripId).where("pushed_at", "is", null).execute();
      expect(waiting.map((r) => r.audience).sort()).toEqual(["driver", "rider"]);
      await w.database.db.updateTable("trips").set(change as never).where("trip_id", "=", tripId).execute();
      expect(await sweep(), change.status).toEqual([]);
      await w.reset();
    }
  });

  it("the longest name fits: under the limit of 4,096 bytes", async () => {
    const { tripId } = await ride();
    const family = "👨‍👩‍👧‍👦";
    for (const name of ["م".repeat(200), family.repeat(60), "x".repeat(5000)]) {
      await people({ first_name: name }, {});
      w.wait(31);
      await say(tripId, "rider");
      const [got] = await sweep();
      expect(Buffer.byteLength(JSON.stringify(FcmSender.body({ ...got!, platform: "ios" }).message))).toBeLessThanOrEqual(4096);
      expect(got!.title.replace(/[…]$/u, "")).not.toMatch(/\u200d$/u);
    }
  });

  it.each(["android", "ios", "web"] as const)("a phone without a network (%s): the push itself runs out 10 minutes after the message", async (platform) => {
    const { tripId } = await ride();
    await say(tripId, "rider");
    w.wait(60);
    const [got] = await sweep();
    expect(got!.ttlSeconds).toBe(540);
    const before = Math.floor(Date.now() / 1000);
    const { message } = FcmSender.body({ ...got!, platform }) as { message: { android?: { ttl?: string }; apns?: { headers: Record<string, string> }; webpush?: { headers: Record<string, string> } } };
    if (platform === "web") expect(message.webpush!.headers["TTL"]).toBe("540");
    else {
      expect(message.android!.ttl).toBe("540s");
      expect(Number(message.apns!.headers["apns-expiration"]) - before).toBeGreaterThanOrEqual(540);
      expect(Number(message.apns!.headers["apns-expiration"]) - before).toBeLessThanOrEqual(545);
    }
  });
});
