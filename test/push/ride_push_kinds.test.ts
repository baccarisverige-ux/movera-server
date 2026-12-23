import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PushMessage, PushSender, SendResult } from "../../src/push/fcm.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import { bookAndAccept, PLACES, Sim, type Admin, type Driver, type Json, type Rider } from "../e2e/harness.js";

/**
 * Row L-WEB-NOTICE-OLD-MOMENT (Fable L 2026-12-23), the server check for session G: what a ride push carries to the
 * phone. Every moment of a ride (driver found, almost there, arrived, a new driver, cancelled, no driver found, failed)
 * is ONE kind, trip_update; the moment is only in the bell row's data, which is not sent: the phone gets notificationId,
 * kind and deepLink, no moment, no tripId field and no time. So a web notice can tell one ride by its deepLink, not which
 * moment it is or which came last.
 */
const ADMIN_REASON = (JSON.parse(readFileSync(new URL("../../contracts/contract.json", import.meta.url), "utf8")) as Json)["cancelReasons"]["admin"][0] as string;
class FakeSender implements PushSender {
  sent: PushMessage[] = [];
  async send(message: PushMessage): Promise<SendResult> {
    this.sent.push(message);
    return "sent";
  }
}
let sim: Sim;
let rider: Rider;
let driver: Driver;
let owner: Admin;

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(1, PLACES.nearSergels);
  owner = await sim.owner();
});
afterAll(async () => {
  await sim.stop();
});

describe("L-WEB-NOTICE-OLD-MOMENT: the kind and data each ride push carries", () => {
  it("driver found, then cancelled: both are kind trip_update with the same deepLink; neither carries its moment or a time", async () => {
    await sim.db.insertInto("push_devices").values({ token: "rider-web", actor: "rider", subject_id: rider.id, session_id: null, provider: "fcm", platform: "web", app_version: null, locale: null, updated_at: sim.clock.now }).execute();
    await sim.db.updateTable("notifications").set({ pushed_at: sim.clock.now }).where("pushed_at", "is", null).execute();
    const { tripId } = await bookAndAccept(sim, rider, driver);
    const cancelled = await owner.post(`/admin/trips/${tripId}/cancel`, { reasonCode: ADMIN_REASON, note: "test", expectedVersion: (await owner.trip(tripId))["version"] });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const rows = await sim.db.selectFrom("notifications").select(["kind", "data"]).where("trip_id", "=", tripId).where("audience", "=", "rider").orderBy("created_at").execute();
    expect(rows.map((r) => [r.kind, (r.data as Json)["moment"]])).toEqual([["trip_update", "driver_found"], ["trip_update", "trip_cancelled"]]);
    const sender = new FakeSender();
    await new PushDispatcher(sim.db, sender, { clock: () => sim.clock.now, sleep: async () => {} }).sweep();
    const sent = sender.sent.filter((m) => m.token === "rider-web").map((m) => m.data);
    expect(sent).toHaveLength(2);
    for (const data of sent) {
      expect(Object.keys(data).sort()).toEqual(["deepLink", "kind", "notificationId"]);
      expect(data).toMatchObject({ kind: "trip_update", deepLink: `movera://trips/${tripId}` });
    }
  });
});
