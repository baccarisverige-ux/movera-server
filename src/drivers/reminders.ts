import { owesState } from "./owes.js";
import { DEBT_MODEL_SINCE } from "../riders/debt.js";
import type { Executor } from "../db/db.js";
import { contract } from "../contract/contract.js";
import { notify } from "../notifications/service.js";
import { ONBOARDING } from "./onboardingRules.js";
import { PHOTO_TYPES, daysLeft, largestWarnDays, onboardingSettings, publishedOnboarding, requiredOf, settingsFrom, typeInfo, type OnboardingSettings } from "./onboardingSettings.js";
import { expiredBlockers, isTestDriver, pickableCars, vehicleDocumentBlockers } from "./readiness.js";
import { markSetOffline } from "./offlineReason.js";
import { scheduleTimer } from "../jobs/timers.js";
import { standingOf, switchedOn, waitsForPerson } from "../identity/standing.js";
import { CHECKING_SINCE, LINE_SINCE } from "../identity/words.js";
import { pickNoticeLanguage } from "../notifications/noticeLanguage.js";

/**
 * Contract v0.18.0 §27 (owner decisions of 2026-10-29, driver group 2, items 1, 2, 3, 8, 9 and the note check):
 * the Home sheet's "Important reminders", the expiry warnings and the expired mark, and the 'Finish your sign-up'
 * reminders. Notices go through GET /notifications (the app's push path), each once.
 */

type Level = "blocks_online" | "due_soon" | "waiting";
type Scope = "driver" | "fleet" | "vehicle";
export type Reminder = {
  kind: string;
  level: Level;
  scope?: Scope;
  documentType?: string;
  documentId?: string;
  vehicleId?: string;
  status?: string;
  expiresAt?: string;
  daysLeft?: number;
  reviewNote?: string;
  renewalStatus?: "in_review" | "rejected";
  invitationId?: string;
  fleetName?: string;
  fix?: { target: string; documentType?: string; scope?: Scope; vehicleId?: string; contentSlot?: string; invitationId?: string };
  actions?: Array<{ target: string; invitationId?: string }>;
  /** S5 J8 (debtModel.driverOwes.homeLine): owes_movera_over_limit only. */
  owed?: { amountMinor: number; currency: string };
  limit?: { amountMinor: number; currency: string };
};

type DriverLike = { driver_id: string; country: string | null; account_type: string | null; account_status: string; fleet_id: string | null; vehicle_id: string | null; language?: string | null; created_at?: Date; email?: string | null; email_verified_at?: Date | null; first_activated_at?: Date | null };
/** G30: the first contract the driver app knows the line email_not_verified in (older apps never get it). */
export const EMAIL_LINE_SINCE = "0.18.76";
/** v0.18.159 (contract.json#fleetNeedsCar.since): the first contract the driver app knows the line fleet_no_car in. */
export const FLEET_NO_CAR_SINCE = "0.18.159";

/** True when an X-Contract-Version header is at least `min` (missing or malformed: false = an older app). */
export function contractAtLeast(header: unknown, min: string): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string" || !/^\d+\.\d+\.\d+$/.test(value.trim())) return false;
  const a = value.trim().split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  return true;
}
type DocRow = { document_id: string; type: string; status: string; expires_at: Date | null; review_note: string | null; owner_id: string; renewal_status?: "in_review" | "rejected" | null; renewal_note?: string | null };

const INFO = (contract as unknown as { driverOnboarding: { infoSession: { type: string; status: string; contentSlot: string } } }).driverOnboarding.infoSession;
type SignUpText = { kind: string; text: { title: Record<string, string>; body: Record<string, string> } };
const SIGN_UP = (contract as unknown as { driverOnboarding: { signUpReminders: SignUpText } }).driverOnboarding.signUpReminders;
/** v0.18.3 (R10, reminders.kinds.account_not_active): the lines that mean a document is not done yet. */
const DOCUMENT_TODO = ["document_needed", "document_rejected", "document_expired", "document_in_review", "info_session_waiting", "info_session_needed", "info_session_checking", "admin_check_waiting", "vehicle_photos_needed"];
const RANK: Record<Level, number> = { blocks_online: 0, due_soon: 1, waiting: 2 };

/** Warning days, largest first: people expiry.warnDays; cars vehicles.warnDays, then the smaller people days. */
export function warnDaysFor(settings: OnboardingSettings, ownerKind: "driver" | "vehicle"): number[] {
  if (ownerKind === "driver") return settings.expiry.warnDays;
  const first = settings.vehicles.warnDays;
  return [first, ...settings.expiry.warnDays.filter((d) => d < first)];
}

/**
 * Job 33 (contract.json#driverOnboarding.identityCheck.line): the info_session line of a driver in a country where the
 * identity check is on, for an app that knows it. null = as before the check.
 */
type IdentityLine = "needed" | "checking" | "waiting";
async function identityLine(ex: Executor, driver: DriverLike, settings: OnboardingSettings, options: ReminderOptions): Promise<IdentityLine | null> {
  if (!options.identityConnected || !driver.country || !contractAtLeast(options.contractVersion, LINE_SINCE)) return null;
  if (typeInfo(settings, INFO.type)?.kind !== "admin_check" || !(await switchedOn(ex, driver.country))) return null;
  if (!waitsForPerson(await standingOf(ex, driver.driver_id))) return "needed";
  return contractAtLeast(options.contractVersion, CHECKING_SINCE) ? "checking" : "waiting";
}

/** The reminder lines of one owner's required documents. */
function documentLines(required: string[], docs: DocRow[], scope: Scope, settings: OnboardingSettings, now: Date, vehicleId?: string, identity: IdentityLine | null = null): Reminder[] {
  const out: Reminder[] = [];
  const firstWarning = warnDaysFor(settings, scope === "vehicle" ? "vehicle" : "driver")[0] ?? 0;
  const blocks = scope === "vehicle" ? settings.vehicles.autoHold : settings.expiry.blockAtExpiry;
  for (const type of required) {
    const doc = docs.find((d) => d.type === type);
    // Rejected with the identity check on: the fix opens the scan, not an upload.
    const fix = type === INFO.type && identity !== null ? { target: INFO.type } : { target: "document", documentType: type, scope, ...(vehicleId ? { vehicleId } : {}) };
    const base = { scope, documentType: type, ...(vehicleId ? { vehicleId } : {}), ...(doc ? { documentId: doc.document_id } : {}) };
    const kind = typeInfo(settings, type)?.kind;
    // A scan made after the rejection waits for a person: that is where he stands now.
    const newScanWaits = type === INFO.type && (identity === "checking" || identity === "waiting");
    if (kind === "admin_check" && doc?.status !== "approved" && (doc?.status !== "rejected" || newScanWaits)) {
      // The info session has its "How to book" page; an admin_check type of the admin's own only waits (item 14).
      if (type === INFO.type && identity === "needed") out.push({ kind: "info_session_needed", level: "blocks_online", ...base, status: "needed", fix });
      else if (type === INFO.type && identity === "checking") out.push({ kind: "info_session_checking", level: "waiting", ...base, status: INFO.status });
      else if (type === INFO.type) out.push({ kind: "info_session_waiting", level: "waiting", ...base, status: INFO.status, fix: { target: "info_session", contentSlot: INFO.contentSlot } });
      else out.push({ kind: "admin_check_waiting", level: "waiting", ...base, status: INFO.status });
      continue;
    }
    if (doc === undefined || doc.status === "missing") out.push({ kind: "document_needed", level: "blocks_online", ...base, status: "needed", fix });
    else if (doc.status === "rejected") out.push({ kind: "document_rejected", level: "blocks_online", ...base, status: "rejected", ...(doc.review_note ? { reviewNote: doc.review_note } : {}), fix });
    else if (doc.status === "in_review") out.push({ kind: "document_in_review", level: "waiting", ...base, status: "in_review" });
    else if (doc.expires_at !== null) {
      const left = daysLeft(doc.expires_at, now);
      // v0.18.5 (G2-D1): a renewal waiting (or rejected) shows on the line; it never changes the level.
      const at = { expiresAt: doc.expires_at.toISOString(), daysLeft: left, ...(doc.renewal_status ? { renewalStatus: doc.renewal_status } : {}), ...(doc.renewal_status === "rejected" && doc.renewal_note ? { reviewNote: doc.renewal_note } : {}) };
      if (doc.status === "expired" || left === 0) out.push({ kind: "document_expired", level: blocks ? "blocks_online" : "due_soon", ...base, status: "expired", ...at, fix });
      else if (left <= firstWarning) out.push({ kind: "document_expiring", level: "due_soon", ...base, status: "expiring", ...at, fix });
    }
  }
  return out;
}

async function docsOf(ex: Executor, ownerKind: "driver" | "vehicle", ownerIds: string[]): Promise<DocRow[]> {
  if (ownerIds.length === 0) return [];
  return (await ex
    .selectFrom("documents")
    .leftJoin("document_renewals", "document_renewals.document_id", "documents.document_id")
    .select(["documents.document_id", "documents.type", "documents.status", "documents.expires_at", "documents.review_note", "documents.owner_id", "document_renewals.status as renewal_status", "document_renewals.review_note as renewal_note"])
    .where("documents.owner_kind", "=", ownerKind)
    .where("documents.owner_id", "in", ownerIds)
    .execute()) as DocRow[];
}

/** `identityConnected`: this server has an identity provider (without one the check is off everywhere). */
type ReminderOptions = { contractVersion?: unknown; identityConnected?: boolean };

/** GET /driver/reminders (contract.json#driverOnboarding.reminders). */
export async function listReminders(ex: Executor, driver: DriverLike, now: Date, options: ReminderOptions = {}): Promise<{ items: Reminder[]; blocksOnline: number }> {
  const items: Reminder[] = [];
  // Read once per call: the documents and the e-mail line below share it (supervisor G30 nit a).
  let countrySettings: OnboardingSettings | undefined;
  if (driver.country) {
    const settings = (countrySettings = await onboardingSettings(ex, driver.country));
    const own = await docsOf(ex, "driver", [driver.driver_id]);
    items.push(...documentLines(requiredOf(settings, "driver"), own, "driver", settings, now, undefined, await identityLine(ex, driver, settings, options)));
    if (driver.account_type === "fleet") items.push(...documentLines(requiredOf(settings, "fleet"), own, "fleet", settings, now));
    // The cars: an owner sees every car of his fleet; a member the one he picked.
    const fleet = driver.fleet_id ? await ex.selectFrom("fleets").select(["fleet_id", "status", "owner_driver_id", "country"]).where("fleet_id", "=", driver.fleet_id).executeTakeFirst() : undefined;
    const owner = fleet?.owner_driver_id === driver.driver_id;
    // v0.18.0 (owner decision 19): car documents are the owner's; a member gets no car-document lines.
    const carIds = owner && fleet ? (await ex.selectFrom("vehicles").select("vehicle_id").where("fleet_id", "=", fleet.fleet_id).execute()).map((r) => r.vehicle_id) : !fleet && driver.vehicle_id ? [driver.vehicle_id] : [];
    const carSettings = fleet ? await onboardingSettings(ex, fleet.country) : settings;
    const carDocs = await docsOf(ex, "vehicle", carIds);
    // v0.18.0 (owner item 16): the four photos are one line "Add 4 photos of your car"; a test account is not asked.
    const exempt = await isTestDriver(ex, driver.driver_id);
    for (const id of carIds) {
      const mine = carDocs.filter((d) => d.owner_id === id);
      const required = requiredOf(carSettings, "vehicle");
      items.push(...documentLines(required.filter((t) => !PHOTO_TYPES.includes(t)), mine, "vehicle", carSettings, now, id));
      const photos = required.filter((t) => PHOTO_TYPES.includes(t));
      const todo = photos.filter((t) => !["approved", "in_review"].includes(mine.find((d) => d.type === t)?.status ?? "missing"));
      if (!exempt && todo.length > 0) items.push({ kind: "vehicle_photos_needed", level: "blocks_online", scope: "vehicle", vehicleId: id, documentType: todo[0]!, fix: { target: "document", documentType: todo[0]!, scope: "vehicle", vehicleId: id } });
      else if (!exempt && photos.some((t) => mine.find((d) => d.type === t)?.status === "in_review")) items.push({ kind: "document_in_review", level: "waiting", scope: "vehicle", vehicleId: id, documentType: photos.find((t) => mine.find((d) => d.type === t)?.status === "in_review")! });
    }
    // v0.18.159 (contract.json#fleetNeedsCar, owner 2026-11-24 "Why fleet owner after sign in don't know that he need to add
    // car ?"): the owner of a fleet with zero cars is told to add his first car from the first sign-in, while the
    // fleet is not approved (an approved fleet keeps fleet_no_approved_car); only apps that know the line.
    const noCar = owner && fleet !== undefined && fleet.status !== "approved" && carIds.length === 0 && contractAtLeast(options.contractVersion, FLEET_NO_CAR_SINCE);
    if (noCar) items.push({ kind: "fleet_no_car", level: "blocks_online", fix: { target: "fleet_vehicles" } });
    if (fleet && fleet.status !== "approved") items.push({ kind: "fleet_not_approved", level: "blocks_online" });
    // v0.18.3 (R4): a driver account in no fleet is told to join one (or start his own company).
    if (driver.account_type === "driver" && driver.fleet_id === null) items.push({ kind: "no_fleet", level: "blocks_online", fix: { target: "join_fleet" }, actions: [{ target: "join_fleet" }, { target: "start_company" }] });
    // v0.18.5 (G2-D5.6): an owner's pending invitation, with Accept / Decline.
    if (driver.account_type === "driver" && driver.fleet_id === null) {
      const invites = await ex.selectFrom("fleet_invitations").innerJoin("fleets", "fleets.fleet_id", "fleet_invitations.fleet_id")
        .select(["fleet_invitations.invitation_id", "fleets.name"]).where("fleet_invitations.driver_id", "=", driver.driver_id).where("fleet_invitations.direction", "=", "owner_invite")
        .where("fleet_invitations.status", "=", "pending").where("fleet_invitations.expires_at", ">", now).orderBy("fleet_invitations.created_at").execute();
      for (const i of invites) items.push({ kind: "fleet_invitation", level: "waiting", invitationId: i.invitation_id, fleetName: i.name, actions: [{ target: "accept_invitation", invitationId: i.invitation_id }, { target: "decline_invitation", invitationId: i.invitation_id }] });
    }
    if (fleet && fleet.status === "approved" && driver.vehicle_id === null) {
      const pickable = await pickableCars(ex, fleet.fleet_id, now, driver.driver_id);
      if (pickable.length === 0) items.push({ kind: "fleet_no_approved_car", level: "blocks_online", ...(owner ? { fix: { target: "fleet_vehicles" } } : {}) });
      else items.push({ kind: "no_vehicle", level: "blocks_online", fix: { target: "pick_vehicle" } });
    }
  }
  // G30 v0.18.76 (reminders.kinds.email_not_verified, owner Q3 + S2): an e-mail without emailVerifiedAt, for apps that
  // know the line. Red (blocks_online) when his country's emailVerifiedForApproval is on and he was never active (Movera
  // cannot approve him before the check), else orange (due_soon). The line itself never blocks an active driver.
  if (driver.email && !driver.email_verified_at && contractAtLeast(options.contractVersion, EMAIL_LINE_SINCE)) {
    const red = driver.account_status !== "active" && driver.first_activated_at == null && (countrySettings ?? (await onboardingSettings(ex, driver.country))).emailVerifiedForApproval === true;
    items.push({ kind: "email_not_verified", level: red ? "blocks_online" : "due_soon", fix: { target: "verify_email" } });
  }
  // S5 J8 (contract v0.18.84 debtModel.driverOwes.homeLine): while his country's owes-limit is on and he owes Movera at or
  // over it, an orange line (due_soon: it never blocks going online, owner 2026-11-13 14:54) says he gets no cash trips;
  // only for apps on 0.18.84 or later. Not counted in blocksOnline nor in waitsOnDriver.
  if (contractAtLeast(options.contractVersion, DEBT_MODEL_SINCE)) {
    const owes = await owesState(ex, driver.driver_id);
    if (owes?.over && owes.limit.max) items.push({ kind: "owes_movera_over_limit", level: "due_soon", owed: owes.owed, limit: owes.limit.max });
  }
  // v0.18.3 (R10): "not active yet" only once every document is done (none needed, rejected, expired, in review or waiting);
  // v0.18.76 (supervisor round 3): nor when a red email_not_verified line was actually sent.
  // v0.18.159 (fleetNeedsCar): nor while the fleet owner still has to add his first car.
  const waitsOnDriver = items.some((i) => DOCUMENT_TODO.includes(i.kind) || i.kind === "fleet_no_car" || (i.kind === "email_not_verified" && i.level === "blocks_online"));
  if (driver.account_status !== "active" && !waitsOnDriver) items.push({ kind: "account_not_active", level: "blocks_online" });
  items.sort((a, b) => RANK[a.level] - RANK[b.level] || (a.expiresAt ?? "~").localeCompare(b.expiresAt ?? "~") || (a.documentType ?? "").localeCompare(b.documentType ?? ""));
  return { items, blocksOnline: items.filter((i) => i.level === "blocks_online").length };
}

/* ---------------------------------------------------------------- the hourly sweep */

/** v0.18.66 §87: the one notice-language rule (his language, else his country's, TN fr, else en). */
const lang = (language: string | null | undefined, country: string | null | undefined) => pickNoticeLanguage(language, country);

const EXPIRY_TEXT: Record<"document_expiring" | "document_expired", Record<"sv" | "fr" | "en", (name: string, days: number) => { title: string; body: string }>> = {
  document_expiring: {
    sv: (name, days) => ({ title: `${name} går ut om ${days} ${days === 1 ? "dag" : "dagar"}`, body: "Ladda upp ett nytt i Movera Driver innan det går ut." }),
    fr: (name, days) => ({ title: `${name} expire dans ${days} jour${days === 1 ? "" : "s"}`, body: "Envoyez le nouveau dans Movera Driver avant l’expiration." }),
    en: (name, days) => ({ title: `${name} expires in ${days} day${days === 1 ? "" : "s"}`, body: "Upload the new one in Movera Driver before it expires." }),
  },
  document_expired: {
    sv: (name) => ({ title: `${name} har gått ut`, body: "Ladda upp ett nytt för att kunna köra igen." }),
    fr: (name) => ({ title: `${name} a expiré`, body: "Envoyez le nouveau pour pouvoir rouler à nouveau." }),
    en: (name) => ({ title: `${name} has expired`, body: "Upload the new one to drive again." }),
  },
};

/**
 * Marks documents expired at their expiresAt and sends the warnings (30 / 7 / 1 days by default; only the smallest
 * reached when several are reached at once) and the expired notice, each once per document and expiry date.
 */
export async function sweepDocumentExpiry(ex: Executor, now: Date): Promise<void> {
  // S05 A4: only documents a warning (or the expiry) can reach now, and the lookups each in one query, not ~4 per document.
  const published = await publishedOnboarding(ex);
  const horizon = new Date(now.getTime() + largestWarnDays(published.values()) * 86_400_000);
  const due = await ex.selectFrom("documents").select(["document_id", "driver_id", "owner_kind", "owner_id", "type", "status", "expires_at"]).where("status", "=", "approved").where("expires_at", "is not", null).where("expires_at", "<=", horizon).execute();
  const driverIds = [...new Set(due.map((d) => d.driver_id))];
  const carIds = [...new Set(due.filter((d) => d.owner_kind === "vehicle").map((d) => d.owner_id))];
  const drivers = new Map(driverIds.length ? (await ex.selectFrom("drivers").select(["driver_id", "country", "language"]).where("driver_id", "in", driverIds).execute()).map((d) => [d.driver_id, d]) : []);
  const cars = new Map(carIds.length ? (await ex.selectFrom("vehicles").select(["vehicle_id", "fleet_id"]).where("vehicle_id", "in", carIds).execute()).map((c) => [c.vehicle_id, c]) : []);
  const fleetIds = [...new Set([...cars.values()].flatMap((c) => (c.fleet_id ? [c.fleet_id] : [])))];
  const fleets = new Map(fleetIds.length ? (await ex.selectFrom("fleets").select(["fleet_id", "country"]).where("fleet_id", "in", fleetIds).execute()).map((f) => [f.fleet_id, f.country]) : []);
  for (const doc of due) {
    const expiresAt = doc.expires_at!;
    const driver = drivers.get(doc.driver_id);
    if (driver === undefined) continue;
    let country = driver.country;
    let vehicleId: string | undefined;
    if (doc.owner_kind === "vehicle") {
      vehicleId = doc.owner_id;
      const car = cars.get(doc.owner_id);
      if (car?.fleet_id) country = fleets.get(car.fleet_id) ?? country;
    }
    const settings = settingsFrom(country, country ? published.get(country) : undefined);
    const left = daysLeft(expiresAt, now);
    const scope = doc.owner_kind === "vehicle" ? "vehicle" : settings.documents.fleet.includes(doc.type) && !settings.documents.driver.includes(doc.type) ? "fleet" : "driver";
    let kind: "document_expiring" | "document_expired";
    let warnDay: number;
    if (left === 0) {
      await ex.updateTable("documents").set({ status: "expired", updated_at: now }).where("document_id", "=", doc.document_id).where("status", "=", "approved").execute();
      kind = "document_expired";
      warnDay = 0;
    } else {
      const days = warnDaysFor(settings, doc.owner_kind);
      const reached = days.filter((d) => left <= d);
      if (reached.length === 0) continue;
      kind = "document_expiring";
      warnDay = Math.min(...reached);
    }
    const sent = await ex.insertInto("document_notices").values({ document_id: doc.document_id, expires_at: expiresAt, warn_day: warnDay, sent_at: now }).onConflict((c) => c.doNothing()).returning("document_id").executeTakeFirst();
    if (sent === undefined) continue;
    // A warning day already passed counts as sent too (a later, larger one is never sent after a smaller one).
    if (kind === "document_expiring") {
      const larger = warnDaysFor(settings, doc.owner_kind).filter((d) => d > warnDay);
      for (const d of larger) await ex.insertInto("document_notices").values({ document_id: doc.document_id, expires_at: expiresAt, warn_day: d, sent_at: now }).onConflict((c) => c.doNothing()).execute();
    }
    const language = lang(driver.language, driver.country);
    const name = typeInfo(settings, doc.type)?.name[language] ?? doc.type;
    const text = EXPIRY_TEXT[kind][language](name, left);
    await notify(ex, {
      audience: "driver",
      subjectId: doc.driver_id,
      kind,
      ...text,
      deepLink: `movera-driver://documents/${doc.type}${vehicleId ? `?vehicleId=${vehicleId}` : ""}`,
      data: { documentId: doc.document_id, type: doc.type, scope, ...(vehicleId ? { vehicleId } : {}), daysLeft: left, expiresAt: expiresAt.toISOString() },
    }, now);
  }
  await offlineIfDocumentsExpired(ex, now);
}

/** The account waits on itself: details not sent, or a required file document missing or rejected. */
async function waitsOnItself(ex: Executor, d: DriverLike, settings: OnboardingSettings): Promise<boolean> {
  if (d.account_status === "pending") return true;
  const required = [...requiredOf(settings, "driver"), ...(d.account_type === "fleet" ? requiredOf(settings, "fleet") : [])].filter((t) => typeInfo(settings, t)?.kind === "file");
  if (required.length === 0) return false;
  const docs = await ex.selectFrom("documents").select(["type", "status"]).where("owner_kind", "=", "driver").where("owner_id", "=", d.driver_id).where("type", "in", required).execute();
  return required.some((t) => {
    const doc = docs.find((r) => r.type === t);
    return doc === undefined || doc.status === "missing" || doc.status === "rejected";
  });
}

/** 'Finish your sign-up' every everyDays days from sign-up, then from the last one (note check). */
export async function sweepSignUpReminders(ex: Executor, now: Date): Promise<void> {
  const rows = await ex.selectFrom("drivers").select(["driver_id", "country", "account_type", "account_status", "fleet_id", "vehicle_id", "language", "created_at"]).where("account_status", "in", ["pending", "on_hold"]).where("account_type", "is not", null).execute();
  for (const d of rows as DriverLike[]) {
    const settings = await onboardingSettings(ex, d.country);
    if (!d.country || !settings.signUpReminders.on) continue;
    if (!ONBOARDING.countries[d.country]?.open) continue;
    const last = await ex.selectFrom("sign_up_reminders").select("sent_at").where("driver_id", "=", d.driver_id).orderBy("sent_at", "desc").executeTakeFirst();
    const from = last?.sent_at ?? d.created_at!;
    if (now.getTime() - from.getTime() < settings.signUpReminders.everyDays * 86_400_000) continue;
    // v0.18.243 (signUpReminders.note): with the identity check on, a scan he still has to do (also after a rejection) is a
    // missing step; one that waits for a person is not. His other papers count as always.
    let scanMissing = false;
    if (requiredOf(settings, "driver").includes(INFO.type) && typeInfo(settings, INFO.type)?.kind === "admin_check" && (await switchedOn(ex, d.country))) {
      const standing = await standingOf(ex, d.driver_id);
      scanMissing = !standing.approved && !waitsForPerson(standing);
    }
    if (!scanMissing && !(await waitsOnItself(ex, d, settings))) continue;
    await ex.insertInto("sign_up_reminders").values({ driver_id: d.driver_id, sent_at: now }).execute();
    const language = lang(d.language, d.country);
    await notify(ex, { audience: "driver", subjectId: d.driver_id, kind: SIGN_UP.kind, title: SIGN_UP.text.title[language]!, body: SIGN_UP.text.body[language]!, deepLink: "movera-driver://home" }, now);
  }
}

/** Driver.signUp (admin view) while the account is pending or on_hold. */
export async function signUpView(ex: Executor, d: { driver_id: string; account_status: string; country: string | null; created_at?: Date }, now: Date = new Date()) {
  if (d.account_status !== "pending" && d.account_status !== "on_hold") return {};
  const created = d.created_at ?? (await ex.selectFrom("drivers").select("created_at").where("driver_id", "=", d.driver_id).executeTakeFirstOrThrow()).created_at;
  const settings = await onboardingSettings(ex, d.country);
  const sent = await ex.selectFrom("sign_up_reminders").select("sent_at").where("driver_id", "=", d.driver_id).orderBy("sent_at", "desc").execute();
  return signUpOf(created, settings, sent.map((r) => r.sent_at), now);
}

/** S06 F9: signUpView from facts already read (`sent` newest first). */
export function signUpOf(created: Date, settings: OnboardingSettings, sent: Date[], now: Date) {
  return {
    signUp: {
      since: created.toISOString(),
      stuck: now.getTime() - created.getTime() >= settings.signUpReminders.stuckAfterDays * 86_400_000,
      remindersSent: sent.length,
      ...(sent[0] ? { lastReminderAt: sent[0].toISOString() } : {}),
    },
  };
}

/**
 * Deep fix 2026-11-02 (g1-g3 H1, decision G2-1 "can't go online after expiry"): a driver who is online when one of his
 * required documents (or his car's) passes its end date is set offline at once with reason documents_expired (bell +
 * push, the offline card says why); one on a trip finishes it and goes offline at its end (releaseDriver). Returns the
 * drivers set offline.
 */
export async function offlineIfDocumentsExpired(ex: Executor, now: Date, onlyDriverId?: string): Promise<string[]> {
  let q = ex.selectFrom("drivers").select(["driver_id", "country", "account_type", "vehicle_id", "version"]).where("online_status", "=", "online");
  if (onlyDriverId) q = q.where("driver_id", "=", onlyDriverId);
  const out: string[] = [];
  for (const d of await q.execute()) {
    if (!(await documentsExpiredFor(ex, d, now))) continue;
    await ex.updateTable("drivers").set({ online_status: "offline", online_since: null, version: d.version + 1, updated_at: now }).where("driver_id", "=", d.driver_id).where("online_status", "=", "online").execute();
    await markSetOffline(ex, d.driver_id, "documents_expired", {}, now);
    await scheduleTimer(ex, { kind: "withdraw_driver_offers", refId: d.driver_id, dueAt: now, payload: {} });
    out.push(d.driver_id);
  }
  return out;
}

/** His own required documents (expiredBlockers) or his car's (vehicleDocumentBlockers) block driving now. */
export async function documentsExpiredFor(ex: Executor, d: { driver_id: string; country: string | null; account_type: string | null; vehicle_id: string | null }, now: Date): Promise<boolean> {
  if ((await expiredBlockers(ex, d, now)).length > 0) return true;
  if (d.vehicle_id === null) return false;
  const car = await ex.selectFrom("vehicles").select(["vehicle_id", "fleet_id", "driver_id"]).where("vehicle_id", "=", d.vehicle_id).executeTakeFirst();
  if (!car) return false;
  const blockers = await vehicleDocumentBlockers(ex, car, now, d.driver_id);
  if (blockers.length === 0) return false;
  // Only a car paper that EXPIRED takes him offline here (a car that never had a paper is the going-online check's).
  const expired = await ex.selectFrom("documents").select("type").where("owner_kind", "=", "vehicle").where("owner_id", "=", car.vehicle_id)
    .where((eb) => eb.or([eb("status", "=", "expired"), eb.and([eb("status", "=", "approved"), eb("expires_at", "<=", now)])])).execute();
  return blockers.some((b) => expired.some((e) => b === `vehicle:${e.type}`));
}
