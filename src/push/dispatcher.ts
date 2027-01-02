import { createHash, createHmac } from "node:crypto";
import { sql } from "kysely";
import type { Db } from "../db/db.js";
import { OFFER_PUSH } from "../dispatch/offerPush.js";
import { riderPushAlwaysSent } from "../notifications/tripPush.js";
import { scrubText } from "../telemetry/scrub.js";
import { forgetWarnedPhones, pushTargets } from "./devices.js";
import type { PushSender, SendResult } from "./fcm.js";
import { pushBody } from "./size.js";

/**
 * Sends every bell notice as a push (contract v0.18.3 auth.devices.sending, owner decision R7). notify() only writes
 * the row inside its command's transaction and kicks this dispatcher; the dispatcher claims rows with pushed_at NULL
 * (FOR UPDATE SKIP LOCKED, so several instances never send one twice), which only exist once the command committed,
 * and sends outside any transaction. A rolled-back notice is never seen. A periodic sweep catches a kick that came
 * before the commit. One retry per device; tokens FCM calls dead are removed. Notices older than MAX_AGE_MS (push was
 * off, the server was down) are marked and not sent.
 *
 * Fable FABLE-OFFERS-SCALE-BACKUP-2026-12-29 MEDIUM 3: new-offer pushes (bell false, kind OFFER_PUSH.kind) have their
 * own lane. Each lane claims and sends on its own, so a slow push or a long line of ordinary notices never holds back an
 * offer push (an Exclusive offer lives 15 s); every call to Google also has a time limit (fcm.ts).
 */

/** The two lanes: new-offer pushes, and everything else. */
type Lane = "offer" | "other";
const LANES: readonly Lane[] = ["offer", "other"];

/**
 * A short one-way hash of a driver/rider id for logs (follow-up 2026-11-26). With [key] (PUSH_LOG_HASH_KEY, review of
 * #337) it is an HMAC, so nobody holding only the logs can test guessed ids; without it a plain salted SHA-256.
 */
export const subjectHash = (audience: string, subjectId: string, key?: string): string => {
  const input = `movera-push-subject:${audience}:${subjectId}`;
  return (key ? createHmac("sha256", key).update(input) : createHash("sha256").update(input)).digest("hex").slice(0, 16);
};

export type PushLogger = { warn: (data: object, message: string) => void; info?: (data: object, message: string) => void };

export type DispatcherOptions = {
  clock?: () => Date;
  logger?: PushLogger;
  /** PUSH_LOG_HASH_KEY: the HMAC key of [subjectHash] in failure lines (never logged). */
  hashKey?: string;
  /** Wait before the one retry of a device. */
  retryDelayMs?: number;
  /** How often the sweep runs without a kick. */
  sweepMs?: number;
  maxAgeMs?: number;
  batch?: number;
  sleep?: (ms: number) => Promise<void>;
};

const KICK_DELAYS_MS = [50, 1500];

type PushRow = {
  notification_id: string;
  audience: "rider" | "driver";
  subject_id: string;
  kind: string;
  title: string;
  body: string;
  deep_link: string | null;
  created_at: Date;
  bell: boolean;
  push_until: Date | null;
  data: Record<string, unknown> | null;
  notice_group: string | null;
  important: boolean;
};

export class PushDispatcher {
  private readonly clock: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private timers = new Set<NodeJS.Timeout>();
  private interval: NodeJS.Timeout | undefined;
  private lanes: Record<Lane, { running: Promise<number> | undefined; again: boolean }> = { offer: { running: undefined, again: false }, other: { running: undefined, again: false } };
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly sender: PushSender,
    private readonly options: DispatcherOptions = {},
  ) {
    this.clock = options.clock ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  start(): void {
    this.stopped = false;
    this.interval = setInterval(() => void this.sweepSafely(), this.options.sweepMs ?? 15_000);
    this.interval.unref();
    this.kick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    await Promise.all(LANES.map((lane) => this.lanes[lane].running?.catch(() => 0)));
  }

  /** Called by notify(): never waits, never throws. */
  kick(): void {
    if (this.stopped) return;
    for (const ms of KICK_DELAYS_MS) {
      const t = setTimeout(() => {
        this.timers.delete(t);
        void this.sweepSafely();
      }, ms);
      t.unref();
      this.timers.add(t);
    }
  }

  private async sweepSafely(): Promise<void> {
    try {
      await this.sweep();
    } catch (error) {
      this.options.logger?.warn({ err: { message: scrubText(String((error as Error)?.message ?? error)) } }, "push sweep failed");
    }
  }

  /** Sends what is waiting in both lanes; returns how many notices were taken. One sweep at a time per lane and instance. */
  async sweep(): Promise<number> {
    const counts = await Promise.all(LANES.map((lane) => this.sweepLane(lane)));
    return counts.reduce((a, b) => a + b, 0);
  }

  private sweepLane(lane: Lane): Promise<number> {
    const state = this.lanes[lane];
    if (state.running) {
      state.again = true;
      return state.running;
    }
    state.running = (async () => {
      let total = 0;
      do {
        state.again = false;
        let n: number;
        do {
          n = await this.sweepOnce(lane);
          total += n;
        } while (n > 0 && !this.stopped);
      } while (state.again && !this.stopped);
      return total;
    })().finally(() => (state.running = undefined));
    return state.running;
  }

  private async sweepOnce(lane: Lane): Promise<number> {
    const now = this.clock();
    const isOffer = sql`(kind = ${OFFER_PUSH.kind} AND bell IS FALSE)`;
    const inLane = lane === "offer" ? sql`${isOffer} IS TRUE` : sql`${isOffer} IS NOT TRUE`;
    const rows = await sql<PushRow>`
      UPDATE notifications SET pushed_at = ${now}
      WHERE notification_id IN (
        SELECT notification_id FROM notifications WHERE pushed_at IS NULL AND ${inLane} ORDER BY created_at LIMIT ${this.options.batch ?? 50} FOR UPDATE SKIP LOCKED
      )
      RETURNING notification_id, audience, subject_id, kind, title, body, deep_link, created_at, bell, push_until, data, notice_group, important`.execute(this.db);
    const maxAge = this.options.maxAgeMs ?? 60 * 60 * 1000;
    // v0.18.6 (G4 decision 1): a push with push_until (a new offer) is dropped once the offer has run out.
    const due = (row: PushRow) => now.getTime() - new Date(row.created_at).getTime() <= maxAge && (row.push_until === null || new Date(row.push_until).getTime() > now.getTime());
    await Promise.all(rows.rows.filter(due).map((row) => this.pushOne(row, now)));
    // v0.18.353: also after a warning that was too old to send.
    for (const row of rows.rows) await forgetWarnedPhones(this.db, row);
    return rows.rows.length;
  }

  private async pushOne(row: PushRow, now: Date): Promise<void> {
    // v0.18.9 owner rule 16: the ride-check push is safety and always goes, whatever the ride-updates choice.
    // v0.18.53 §75 (owner Q36-Q39, contract.json#riderTripPush.consent): rideUpdates false stops only the optional
    // trip moments (driver_found, driver_arriving) and kinds outside the always-sent set (riderPushAlwaysSent); arrived,
    // a new driver, cancelled, no driver found, failed, the booked-ride no-driver kinds (to the rider) and a support answer always go.
    if (row.audience === "rider" && !riderPushAlwaysSent(row.kind, row.data)) {
      const rider = await this.db.selectFrom("riders").select("consents").where("rider_id", "=", row.subject_id).executeTakeFirst();
      if ((rider?.consents as { rideUpdates?: unknown } | null | undefined)?.rideUpdates === false) return;
    }
    // Checker LOW 9 (G4 decision 1): a new-offer push goes only while its offer is still open (not withdrawn, taken,
    // declined or expired), not only before push_until.
    const offerId = row.bell === false ? row.data?.["offerId"] : undefined;
    if (typeof offerId === "string") {
      const offer = await this.db.selectFrom("offers").select(["status", "expires_at"]).where("offer_id", "=", offerId).executeTakeFirst();
      if (offer === undefined || offer.status !== "open" || offer.expires_at.getTime() <= now.getTime()) return;
    }
    // v0.18.56 §78 (inAppCalls.push): an incoming-call push goes only while that call still rings.
    const callId = row.kind === "call_ringing" ? row.data?.["callId"] : undefined;
    if (typeof callId === "string") {
      const ringing = await this.db.selectFrom("trip_calls").select("state").where("call_id", "=", callId).executeTakeFirst();
      if (ringing?.state !== "ringing") return;
    }
    // v0.18.353: only phones that are signed in now, and the one warning a signed-out phone still gets.
    const devices = await pushTargets(this.db, row, now);
    // v0.18.6 (contract.json#driverOffers.push.data): a push-only row (the new-offer push) carries its own data too,
    // as strings, and the sound rule; bell notices keep the v0.18.3 data.
    const extra = row.bell === false ? Object.fromEntries(Object.entries(row.data ?? {}).map(([k, v]) => [k, String(v)])) : {};
    // v0.18.202 (contract.json#driverNoticeGroups): a grouped (driver) row also carries group and important, as strings.
    const data = { ...extra, notificationId: row.notification_id, kind: row.kind, deepLink: row.deep_link ?? "", ...(row.notice_group ? { group: row.notice_group, important: String(row.important) } : {}) };
    const sound = extra["sound"] === "offer" || extra["sound"] === "none" ? (extra["sound"] as "offer" | "none") : undefined;
    // v0.18.346 (contract.json#driverSound.offerSounds.push): the driver's own offer sound, written only when he saved one.
    const offerSoundId = sound === "offer" && typeof extra["offerSoundId"] === "string" && extra["offerSoundId"] !== "" ? extra["offerSoundId"] : undefined;
    const ttlSeconds = row.push_until === null ? undefined : Math.max(1, Math.ceil((new Date(row.push_until).getTime() - now.getTime()) / 1000));
    await Promise.all(
      devices.map(async (device) => {
        const message = { token: device.token, platform: device.platform, app: row.audience, title: row.title, body: pushBody(row), data, ...(sound ? { sound } : {}), ...(offerSoundId ? { offerSoundId } : {}), ...(ttlSeconds ? { ttlSeconds } : {}) };
        let result: SendResult = await this.sender.send(message);
        if (result === "retry" && !this.stopped) {
          await this.sleep(this.options.retryDelayMs ?? 2000);
          result = await this.sender.send(message);
        }
        if (result === "dead_token") {
          await this.db.deleteFrom("push_devices").where("token", "=", device.token).where("actor", "=", row.audience).execute();
        } else if (result !== "sent") {
          // Follow-up 2026-11-26: which app and a hash of whose id (never the token or the raw id).
          this.options.logger?.warn({ notificationId: row.notification_id, kind: row.kind, app: row.audience, subjectHash: subjectHash(row.audience, row.subject_id, this.options.hashKey), platform: device.platform, result }, "push not delivered to one device");
        }
      }),
    );
  }
}
