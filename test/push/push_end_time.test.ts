import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import { FcmSender, type PushMessage } from "../../src/push/fcm.js";
import { queueRideCheckPush } from "../../src/safety/rideCheckPush.js";
import { roadWorld, type RoadWorld } from "../support/roadLines171.js";
import { call } from "../support/world.js";

/**
 * A push carries its own end time to the phone: a phone that was off or without a network gets no notice that is over.
 * The end is each notice's own: the ringing ends, the ride check's answer time, the route change's answer time.
 */
type Built = { android?: { ttl?: string }; apns?: { headers: Record<string, string> }; webpush?: { headers: Record<string, string> } };
let w: RoadWorld;
let riderId: string;
beforeAll(async () => {
  w = await roadWorld();
});
afterAll(async () => {
  await w.close();
});
beforeEach(async () => {
  await w.reset();
  riderId = ((await call(w.app, "GET", "/rider/profile", w.rider())).json() as { riderId: string }).riderId;
  await w.database.db.deleteFrom("push_devices").execute();
  for (const [actor, subject_id] of [["rider", riderId], ["driver", w.driver.id]] as const) {
    await w.database.db.insertInto("push_devices").values({ token: `tok-${actor}`, provider: "fcm", platform: "android", actor, subject_id, updated_at: w.clock.now } as never).execute();
  }
});

const sent = async (kind: string): Promise<PushMessage> => {
  const out: PushMessage[] = [];
  await new PushDispatcher(w.database.db, { send: async (m) => (out.push(m), "sent") }, { clock: () => w.clock.now, sleep: async () => {} }).sweep();
  const mine = out.filter((m) => m.data["kind"] === kind);
  expect(mine, kind).toHaveLength(1);
  return mine[0]!;
};
/** The seconds until the end, as each platform is told. */
const ends = (m: PushMessage) => {
  const built = (platform: PushMessage["platform"]) => (FcmSender.body({ ...m, platform }) as { message: Built }).message;
  const now = Date.now() / 1000;
  const [android, ios, web] = [built("android"), built("ios"), built("web")];
  const until = ios.apns!.headers["apns-expiration"];
  return { android: android.android!.ttl, ios: until === undefined ? undefined : Math.round(Number(until) - now), web: web.webpush!.headers["TTL"] };
};
const near = (seconds: number) => ({ android: `${seconds}s`, ios: expect.toSatisfy((n: number) => Math.abs(n - seconds) <= 2), web: String(seconds) });

describe("a push that is over does not reach the phone later", () => {
  it("an incoming call: until the ringing ends", async () => {
    const { tripId } = await w.accepted();
    await sentNothingElse();
    expect((await call(w.app, "POST", `/trips/${tripId}/call`, w.driver.headers, {})).statusCode).toBe(200);
    const row = await w.database.db.selectFrom("notifications").select("push_until").where("kind", "=", "call_ringing").where("trip_id", "=", tripId).executeTakeFirstOrThrow();
    const ring = (row.push_until!.getTime() - w.clock.now.getTime()) / 1000;
    expect(ring).toBeGreaterThan(0);
    expect(ends(await sent("call_ringing"))).toEqual(near(ring));
  });

  it.each(["rider", "driver"] as const)("a ride check to the %s, 2 minutes to answer: 120 seconds, 30 seconds later 90", async (side) => {
    const { tripId } = await w.accepted();
    for (const [checkId, waited, left] of [["chk_1", 0, 120], ["chk_2", 30, 90]] as const) {
      await sentNothingElse();
      await w.database.db.transaction().execute((trx) =>
        queueRideCheckPush(trx, { trip_id: tripId, zone_id: "Z001" }, side, side === "rider" ? riderId : w.driver.id, { checkId, trigger: "long_stop", answerBy: new Date(w.clock.now.getTime() + 120_000).toISOString() }, w.clock.now));
      w.wait(waited);
      expect(ends(await sent("ride_check"))).toEqual(near(left));
    }
  });

  it("a route change: until its answer time", async () => {
    const { tripId, version } = await w.accepted();
    const quote = await call(w.app, "POST", `/trips/${tripId}/route-quote`, w.rider(), { expectedVersion: version, dropoff: { address: "Further", lat: w.SODERMALM.lat - 0.02, lng: w.SODERMALM.lng }, stops: [] });
    expect(quote.statusCode, quote.body).toBeLessThan(300);
    await sentNothingElse();
    const asked = await call(w.app, "PATCH", `/trips/${tripId}`, w.rider(), { expectedVersion: version, routeQuoteId: (quote.json() as { routeQuoteId: string }).routeQuoteId });
    expect(asked.statusCode, asked.body).toBe(200);
    const until = Date.parse((asked.json() as { routeChange: { answerBy: string } }).routeChange.answerBy);
    expect(ends(await sent("route_change"))).toEqual(near((until - w.clock.now.getTime()) / 1000));
  });

  it("a notice without an end time: none on any phone, as before", async () => {
    await w.accepted();
    expect(ends(await sent("trip_update"))).toEqual({ android: undefined, ios: undefined, web: undefined });
  });
});

/** What waited before is sent, so a test sees its own notice only. */
async function sentNothingElse(): Promise<void> {
  await new PushDispatcher(w.database.db, { send: async () => "sent" }, { clock: () => w.clock.now, sleep: async () => {} }).sweep();
}
