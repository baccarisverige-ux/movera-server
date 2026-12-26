import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listNotifications, notify, unreadCount } from "../../src/notifications/service.js";
import { RIDER_TRIP_PUSH } from "../../src/notifications/tripPush.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import type { PushMessage } from "../../src/push/fcm.js";
import { bookAndAccept, drive, PLACES, Sim, type Driver, type Rider } from "../e2e/harness.js";

/**
 * Owner 2026-12-25 (the rider's Notification page): ride moments ("Your driver has arrived" and the like) are not shown
 * there. They are still written and still pushed to the phone; only GET /notifications and the unread counts leave them
 * out. Everything else stays, also a kind this server does not know yet.
 */
const HIDDEN = ["trip_update", "reservation_reminder", "reservation_driver_found", "reservation_no_driver", "reservation_no_driver_found", "trip_message", "reservation_rider_blocked", "ride_check", "call_ringing"];
const SHOWN = [
  "support_reply", "refund", "receipt", "wallet_credit", "card_confirm_needed", "card_renewal_refused", "card_renewal_pay_in_car",
  "card_debt_paid", "card_debt_paid_by_credit", "card_debt_try_failed", "card_debt_try_stopped", "card_debt_try_needs_you",
  "phone_changed", "email_changed", "biometric_invite", "review_warning", "a_kind_of_tomorrow",
];
type Item = { kind: string; notificationId: string };
let sim: Sim;
let rider: Rider;
let driver: Driver;
const db = () => sim.database.db;
const send = (kind: string, who: { audience: "rider" | "driver"; id: string } = { audience: "rider", id: rider.id }) => {
  sim.clock.now = new Date(sim.clock.now.getTime() + 1000);
  return notify(db(), { audience: who.audience, subjectId: who.id, kind, title: kind, body: kind }, sim.clock.now);
};
const page = async (query = "") => (await rider.get(`/notifications${query}`)).body as { items: Item[]; nextCursor: string | null };
const kinds = async (query = "") => (await page(query)).items.map((i) => i.kind);
const total = async () => (await rider.get("/notifications/unread-counts")).body["total"] as number;
const written = async () => (await db().selectFrom("notifications").select("kind").where("audience", "=", "rider").where("subject_id", "=", rider.id).execute()).map((r) => r.kind);

beforeAll(async () => {
  sim = await Sim.start();
  rider = await sim.rider(0);
  driver = await sim.driver(0, PLACES.nearSergels);
});
afterAll(() => sim.stop());
beforeEach(async () => {
  await db().deleteFrom("notifications").execute();
});

describe("the rider's list and counts leave out the ride moments", () => {
  it.each(HIDDEN)("%s: written, not listed, not counted", async (kind) => {
    await send(kind);
    expect(await written()).toEqual([kind]);
    expect([await kinds(), await kinds("?unreadOnly=true"), await total()]).toEqual([[], [], 0]);
    expect(await unreadCount(db(), { audience: "rider", subjectId: rider.id })).toBe(0);
  });

  it.each(SHOWN)("%s: listed and counted", async (kind) => {
    await send(kind);
    expect([await kinds(), await kinds("?unreadOnly=true"), await total()]).toEqual([[kind], [kind], 1]);
  });

  it("a page is filled with shown rows only, however many ride moments lie between", async () => {
    for (const kind of ["refund", "trip_update", "trip_update", "receipt", "trip_update", "support_reply", "trip_update"]) await send(kind);
    const first = await page("?limit=2");
    expect(first.items.map((i) => i.kind)).toEqual(["support_reply", "receipt"]);
    const second = await page(`?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect([second.items.map((i) => i.kind), second.nextCursor]).toEqual([["refund"], null]);
    expect(await total()).toBe(3);
  });

  it("a tap on the push of a hidden notice can still mark it read", async () => {
    const id = await send("trip_update");
    expect((await rider.post(`/notifications/${id}/read`, {})).status).toBe(200);
  });

  it("a driver's list keeps the same kinds", async () => {
    await send("reservation_reminder", { audience: "driver", id: driver.id });
    const list = await listNotifications(db(), { audience: "driver", subjectId: driver.id }, { limit: 50 });
    expect(list.items.map((i) => i.kind)).toEqual(["reservation_reminder"]);
  });
});

it("a real ride: the moments are written and pushed to the phone, and the page stays empty", async () => {
  await db().insertInto("push_devices").values({ token: "tok_hidden_moments", actor: "rider", subject_id: rider.id, platform: "ios", provider: "fcm", updated_at: sim.clock.now } as never).execute();
  await driver.moveTo(PLACES.nearSergels);
  const { tripId } = await bookAndAccept(sim, rider, driver);
  await drive(driver, tripId, "arrived");
  const moments = (await db().selectFrom("notifications").select("data").where("subject_id", "=", rider.id).where("kind", "=", "trip_update").execute()).map((r) => (r.data as { moment: string }).moment);
  expect(moments).toEqual(expect.arrayContaining(["driver_found", "driver_arrived"]));
  await db().updateTable("notifications").set({ pushed_at: null }).where("subject_id", "=", rider.id).execute();
  const sent: PushMessage[] = [];
  await new PushDispatcher(db(), { send: async (m: PushMessage) => (sent.push(m), "sent" as const) }, { clock: () => sim.clock.now }).sweep();
  const words = RIDER_TRIP_PUSH.texts;
  for (const moment of ["driver_found", "driver_arrived"] as const) expect(sent.filter((m) => Object.values(words[moment].title).includes(m.title)), moment).toHaveLength(1);
  expect([await kinds(), await total()]).toEqual([[], 0]);
});
