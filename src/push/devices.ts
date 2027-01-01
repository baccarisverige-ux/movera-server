import { sql } from "kysely";
import type { Executor } from "../db/db.js";

/**
 * contract.json#auth.devices.note (v0.18.353): a push goes only to a phone whose sign-in is alive when it is
 * sent. Every read of push addresses for sending goes through here.
 *
 * One exception: the warning about the very event that ended the phone's sign-in goes to that phone once, because it is
 * written for the person who holds it. Each kind with the reason the sign-in ended (auth_sessions.revoked_reason).
 */
export const WARNS_THE_SIGNED_OUT_PHONE: Readonly<Record<string, string>> = {
  signed_in_elsewhere: "signed_in_elsewhere",
  phone_changed: "account_changed",
  email_changed: "account_changed",
};

export type PushTarget = { token: string; platform: "ios" | "android" | "web" };
type Notice = { audience: "rider" | "driver"; subject_id: string; kind: string; created_at: Date };

/**
 * The phones a notice goes to. The warning and the end of the sign-in are written in one step with one time, so the
 * same event is the same time; a warning about a later event does not match. A sign-in that had already run out before
 * the event was not ended by it: no warning. An address without a sign-in (the table
 * allows it, no road writes one) is sent to as before.
 */
export async function pushTargets(ex: Executor, notice: Notice, now: Date): Promise<PushTarget[]> {
  const reason = WARNS_THE_SIGNED_OUT_PHONE[notice.kind] ?? null;
  return (await sql<PushTarget>`SELECT d.token, d.platform FROM push_devices d LEFT JOIN auth_sessions s ON s.session_id = d.session_id
    WHERE d.actor = ${notice.audience} AND d.subject_id = ${notice.subject_id} AND d.provider = 'fcm'
      AND (d.session_id IS NULL OR (s.revoked_at IS NULL AND s.expires_at > ${now})
        OR (s.revoked_reason = ${reason}::text AND s.revoked_at = ${new Date(notice.created_at)} AND s.expires_at > s.revoked_at))`.execute(ex)).rows;
}

/** After its warning the signed-out phone is forgotten: only the addresses of the sign-ins that this same event ended. */
export async function forgetWarnedPhones(ex: Executor, notice: Notice): Promise<void> {
  const reason = WARNS_THE_SIGNED_OUT_PHONE[notice.kind];
  if (reason === undefined) return;
  await sql`DELETE FROM push_devices d USING auth_sessions s WHERE s.session_id = d.session_id AND d.actor = ${notice.audience} AND d.subject_id = ${notice.subject_id}
    AND s.revoked_reason = ${reason} AND s.revoked_at = ${new Date(notice.created_at)}`.execute(ex);
}

/** The server ended these sign-ins and sends them no warning: their push addresses go in the same transaction. */
export async function forgetPhonesOf(ex: Executor, sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length > 0) await ex.deleteFrom("push_devices").where("session_id", "in", [...sessionIds]).execute();
}
