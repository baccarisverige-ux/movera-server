import { sql } from "kysely";
import type { Executor, Trx } from "../db/db.js";
import { liveDocument } from "../config/service.js";
import { scheduleTimer, type TimerHandler } from "../jobs/timers.js";
import { ownLanguage, pickNoticeLanguage } from "../notifications/noticeLanguage.js";
import { notify } from "../notifications/service.js";
import { NOT_HELD } from "../reservations/view.js";
import { DRIVER_ASSIGNED, RIDER_ONBOARD } from "../rules/transitions.js";

/**
 * v0.18.220 (contract.json#silentWhileOnline): a driver who closes the app while online stops sending positions but
 * stays online until the no-position rule sets him offline (noFixMinutes, default 5, unchanged). Now:
 *   - after silentExcludeSeconds (default 35) without a position he is left out of nearby cars and dispatch. Decided at
 *     each read from driver_locations.silent_after (written with every position, drivers/fixAge.ts notSilent), so the
 *     next position brings him back at once (a tunnel);
 *   - after silentPushSeconds (default 75) a job (every 15 s) sends ONE push "You're still online", once per silence.
 * The settings are DriverAppConfig.offers.autoOffline.silentExcludeSeconds / silentPushSeconds of the zone the
 * no-position rule uses. The contract copy does not carry them yet (0.18.220 is a draft), so the numbers and the texts
 * live here.
 */
export const SILENT_RANGES = { silentExcludeSeconds: { min: 20, max: 120, default: 35 }, silentPushSeconds: { min: 40, max: 300, default: 75 } } as const;
type SilentKey = keyof typeof SILENT_RANGES;
const KEYS = Object.keys(SILENT_RANGES) as SilentKey[];
export const SILENT_PUSH_KIND = "still_online";
export const SILENT_PUSH_DEEP_LINK = "movera-driver://home";
export const SILENT_PUSH_EVERY_SECONDS = 15;
type Lang = "sv" | "fr" | "en";
export const SILENT_PUSH_TEXT: { title: Record<Lang, string>; body: Record<Lang, string> } = {
  title: { sv: "Du är fortfarande online", fr: "Vous êtes toujours en ligne", en: "You're still online" },
  body: { sv: "Öppna Movera för att fortsätta få resor", fr: "Ouvrez Movera pour continuer à recevoir des courses", en: "Open Movera to keep getting rides" },
};

/**
 * v0.18.303 (contract.json#silentOnRide): the same one push for a driver on a ride, with the words the driver app already
 * has for an old position (staleFixTitle and staleFixBanner).
 */
export const SILENT_RIDE_PUSH_TEXT: { title: Record<Lang, string>; body: Record<Lang, string> } = {
  title: { sv: "Din position är gammal", fr: "Votre position est ancienne", en: "Your position is old" },
  body: { sv: "Öppna Movera", fr: "Ouvrez Movera", en: "Open Movera" },
};
/**
 * v0.18.303 (contract.json#silentOnRide.settings): offers.autoOffline.silentRideOn (default off) and silentRideMinutes of
 * the ride's zone: before pickup the staff mark and the rider's push after so many minutes without a position.
 */
export const SILENT_RIDE_MINUTES = { min: 2, max: 15, default: 3 } as const;
/** The timer of the ride's silence check (trips/ride/steps.ts driverSilenceHandler), one per trip. */
export const DRIVER_SILENCE = "driver_silence";
const rideMinutesOk = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= SILENT_RIDE_MINUTES.min && v <= SILENT_RIDE_MINUTES.max;

/** Read defensively: only true is on; missing or out of range = the default. */
export function silentRideOf(autoOffline: unknown): { on: boolean; minutes: number } {
  const raw = (typeof autoOffline === "object" && autoOffline !== null ? autoOffline : {}) as Record<string, unknown>;
  return { on: raw["silentRideOn"] === true, minutes: rideMinutesOk(raw["silentRideMinutes"]) ? raw["silentRideMinutes"] : SILENT_RIDE_MINUTES.default };
}
export async function silentRideFor(ex: Executor, zoneId: string): Promise<{ on: boolean; minutes: number }> {
  return silentRideOf((await liveDocument<{ offers?: { autoOffline?: unknown } }>(ex, "driver_app_config", zoneId))?.document.offers?.autoOffline);
}

const inRange = (key: SilentKey, v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= SILENT_RANGES[key].min && v <= SILENT_RANGES[key].max;

/** The two settings of an offers.autoOffline block, read defensively: missing, out of range or push <= exclude = the defaults. */
export function silentSecondsOf(autoOffline: unknown): { excludeSeconds: number; pushSeconds: number } {
  const raw = (typeof autoOffline === "object" && autoOffline !== null ? autoOffline : {}) as Record<string, unknown>;
  const excludeSeconds = inRange("silentExcludeSeconds", raw["silentExcludeSeconds"]) ? raw["silentExcludeSeconds"] : SILENT_RANGES.silentExcludeSeconds.default;
  const pushSeconds = inRange("silentPushSeconds", raw["silentPushSeconds"]) ? raw["silentPushSeconds"] : SILENT_RANGES.silentPushSeconds.default;
  return pushSeconds > excludeSeconds ? { excludeSeconds, pushSeconds } : { excludeSeconds: SILENT_RANGES.silentExcludeSeconds.default, pushSeconds: SILENT_RANGES.silentPushSeconds.default };
}

/** PUT / publish of driver_app_config: why its two settings are not valid (null = valid or absent). */
export function silentSettingsProblem(document: unknown): string | null {
  const auto = (document as { offers?: { autoOffline?: unknown } } | null | undefined)?.offers?.autoOffline;
  if (typeof auto !== "object" || auto === null) return null;
  const raw = auto as Record<string, unknown>;
  for (const key of KEYS) if (key in raw && !inRange(key, raw[key])) return `offers.autoOffline.${key} must be a whole number from ${SILENT_RANGES[key].min} to ${SILENT_RANGES[key].max}`;
  if ("silentRideOn" in raw && typeof raw["silentRideOn"] !== "boolean") return "offers.autoOffline.silentRideOn must be true or false";
  if ("silentRideMinutes" in raw && !rideMinutesOk(raw["silentRideMinutes"])) return `offers.autoOffline.silentRideMinutes must be a whole number from ${SILENT_RIDE_MINUTES.min} to ${SILENT_RIDE_MINUTES.max}`;
  const exclude = (raw["silentExcludeSeconds"] as number | undefined) ?? SILENT_RANGES.silentExcludeSeconds.default;
  const push = (raw["silentPushSeconds"] as number | undefined) ?? SILENT_RANGES.silentPushSeconds.default;
  if (("silentExcludeSeconds" in raw || "silentPushSeconds" in raw) && push <= exclude) return "offers.autoOffline.silentPushSeconds must be greater than silentExcludeSeconds";
  return null;
}

/**
 * The offers.autoOffline block of the live driver_app_config of the zone the no-position rule uses for driver `d`
 * (his stored position's zone, else his first home zone; the zone's own document, else its country standard), as one
 * SQL expression for the GPS path's first statement (no extra statement, test/drivers/location_statements.test.ts).
 */
export const AUTO_OFFLINE_OF_DRIVER_SQL = sql<unknown>`(
  SELECT c.document #> '{offers,autoOffline}'
    FROM (SELECT COALESCE((SELECT l.zone_id FROM driver_locations l WHERE l.driver_id = d.driver_id), d.zone_ids[1]) AS zone_id) z
    JOIN config_live c ON c.doc = 'driver_app_config'
     AND c.zone_id IN (z.zone_id, 'standard-' || (SELECT zz.country FROM zones zz WHERE zz.zone_id = z.zone_id))
   ORDER BY (c.zone_id = z.zone_id) DESC
   LIMIT 1)`;

/* ---------------------------------------------------------------- the one push per silence */

export const SILENT_PUSH = "silent_push";
/** The push is useless once the no-position rule has set him offline; with that rule off, an hour after the silence began. */
const PUSH_LOOKBACK_MS = 60 * 60 * 1000;

/** Books the first run (every instance calls this at start; one row wins). */
export async function ensureSilentPushTimer(ex: Executor, now: Date): Promise<void> {
  await ex
    .insertInto("timers")
    .values({ kind: SILENT_PUSH, ref_id: "all", due_at: new Date(now.getTime() + SILENT_PUSH_EVERY_SECONDS * 1000) })
    .onConflict((conflict) => conflict.columns(["kind", "ref_id"]).doNothing())
    .execute();
}

/**
 * One statement marks every online driver (not on a trip) whose push is due and not yet sent in this silence
 * (silent_push_at before received_at, or never), and returns them: two server copies never both send it. Then one push
 * each (push only, never a bell notice), not pushed after `received_at + PUSH_LOOKBACK_MS`.
 */
export async function sendSilentPushes(trx: Trx, now: Date): Promise<string[]> {
  const due = await sql<{ driver_id: string; language: string | null; received_at: Date; country: string | null }>`
    UPDATE driver_locations l
       SET silent_push_at = ${now}
      FROM drivers d
     WHERE d.driver_id = l.driver_id
       AND d.online_status = 'online' AND d.account_status = 'active'
       AND l.silent_push_due IS NOT NULL AND l.silent_push_due <= ${now}
       AND l.received_at > ${new Date(now.getTime() - PUSH_LOOKBACK_MS)}
       AND (l.silent_push_at IS NULL OR l.silent_push_at < l.received_at)
       AND NOT EXISTS (SELECT 1 FROM trips WHERE trips.driver_id = d.driver_id AND trips.status = ANY(${[...DRIVER_ASSIGNED]}::text[]) AND ${NOT_HELD})
    RETURNING l.driver_id, d.language, l.received_at, d.country`.execute(trx);
  for (const row of due.rows) {
    const language: Lang = ownLanguage(row.language) ?? pickNoticeLanguage(null, row.country);
    await notify(
      trx,
      {
        audience: "driver",
        subjectId: row.driver_id,
        kind: SILENT_PUSH_KIND,
        title: SILENT_PUSH_TEXT.title[language],
        body: SILENT_PUSH_TEXT.body[language],
        deepLink: SILENT_PUSH_DEEP_LINK,
        data: { silentSince: new Date(row.received_at).toISOString() },
        bell: false,
        pushUntil: new Date(new Date(row.received_at).getTime() + PUSH_LOOKBACK_MS),
      },
      now,
    );
  }
  return due.rows.map((row) => row.driver_id);
}

/** v0.18.303 (contract.json#silentOnRide.driverPush): the same push, once per silence, to a driver on a ride (accept to drop-off). */
export async function sendSilentRidePushes(trx: Trx, now: Date): Promise<string[]> {
  const due = await sql<{ driver_id: string; language: string | null; received_at: Date; country: string | null; trip_id: string }>`
    UPDATE driver_locations l
       SET silent_push_at = ${now}
      FROM drivers d JOIN trips ON trips.driver_id = d.driver_id AND trips.status = ANY(${[...DRIVER_ASSIGNED]}::text[]) AND ${NOT_HELD}
     WHERE d.driver_id = l.driver_id
       AND l.silent_push_due IS NOT NULL AND l.silent_push_due <= ${now}
       AND l.received_at > ${new Date(now.getTime() - PUSH_LOOKBACK_MS)}
       AND (l.silent_push_at IS NULL OR l.silent_push_at < l.received_at)
    RETURNING l.driver_id, d.language, l.received_at, d.country, trips.trip_id`.execute(trx);
  for (const row of due.rows) {
    const language: Lang = ownLanguage(row.language) ?? pickNoticeLanguage(null, row.country);
    await notify(
      trx,
      {
        audience: "driver",
        subjectId: row.driver_id,
        kind: SILENT_PUSH_KIND,
        title: SILENT_RIDE_PUSH_TEXT.title[language],
        body: SILENT_RIDE_PUSH_TEXT.body[language],
        deepLink: `movera-driver://trips/${row.trip_id}`,
        tripId: row.trip_id,
        data: { silentSince: new Date(row.received_at).toISOString(), tripId: row.trip_id },
        bell: false,
        pushUntil: new Date(new Date(row.received_at).getTime() + PUSH_LOOKBACK_MS),
      },
      now,
    );
  }
  return due.rows.map((row) => row.driver_id);
}

/**
 * v0.18.303 (contract.json#silentOnRide.beforePickup): the rides before pickup without the mark whose driver has been
 * silent for the zone's minutes. Reads only; each ride's own timer then looks at it under its lock.
 */
export async function bookSilentRideChecks(trx: Trx, now: Date): Promise<void> {
  const rows = await sql<{ trip_id: string; zone_id: string; since: Date }>`
    SELECT trips.trip_id, trips.zone_id, GREATEST(l.received_at, trips.accepted_at) AS since
      FROM trips LEFT JOIN driver_locations l ON l.driver_id = trips.driver_id
     WHERE trips.driver_id IS NOT NULL AND trips.driver_silent_alert IS NULL
       AND trips.status = ANY(${[...DRIVER_ASSIGNED].filter((s) => !RIDER_ONBOARD.has(s))}::text[]) AND ${NOT_HELD}
       AND GREATEST(l.received_at, trips.accepted_at) <= ${new Date(now.getTime() - SILENT_RIDE_MINUTES.min * 60_000)}`.execute(trx);
  for (const row of rows.rows) {
    const ride = await silentRideFor(trx, row.zone_id);
    if (ride.on && now.getTime() - new Date(row.since).getTime() >= ride.minutes * 60_000) await scheduleTimer(trx, { kind: DRIVER_SILENCE, refId: row.trip_id, dueAt: now });
  }
}

/** Every SILENT_PUSH_EVERY_SECONDS: book the next run, then send what is due. */
export const silentPushHandler: TimerHandler = async (trx, timer) => {
  const now = timer.firedAt;
  await trx
    .insertInto("timers")
    .values({ kind: SILENT_PUSH, ref_id: "all", due_at: new Date(now.getTime() + SILENT_PUSH_EVERY_SECONDS * 1000) })
    .onConflict((conflict) => conflict.columns(["kind", "ref_id"]).doNothing())
    .execute();
  await sendSilentPushes(trx, now);
  await sendSilentRidePushes(trx, now);
  await bookSilentRideChecks(trx, now);
};
