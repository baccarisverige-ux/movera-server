import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { notify } from "../../src/notifications/service.js";
import { FcmSender, GoogleAccessTokens, type FetchLike, type PushMessage, type PushSender, type SendResult } from "../../src/push/fcm.js";
import { PushDispatcher } from "../../src/push/dispatcher.js";
import { OFFER_PUSH } from "../../src/dispatch/offerPush.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * Fable FABLE-OFFERS-SCALE-BACKUP-2026-12-29 MEDIUM 3 (the push line): one slow push must never hold back a new-offer
 * push, and no call to Google may hang without a time limit.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const ACCOUNT = { projectId: "movera-test", clientEmail: "push@movera-test.iam.example", privateKey, tokenUri: "https://oauth.example/token" };
const MESSAGE: PushMessage = { token: "t1", platform: "android", title: "t", body: "b", data: { kind: "new_offer" } };
const never = new Promise<never>(() => {});
/** The answer of [p], or "still waiting" after [ms]. */
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"still waiting">((resolve) => setTimeout(() => resolve("still waiting"), ms))]);
const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });

describe("FCM calls have a time limit", () => {
  it("a send to FCM that never answers gives retry after the time limit", async () => {
    const fetch: FetchLike = async (url) => (url === ACCOUNT.tokenUri ? reply(200, { access_token: "a", expires_in: 3600 }) : never);
    const sender = new FcmSender(ACCOUNT, new GoogleAccessTokens(ACCOUNT, fetch), fetch, undefined, undefined, { timeoutMs: 50 });
    expect(await within(sender.send(MESSAGE), 1000)).toBe("retry");
  });

  it("a token call to Google that never answers gives retry after the time limit, and the next send asks again", async () => {
    let tokenCalls = 0;
    const fetch: FetchLike = async (url) => {
      if (url === ACCOUNT.tokenUri) return ++tokenCalls === 1 ? never : reply(200, { access_token: "a", expires_in: 3600 });
      return reply(200, {});
    };
    const sender = new FcmSender(ACCOUNT, new GoogleAccessTokens(ACCOUNT, fetch, undefined, { timeoutMs: 50 }), fetch, undefined, undefined, { timeoutMs: 50 });
    expect(await within(sender.send(MESSAGE), 1000)).toBe("retry");
    expect(await within(sender.send(MESSAGE), 1000)).toBe("sent");
  });

  it("the time limit also aborts the request (the signal is passed to fetch)", async () => {
    let signal: AbortSignal | undefined;
    const fetch: FetchLike = async (url, init) => {
      if (url === ACCOUNT.tokenUri) return reply(200, { access_token: "a", expires_in: 3600 });
      signal = init.signal;
      return never;
    };
    const sender = new FcmSender(ACCOUNT, new GoogleAccessTokens(ACCOUNT, fetch), fetch, undefined, undefined, { timeoutMs: 50 });
    await within(sender.send(MESSAGE), 1000);
    expect(signal?.aborted).toBe(true);
  });
});

describe("offer pushes go in their own lane (database)", () => {
  let database: TestDatabase;
  const clock = { now: new Date("2026-12-29T10:00:00Z") };

  /** Holds every push whose token starts with "slow" until release(); everything else is sent at once. */
  class SlowSender implements PushSender {
    sent: string[] = [];
    private waiting: (() => void)[] = [];
    async send(message: PushMessage): Promise<SendResult> {
      if (message.token.startsWith("slow")) await new Promise<void>((resolve) => this.waiting.push(resolve));
      this.sent.push(message.token);
      return "sent";
    }
    release(): void {
      for (const r of this.waiting.splice(0)) r();
    }
  }
  const device = (token: string, subjectId: string) =>
    database.db.insertInto("push_devices").values({ token, actor: "driver", subject_id: subjectId, session_id: null, provider: "fcm", platform: "android", app_version: null, locale: null, updated_at: clock.now }).execute();
  const offerPush = (subjectId: string) =>
    notify(database.db, { audience: "driver", subjectId, kind: OFFER_PUSH.kind, title: "Ny resa", body: "b", data: { offerKind: "exclusive", sound: "offer", vibrate: "true" }, bell: false, pushUntil: new Date(clock.now.getTime() + 15_000) }, clock.now);
  const waitFor = async (check: () => boolean, ms = 1500) => {
    const until = Date.now() + ms;
    while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    return check();
  };

  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.drop();
  });
  beforeEach(async () => {
    clock.now = new Date(clock.now.getTime() + 3600_000);
    await database.db.deleteFrom("push_devices").execute();
    await database.db.updateTable("notifications").set({ pushed_at: clock.now }).where("pushed_at", "is", null).execute();
  });

  it("a new offer that comes while an ordinary push hangs is sent at once, not after it", async () => {
    const sender = new SlowSender();
    const pusher = new PushDispatcher(database.db, sender, { clock: () => clock.now, sleep: async () => {} });
    await device("slow-1", "drv_busy");
    await device("offer-1", "drv_offer");
    await notify(database.db, { audience: "driver", subjectId: "drv_busy", kind: "trip_message", title: "t", body: "b" }, clock.now);
    const first = pusher.sweep();
    await new Promise((r) => setTimeout(r, 50)); // the ordinary push is now in flight and hangs
    await offerPush("drv_offer");
    void pusher.sweep();
    const offerSent = await waitFor(() => sender.sent.includes("offer-1"));
    sender.release();
    await first;
    await pusher.sweep();
    expect(offerSent).toBe(true);
    expect(sender.sent).toEqual(["offer-1", "slow-1"]);
  });

  it("offer pushes are taken before ordinary notices that waited longer (a full line of notices does not delay them)", async () => {
    const sender = new SlowSender();
    const pusher = new PushDispatcher(database.db, sender, { clock: () => clock.now, sleep: async () => {}, batch: 2 });
    for (let i = 0; i < 4; i++) {
      await device(`slow-n${i}`, `drv_n${i}`);
      await notify(database.db, { audience: "driver", subjectId: `drv_n${i}`, kind: "trip_message", title: "t", body: "b" }, new Date(clock.now.getTime() - 60_000 + i));
    }
    await device("offer-2", "drv_offer2");
    await offerPush("drv_offer2");
    const all = pusher.sweep();
    const offerSent = await waitFor(() => sender.sent.includes("offer-2"));
    sender.release();
    const releaseLoop = setInterval(() => sender.release(), 5);
    expect(await all).toBe(5);
    clearInterval(releaseLoop);
    expect(offerSent).toBe(true);
    expect(sender.sent[0]).toBe("offer-2");
    expect(sender.sent.filter((t) => t.startsWith("slow-n"))).toHaveLength(4);
  });
});
