import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import type { TripRow } from "../db/tripLog.js";
import { cutReason } from "../notifications/refundDriverNotice.js";
import { notify } from "../notifications/service.js";
import { PRESENCE_STALE_MS } from "../realtime/streams.js";
import { DRIVER_ASSIGNED, type TripStatus } from "../rules/transitions.js";
import { chatSettingsFor, languageOf, type Texts } from "./settings.js";

/**
 * v0.18.246 (contract.json#chat.awayPush): a push for a new ride chat message while the reader's app is away. Push only
 * (never in GET /notifications), with the sender's first name and never the text. Two switches, by the reader's side,
 * both off by default. The caller holds the trip lock, so two messages at once cannot both pass the 30-second rule.
 */
type Side = "driver" | "rider";
type Spec = {
  kind: string; perRideSeconds: number; notLaterThanMinutes: number; deepLink: Record<Side, string>;
  texts: { title: Texts; titleNoName: Record<Side, Texts>; titleSupport: Texts; body: Record<Side, Texts> };
};
const SPEC = (contract as unknown as { chat: { awayPush: Spec } }).chat.awayPush;
export const CHAT_PUSH_KIND = SPEC.kind;
/** The contract's longest first name; a longer one is cut so the push keeps its size. */
const NAME_MAX = 40;

const readerOf = (trip: Pick<TripRow, "rider_id" | "driver_id">, side: Side) => (side === "rider" ? trip.rider_id : trip.driver_id);

export async function pushChatMessage(trx: Trx, trip: TripRow, message: { from: Side | "support"; auto?: "arrived" | "on_my_way" }, now: Date): Promise<void> {
  if (message.auto === "arrived") return; // the arrival push says it already
  const { awayPush } = await chatSettingsFor(trx, trip.zone_id);
  for (const side of ["driver", "rider"] as const) {
    if (side !== message.from && awayPush[side]) await pushTo(trx, trip, side, message.from, now);
  }
}

async function pushTo(trx: Trx, trip: TripRow, side: Side, from: Side | "support", now: Date): Promise<void> {
  const subjectId = readerOf(trip, side);
  if (subjectId === null) return;
  const open = await trx.selectFrom("trip_stream_presence").select("stream_id")
    .where("trip_id", "=", trip.trip_id).where("actor", "=", side).where("subject_id", "=", subjectId)
    .where("seen_at", ">", new Date(now.getTime() - PRESENCE_STALE_MS)).executeTakeFirst();
  if (open) return;
  const recent = await trx.selectFrom("notifications").select("notification_id")
    .where("trip_id", "=", trip.trip_id).where("kind", "=", CHAT_PUSH_KIND).where("audience", "=", side).where("subject_id", "=", subjectId)
    .where("created_at", ">", new Date(now.getTime() - SPEC.perRideSeconds * 1000)).executeTakeFirst();
  if (recent) return;
  const lang = await languageOf(trx, { actor: side, subjectId }, trip.zone_id);
  const name = from === "support" ? "" : await firstName(trx, trip, from);
  const title = from === "support" ? SPEC.texts.titleSupport[lang] : name === "" ? SPEC.texts.titleNoName[side][lang] : SPEC.texts.title[lang].replace("{name}", () => name);
  await notify(trx, {
    audience: side, subjectId, kind: CHAT_PUSH_KIND, title, body: SPEC.texts.body[side][lang],
    deepLink: SPEC.deepLink[side].replace("{tripId}", trip.trip_id), tripId: trip.trip_id, data: { tripId: trip.trip_id },
    bell: false, pushUntil: new Date(now.getTime() + SPEC.notLaterThanMinutes * 60_000),
  }, now);
}

async function firstName(ex: Executor, trip: TripRow, side: Side): Promise<string> {
  const row = side === "rider"
    ? await ex.selectFrom("riders").select("first_name").where("rider_id", "=", trip.rider_id).executeTakeFirst()
    : await ex.selectFrom("drivers").select("first_name").where("driver_id", "=", trip.driver_id).executeTakeFirst();
  return cutReason((row?.first_name ?? "").trim(), NAME_MAX);
}

/** Looked at again when the push is sent: the ride is still going and this reader is still on it. */
export async function chatPushStillDue(ex: Executor, side: Side, subjectId: string, tripId: string): Promise<boolean> {
  const trip = await ex.selectFrom("trips").select(["status", "rider_id", "driver_id"]).where("trip_id", "=", tripId).executeTakeFirst();
  return trip !== undefined && trip.driver_id !== null && DRIVER_ASSIGNED.has(trip.status as TripStatus) && readerOf(trip, side) === subjectId;
}
