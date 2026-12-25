import { sql } from "kysely";
import type { Trx } from "../db/db.js";

/**
 * Owner 2026-12-25 ("Yes, 30 days"): the erase of an account also takes the numbers and e-mails the person had BEFORE,
 * and a number he typed for a change and never confirmed. Only his own rows:
 * - his old contacts are read from outbound_notices (migration 0250: actor, subject_id; created_at = when he gave the
 *   contact up);
 * - at an old number, rows made after he gave it up belong to who has it now and stay; rows made up to the time an
 *   earlier person gave the same number up are that person's and go with that person's own erase;
 * - rows that name another account (an invitation's driver, a change code's account) stay.
 * Called by eraseOne (deletion.ts) before the bell notices go: a message row without a person is matched by them.
 */
export async function eraseOldContacts(trx: Trx, actor: "rider" | "driver", id: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = { old_otp_sessions: 0, old_sms_outbox: 0, old_fleet_invitations: 0, old_sign_in_waitlist: 0, old_outbound_notices: 0 };
  const run = async (name: string, q: ReturnType<typeof sql>) => {
    counts[name] = (counts[name] ?? 0) + Number((await q.execute(trx)).numAffectedRows ?? 0n);
  };
  // Rows a server copy of the version before 0250 wrote: the same match as the migration (same step, kind and time).
  await sql`
    UPDATE outbound_notices o SET actor = ${actor}, subject_id = ${id}
    FROM notifications n
    WHERE o.subject_id IS NULL AND n.audience = ${actor} AND n.subject_id = ${id} AND n.kind = o.kind AND n.created_at = o.created_at
      AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.kind = o.kind AND x.created_at = o.created_at AND x.audience IN ('rider', 'driver') AND (x.audience, x.subject_id) <> (${actor}, ${id}))`.execute(trx);

  const numbers = await sql<{ phone: string; until: Date; since: Date | null }>`
    SELECT mine.phone, mine.until, (SELECT max(e.created_at) FROM outbound_notices e
        WHERE e.channel = 'sms' AND e.to_address = mine.phone AND e.created_at < mine.until AND (e.actor, e.subject_id) IS DISTINCT FROM (${actor}, ${id})) AS since
    FROM (SELECT to_address AS phone, max(created_at) AS until FROM outbound_notices
          WHERE actor = ${actor} AND subject_id = ${id} AND channel = 'sms' GROUP BY to_address) mine`.execute(trx);
  const subject = `${actor}:${id}`;
  for (const { phone, until, since } of numbers.rows) {
    const his = (from: string, to = from) => sql`phone = ${phone} AND ${sql.ref(to)} <= ${until} AND (${since}::timestamptz IS NULL OR ${sql.ref(from)} > ${since})`;
    await run("old_otp_sessions", sql`DELETE FROM otp_sessions WHERE ${his("created_at")} AND (change_subject IS NULL OR change_subject = ${subject})`);
    await run("old_sms_outbox", sql`DELETE FROM sms_outbox WHERE ${his("created_at")}`);
    await run("old_fleet_invitations", sql`DELETE FROM fleet_invitations WHERE ${his("created_at")} AND (driver_id IS NULL OR driver_id = ${id})`);
    await run("old_sign_in_waitlist", sql`DELETE FROM sign_in_waitlist WHERE ${his("first_at", "last_at")}`);
  }
  // Numbers typed for a change, confirmed or not: the code names the account, its SMS was booked at the same moment.
  await run("old_sms_outbox", sql`DELETE FROM sms_outbox s USING otp_sessions c WHERE c.change_subject = ${subject} AND s.phone = c.phone AND s.created_at = c.created_at`);
  await run("old_otp_sessions", sql`DELETE FROM otp_sessions WHERE change_subject = ${subject}`);
  await run("old_outbound_notices", sql`DELETE FROM outbound_notices WHERE actor = ${actor} AND subject_id = ${id}`);
  return counts;
}
