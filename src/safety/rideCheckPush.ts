import { contract } from "../contract/contract.js";
import type { Trx } from "../db/db.js";
import { notify } from "../notifications/service.js";
import { noticeLanguage } from "../notifications/noticeLanguage.js";

/**
 * v0.18.9 owner rule 16 (2026-11-01, G7 open question 3, contract.json#onTrip.rideCheck.push): every server ride check
 * is also sent as a push to the rider and the driver (safety), so a phone in the background or locked still asks. Push
 * only (bell false), not sent after answerBy. Title texts.title, body texts.<trigger> (the rider: textsRider first), in the person's language, else
 * the trip's country language (SE sv, FR fr), else English.
 */

type Lang = "sv" | "fr" | "en";
type Texts = Record<Lang, string>;
type RideCheckContract = {
  push: { kind: string; deepLink: Record<"rider" | "driver", string>; sound: string; vibrate: boolean };
  texts: Record<string, Texts>;
  /** v0.18.233: the rider's own words where they differ from texts. */
  textsRider: Record<string, Partial<Texts> | string>;
};
const RC = (contract as unknown as { onTrip: { rideCheck: RideCheckContract } }).onTrip.rideCheck;
export const RIDE_CHECK_PUSH = RC.push;

/** The line under the title: the reason, never a number. The rider's own words first (contract.json#onTrip.rideCheck.textsRider). */
export function rideCheckPushBody(side: "rider" | "driver", trigger: string, language: Lang): string {
  const own = side === "rider" ? RC.textsRider[trigger] : undefined;
  return (typeof own === "object" ? own[language] : undefined) ?? (RC.texts[trigger] ?? RC.texts["title"]!)[language];
}

export async function queueRideCheckPush(
  trx: Trx,
  trip: { trip_id: string; zone_id: string },
  side: "rider" | "driver",
  subjectId: string,
  check: { checkId: string; trigger: string; answerBy: string },
  now: Date,
): Promise<void> {
  // v0.18.66 §87: the one notice-language rule (the person's language, else the trip country's, TN fr, else en).
  const language: Lang = await noticeLanguage(trx, { actor: side, id: subjectId }, trip.zone_id);
  await notify(
    trx,
    {
      audience: side,
      subjectId,
      kind: RC.push.kind,
      title: RC.texts["title"]![language],
      body: rideCheckPushBody(side, check.trigger, language),
      deepLink: RC.push.deepLink[side].replace("{tripId}", trip.trip_id),
      tripId: trip.trip_id,
      data: { tripId: trip.trip_id, checkId: check.checkId, trigger: check.trigger, answerBy: check.answerBy, sound: RC.push.sound, vibrate: RC.push.vibrate ? "true" : "false" },
      bell: false,
      pushUntil: new Date(check.answerBy),
    },
    now,
  );
}
