import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql, type ColumnType, type RawBuilder } from "kysely";
import { z } from "zod";
import { audit } from "../admin/audit.js";
import { countryTimeZone } from "../admin/payouts.js";
import { requireFreshSecondFactor, withSecondFactorFailures, type SecondFactorProof } from "../admin/secondFactor.js";
import { enrolledAt } from "../admin/totp.js";
import { adminCoversZone, authenticateAdmin, type Principal } from "../auth/guard.js";
import { contract } from "../contract/contract.js";
import type { Db, Executor, Trx } from "../db/db.js";
import type { EmailSender } from "../email/resend.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { runIdempotent } from "../http/idempotency.js";
import { API_PREFIX } from "../http/prefix.js";
import { parseBody } from "../http/validate.js";
import { type Lang, noticeLanguage, TEXT_LANGUAGE } from "../notifications/noticeLanguage.js";
import { noticeTexts } from "../notifications/noticeTexts.js";
import { notify } from "../notifications/service.js";
import type { SmsProvider } from "../sms/sms.js";
import type { CodeSmsSender } from "../sms/elks.js";
import { queuePayoutPause, runPayoutSchedules, stripePayoutsViews } from "./bankPayoutSchedule.js";

/**
 * Fable fix plan step 12, owner Q4 2026-12-16 (contract v0.18.226, contract.json#payoutHold.bankChange): when the bank a
 * driver's Stripe Connect account pays out to CHANGES, all his payouts pause for `hours` (admin setting, default 72,
 * 0 = off). A bank hold is its own row (driver_bank_holds), apart from the admin's manual hold (drivers.payout_hold_*):
 * the timer only ends a bank hold, and releasing one never touches the other. A driver is payable only with neither.
 * The Stripe fingerprint is stored to tell a real change, never shown and never logged.
 */
type At = ColumnType<Date, Date, Date>;
type MaybeAt = ColumnType<Date | null, Date | null | undefined, Date | null>;
type MaybeText = ColumnType<string | null, string | null | undefined, string | null>;
interface DriverBankAccountsTable { account_id: string; external_id: string; driver_id: string; currency: string; fingerprint: string | null; last4: string; bank_name: MaybeText; is_default: ColumnType<boolean, boolean | undefined, boolean>; removed_at: MaybeAt; updated_at: At }
interface DriverBankHoldsTable { hold_id: ColumnType<string, never, never>; driver_id: string; since: At; until: At; event_id: string; currency: string; old_last4: MaybeText; new_last4: string; bank_name: MaybeText; released_at: MaybeAt; released_by: MaybeText; release_reason: MaybeText }
interface BankChangeNoticesTable { notice_id: ColumnType<string, never, never>; hold_id: string; driver_id: string; channel: "sms" | "email"; to_address: string; subject: ColumnType<string, string | undefined, string>; text: string; status: ColumnType<"pending" | "sent" | "failed", "pending" | "sent" | "failed" | undefined, "pending" | "sent" | "failed">; tries: ColumnType<number, number | undefined, number>; last_error: MaybeText; created_at: At; sent_at: MaybeAt }
interface BankChangeSettingsTable { id: number; hours: number; updated_at: At; updated_by: MaybeText }
declare module "../db/schema.js" {
  interface Database {
    driver_bank_accounts: DriverBankAccountsTable;
    driver_bank_holds: DriverBankHoldsTable;
    bank_change_notices: BankChangeNoticesTable;
    bank_change_settings: BankChangeSettingsTable;
  }
}

type Texts = Record<Lang, string>;
const BC = (contract as unknown as { payoutHold: { bankChange: { defaults: { hours: number; hoursMin: number; hoursMax: number }; noticeTexts: { title: Texts; body: Texts } } } }).payoutHold.bankChange;
const HOUR = 3_600_000;
/** contract notices: at most 3 tries per SMS / e-mail (the webhook's try and two retries by the card job). */
export const BANK_NOTICE_TRIES = 3;
export const BANK_NOTICE_KIND = "bank_changed";

/* ---- the hold ---- */

export async function bankHoldHours(ex: Executor): Promise<{ hours: number; updatedAt: Date | null; updatedBy: string | null }> {
  const row = await ex.selectFrom("bank_change_settings").selectAll().where("id", "=", 1).executeTakeFirst();
  return row ? { hours: row.hours, updatedAt: row.updated_at, updatedBy: row.updated_by } : { hours: BC.defaults.hours, updatedAt: null, updatedBy: null };
}

/** The bank hold running for the driver now (the latest end), if any. */
export async function runningBankHold(ex: Executor, driverId: string, now: Date) {
  return ex.selectFrom("driver_bank_holds").selectAll().where("driver_id", "=", driverId).where("released_at", "is", null).where("until", ">", now).orderBy("until", "desc").limit(1).executeTakeFirst();
}

/** SQL: no bank hold runs for the driver whose id is `driverId` (a column reference) at `now`. */
export const noBankHoldSql = (driverId: RawBuilder<unknown>, now: Date) =>
  sql<boolean>`NOT EXISTS (SELECT 1 FROM driver_bank_holds bh WHERE bh.driver_id = ${driverId} AND bh.released_at IS NULL AND bh.until > ${now})`;

/**
 * contract payoutHold.bankChange.payable: under the caller's lock on the driver row, he is payable only with no manual
 * hold AND no running bank hold. Used by the Connect transfer and the release of held shares.
 */
export async function driverPayable(trx: Trx, driverId: string, now: Date): Promise<boolean> {
  const row = await trx.selectFrom("drivers").select("payout_hold_at").where("driver_id", "=", driverId).forShare().executeTakeFirst();
  if (!row || row.payout_hold_at !== null) return false;
  return (await runningBankHold(trx, driverId, now)) === undefined;
}

/* ---- Stripe Connect events (in the event's transaction; an error fails the event so Stripe sends it again) ---- */

type External = { externalId: string; currency: string; fingerprint: string | null; last4: string; bankName: string | null; isDefault: boolean };
function externalOf(o: Record<string, unknown>): External | null {
  const id = typeof o["id"] === "string" ? o["id"] : "";
  const last4 = typeof o["last4"] === "string" && /^[0-9]{4}$/.test(o["last4"]) ? o["last4"] : null;
  if (!id || !last4) return null;
  const name = typeof o["bank_name"] === "string" ? o["bank_name"] : typeof o["brand"] === "string" ? o["brand"] : null;
  return {
    externalId: id,
    currency: String(o["currency"] ?? "").toUpperCase().slice(0, 3) || "XXX",
    fingerprint: typeof o["fingerprint"] === "string" && o["fingerprint"] ? o["fingerprint"] : null,
    last4,
    bankName: name ? name.slice(0, 120) : null,
    isDefault: o["default_for_currency"] === true,
  };
}
/** The same bank: the fingerprint when both have one, else last4 + bank name (contract detect). */
const sameBank = (a: { fingerprint: string | null; last4: string; bank_name?: string | null; bankName?: string | null }, b: External) =>
  a.fingerprint && b.fingerprint ? a.fingerprint === b.fingerprint : a.last4 === b.last4 && (a.bank_name ?? a.bankName ?? null) === b.bankName;

async function storeExternal(trx: Trx, accountId: string, driverId: string, x: External, now: Date): Promise<void> {
  if (x.isDefault) await trx.updateTable("driver_bank_accounts").set({ is_default: false, updated_at: now }).where("account_id", "=", accountId).where("currency", "=", x.currency).where("external_id", "<>", x.externalId).execute();
  const values = { currency: x.currency, fingerprint: x.fingerprint, last4: x.last4, bank_name: x.bankName, is_default: x.isDefault, removed_at: null, updated_at: now };
  await trx.insertInto("driver_bank_accounts").values({ account_id: accountId, external_id: x.externalId, driver_id: driverId, ...values }).onConflict((oc) => oc.columns(["account_id", "external_id"]).doUpdateSet(values)).execute();
}

/** Whose clock a time is, in words. A time zone that is not here is named by its own id. */
const CLOCK: Record<string, Record<Lang, string>> = {
  "Europe/Stockholm": { sv: "svensk tid", fr: "heure de Stockholm", en: "Swedish time" },
  "Europe/Paris": { sv: "fransk tid", fr: "heure de Paris", en: "French time" },
  "Africa/Tunis": { sv: "tunisisk tid", fr: "heure de Tunis", en: "Tunisian time" },
};

/** The end of the pause in the driver's time zone (his first zone, else his country's, else Stockholm), and whose clock it is. */
async function localUntil(ex: Executor, driverId: string, until: Date): Promise<Record<Lang, string>> {
  const row = (await sql<{ time_zone: string | null; country: string | null }>`SELECT z.time_zone, d.country FROM drivers d LEFT JOIN zones z ON z.zone_id = d.zone_ids[1] WHERE d.driver_id = ${driverId}`.execute(ex)).rows[0];
  const timeZone = row?.time_zone ?? countryTimeZone(row?.country ?? null) ?? "Europe/Stockholm";
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(until).map((x) => [x.type, x.value]));
  const day = `${p["year"]}-${p["month"]}-${p["day"]}`, time = `${p["hour"]}:${p["minute"]}`;
  const clock = (l: Lang) => CLOCK[timeZone]?.[l] ?? timeZone;
  return { sv: `${day} kl. ${time} (${clock("sv")})`, fr: `${p["day"]}/${p["month"]}/${p["year"]} à ${time} (${clock("fr")})`, en: `${day} at ${time} (${clock("en")})` };
}

/**
 * account.external_account.created / .updated / .deleted (Connect webhook). Returns the new hold's id when this event
 * is a real change of the default bank for its currency and the setting is not 0; else null.
 */
export async function externalAccountEvent(trx: Trx, event: { id: string; type: string; account?: string; data?: { object?: Record<string, unknown> } }, now: Date): Promise<string | null> {
  const accountId = typeof event.account === "string" ? event.account : "";
  const x = externalOf(event.data?.object ?? {});
  if (!accountId || !x) return null;
  const account = await trx.selectFrom("driver_payout_accounts").select(["driver_id", "status"]).where("account_id", "=", accountId).executeTakeFirst();
  if (!account) return null;
  // One driver's bank events are handled one at a time (two events at once never both miss the stored default).
  await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", account.driver_id).forUpdate().executeTakeFirst();
  if (event.type === "account.external_account.deleted") {
    await trx.updateTable("driver_bank_accounts").set({ removed_at: now, is_default: false, updated_at: now }).where("account_id", "=", accountId).where("external_id", "=", x.externalId).execute();
    return null;
  }
  const stored = await trx.selectFrom("driver_bank_accounts").select(["external_id", "fingerprint", "last4", "bank_name"]).where("account_id", "=", accountId).where("currency", "=", x.currency).where("is_default", "=", true).where("removed_at", "is", null).executeTakeFirst();
  await storeExternal(trx, accountId, account.driver_id, x, now);
  if (!x.isDefault) return null;
  if (stored && sameBank(stored, x)) return null;
  // contract firstBank: nothing stored yet on a pending account = the baseline (onboarding), no pause.
  if (!stored && account.status !== "active") return null;
  const { hours } = await bankHoldHours(trx);
  if (hours <= 0) return null;
  const until = new Date(now.getTime() + hours * HOUR);
  const hold = await trx
    .insertInto("driver_bank_holds")
    .values({ driver_id: account.driver_id, since: now, until, event_id: event.id, currency: x.currency, old_last4: stored?.last4 ?? null, new_last4: x.last4, bank_name: x.bankName })
    .onConflict((oc) => oc.column("event_id").doNothing())
    .returning("hold_id")
    .executeTakeFirst();
  if (!hold) return null;
  await queueBankNotices(trx, account.driver_id, String(hold.hold_id), x.last4, until, now);
  // Fable step 2b (contract stripePayouts): Stripe's own payouts of this account are held too (outbox, sent after commit).
  await queuePayoutPause(trx, accountId, account.driver_id, String(hold.hold_id), now);
  return String(hold.hold_id);
}

/**
 * v0.18.281 (contract.json#driverBankDetails.hold): a bank typed in the app is a second source of the same pause: the same
 * hours, notices and Release early. It says nothing about a Stripe account, so Stripe's own payouts are left alone.
 */
export async function startTypedBankHold(trx: Trx, driverId: string, bank: { historyId: string; currency: string; oldLast4: string | null; newLast4: string; bankName: string | null }, now: Date): Promise<void> {
  const { hours } = await bankHoldHours(trx);
  if (hours <= 0) return;
  const until = new Date(now.getTime() + hours * HOUR);
  const hold = await trx
    .insertInto("driver_bank_holds")
    .values({ driver_id: driverId, since: now, until, event_id: `typed:${bank.historyId}`, currency: bank.currency, old_last4: bank.oldLast4, new_last4: bank.newLast4, bank_name: bank.bankName })
    .returning("hold_id")
    .executeTakeFirstOrThrow();
  await queueBankNotices(trx, driverId, String(hold.hold_id), bank.newLast4, until, now);
}

/** account.updated turned the account active: its default external accounts are the baseline (no pause). */
export async function baselineFromAccount(trx: Trx, object: Record<string, unknown>, now: Date): Promise<void> {
  const accountId = typeof object["id"] === "string" ? object["id"] : "";
  const list = (object["external_accounts"] as { data?: unknown } | undefined)?.data;
  if (!accountId || !Array.isArray(list)) return;
  const account = await trx.selectFrom("driver_payout_accounts").select("driver_id").where("account_id", "=", accountId).executeTakeFirst();
  if (!account) return;
  for (const raw of list) {
    const x = externalOf((raw ?? {}) as Record<string, unknown>);
    if (!x) continue;
    const there = await trx.selectFrom("driver_bank_accounts").select("external_id").where("account_id", "=", accountId).where("currency", "=", x.currency).where("is_default", "=", true).where("removed_at", "is", null).executeTakeFirst();
    // Only where nothing is stored: a stored bank is never replaced silently (a change goes through its own event).
    if (!there || !x.isDefault) await storeExternal(trx, accountId, account.driver_id, { ...x, isDefault: x.isDefault && !there }, now);
  }
}

/* ---- notices ---- */

let senders: { sms?: SmsProvider | undefined; email?: EmailSender | undefined } = {};
/** The sign-in SMS sender (Infobip / 46elks) as a plain SMS provider for these notices; none without keys. */
export function bankNoticeSmsProvider(sender: CodeSmsSender | undefined): SmsProvider | undefined {
  if (!sender) return undefined;
  return {
    name: sender.name,
    async send(message) {
      const out = await sender.send({ to: message.phone, text: message.text });
      if (!out.accepted) throw new Error(out.status !== undefined ? `http_${out.status}` : "no_answer");
      return out.ref ?? "";
    },
  };
}
/** app.ts: the SMS provider and e-mail sender the bank change notices use (none = recorded, tried again later). */
export function setBankNoticeSenders(next: { sms?: SmsProvider | undefined; email?: EmailSender | undefined }): void {
  senders = next;
}

async function queueBankNotices(trx: Trx, driverId: string, holdId: string, last4: string, until: Date, now: Date): Promise<void> {
  const driver = await trx.selectFrom("drivers").select(["phone", "email", "email_verified_at", TEXT_LANGUAGE]).where("driver_id", "=", driverId).executeTakeFirstOrThrow();
  const lang = await noticeLanguage(trx, { actor: "driver", id: driverId, language: driver.language });
  const at = await localUntil(trx, driverId, until);
  const body = (l: Lang) => BC.noticeTexts.body[l].replace("{last4}", last4).replace("{until}", at[l]);
  await notify(trx, { audience: "driver", subjectId: driverId, kind: BANK_NOTICE_KIND, title: BC.noticeTexts.title[lang], body: body(lang), deepLink: "movera-driver://wallet", data: { until: until.toISOString(), newLast4: last4, texts: noticeTexts(lang, (l) => ({ title: BC.noticeTexts.title[l], body: body(l) })).texts } }, now);
  if (driver.phone) await trx.insertInto("bank_change_notices").values({ hold_id: holdId, driver_id: driverId, channel: "sms", to_address: driver.phone, text: body(lang), created_at: now }).execute();
  if (driver.email && driver.email_verified_at) await trx.insertInto("bank_change_notices").values({ hold_id: holdId, driver_id: driverId, channel: "email", to_address: driver.email, subject: BC.noticeTexts.title[lang], text: body(lang), created_at: now }).execute();
}

/**
 * Sends the bank change notices still to send (pending, or failed with tries left), never inside a transaction: each is
 * claimed (tries + 1) in a short statement first, so two copies never send one twice. Never throws.
 */
export async function sendBankNotices(db: Db, now: Date, driverId?: string): Promise<number> {
  let sent = 0;
  let q = db.selectFrom("bank_change_notices").select(["notice_id", "channel", "to_address", "subject", "text", "tries"]).where("status", "<>", "sent").where("tries", "<", BANK_NOTICE_TRIES).orderBy("notice_id").limit(50);
  if (driverId) q = q.where("driver_id", "=", driverId);
  for (const n of await q.execute()) {
    const claimed = await db.updateTable("bank_change_notices").set({ tries: n.tries + 1 }).where("notice_id", "=", n.notice_id).where("tries", "=", n.tries).where("status", "<>", "sent").executeTakeFirst();
    if (Number(claimed.numUpdatedRows) === 0) continue;
    try {
      if (n.channel === "sms") {
        if (!senders.sms) throw new Error("no SMS provider");
        await senders.sms.send({ phone: n.to_address, text: n.text, kind: BANK_NOTICE_KIND });
      } else {
        if (!senders.email) throw new Error("no e-mail sender");
        const out = await senders.email.send({ to: n.to_address, subject: n.subject, text: n.text });
        if (!out.accepted) throw new Error(`email_${out.status ?? "refused"}`);
      }
      await db.updateTable("bank_change_notices").set({ status: "sent", sent_at: now, last_error: null }).where("notice_id", "=", n.notice_id).execute();
      sent++;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
      await db.updateTable("bank_change_notices").set({ status: "failed", last_error: message }).where("notice_id", "=", n.notice_id).execute().catch(() => undefined);
      console.warn(JSON.stringify({ msg: "bank change notice: send failed", noticeId: n.notice_id, channel: n.channel, tries: n.tries + 1 }));
    }
  }
  return sent;
}

/* ---- views ---- */

/** DriverPayoutAccount.bankHold (driver view): while a bank hold runs. */
export async function driverBankHoldView(ex: Executor, driverId: string, now: Date) {
  const hold = await runningBankHold(ex, driverId, now);
  return hold ? { bankHold: { until: hold.until.toISOString(), newLast4: hold.new_last4 } } : {};
}

/** Driver.bankHold (admin view): while a bank hold runs, with the state of each notice. */
export async function adminBankHoldView(ex: Executor, driverId: string, now: Date) {
  return (await adminBankHoldViews(ex, [driverId], now)).get(driverId) ?? {};
}

/** adminBankHoldView of many drivers in two reads (the admin drivers list keeps a fixed number of queries). */
export async function adminBankHoldViews(ex: Executor, driverIds: string[], now: Date): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  if (driverIds.length === 0) return out;
  // Fable step 2b: Driver.stripePayouts while Stripe's own payouts are held (or not set back yet).
  for (const [driverId, view] of await stripePayoutsViews(ex, driverIds, now)) out.set(driverId, { ...view });
  const holds = await ex.selectFrom("driver_bank_holds").selectAll().where("driver_id", "in", driverIds).where("released_at", "is", null).where("until", ">", now).orderBy("until", "desc").execute();
  const latest = new Map<string, (typeof holds)[number]>();
  for (const h of holds) if (!latest.has(h.driver_id)) latest.set(h.driver_id, h);
  if (latest.size === 0) return out;
  const notices = await ex.selectFrom("bank_change_notices").select(["hold_id", "channel", "status"]).where("hold_id", "in", [...latest.values()].map((h) => h.hold_id)).execute();
  for (const [driverId, hold] of latest) out.set(driverId, { ...out.get(driverId), ...bankHoldBody(hold, notices.filter((n) => String(n.hold_id) === String(hold.hold_id))) });
  return out;
}

function bankHoldBody(hold: { since: Date; until: Date; new_last4: string; old_last4: string | null; bank_name: string | null }, rows: Array<{ channel: "sms" | "email"; status: string }>) {
  const state = (channel: "sms" | "email") => rows.find((r) => r.channel === channel)?.status ?? "none";
  return {
    bankHold: {
      since: hold.since.toISOString(),
      until: hold.until.toISOString(),
      newLast4: hold.new_last4,
      ...(hold.old_last4 ? { oldLast4: hold.old_last4 } : {}),
      ...(hold.bank_name ? { bankName: hold.bank_name } : {}),
      notices: [{ channel: "app", status: "sent" }, { channel: "sms", status: state("sms") }, { channel: "email", status: state("email") }],
    },
  };
}

/* ---- admin routes ---- */

const Reason = z.string().trim().min(3).max(300);
const needReason = (raw: unknown): string => {
  const r = Reason.safeParse(raw);
  if (!r.success) throw badRequest("Write a reason (3 to 300 characters).", "reason_required");
  return r.data;
};

/**
 * v0.18.301 (contract.json#payoutHold.bankChange.whoMayShorten / freshCode, the rule of the bank payouts switch): the pause
 * is made shorter, or ended early for one driver, only by a Super admin with a fresh second factor (missing = wrong).
 */
const SecondFactor = { totpCode: z.string().regex(/^[0-9]{6}$/).optional(), recoveryCode: z.string().min(10).max(20).optional() };
const ReleaseProof = z.object(SecondFactor);
const requireSuper = (who: Principal): void => {
  if (who.role !== "super") throw new ApiError("forbidden", "Only a super admin can make the payout pause shorter or end it early.", { reason: "super_admin_only" });
};
async function requireSuperCode(trx: Trx, who: Principal, proof: SecondFactorProof, at: Date): Promise<void> {
  requireSuper(who);
  if (!(await enrolledAt(trx, who.subjectId))) throw new ApiError("forbidden", "Set up two-step sign-in to make the payout pause shorter or end it early.", { reason: "totp_not_enrolled" });
  await requireFreshSecondFactor(trx, who.subjectId, { totpCode: proof.totpCode, recoveryCode: proof.recoveryCode }, at);
}

export async function bankChangeRoutes(app: FastifyInstance, deps: { db: Db; jwtSecret: string; clock?: () => Date }): Promise<void> {
  const guard = { db: deps.db, jwtSecret: deps.jwtSecret, ...(deps.clock ? { clock: deps.clock } : {}) };
  const now = () => deps.clock?.() ?? new Date();
  const keyOf = (request: FastifyRequest) => {
    const value = request.headers["idempotency-key"];
    return Array.isArray(value) ? value[0] : value;
  };
  const idem = (request: FastifyRequest, subjectId: string) => ({ actor: "admin" as const, subjectId, key: keyOf(request), method: request.method, route: request.url.split("?")[0]!, body: request.body ?? null });
  const view = (s: Awaited<ReturnType<typeof bankHoldHours>>, at: Date) => ({ hours: s.hours, updatedAt: (s.updatedAt ?? at).toISOString(), ...(s.updatedBy ? { updatedBy: s.updatedBy } : {}) });

  app.get(`${API_PREFIX}/admin/payments/bank-change-hold`, async (request) => {
    await authenticateAdmin(request, guard, "finance.read");
    return view(await bankHoldHours(deps.db), now());
  });
  app.put(`${API_PREFIX}/admin/payments/bank-change-hold`, async (request) => {
    const who = await authenticateAdmin(request, guard, "settings.publish");
    const body = parseBody(z.object({ hours: z.number().int().min(BC.defaults.hoursMin).max(BC.defaults.hoursMax), reason: z.string().optional(), ...SecondFactor }), request.body ?? {});
    const reason = needReason(body.reason);
    return (
      await withSecondFactorFailures(deps.db, who.subjectId, request.ip, now(), () => runIdempotent(deps.db, idem(request, who.subjectId), async (trx) => {
        const at = now();
        // The setting's row is locked first, so "shorter" is measured against the hours that stand when this one is saved.
        await trx.insertInto("bank_change_settings").values({ id: 1, hours: BC.defaults.hours, updated_at: at, updated_by: who.subjectId }).onConflict((oc) => oc.column("id").doNothing()).execute();
        const before = await trx.selectFrom("bank_change_settings").select("hours").where("id", "=", 1).forUpdate().executeTakeFirstOrThrow();
        if (body.hours < before.hours) await requireSuperCode(trx, who, body, at);
        const values = { hours: body.hours, updated_at: at, updated_by: who.subjectId };
        await trx.insertInto("bank_change_settings").values({ id: 1, ...values }).onConflict((oc) => oc.column("id").doUpdateSet(values)).execute();
        await audit(trx, { adminId: who.subjectId, action: "payout.bank_hold_setting", targetType: "bank_change_settings", targetId: "1", detail: { before: { hours: before.hours }, after: { hours: body.hours }, reason }, at });
        return { status: 200, body: view(await bankHoldHours(trx), at) };
      }))
    ).body;
  });
  app.post(`${API_PREFIX}/admin/drivers/:driverId/bank-hold/release`, async (request, reply) => {
    const who = await authenticateAdmin(request, guard, "finance.edit");
    const { driverId } = parseBody(z.object({ driverId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }), request.params);
    requireSuper(who);
    const reason = needReason((request.body as { reason?: unknown } | null)?.["reason"]);
    const proof = parseBody(ReleaseProof, request.body ?? {});
    await withSecondFactorFailures(deps.db, who.subjectId, request.ip, now(), () => runIdempotent(deps.db, idem(request, who.subjectId), async (trx) => {
      const at = now();
      const driver = await trx.selectFrom("drivers").select(["driver_id", "zone_ids"]).where("driver_id", "=", driverId).forUpdate().executeTakeFirst();
      if (!driver) throw notFound("No such driver.", "driver_not_found");
      const zone = driver.zone_ids[0];
      // The lists' rule: a driver without a zone is a Super admin's of all zones.
      if (!who.zones.includes("*") && !(zone && adminCoversZone(who, zone))) throw new ApiError("forbidden", "This zone is outside your scope.", { reason: "zone_out_of_scope" });
      const hold = await runningBankHold(trx, driverId, at);
      if (!hold) throw new ApiError("conflict", "No bank change pause is running for this driver.", { reason: "bank_hold_not_found" });
      await requireSuperCode(trx, who, proof, at);
      await trx.updateTable("driver_bank_holds").set({ released_at: at, released_by: who.subjectId, release_reason: reason }).where("driver_id", "=", driverId).where("released_at", "is", null).where("until", ">", at).execute();
      await audit(trx, { adminId: who.subjectId, action: "payout.bank_hold_release", targetType: "driver", targetId: driverId, zoneId: zone ?? null, detail: { reason, until: hold.until.toISOString() }, at });
      return { status: 204, body: null };
    }));
    // Fable step 2b: after commit, Stripe's payout schedule is set back at once (a failure stays for the card job).
    await runPayoutSchedules(deps.db, now(), driverId).catch(() => 0);
    return reply.code(204).send();
  });
}

/** The driver's account erase (accounts/deletion.ts): fingerprints and bank rows go; notice addresses and texts are blanked. */
export const BANK_ERASE_SQL = (driverId: string) => [
  ["driver_bank_accounts", sql`DELETE FROM driver_bank_accounts WHERE driver_id = ${driverId}`],
  ["bank_change_notices", sql`UPDATE bank_change_notices SET to_address = '', subject = '', text = '' WHERE driver_id = ${driverId}`],
] as const;
