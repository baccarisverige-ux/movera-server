import { sql } from "kysely";
import type { Executor } from "../db/db.js";
import { badRequest, notFound } from "../http/errors.js";
import { newId } from "../ids.js";
import { ownLanguage, TEXT_LANGUAGE } from "./noticeLanguage.js";
import { DRIVER_HIDDEN_KINDS, noticeGroupOf, NOTICE_GROUPS, RIDER_HIDDEN_KINDS, type NoticeGroup } from "./groups.js";

/**
 * In-app notifications (contract `Notification`, GET /notifications, POST /notifications/{id}/read): one row per
 * notice to a rider or driver, newest first; the app polls them and marks them read. Written inside the command
 * that causes them, so a notice never exists without its cause.
 */

export type Audience = "rider" | "driver";

type NotificationRow = {
  notification_id: string;
  audience: Audience;
  subject_id: string;
  kind: string;
  title: string;
  body: string;
  deep_link: string | null;
  trip_id: string | null;
  data: Record<string, unknown>;
  read_at: Date | null;
  created_at: Date;
  /** v0.18.202 (migration 0155): Notification.group / important (contract.json#driverNoticeGroups). */
  notice_group?: NoticeGroup | null;
  important?: boolean;
};

/**
 * Deep fix 2026-11-02 (live sweep: "old texts stay Swedish"): a notice that carries data.texts { title, body } in every
 * language is shown in the reader's language now; others as written.
 */
export function notificationView(row: NotificationRow, language?: string | null) {
  const texts = (row.data as { texts?: { title?: Record<string, string>; body?: Record<string, string> } }).texts;
  const lang = language && texts?.title?.[language] ? language : null;
  const { texts: _t, ...data } = row.data as Record<string, unknown>;
  void _t;
  row = { ...row, data };
  return {
    notificationId: row.notification_id,
    audience: row.audience,
    kind: row.kind,
    title: lang ? texts!.title![lang]! : row.title,
    body: lang && texts?.body?.[lang] ? texts.body[lang]! : row.body,
    at: row.created_at.toISOString(),
    read: row.read_at !== null,
    ...(row.trip_id ? { tripId: row.trip_id } : {}),
    ...(row.deep_link ? { deepLink: row.deep_link } : {}),
    ...(Object.keys(row.data).length ? { data: row.data } : {}),
    // v0.18.202: driver rows only (rider rows carry neither; old clients ignore both).
    ...(row.notice_group ? { group: row.notice_group, important: row.important === true } : {}),
  };
}

/**
 * After a notice is written, the push dispatcher (src/push/dispatcher.ts) is kicked: it sends the push only once the
 * command has committed, outside this transaction, so a push never slows or breaks the command (contract v0.18.3 R7).
 */
const notifyListeners = new Set<() => void>();
export function onNotify(listener: () => void): () => void {
  notifyListeners.add(listener);
  return () => notifyListeners.delete(listener);
}

export async function notify(
  ex: Executor,
  notice: {
    audience: Audience;
    subjectId: string;
    kind: string;
    title: string;
    body: string;
    deepLink?: string;
    tripId?: string;
    data?: Record<string, unknown>;
    /** v0.18.6 (G4 decision 1): false = push only, never a bell notice (the new-offer push). */
    bell?: boolean;
    /** v0.18.6: not pushed after this time (the offer's expiresAt). */
    pushUntil?: Date;
  },
  now: Date,
): Promise<string> {
  const notificationId = newId("ntf", now.getTime());
  const grouped = noticeGroupOf(notice.audience, notice.kind);
  await ex
    .insertInto("notifications")
    .values({
      notification_id: notificationId,
      audience: notice.audience,
      subject_id: notice.subjectId,
      kind: notice.kind,
      title: notice.title,
      body: notice.body,
      deep_link: notice.deepLink ?? null,
      trip_id: notice.tripId ?? null,
      data: JSON.stringify(notice.data ?? {}),
      created_at: now,
      notice_group: grouped.group,
      important: grouped.important,
      ...(notice.bell === false ? { bell: false } : {}),
      ...(notice.pushUntil ? { push_until: notice.pushUntil } : {}),
    })
    .execute();
  for (const listener of notifyListeners) {
    try {
      listener();
    } catch {
      // a push kick never breaks the command
    }
  }
  return notificationId;
}

/** GET /notifications?cursor&limit&unreadOnly: newest first; cursor = the last row's (createdAt, id). */
/** GET /notifications: the first page's size when the app names none (also GET /driver/home-badges, v0.18.145). */
export const NOTIFICATION_PAGE = 50;

/** v0.18.202: the bell rows a person sees (list and counts alike): bell true, minus the kinds hidden for a driver or a rider. */
function bellRows(ex: Executor, who: { audience: Audience; subjectId: string }) {
  const hidden = who.audience === "driver" ? DRIVER_HIDDEN_KINDS : RIDER_HIDDEN_KINDS;
  return ex.selectFrom("notifications").where("audience", "=", who.audience).where("subject_id", "=", who.subjectId).where("bell", "=", true).where("kind", "not in", [...hidden]);
}

/**
 * The reader's own language (the first half of noticeLanguage's rule). None set: the row stays as written, because
 * noticeLanguage already chose the trip country's or the person's country's language when the notice was written.
 */
async function readerLanguage(ex: Executor, who: { audience: Audience; subjectId: string }) {
  const person = who.audience === "rider"
    ? await ex.selectFrom("riders").select(TEXT_LANGUAGE).where("rider_id", "=", who.subjectId).executeTakeFirst()
    : await ex.selectFrom("drivers").select(TEXT_LANGUAGE).where("driver_id", "=", who.subjectId).executeTakeFirst();
  return ownLanguage(person?.language);
}

export async function listNotifications(ex: Executor, who: { audience: Audience; subjectId: string }, input: { cursor?: string | undefined; limit: number; unreadOnly?: boolean | undefined; group?: NoticeGroup[] | undefined; excludeGroup?: NoticeGroup[] | undefined }) {
  // v0.18.6: push-only rows (bell = false, the new-offer push) are never bell notices.
  let q = bellRows(ex, who).selectAll();
  // v0.18.202: group = only those groups; excludeGroup = all but those (rows without a group always stay).
  if (input.group?.length && input.excludeGroup?.length) throw badRequest("Send group or excludeGroup, not both.", "group_and_exclude");
  if (input.group?.length) q = q.where("notice_group", "in", input.group);
  if (input.excludeGroup?.length) { const ex2 = input.excludeGroup; q = q.where((eb) => eb.or([eb("notice_group", "is", null), eb("notice_group", "not in", ex2)])); }
  if (input.unreadOnly) q = q.where("read_at", "is", null);
  if (input.cursor) {
    const [at, id] = Buffer.from(input.cursor, "base64url").toString("utf8").split("|");
    if (!at || !id || Number.isNaN(Date.parse(at))) throw badRequest("The cursor is not valid.", "invalid_cursor");
    q = q.where(sql<boolean>`(created_at, notification_id) < (${new Date(at)}, ${id})`);
  }
  const rows = await q.orderBy("created_at", "desc").orderBy("notification_id", "desc").limit(input.limit + 1).execute();
  const page = rows.slice(0, input.limit) as unknown as NotificationRow[];
  const last = page[page.length - 1];
  const language = await readerLanguage(ex, who);
  return {
    items: page.map((r) => notificationView(r, language)),
    nextCursor: rows.length > input.limit && last ? Buffer.from(`${last.created_at.toISOString()}|${last.notification_id}`).toString("base64url") : null,
  };
}

/** POST /notifications/{id}/read: own notices only; reading twice is fine. */
export async function markNotificationRead(ex: Executor, who: { audience: Audience; subjectId: string }, notificationId: string, now: Date) {
  const row = await ex.selectFrom("notifications").selectAll().where("notification_id", "=", notificationId).executeTakeFirst();
  if (row === undefined || row.audience !== who.audience || row.subject_id !== who.subjectId || row.bell === false) throw notFound("No such notification.", "notification_not_found");
  if (row.read_at === null) await ex.updateTable("notifications").set({ read_at: now }).where("notification_id", "=", notificationId).execute();
  return notificationView({ ...(row as unknown as NotificationRow), read_at: row.read_at ?? now }, await readerLanguage(ex, who));
}

/** Unread notices of one kind, for a badge. */
export async function unreadCount(ex: Executor, who: { audience: Audience; subjectId: string }, kind?: string): Promise<number> {
  let q = bellRows(ex, who).select((eb) => eb.fn.countAll<string>().as("n")).where("read_at", "is", null);
  if (kind) q = q.where("kind", "=", kind);
  return Number((await q.executeTakeFirstOrThrow()).n);
}

/**
 * v0.18.202 GET /notifications/unread-counts: { total, important, byGroup, ungrouped } of the unread bell rows, the same
 * rows as the list (bell true, hidden kinds left out). One grouped query on the unread index (migration 0156).
 */
export async function unreadCounts(ex: Executor, who: { audience: Audience; subjectId: string }) {
  const rows = await bellRows(ex, who)
    .where("read_at", "is", null)
    .select(["notice_group", (eb) => eb.fn.countAll<string>().as("n"), (eb) => eb.fn.sum<string>(sql<number>`CASE WHEN important THEN 1 ELSE 0 END`).as("imp")])
    .groupBy("notice_group")
    .execute();
  const byGroup = Object.fromEntries(NOTICE_GROUPS.map((g) => [g, 0])) as Record<NoticeGroup, number>;
  let total = 0, important = 0, ungrouped = 0;
  for (const r of rows) {
    const n = Number(r.n);
    total += n;
    important += Number(r.imp ?? 0);
    if (r.notice_group) byGroup[r.notice_group] = n;
    else ungrouped += n;
  }
  return { total, important, byGroup, ungrouped };
}
