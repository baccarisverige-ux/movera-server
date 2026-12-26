import { sql } from "kysely";
import { z } from "zod";
import { audit } from "../admin/audit.js";
import { driverInScope } from "../admin/driversOwing.js";
import { requireFreshSecondFactor, type SecondFactorProof } from "../admin/secondFactor.js";
import { enrolledAt } from "../admin/totp.js";
import { recentSignIn } from "../auth/accountChange.js";
import type { Principal } from "../auth/guard.js";
import { zoneBankDetailsMode } from "../config/bankDetailsMode.js";
import type { Db, Executor, Trx } from "../db/db.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { parseBody } from "../http/validate.js";
import { startTypedBankHold, runningBankHold } from "../payments/bankChange.js";
import { alertOnce } from "../payments/cardEvents.js";
import { CASH_ONLY_COUNTRIES } from "../payments/cardZone.js";
import { companyMemberSql, companyPaidSql, isCompanyMember } from "../payments/companyStop.js";
import { bankKeys, bankStorageUnavailable, currentBank, openBank, restateBank, storeBank, type BankClear, type BankSecret } from "./bankDetailsStore.js";
import { sameHolder } from "./bankHolderName.js";
import { ibanAccount, swedishAccount } from "./bankNumbers.js";
import { contactChanges } from "./contactChanges.js";
import { moveraBalanceOf, PAID_AFTER_PAYOUT } from "./owes.js";
import { BANK_STATEMENT, bankReviewOf, endBankReview } from "./bankReviewState.js";
import { countryHome } from "./payRequest.js";

/**
 * contract.json#driverBankDetails (v0.18.281): the driver types the bank in the app, only in a zone whose bankDetails.mode is
 * typed. Stored sealed (bankDetailsStore.ts), read masked, shown in full to a Super admin with a fresh code. It moves no
 * money and marks nothing paid. contract defaults: 72 hours after a contact change, 10 reveals an hour, an alert at 5.
 */
const HOUR = 3_600_000;
const REVEALS_PER_HOUR = 10;
const REVEAL_ALERT_COUNT = 5;
const RECENT_CHANGE = "recent_contact_change";
const conflict = (message: string, reason: string) => new ApiError("conflict", message, { reason });

/* ---- the driver ---- */

/** The masked bank and how far it is: never a full number, the clearing number or the holder's name. */
async function maskedBank(ex: Executor, driverId: string, now: Date) {
  const [row, { state }] = [await currentBank(ex, driverId), await bankReviewOf(ex, driverId)];
  if (!row) return { status: "none" as const, state };
  const hold = await runningBankHold(ex, driverId, now);
  return { status: "saved" as const, state, kind: row.kind, country: row.country, last4: row.last4, ...(row.bank_name ? { bankName: row.bank_name } : {}), changedAt: row.changed_at.toISOString(), ...(hold ? { holdUntil: hold.until.toISOString() } : {}) };
}

/** GET /driver/bank-details (DriverBankDetails). */
export async function driverBankDetails(ex: Executor, driverId: string, now: Date) {
  return { ...(await maskedBank(ex, driverId, now)), waitingPayouts: await waitingPayouts(ex, driverId) };
}

/**
 * review.waitingPayouts: the finished weeks GET /driver/payouts lists as pending, one sum per currency, a week below 0 less
 * what was paid on it since; never below 0. Outside a company only the driver's own weeks. The running week is in no payout yet, so it is not in it.
 */
async function waitingPayouts(ex: Executor, driverId: string) {
  const driver = await ex.selectFrom("drivers").select("country").where("driver_id", "=", driverId).executeTakeFirst();
  const home = (driver?.country ? await countryHome(ex, driver.country) : null)?.currency ?? "SEK";
  const rows = await ex
    .selectFrom("payouts as p")
    .select(["p.currency", sql<string>`sum(p.amount_minor + CASE WHEN p.amount_minor < 0 THEN ${PAID_AFTER_PAYOUT} ELSE 0 END)`.as("sum")])
    .where("p.driver_id", "=", driverId)
    .where("p.status", "in", ["pending", "pending_approval"])
    // Outside a company (left one, or their own): not the weeks a company is paid. One below 0 stays the driver's own debt.
    .where(sql<boolean>`(p.amount_minor <= 0 OR ${companyMemberSql(sql`${driverId}`)} OR ${companyPaidSql(sql.ref("p.payout_id"))} IS NULL)`)
    .groupBy("p.currency")
    .orderBy("p.currency")
    .execute();
  const of = (currency: string) => ({ amountMinor: Math.max(0, Number(rows.find((r) => r.currency === currency)?.sum ?? 0)), currency });
  return [home, ...rows.map((r) => r.currency).filter((c) => c !== home)].map(of);
}

const Update = z
  .object({
    holderName: z.string().max(200).optional(),
    kind: z.enum(["se", "iban"]),
    se: z.object({ clearingNumber: z.string().max(40), accountNumber: z.string().max(40) }).strict().optional(),
    iban: z.object({ iban: z.string().max(80), bic: z.string().max(40).optional() }).strict().optional(),
  })
  .strict()
  .refine((b) => (b.kind === "se") === (b.se !== undefined) && (b.kind === "iban") === (b.iban !== undefined), "Send exactly the numbers of its kind.");

/** The body as details to store, or 400 with the reason (contract checks). */
function readBank(body: unknown): { secret: BankSecret; clear: BankClear } {
  const b = parseBody(Update, body);
  const holderName = (b.holderName ?? "").trim();
  if (holderName.length < 2 || holderName.length > 120) throw badRequest("Write the account holder's name.", "holder_missing");
  if (b.se) {
    const { clearingNumber, accountNumber, bankName, last4 } = swedishAccount(b.se.clearingNumber, b.se.accountNumber);
    return { secret: { holderName, kind: "se", se: { clearingNumber, accountNumber } }, clear: { country: "SE", last4, bankName } };
  }
  const { iban, bic, country, bankName, last4 } = ibanAccount(b.iban!.iban, b.iban!.bic);
  return { secret: { holderName, kind: "iban", iban: { iban, ...(bic ? { bic } : {}) } }, clear: { country, last4, bankName: bankName ?? null } };
}

/** Why no bank is typed in the app where this driver drives (null: it is): a cash-only country, or a zone on Stripe's form. */
export async function noTypedBankHere(ex: Executor, driver: { zone_ids: string[]; country: string | null }): Promise<"bank_country_not_supported" | "bank_details_mode_stripe" | null> {
  const zones = driver.zone_ids.length === 0 ? [] : await ex.selectFrom("zones").select("country").where("zone_id", "in", driver.zone_ids).execute();
  const countries = zones.length > 0 ? zones.map((z) => z.country) : driver.country ? [driver.country] : [];
  if (countries.length > 0 && countries.every((c) => CASH_ONLY_COUNTRIES.includes(c))) return "bank_country_not_supported";
  // The first zone is the driver's own, as for the next payout (admin/payouts.ts nextPayoutOf).
  return (await zoneBankDetailsMode(ex, driver.zone_ids[0])) === "typed" ? null : "bank_details_mode_stripe";
}

/**
 * review.statementFile: the driver's own list of papers (Driver.requiredDocuments, their own answer only) with bank_statement
 * last for a driver without a company who types a bank here: it is sent from that list. Activation, going online and the
 * reminders read the country's setting, never this; a company's owner has it among the company's papers.
 */
export async function withBankStatement(ex: Executor, driver: { account_type: string | null; fleet_id: string | null; zone_ids: string[]; country: string | null }, list: string[]): Promise<string[]> {
  const theirs = driver.account_type === "driver" && driver.fleet_id === null && !list.includes(BANK_STATEMENT) && (await noTypedBankHere(ex, driver)) === null;
  return theirs ? [...list, BANK_STATEMENT] : list;
}

/** May this driver save a bank here and now? Before any number is looked at. */
async function mayTypeBank(ex: Executor, driverId: string, sessionId: string, now: Date): Promise<void> {
  if (await isCompanyMember(ex, driverId)) throw conflict("You drive for a company, so your payouts go to the company. Only its owner can add a bank.", "company_driver_no_bank");
  const driver = await ex.selectFrom("drivers").select(["zone_ids", "country"]).where("driver_id", "=", driverId).executeTakeFirstOrThrow();
  const no = await noTypedBankHere(ex, driver);
  if (no !== null) throw conflict(no === "bank_country_not_supported" ? "Bank payouts are not offered in your country." : "Bank details are not typed in the app in your zone.", no);
  await recentSignIn(ex, { actor: "driver", subjectId: driverId, sessionId }, now);
  if ((await contactChanges(ex, driverId, now)).length > 0) throw conflict("Your phone number or e-mail address was changed recently. Try again later.", RECENT_CHANGE);
}

/** The holder's name is the driver's own, or the company owner's (ownerOpen.q18 A: only the owner of a company comes this far, compared with their own name). */
async function checkHolder(ex: Executor, driverId: string, holderName: string): Promise<void> {
  const person = await payeeOf(ex, driverId);
  if (sameHolder(person.first, person.last, holderName)) return;
  throw new ApiError("invalid_request", `The account holder's name must be ${person.whose === "own" ? "your own name" : "the company owner's name"}.`, { reason: "holder_name_differs", details: [`whose:${person.whose}`, `first:${person.first}`, `last:${person.last}`] });
}
async function payeeOf(ex: Executor, driverId: string): Promise<{ whose: "own" | "company"; first: string; last: string }> {
  const row = await ex
    .selectFrom("drivers as d")
    .leftJoin("fleets as f", "f.fleet_id", "d.fleet_id")
    .leftJoin("drivers as o", "o.driver_id", "f.owner_driver_id")
    .select(["d.fleet_id", "f.owner_driver_id", "d.first_name", "d.last_name", "o.first_name as owner_first", "o.last_name as owner_last"])
    .where("d.driver_id", "=", driverId)
    .executeTakeFirstOrThrow();
  return row.fleet_id === null || row.owner_driver_id === driverId ? { whose: "own", first: row.first_name, last: row.last_name } : { whose: "company", first: row.owner_first ?? "", last: row.owner_last ?? "" };
}

/** Is money of the driver waiting: a payout above 0 not paid yet, or earnings Movera still owes (contract hold, first add)? */
async function moneyWaits(trx: Trx, driverId: string, currency: string): Promise<boolean> {
  const pending = await trx.selectFrom("payouts").select("payout_id").where("driver_id", "=", driverId).where("status", "in", ["pending", "pending_approval"]).where("amount_minor", ">", "0").limit(1).executeTakeFirst();
  return pending !== undefined || (await moveraBalanceOf(trx, driverId, currency)).moveraOwesYou.amountMinor > 0;
}
const numbersOf = (s: BankSecret) => (s.kind === "se" ? `${s.se.clearingNumber}/${s.se.accountNumber}` : s.iban.iban);

/** PUT /driver/bank-details, in the request's transaction. Every check first; a refusal stores nothing. */
export async function saveDriverBank(trx: Trx, driverId: string, sessionId: string, body: unknown, now: Date) {
  // One save at a time, and never while the card job or an admin works on this driver's payout.
  await trx.selectFrom("drivers").select("driver_id").where("driver_id", "=", driverId).forUpdate().executeTakeFirstOrThrow();
  await mayTypeBank(trx, driverId, sessionId, now);
  const { secret, clear } = readBank(body);
  await checkHolder(trx, driverId, secret.holderName);
  const before = await currentBank(trx, driverId);
  const opened = before ? openBank(before) : null;
  if (before && opened && numbersOf(opened) === numbersOf(secret)) {
    if (JSON.stringify(opened) !== JSON.stringify(secret)) {
      await restateBank(trx, driverId, before.history_id, secret, now);
      await endBankReview(trx, driverId, now);
      await audit(trx, { adminId: null, action: "bank_details.saved", targetType: "driver", targetId: driverId, detail: { kind: secret.kind, last4: clear.last4, bankName: clear.bankName, holderChanged: opened.holderName !== secret.holderName, changedAt: before.changed_at.toISOString() }, at: now });
    }
    return driverBankDetails(trx, driverId, now);
  }
  const home = (await sql<{ currency: string | null }>`SELECT z.currency FROM drivers d LEFT JOIN zones z ON z.zone_id = d.zone_ids[1] WHERE d.driver_id = ${driverId}`.execute(trx)).rows[0]?.currency ?? "SEK";
  const historyId = await storeBank(trx, driverId, secret, clear, now);
  await endBankReview(trx, driverId, now);
  if (before || (await moneyWaits(trx, driverId, home))) await startTypedBankHold(trx, driverId, { historyId, currency: home, oldLast4: before?.last4 ?? null, newLast4: clear.last4, bankName: clear.bankName }, now);
  await audit(trx, { adminId: null, action: "bank_details.saved", targetType: "driver", targetId: driverId, detail: { kind: secret.kind, last4: clear.last4, bankName: clear.bankName, changedAt: now.toISOString() }, at: now });
  return driverBankDetails(trx, driverId, now);
}

/** Without a server key nothing can be stored: the driver's own refusals first, else 503. */
export async function refuseWithoutKeys(ex: Executor, driverId: string, sessionId: string, now: Date): Promise<void> {
  if (bankKeys() !== null) return;
  await mayTypeBank(ex, driverId, sessionId, now);
  throw bankStorageUnavailable();
}

/* ---- a phone or e-mail changed a short time ago ---- */

const REFUSED_NOTICE = "bank_save_refused";
/**
 * Runs a save; one refused for a recent contact change is told after its transaction is over (beforeTyped.recentChangeAlert):
 * an audit row every time; an admin alert and a notice to the old phone / e-mail at most once an hour per driver.
 */
export async function tellRefusedSave<T>(db: Db, driverId: string, now: Date, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError && error.options.reason === RECENT_CHANGE) {
      await db.transaction().execute(async (trx) => {
        const driver = await trx.selectFrom("drivers").select(["zone_ids", "language"]).where("driver_id", "=", driverId).forUpdate().executeTakeFirstOrThrow();
        const told = await recentAudit(trx, "bank_details.save_refused", "target_id", driverId, now);
        const zoneId = driver.zone_ids[0] ?? null;
        await audit(trx, { adminId: null, action: "bank_details.save_refused", targetType: "driver", targetId: driverId, zoneId, detail: { reason: RECENT_CHANGE }, at: now });
        if (told > 0) return;
        const changes = await contactChanges(trx, driverId, now);
        const what = [...new Set(changes.map((c) => (c.what === "phone" ? "phone" : "e-mail")))].join(" and ");
        await alertOnce(trx, `bank_save_refused:${driverId}:${now.toISOString()}`, { zoneId, driverId, title: "A bank change was refused: the driver's phone or e-mail was changed a short time ago", detail: `Changed: ${what}` }, now);
        const language = driver.language === "sv" || driver.language === "fr" ? driver.language : "en";
        for (const c of changes) await trx.insertInto("outbound_notices").values({ channel: c.what === "phone" ? "sms" : "email", to_address: c.old_value, kind: REFUSED_NOTICE, language, status: "pending_provider", created_at: now }).execute();
      });
    }
    throw error;
  }
}
async function recentAudit(ex: Executor, action: string, by: "target_id" | "admin_id", id: string, now: Date): Promise<number> {
  const row = await ex.selectFrom("admin_audit").select((eb) => eb.fn.countAll<string>().as("n")).where("action", "=", action).where(by, "=", id).where("at", ">", new Date(now.getTime() - HOUR)).executeTakeFirstOrThrow();
  return Number(row.n);
}

/* ---- the admin ---- */

/** Does the stored holder still match the person paid (the name in Movera may have changed since)? undefined: it cannot be read now. */
async function nameDiffers(ex: Executor, driverId: string, secret: BankSecret | null): Promise<boolean | undefined> {
  if (secret === null) return undefined;
  const person = await payeeOf(ex, driverId);
  return !sameHolder(person.first, person.last, secret.holderName);
}

/** GET /admin/drivers/{driverId}/bank-details (DriverBankDetailsAdmin): masked only. */
export async function adminBankDetails(ex: Executor, who: Principal, driverId: string, now: Date) {
  await driverInScope(ex, who, driverId);
  const masked = await maskedBank(ex, driverId, now);
  const row = await currentBank(ex, driverId);
  const history = await ex.selectFrom("driver_bank_details_history").select(["kind", "last4", "bank_name", "changed_at"]).where("driver_id", "=", driverId).orderBy("history_id", "desc").execute();
  const differs = row ? await nameDiffers(ex, driverId, openBank(row)) : undefined;
  return {
    ...masked,
    ...(differs === undefined ? {} : { nameDiffers: differs }),
    history: history.map((h) => ({ changedAt: h.changed_at.toISOString(), kind: h.kind, last4: h.last4, ...(h.bank_name ? { bankName: h.bank_name } : {}) })),
    notices: await noticesOf(ex, driverId, row?.history_id, now),
  };
}
type Notice = { channel: "app" | "sms" | "email" | "sms_old" | "email_old"; status: "sent" | "failed" | "pending" | "none" };
/** The notices of the newest bank's pause, and those to a contact that was changed in the last 72 hours. */
async function noticesOf(ex: Executor, driverId: string, historyId: string | undefined, now: Date): Promise<Notice[]> {
  const out: Notice[] = [];
  const hold = historyId === undefined ? undefined : await ex.selectFrom("driver_bank_holds").select("hold_id").where("event_id", "=", `typed:${historyId}`).executeTakeFirst();
  if (hold) {
    const rows = await ex.selectFrom("bank_change_notices").select(["channel", "status"]).where("hold_id", "=", hold.hold_id).execute();
    out.push({ channel: "app", status: "sent" }, ...(["sms", "email"] as const).map((channel) => ({ channel, status: rows.find((r) => r.channel === channel)?.status ?? ("none" as const) })));
  }
  const changes = await contactChanges(ex, driverId, now);
  if (changes.length === 0) return out;
  const told = await ex.selectFrom("outbound_notices").select(["channel", "status"]).where("kind", "=", REFUSED_NOTICE).where("to_address", "in", changes.map((c) => c.old_value)).orderBy("notice_id", "desc").execute();
  for (const channel of ["sms", "email"] as const) {
    const row = told.find((r) => r.channel === channel);
    if (row) out.push({ channel: `${channel}_old`, status: row.status === "sent" ? "sent" : "pending" });
  }
  return out;
}

/**
 * POST /admin/drivers/{driverId}/bank-details/reveal: the one call that answers the full number. A Super admin, a reason, a
 * fresh code, at most 10 an hour; one audit row, never with the number. The answer is stored nowhere.
 */
export async function revealBank(trx: Trx, who: Principal, driverId: string, body: { reason?: unknown } & SecondFactorProof, now: Date) {
  if (who.role !== "super") throw new ApiError("forbidden", "Only a super admin can see a full bank number.", { reason: "super_admin_only" });
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 3 || reason.length > 300) throw badRequest("Write a reason (3 to 300 characters).", "reason_required");
  await driverInScope(trx, who, driverId);
  if (!(await enrolledAt(trx, who.subjectId))) throw new ApiError("forbidden", "Set up two-step sign-in for your own account first.", { reason: "totp_not_enrolled" });
  const row = await currentBank(trx, driverId);
  if (!row) throw notFound("This driver has no bank details.", "bank_details_not_found");
  const secret = openBank(row);
  if (secret === null) throw bankStorageUnavailable();
  // One reveal at a time per admin, so two at once cannot pass the limit.
  await trx.selectFrom("admins").select("admin_id").where("admin_id", "=", who.subjectId).forUpdate().executeTakeFirstOrThrow();
  const before = await recentAudit(trx, "bank_details.reveal", "admin_id", who.subjectId, now);
  if (before >= REVEALS_PER_HOUR) throw new ApiError("rate_limited", "Too many full bank numbers shown in an hour. Try again later.", { reason: "reveal_limit", retryAfterSeconds: 3600 });
  await requireFreshSecondFactor(trx, who.subjectId, body, now);
  const driver = await trx.selectFrom("drivers").select(["zone_ids", "payout_hold_at"]).where("driver_id", "=", driverId).executeTakeFirstOrThrow();
  const zoneId = driver.zone_ids[0] ?? null;
  await audit(trx, { adminId: who.subjectId, action: "bank_details.reveal", targetType: "driver", targetId: driverId, zoneId, detail: { reason }, at: now });
  if (before + 1 >= REVEAL_ALERT_COUNT && (await recentAudit(trx, "bank_details.reveal_alert", "admin_id", who.subjectId, now)) === 0) {
    await alertOnce(trx, `bank_reveals:${who.subjectId}:${now.toISOString()}`, { title: `One admin has seen ${before + 1} full bank numbers in an hour`, detail: `Admin ${who.subjectId}` }, now);
    await audit(trx, { adminId: who.subjectId, action: "bank_details.reveal_alert", targetType: "admin", targetId: who.subjectId, detail: { count: before + 1 }, at: now });
  }
  const hold = await runningBankHold(trx, driverId, now);
  return {
    ...secret,
    state: (await bankReviewOf(trx, driverId)).state,
    revealedAt: now.toISOString(),
    changedAt: row.changed_at.toISOString(),
    ...(hold ? { holdUntil: hold.until.toISOString() } : {}),
    manualHold: driver.payout_hold_at !== null,
    nameDiffers: (await nameDiffers(trx, driverId, secret)) === true,
  };
}
