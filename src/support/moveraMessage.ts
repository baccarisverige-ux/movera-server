import { sql } from "kysely";
import { audit } from "../admin/audit.js";
import type { Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { newId } from "../ids.js";
import { scheduleTimer, type TimerHandler } from "../jobs/timers.js";
import { ownLanguage, personCountry, pickNoticeLanguage, TEXT_LANGUAGE } from "../notifications/noticeLanguage.js";
import { cutReason } from "../notifications/refundDriverNotice.js";
import { notify } from "../notifications/service.js";
import { assertMayOpen } from "./access.js";
import { join } from "./joined.js";
import * as desk from "./desk.js";

/**
 * v0.18.202 job 4 step 3 (contract.json#driverNoticeGroups.moveraSend; Fable 2026-12-05): a message from Movera to a
 * driver is a support ticket with origin movera, one open per driver; every message from Movera on it writes one
 * movera_message notice (group messages, important, bell, push after commit). Bulk sends run in the background, 200
 * drivers per batch in driver-id order, each batch in one transaction with the send's cursor, so a send stopped halfway
 * goes on from the cursor and never reaches a driver twice.
 */
type Lang = "sv" | "fr" | "en";
const MS = (contract as unknown as { driverNoticeGroups: { moveraSend: { defaultTitle: Record<Lang, string>; batchSize: number; bulkMaxIds: number } } }).driverNoticeGroups.moveraSend;
export const MOVERA_SEND = "movera_send";
export const MOVERA_BATCH = MS.batchSize;
export const MOVERA_BULK_MAX_IDS = MS.bulkMaxIds;

type Ticket = { ticket_id: string; driver_id: string | null; zone_id: string | null; country?: string | null };

/** The movera_message notice for one message from Movera on a driver's movera ticket (written in the caller's transaction). */
export async function moveraNotice(ex: Executor, ticket: Ticket, text: string, title: string | undefined, now: Date): Promise<string | null> {
  if (!ticket.driver_id) return null;
  const driver = await ex.selectFrom("drivers").select(TEXT_LANGUAGE).where("driver_id", "=", ticket.driver_id).executeTakeFirst();
  if (!driver) return null;
  const lang: Lang = ownLanguage(driver.language) ?? pickNoticeLanguage(null, ticket.country ?? (await personCountry(ex, "driver", ticket.driver_id)));
  return notify(ex, {
    audience: "driver",
    subjectId: ticket.driver_id,
    kind: "movera_message",
    title: title ?? MS.defaultTitle[lang],
    body: cutReason(text, 300) === text ? text : cutReason(text, 299),
    deepLink: `movera-driver://support/${ticket.ticket_id}`,
    bell: true,
    // The standard title in every language; a title or text a person at Movera wrote stays as written.
    data: { ticketId: ticket.ticket_id, ...(title === undefined ? { texts: { title: MS.defaultTitle } } : {}) },
  }, now);
}

/**
 * One message from Movera to one driver: into his open (or pending) movera ticket, else a new one; then the notice. `himself`:
 * this staff member writes to this driver, so he joins an open conversation (0.18.305), and one that a colleague has is
 * refused (0.18.308); a message to many does neither.
 */
export async function sendMoveraMessage(trx: Trx, adminId: string, driverId: string, body: { text: string; title?: string | undefined }, zoneId: string | null, now: Date, himself?: Principal) {
  let ticket = await trx.selectFrom("support_tickets").selectAll().where("driver_id", "=", driverId).where("origin", "=", "movera").where("status", "in", ["open", "pending"]).orderBy("created_at", "desc").limit(1).forUpdate().executeTakeFirst();
  if (ticket) {
    if (himself) {
      await assertMayOpen(trx, himself, ticket);
      await join(trx, ticket, adminId, now);
    }
    await trx.updateTable("support_tickets").set({ updated_at: now, last_message_at: now }).where("ticket_id", "=", ticket.ticket_id).execute();
  } else {
    const country = (await desk.countryOfZone(trx, zoneId)) ?? (await desk.personCountry(trx, { actor: "driver", subjectId: driverId }));
    ticket = await trx.insertInto("support_tickets").values({
      ticket_id: newId("tkt", now.getTime()), opened_by: "admin", visible_to_person: true, origin: "movera",
      rider_id: null, driver_id: driverId, trip_id: null, zone_id: zoneId, country, category: "help", subject: body.title ?? "Message from Movera",
      priority: "normal", assigned_admin_id: null, first_reply_at: now, created_at: now, updated_at: now, last_message_at: now,
    }).returningAll().executeTakeFirstOrThrow();
  }
  await trx.insertInto("ticket_messages").values({ message_id: newId("tmg", now.getTime()), ticket_id: ticket.ticket_id, sender: "support", admin_id: adminId, text: body.text, at: now }).execute();
  await desk.refreshWaiting(trx, ticket.ticket_id);
  await moveraNotice(trx, ticket, body.text, body.title, now);
  return ticket.ticket_id;
}

function scope(who: Principal): string[] | null {
  return who.zones.includes("*") ? null : who.zones;
}

/** POST /admin/drivers/messages: the send record and its first batch timer; the batches run in the background. */
export async function createBulkSend(trx: Trx, who: Principal, body: { driverIds?: string[] | undefined; all?: true | undefined; dryRun?: boolean | undefined; title: string; body: string }, now: Date): Promise<{ queued: number } | { sendId: string; queued: number; sentBy: string; sentAt: string }> {
  if ((body.driverIds === undefined) === (body.all === undefined)) throw badRequest("Send driverIds or all, not both.", "invalid_body");
  const zones = scope(who);
  let base = trx.selectFrom("drivers").where("account_status", "!=", "suspended").where("deletion_requested_at", "is", null).where("erased_at", "is", null).where("created_at", "<=", now);
  let driverIds: string[] | null = null;
  if (body.driverIds) {
    driverIds = [...new Set(body.driverIds)].sort();
    const found = await trx.selectFrom("drivers").select(["driver_id", "zone_ids"]).where("driver_id", "in", driverIds).execute();
    if (found.length !== driverIds.length) throw notFound("No such driver.", "driver_not_found");
    if (zones && found.some((d) => !d.zone_ids.some((z) => zones.includes(z)))) throw new ApiError("forbidden", "A driver is outside your zones.", { reason: "zone_out_of_scope" });
    base = base.where("driver_id", "in", driverIds);
  } else if (zones) {
    base = base.where(sql<boolean>`zone_ids && ${sql.val(zones)}::text[]`);
  }
  const queued = Number((await base.select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirstOrThrow()).n);
  // Fix 2: the confirm step's count, from this same query; nothing is sent or stored.
  if (body.dryRun) return { queued };
  const sendId = newId("snd", now.getTime());
  await trx.insertInto("movera_sends").values({ send_id: sendId, admin_id: who.subjectId, all_drivers: body.all === true, driver_ids: driverIds, zone_ids: zones, title: body.title, body: body.body, queued, created_at: now }).execute();
  await scheduleTimer(trx, { kind: MOVERA_SEND, refId: sendId, dueAt: now }, { wake: true });
  await audit(trx, { adminId: who.subjectId, action: "driver.message_bulk", targetType: "driver", targetId: body.all ? "all" : driverIds!.join(",").slice(0, 200), zoneId: null, detail: { sendId, queued }, at: now });
  return { sendId, queued, sentBy: who.subjectId, sentAt: now.toISOString() };
}

/** One batch of a bulk send (the timer handler); books the next batch while drivers are left. */
export const moveraSendHandler: TimerHandler = async (trx, timer) => {
  const now = timer.firedAt;
  const send = await trx.selectFrom("movera_sends").selectAll().where("send_id", "=", timer.refId).forUpdate().executeTakeFirst();
  if (!send || send.done) return;
  let q = trx.selectFrom("drivers").select(["driver_id", "zone_ids", "account_status", "deletion_requested_at", "erased_at"]);
  if (send.driver_ids) q = q.where("driver_id", "in", send.driver_ids.length ? send.driver_ids : ["-"]);
  else if (send.zone_ids) q = q.where(sql<boolean>`zone_ids && ${sql.val(send.zone_ids)}::text[]`);
  if (send.cursor) q = q.where("driver_id", ">", send.cursor);
  // Fix 1: a snapshot: only drivers who existed when the send was accepted, so sent never exceeds queued.
  q = q.where("created_at", "<=", send.created_at);
  const batch = await q.orderBy("driver_id").limit(MOVERA_BATCH).execute();
  let sent = 0, skipped = 0;
  for (const d of batch) {
    if (d.account_status === "suspended" || d.deletion_requested_at !== null || d.erased_at !== null) { skipped++; continue; }
    // A new ticket goes to the sender's own team: the first of the driver's zones that the sender covered (null = all).
    const zoneId = d.zone_ids.find((z) => send.zone_ids === null || send.zone_ids.includes(z)) ?? d.zone_ids[0] ?? null;
    await sendMoveraMessage(trx, send.admin_id, d.driver_id, { text: send.body, title: send.title }, zoneId, now);
    sent++;
  }
  const last = batch[batch.length - 1];
  const done = batch.length < MOVERA_BATCH;
  await trx.updateTable("movera_sends").set({ sent: send.sent + sent, skipped: send.skipped + skipped, cursor: last ? last.driver_id : send.cursor, done }).where("send_id", "=", send.send_id).execute();
  if (!done) await scheduleTimer(trx, { kind: MOVERA_SEND, refId: send.send_id, dueAt: now });
};

/** GET /admin/drivers/messages/{sendId}. */
export async function bulkSendStatus(ex: Executor, who: Principal, sendId: string) {
  const s = await ex.selectFrom("movera_sends").selectAll().where("send_id", "=", sendId).executeTakeFirst();
  const zones = scope(who);
  if (!s || (zones && (s.zone_ids === null || !s.zone_ids.some((z) => zones.includes(z))) && s.admin_id !== who.subjectId)) throw notFound("No such send.", "send_not_found");
  return { sendId: s.send_id, all: s.all_drivers, queued: s.queued, sent: s.sent, skipped: s.skipped, done: s.done, sentBy: s.admin_id, sentAt: s.created_at.toISOString() };
}
