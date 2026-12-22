import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "../../src/app.js"; // the modules in the order the server loads them (moveraMessage.ts alone meets an older import circle)
import { noticeDocumentReview, noticeVehicleReview } from "../../src/drivers/reviewNotices.js";
import { noticeDriverRefund } from "../../src/notifications/refundDriverNotice.js";
import { listNotifications, notify } from "../../src/notifications/service.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import { FcmSender, type PushMessage } from "../../src/push/fcm.js";
import { moveraNotice } from "../../src/support/moveraMessage.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * L-PUSH-LONG-NOTE: Apple and Firebase refuse a push over 4,096 bytes, so a long typed note was never pushed. A typed
 * note is cut at 300 characters in the push (the bell keeps all of it), and no push passes the limit, whatever the text.
 */
const LIMIT = 4096;
const FAMILY = "👨‍👩‍👧‍👦"; // one character as people see it: 7 code points, 25 bytes
const FLAG = "🇹🇳";
const ACCENT = "e\u0301"; // e + a separate accent
const NOTES = { plain: "a", arabic: "م", emoji: "😀", family: FAMILY, flag: FLAG, accent: ACCENT, quote: '"', newline: "\n" } as const;
const now = new Date("2026-12-22T10:00:00Z");
const PLATFORMS = ["ios", "android", "web"] as const;
const parts = (text: string) => Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text), (p) => p.segment);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

type Built = { token: string; data: Record<string, string>; notification?: { title: string; body: string }; apns?: { payload: { aps: { alert: { title: string; body: string } } } } };
const built = (m: PushMessage) => (FcmSender.body(m) as unknown as { message: Built }).message;
/** What the phone company gets: Apple the aps block with the data beside it, the others the whole message. */
function expectFits(m: PushMessage) {
  for (const platform of PLATFORMS) {
    const message = built({ ...m, platform });
    expect(bytes(message), `${platform}: Firebase`).toBeLessThanOrEqual(LIMIT);
    if (message.apns) expect(bytes({ ...message.apns.payload, ...message.data }), "Apple").toBeLessThanOrEqual(LIMIT);
    // The same words everywhere in one message.
    if (message.notification) expect(message.notification).toEqual({ title: message.data["title"], body: message.data["body"] });
    if (message.apns) expect(message.apns.payload.aps.alert).toEqual({ title: message.data["title"], body: message.data["body"] });
  }
}
/** `cut` is the start of `text` and ends with "…" between two whole characters. */
function expectCleanCut(cut: string, text: string) {
  expect(cut.endsWith("…")).toBe(true);
  const kept = parts(cut.slice(0, -1));
  expect(kept).toEqual(parts(text).slice(0, kept.length));
}

describe("the final size guard (FcmSender.body)", () => {
  const message = (title: string, body: string, more: Partial<PushMessage> = {}): PushMessage => ({ token: "t".repeat(163), platform: "ios", title, body, data: { notificationId: "ntf_01MAEAAJACMRY3T9XRRQ2G93BK", kind: "driver_refund_taken", deepLink: "movera-driver://trips/trp_01MAEAAJACMRY3T9XRRQ2G93BK", group: "money", important: "true" }, ...more });

  for (const [name, letter] of Object.entries(NOTES)) {
    it(`${name} × 5000: under the limit on every platform, cut between two characters`, () => {
      const text = letter.repeat(5000);
      expectFits(message("Avdrag", text));
      expectFits(message("Avdrag", text, { sound: "offer", ttlSeconds: 20 }));
      expectCleanCut(built(message("Avdrag", text)).data["body"]!, text);
    });
  }

  it("a very long title is cut too, after the body", () => {
    expectFits(message(FAMILY.repeat(1000), "م".repeat(5000)));
    expectCleanCut(built(message(FAMILY.repeat(1000), "B")).data["title"]!, FAMILY.repeat(1000));
  });

  it("as much as fits is kept: one more character would pass the limit", () => {
    const text = "م".repeat(5000);
    const kept = built(message("T", text)).data["body"]!;
    // The whole request ({ message }), and two bytes more in each of the three places the body stands.
    const whole = bytes(FcmSender.body(message("T", text)));
    expect(whole).toBeLessThanOrEqual(LIMIT);
    expect(whole + 6).toBeGreaterThan(LIMIT);
    expect(kept.length).toBeGreaterThan(400);
  });

  it("a normal push is not touched", () => {
    const body = "Votre compte bancaire pour les versements a été remplacé par celui qui se termine par 2222.";
    expect(built(message("Compte bancaire", body)).data).toMatchObject({ title: "Compte bancaire", body });
  });
});

describe("typed notes, from the review to the phone (database)", () => {
  let database: TestDatabase;
  let driverId: string;
  const sent: PushMessage[] = [];
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.drop();
  });
  beforeEach(async () => {
    sent.length = 0;
    await database.db.updateTable("notifications").set({ pushed_at: now }).where("pushed_at", "is", null).execute(); // each test sees its own push only
    driverId = await insertDriver(database.db);
    await database.db.updateTable("drivers").set({ language: "fr", country: "SE", zone_ids: ["Z001"] }).where("driver_id", "=", driverId).execute();
    await database.db.insertInto("push_devices").values({ token: `tok_${driverId}`, actor: "driver", subject_id: driverId, session_id: null, provider: "fcm", platform: "ios", app_version: null, locale: null, updated_at: now }).execute();
  });
  async function pushed(): Promise<PushMessage> {
    await new PushDispatcher(database.db, { send: async (m) => (sent.push(m), "sent" as const) }, { clock: () => now, sleep: async () => {} }).sweep();
    expect(sent).toHaveLength(1);
    return sent[0]!;
  }
  const bell = async () => (await listNotifications(database.db, { audience: "driver", subjectId: driverId }, { limit: 5 })).items[0]!;
  const document = (note: string) => noticeDocumentReview(database.db, { document_id: "doc_size", driver_id: driverId, owner_kind: "driver", owner_id: driverId, type: "driving_license" }, "rejected", note, now);
  const car = (decision: "rejected" | "blocked") => (note: string) => noticeVehicleReview(database.db, { vehicle_id: "veh_size", plate: "ABC123", fleet_id: null, driver_id: driverId }, decision, note, now);

  for (const [what, write] of [["a document", document], ["a rejected car", car("rejected")], ["a blocked car", car("blocked")]] as const) {
    for (const [name, letter] of Object.entries(NOTES)) {
      it(`${what}, 1000 × ${name}: the push is cut at 300 characters, the bell keeps every word`, async () => {
        const note = letter.repeat(Math.floor(1000 / letter.length));
        await write(note);
        const row = await bell();
        expect(row.body).toContain(note);
        const push = await pushed();
        if (parts(row.body).length > 300) {
          expect(parts(push.body)).toHaveLength(300);
          expectCleanCut(push.body, row.body);
        } else expect(push.body).toBe(row.body);
        expectFits(push);
      });
    }
  }

  it("a short note is pushed whole", async () => {
    await document("Bilden är suddig.");
    expect((await pushed()).body).toBe((await bell()).body);
  });

  it("a refund reason of 200 family emoji: the bell has them all, the push fits", async () => {
    const tripId = await insertTrip(database.db, await insertRider(database.db), { driverId, status: "completed" });
    await noticeDriverRefund(database.db, { trip_id: tripId, zone_id: "Z001", driver_id: driverId }, { amountMinor: 6500, currency: "SEK" }, "ref_size", FAMILY.repeat(200), now);
    expect((await bell()).body).toContain(FAMILY.repeat(200));
    const push = await pushed();
    expectFits(push);
    expectCleanCut(built(push).data["body"]!, (await bell()).body);
  });

  for (const [name, letter] of Object.entries(NOTES)) {
    it(`a long message from Movera (${name}) is cut at 300 characters, never inside one; exactly 300 stay whole`, async () => {
      const written = async (text: string) => {
        await moveraNotice(database.db, { ticket_id: "tkt_size", driver_id: driverId, zone_id: null }, text, undefined, now);
        return (await listNotifications(database.db, { audience: "driver", subjectId: driverId }, { limit: 5 })).items.map((n) => n.body);
      };
      expect(await written(letter.repeat(301))).toEqual([`${letter.repeat(299)}…`]);
      expect(await written(letter.repeat(300))).toContain(letter.repeat(300));
    });
  }

  it("only a typed note is cut at 300: another long text goes as far as the limit lets it", async () => {
    await notify(database.db, { audience: "driver", subjectId: driverId, kind: "review_warning", title: "T", body: "b".repeat(500) }, now);
    const push = await pushed();
    expect(push.body).toBe("b".repeat(500));
    expect(built(push).data["body"]).toBe("b".repeat(500));
  });
});
