import { NOT_HELD } from "../reservations/view.js";
import type { Executor, Trx } from "../db/db.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { newId } from "../ids.js";
import { audit } from "../admin/audit.js";
import { maskInvitationView } from "../admin/masking.js";
import { driverNameIn, fromDriverIn, noticeTexts } from "../notifications/noticeTexts.js";
import { notify } from "../notifications/service.js";
import { sendSms, type SmsDeps, type SmsMessage } from "../sms/sms.js";
import { loadFleet, ownedFleet, coversFleet, type Admin, type FleetRow } from "./fleets.js";
import { ONBOARDING, normalizeFleetCode, sameEmail, sameName } from "./onboardingRules.js";
import { driverView, loadDriver, type DriverRow } from "./service.js";
import { DRIVER_ASSIGNED } from "../rules/transitions.js";
import { type Lang, personCountry, pickNoticeLanguage, textLanguage } from "../notifications/noticeLanguage.js";

/**
 * Joining a fleet is a two-sided invitation (contract v0.5.3 §14, contract.json#driverOnboarding.fleetInvitations;
 * owner decision of 2026-10-25): the driver asks with the code, the owner's name and e-mail (driver_request), or the
 * owner invites a phone number (owner_invite); the other side accepts or declines, either side cancels its own, an
 * admin may accept or cancel. Nothing links a driver to a fleet without both sides. The other side is told in the
 * app (a `fleet_invitation` notification) and by one SMS; an invitation lives `expiresDays` days.
 */

type FleetInvitations = { expiresDays: number; smsText: Record<string, string>; smsTextRequest: Record<string, string> };
export const INVITATIONS = (ONBOARDING as unknown as { fleetInvitations: FleetInvitations }).fleetInvitations;

export type InviteDeps = { sms: SmsDeps; appLink?: string | undefined };
/** The caller sends this SMS once the answer is on its way (routes.ts). */
export type SmsLater = (message: SmsMessage) => void;

/** Invitations one fleet can send in 24 hours, so that an owner cannot try number after number. */
export const INVITES_PER_DAY = 20;

type InvitationRow = {
  invitation_id: string;
  fleet_id: string;
  direction: "driver_request" | "owner_invite";
  driver_id: string | null;
  phone: string | null;
  status: "pending" | "accepted" | "declined" | "cancelled" | "expired";
  decided_at: Date | null;
  decided_by: string | null;
  expires_at: Date;
  version: number;
  created_at: Date;
};

const KIND = "fleet_invitation";
const PHONE = /^\+[1-9][0-9]{6,14}$/;

/* ---------------------------------------------------------------- words */

// v0.18.66 §87: the one notice-language rule (his language, else his country's, TN fr, else en).
const language = (row: { app_language?: string | null; language: string | null; country: string | null } | undefined): Lang => pickNoticeLanguage(row && textLanguage(row), row?.country);

const TEXT: Record<string, Record<Lang, (a: string, b?: string) => string>> = {
  invited_title: { sv: () => "Inbjudan till åkeri", fr: () => "Invitation d’une flotte", en: () => "Fleet invitation" },
  invited_body: { sv: (f) => `${f} bjuder in dig till sitt åkeri. Svara i Mitt åkeri.`, fr: (f) => `${f} vous invite dans sa flotte. Répondez dans Ma flotte.`, en: (f) => `${f} invites you to its fleet. Answer in My fleet.` },
  request_title: { sv: () => "Förare vill gå med", fr: () => "Un chauffeur veut rejoindre votre flotte", en: () => "Driver wants to join" },
  request_body: { sv: (d, f) => `${d} vill gå med i ${f}. Svara i Mitt åkeri.`, fr: (d, f) => `${d} veut rejoindre ${f}. Répondez dans Ma flotte.`, en: (d, f) => `${d} wants to join ${f}. Answer in My fleet.` },
  accepted_title: { sv: () => "Du är med i åkeriet", fr: () => "Vous êtes dans la flotte", en: () => "You are in the fleet" },
  accepted_body: { sv: (f) => `${f} har godkänt dig. Välj en bil och gå online.`, fr: (f) => `${f} vous a accepté. Choisissez une voiture et passez en ligne.`, en: (f) => `${f} accepted you. Pick a car and go online.` },
  joined_title: { sv: () => "Ny förare i åkeriet", fr: () => "Nouveau chauffeur", en: () => "New driver in the fleet" },
  joined_body: { sv: (d) => `${d} är nu med i ditt åkeri.`, fr: (d) => `${d} fait maintenant partie de votre flotte.`, en: (d) => `${d} is now in your fleet.` },
  declined_title: { sv: () => "Inbjudan avböjd", fr: () => "Invitation refusée", en: () => "Invitation declined" },
  request_declined_title: { sv: () => "Förfrågan avböjd", fr: () => "Demande refusée", en: () => "Request declined" },
  declined_body_driver: { sv: (f) => `${f} tackade nej till din förfrågan.`, fr: (f) => `${f} a refusé votre demande.`, en: (f) => `${f} declined your request.` },
  declined_body_owner: { sv: (n) => `${n || "Den inbjudna föraren"} tackade nej till inbjudan.`, fr: (n) => `${n || "Le chauffeur invité"} a refusé l’invitation.`, en: (n) => `${n || "The invited driver"} declined the invitation.` },
  declined_body_no_number: { sv: () => "Den inbjudna föraren tackade nej till inbjudan.", fr: () => "Le chauffeur invité a refusé l’invitation.", en: () => "The invited driver declined the invitation." },
  cancelled_title: { sv: () => "Inbjudan återkallad", fr: () => "Invitation annulée", en: () => "Invitation withdrawn" },
  request_cancelled_title: { sv: () => "Förfrågan återkallad", fr: () => "Demande annulée", en: () => "Request withdrawn" },
  cancelled_body_driver: { sv: (f) => `Inbjudan från ${f} gäller inte längre.`, fr: (f) => `L’invitation envoyée par ${f} n’est plus valable.`, en: (f) => `The invitation from ${f} is withdrawn.` },
  cancelled_body_owner: { sv: (d) => `${d} tog tillbaka sin förfrågan.`, fr: (d) => `${d} a retiré sa demande.`, en: (d) => `${d} withdrew the request.` },
  movera_cancelled_own_request: { sv: (f) => `Din förfrågan till ${f} gäller inte längre.`, fr: (f) => `Votre demande à ${f} n’est plus valable.`, en: (f) => `Your request to ${f} is withdrawn.` },
  // The number the owner invited; a row without one (none is made today) says "the invited driver", never the name.
  movera_cancelled_invite: { sv: (n) => `Movera återkallade inbjudan till ${n || "den inbjudna föraren"}.`, fr: (n) => `Movera a annulé l’invitation envoyée au ${n || "chauffeur invité"}.`, en: (n) => `Movera withdrew the invitation to ${n || "the invited driver"}.` },
  movera_cancelled_request: { sv: (d) => `Movera återkallade förfrågan ${d}.`, fr: (d) => `Movera a annulé la demande ${d}.`, en: (d) => `Movera withdrew the request ${d}.` },
};
const words = (key: string, lang: Lang, a: string, b?: string) => TEXT[key]![lang](a, b);
/** One invitation notice (bell + push), kept in every language; `values` = the names in the body, in that language. */
async function tell(trx: Trx, to: { id: string; lang: Lang }, title: string, body: string, values: (l: Lang) => [string, string?], data: Record<string, unknown>, now: Date, deepLink?: string): Promise<void> {
  const { texts, ...text } = noticeTexts(to.lang, (l) => ({ title: words(title, l, ""), body: words(body, l, ...values(l)) }));
  await notify(trx, { audience: "driver", subjectId: to.id, kind: KIND, ...text, ...(deepLink ? { deepLink } : {}), data: { ...data, texts } }, now);
}
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");

const fullName = (d: { first_name: string; last_name: string }) => `${d.first_name} ${d.last_name}`.trim() || "A driver";

/* ---------------------------------------------------------------- views */

export function invitationView(row: InvitationRow, fleetName: string, driver: { first_name: string; last_name: string } | undefined, viewer: "driver" | "owner" | "admin", now: Date, cannotAccept?: CannotAccept) {
  const status = row.status === "pending" && row.expires_at.getTime() <= now.getTime() ? "expired" : row.status;
  // v0.18.5 (G2-D5.5, fleetInvitations.privacy): the owner sees only the invited number until the driver accepts.
  const hidden = viewer === "owner" && row.direction === "owner_invite" && status !== "accepted";
  return {
    invitationId: row.invitation_id,
    fleetId: row.fleet_id,
    fleetName,
    direction: row.direction,
    ...(row.driver_id && !hidden ? { driverId: row.driver_id } : {}),
    ...(driver && !hidden ? { driverName: fullName(driver) } : {}),
    ...(row.phone && viewer !== "driver" ? { phone: row.phone } : {}),
    status,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    ...(row.decided_at ? { decidedAt: row.decided_at.toISOString() } : {}),
    // Admins only: the owner is never told why (fleetInvitations.privacy).
    ...(viewer === "admin" && cannotAccept ? { cannotAccept } : {}),
    version: row.version,
  };
}

async function viewOf(ex: Executor, row: InvitationRow, viewer: "driver" | "owner" | "admin", now: Date) {
  const fleet = await ex.selectFrom("fleets").select(["fleet_id", "name", "country"]).where("fleet_id", "=", row.fleet_id).executeTakeFirstOrThrow();
  const driver = row.driver_id ? await ex.selectFrom("drivers").select(["first_name", "last_name"]).where("driver_id", "=", row.driver_id).executeTakeFirst() : undefined;
  const why = viewer === "admin" && row.status === "pending" && row.direction === "owner_invite" ? await whyOf(ex, row, fleet) : undefined;
  return invitationView(row, fleet.name, driver, viewer, now, why);
}

/** Why the invited person cannot accept as things are now; undefined = nothing is in the way, or no account yet. */
export type CannotAccept = "fleet_account" | "other_fleet" | "other_country" | "joined_other_fleet_since";

/**
 * decided_by of an owner's invitation that still waits for its end but is closed inside: the driver joined or started
 * another fleet after it (closeOtherInvitations). Read only for admins (whyOf); no view sends decided_by.
 */
const CLOSED_INSIDE = "joined_other_fleet";
type Invited = { driver_id: string; account_type: string | null; fleet_id: string | null };

async function cannotAcceptOf(ex: Executor, driver: Invited | undefined, fleet: { fleet_id: string; country: string }): Promise<CannotAccept | undefined> {
  if (driver === undefined) return undefined;
  if (driver.account_type === "fleet") return "fleet_account";
  if (driver.fleet_id !== null && driver.fleet_id !== fleet.fleet_id) return "other_fleet";
  // No country picked yet: the person can still pick this fleet's.
  const country = await personCountry(ex, "driver", driver.driver_id);
  return country !== null && country !== fleet.country ? "other_country" : undefined;
}

/** The same for an invitation: what is in the way now, else that it was closed inside (also after that fleet was left). */
async function whyOf(ex: Executor, row: InvitationRow, fleet: { fleet_id: string; country: string }): Promise<CannotAccept | undefined> {
  return (await cannotAcceptOf(ex, await invitedDriver(ex, row), fleet)) ?? (row.decided_by === CLOSED_INSIDE ? "joined_other_fleet_since" : undefined);
}

/** The account behind an owner's invitation: linked to it, or found by the invited number. */
async function invitedDriver(ex: Executor, row: Pick<InvitationRow, "driver_id" | "phone">): Promise<Invited | undefined> {
  if (row.driver_id === null && !row.phone) return undefined;
  const q = ex.selectFrom("drivers").select(["driver_id", "account_type", "fleet_id"]);
  return (row.driver_id !== null ? q.where("driver_id", "=", row.driver_id) : q.where("phone", "=", row.phone!)).executeTakeFirst();
}

/** How long the owner still sees an invitation that ran out. */
export const EXPIRED_SHOWN_DAYS = 30;

/**
 * The fleet's open invitations and requests, for FleetView (owner and admins). The owner also gets the invitations that
 * ran out in the last EXPIRED_SHOWN_DAYS days, so that one never just disappears; every number the same.
 */
export async function fleetInvitationViews(ex: Executor, fleet: FleetRow, viewer: "owner" | "admin", now: Date) {
  const rows = (await ex.selectFrom("fleet_invitations").selectAll().where("fleet_id", "=", fleet.fleet_id).where("status", "=", "pending").where("expires_at", ">", now).orderBy("created_at").execute()) as unknown as InvitationRow[];
  const views = [];
  if (viewer === "owner") {
    const since = new Date(now.getTime() - EXPIRED_SHOWN_DAYS * 24 * 3600_000);
    const expired = (await ex.selectFrom("fleet_invitations").selectAll().where("fleet_id", "=", fleet.fleet_id).where("direction", "=", "owner_invite").where("status", "in", ["pending", "expired"]).where("expires_at", "<=", now).where("expires_at", ">", since).orderBy("created_at").execute()) as unknown as InvitationRow[];
    for (const row of expired) views.push(invitationView(row, fleet.name, undefined, "owner", now));
  }
  for (const row of rows) views.push(await viewOf(ex, row, viewer, now));
  return views;
}

/** GET /driver/fleet/invitations: a driver's incoming invites and own request; an owner's fleet's open ones. */
export async function listInvitations(ex: Executor, driverId: string, now: Date) {
  const row = await loadDriver(ex, driverId);
  if (row.account_type === "fleet") {
    const fleet = await ownedFleet(ex, driverId);
    return { items: await fleetInvitationViews(ex, fleet, "owner", now) };
  }
  const rows = (await ex.selectFrom("fleet_invitations").selectAll().where("driver_id", "=", driverId).where("status", "=", "pending").where("expires_at", ">", now).orderBy("created_at").execute()) as unknown as InvitationRow[];
  const items = [];
  for (const r of rows) items.push(await viewOf(ex, r, "driver", now));
  return { items };
}

/* ---------------------------------------------------------------- the driver asks */

const MISMATCH = () => badRequest("The code, the owner's name and the e-mail do not match a fleet.", "fleet_join_mismatch");

/** The three must match one approved fleet; a failed try counts towards the hourly limit (routes: recordJoinTry). */
export async function matchFleet(trx: Trx, driverId: string, join: { code: string; ownerName: string; ownerEmail: string }, now: Date): Promise<FleetRow> {
  const since = new Date(now.getTime() - 3600_000);
  const tries = await trx
    .selectFrom("fleet_join_attempts")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("driver_id", "=", driverId)
    .where("at", ">", since)
    .executeTakeFirstOrThrow();
  if (Number(tries.n) >= ONBOARDING.fleetCode.joinAttemptsPerHour) throw new ApiError("rate_limited", "Too many tries; wait an hour.", { reason: "fleet_join_limit", retryAfterSeconds: 3600 });
  const fleet = await trx.selectFrom("fleets").selectAll().where("code", "=", normalizeFleetCode(join.code)).where("status", "=", "approved").executeTakeFirst();
  if (fleet === undefined) throw MISMATCH();
  const owner = await trx.selectFrom("drivers").select(["first_name", "last_name", "email"]).where("driver_id", "=", fleet.owner_driver_id).executeTakeFirstOrThrow();
  if (!sameName(join.ownerName, owner.first_name, owner.last_name) || owner.email === null || !sameEmail(join.ownerEmail, owner.email)) throw MISMATCH();
  return fleet as unknown as FleetRow;
}

async function pendingOf(trx: Trx, where: { driverId?: string; fleetId?: string; phone?: string; direction: "driver_request" | "owner_invite" }, now: Date): Promise<InvitationRow | undefined> {
  let q = trx.selectFrom("fleet_invitations").selectAll().where("status", "=", "pending").where("expires_at", ">", now).where("direction", "=", where.direction);
  if (where.driverId) q = q.where("driver_id", "=", where.driverId);
  if (where.fleetId) q = q.where("fleet_id", "=", where.fleetId);
  if (where.phone) q = q.where("phone", "=", where.phone);
  return (await q.orderBy("created_at").forUpdate().executeTakeFirst()) as unknown as InvitationRow | undefined;
}

async function insertInvitation(trx: Trx, values: { fleetId: string; direction: "driver_request" | "owner_invite"; driverId: string | null; phone: string | null }, now: Date): Promise<InvitationRow> {
  const invitationId = newId("inv", now.getTime());
  const expiresAt = new Date(now.getTime() + INVITATIONS.expiresDays * 24 * 3600_000);
  await trx
    .insertInto("fleet_invitations")
    .values({ invitation_id: invitationId, fleet_id: values.fleetId, direction: values.direction, driver_id: values.driverId, phone: values.phone, expires_at: expiresAt, created_at: now, updated_at: now })
    .execute();
  return (await trx.selectFrom("fleet_invitations").selectAll().where("invitation_id", "=", invitationId).executeTakeFirstOrThrow()) as unknown as InvitationRow;
}

/**
 * POST /driver/fleet/join (and `fleetJoin` on onboarding): a driver_request the owner must accept. If the owner
 * already invited this driver's number, both sides agree and the driver is linked at once.
 */
export async function requestJoin(trx: Trx, deps: InviteDeps, driverId: string, body: { code: string; ownerName: string; ownerEmail: string }, now: Date, options: { quietIfPending?: boolean } = {}) {
  // BQ-FLEETCUR MF1: the fleet row is locked before the driver row (the lock order of every fleet path); the driver's
  // checks run on a first read, then again on the locked row.
  let row = await loadDriver(trx, driverId);
  const refuse = async (message: string, reason: string) => new ApiError("invalid_transition", message, { reason, projection: await driverView(trx, row, "driver", now) });
  const notInFleet = async () => {
    if (row.account_type === "fleet") throw await refuse("A fleet account has its own fleet.", "fleet_account");
    if (row.fleet_id !== null) throw await refuse("You are already in a fleet; leave it first.", "already_in_fleet");
  };
  await notInFleet();
  const fleet = await loadFleet(trx, (await matchFleet(trx, driverId, body, now)).fleet_id, true);
  row = await loadDriver(trx, driverId, true);
  await notInFleet();
  await mustBeFleetCountry(trx, driverId, fleet, await driverView(trx, row, "driver", now));
  const open = await pendingOf(trx, { driverId, direction: "driver_request" }, now);
  if (open !== undefined) {
    if (options.quietIfPending) return viewOf(trx, open, "driver", now);
    throw new ApiError("conflict", "You already asked a fleet; wait for its answer or cancel that request.", { reason: "request_pending", projection: await viewOf(trx, open, "driver", now) });
  }
  const invite = await pendingOf(trx, { driverId, fleetId: fleet.fleet_id, direction: "owner_invite" }, now);
  if (invite !== undefined) {
    // The owner asked first: this request is the driver's acceptance.
    await link(trx, deps, invite, row, fleet, driverId, now);
    return viewOf(trx, await load(trx, invite.invitation_id), "driver", now);
  }
  const created = await insertInvitation(trx, { fleetId: fleet.fleet_id, direction: "driver_request", driverId, phone: null }, now);
  await trx.updateTable("drivers").set({ version: row.version + 1, updated_at: now }).where("driver_id", "=", driverId).execute();
  const owner = await loadDriver(trx, fleet.owner_driver_id);
  const lang = language(owner);
  await tell(trx, { id: owner.driver_id, lang }, "request_title", "request_body", (l) => [driverNameIn(l, row), fleet.name], { invitationId: created.invitation_id, direction: "driver_request" }, now, "movera-driver://fleet/invitations");
  await sendSms(trx, deps.sms, { phone: owner.phone, text: fill(INVITATIONS.smsTextRequest[lang] ?? INVITATIONS.smsTextRequest.en!, { driver: driverNameIn(lang, row), fleet: fleet.name }), kind: KIND }, now);
  return viewOf(trx, created, "driver", now);
}

/* ---------------------------------------------------------------- the owner invites */

/**
 * POST /driver/fleet/invite { phone }: an owner_invite the driver must accept; a number without an account waits.
 *
 * Every number gets the same 201 (fleetInvitations.privacy): an account, a fleet's owner, a driver of another fleet or
 * of another country is never told apart by the answer, and the SMS goes out after it (`later`), so its time says
 * nothing either. Only facts the owner already has are refused: the own number, a number already invited, a driver
 * of this very fleet. An invitation nobody could accept is saved, tells nobody and runs out.
 */
export async function inviteByPhone(trx: Trx, deps: InviteDeps, ownerId: string, body: { phone: string }, now: Date, later: SmsLater) {
  if (!PHONE.test(body.phone)) throw badRequest("Send the phone number in international form, e.g. +46701740674.", "invalid_phone");
  // BQ-FLEETCUR MF1: the fleet row first, then the drivers (one lock order).
  const fleet = await ownedFleet(trx, ownerId, true);
  const owner = await loadDriver(trx, ownerId, true);
  if (fleet.status !== "approved") throw new ApiError("invalid_transition", "Your fleet is not approved yet.", { reason: "fleet_not_approved" });
  if (body.phone === owner.phone) throw badRequest("That is your own number.", "own_phone");
  const driver = (await trx.selectFrom("drivers").selectAll().where("phone", "=", body.phone).forUpdate().executeTakeFirst()) as unknown as DriverRow | undefined;
  if (driver !== undefined && driver.fleet_id === fleet.fleet_id) throw new ApiError("conflict", "That driver is already in your fleet.", { reason: "already_in_fleet" });
  const why = await cannotAcceptOf(trx, driver, fleet);
  if (driver !== undefined && why === undefined) {
    const request = await pendingOf(trx, { driverId: driver.driver_id, fleetId: fleet.fleet_id, direction: "driver_request" }, now);
    if (request !== undefined) {
      // The driver asked first: this invite is the owner's acceptance.
      await link(trx, deps, request, driver, fleet, ownerId, now);
      return viewOf(trx, await load(trx, request.invitation_id), "owner", now);
    }
  }
  const open = await pendingOf(trx, { fleetId: fleet.fleet_id, phone: body.phone, direction: "owner_invite" }, now);
  if (open !== undefined) throw new ApiError("conflict", "You already invited that number.", { reason: "invite_pending", projection: await viewOf(trx, open, "owner", now) });
  await underDailyLimit(trx, fleet.fleet_id, now);
  // A person who can never accept is not linked to the invitation: no notice, no SMS, nothing in the app.
  const told = why === undefined || why === "other_fleet";
  const created = await insertInvitation(trx, { fleetId: fleet.fleet_id, direction: "owner_invite", driverId: told ? (driver?.driver_id ?? null) : null, phone: body.phone }, now);
  if (told) {
    const lang = driver !== undefined ? language(driver) : pickNoticeLanguage(null, fleet.country);
    if (driver !== undefined) await tell(trx, { id: driver.driver_id, lang }, "invited_title", "invited_body", () => [fleet.name], { invitationId: created.invitation_id, direction: "owner_invite" }, now, "movera-driver://fleet/invitations");
    const link = driver === undefined && deps.appLink ? ` ${deps.appLink}` : "";
    const message = { phone: body.phone, text: fill(INVITATIONS.smsText[lang] ?? INVITATIONS.smsText.en!, { fleet: fleet.name }) + link, kind: KIND };
    // No SMS company connected: only a row in sms_outbox, nothing to wait for.
    if (deps.sms.provider) later(message);
    else await sendSms(trx, deps.sms, message, now);
  }
  return viewOf(trx, created, "owner", now);
}

/** The fleet's row is locked by the caller, so two invites at once cannot both take the last place. */
async function underDailyLimit(trx: Trx, fleetId: string, now: Date): Promise<void> {
  const DAY = 24 * 3600_000;
  const rows = await trx.selectFrom("fleet_invitations").select("created_at").where("fleet_id", "=", fleetId).where("direction", "=", "owner_invite").where("created_at", ">", new Date(now.getTime() - DAY)).orderBy("created_at", "desc").limit(INVITES_PER_DAY).execute();
  if (rows.length < INVITES_PER_DAY) return;
  const free = rows[INVITES_PER_DAY - 1]!.created_at.getTime() + DAY - now.getTime();
  throw new ApiError("rate_limited", `This fleet has sent ${INVITES_PER_DAY} invitations in the last 24 hours. Try again later.`, { reason: "fleet_invite_limit", details: [`max=${INVITES_PER_DAY}`], retryAfterSeconds: Math.max(1, Math.ceil(free / 1000)) });
}

/** A number that was invited before it had an account: the invites become the new driver's the moment he signs up. */
export async function attachInvitesToNewDriver(trx: Trx, driverId: string, phone: string, now: Date): Promise<void> {
  const rows = (await trx.selectFrom("fleet_invitations").selectAll().where("phone", "=", phone).where("driver_id", "is", null).where("decided_by", "is", null).where("status", "=", "pending").where("expires_at", ">", now).execute()) as unknown as InvitationRow[];
  for (const row of rows) {
    await trx.updateTable("fleet_invitations").set({ driver_id: driverId, updated_at: now }).where("invitation_id", "=", row.invitation_id).execute();
    const fleet = await trx.selectFrom("fleets").select(["name", "country"]).where("fleet_id", "=", row.fleet_id).executeTakeFirstOrThrow();
    const lang = pickNoticeLanguage(null, fleet.country);
    await tell(trx, { id: driverId, lang }, "invited_title", "invited_body", () => [fleet.name], { invitationId: row.invitation_id, direction: "owner_invite" }, now, "movera-driver://fleet/invitations");
  }
  // v0.18.162 (contract.json#driverCountryFirst.step.invited): invited by fleets of one country, he gets that country
  // (and the first fleet's zone) at once and never sees the country step.
  if (rows.length > 0) {
    const fleets = await trx.selectFrom("fleets").select(["country", "zone_id"]).where("fleet_id", "in", rows.map((r) => r.fleet_id)).orderBy("created_at").execute();
    const countries = new Set(fleets.map((f) => f.country));
    if (countries.size === 1) await trx.updateTable("drivers").set({ country: fleets[0]!.country, zone_ids: [fleets[0]!.zone_id] }).where("driver_id", "=", driverId).where("country", "is", null).execute();
  }
}

/**
 * BQ-FLEETCUR (owner 2026-11-15: a fleet works in ONE country and earns in ONE currency): a driver joins only a fleet
 * of his own country (his country, else his first zone's: the server's one person-country rule, personCountry). A
 * driver of no known country is refused too. 409 conflict `fleet_other_country`.
 */
export async function mustBeFleetCountry(ex: Executor, driverId: string, fleet: { country: string }, projection?: unknown): Promise<void> {
  const country = await personCountry(ex, "driver", driverId);
  if (country !== fleet.country) throw new ApiError("conflict", "A driver can join only a fleet of his own country.", { reason: "fleet_other_country", ...(projection !== undefined ? { projection } : {}) });
}

/* ---------------------------------------------------------------- answering */

async function load(trx: Trx, invitationId: string): Promise<InvitationRow> {
  const row = await trx.selectFrom("fleet_invitations").selectAll().where("invitation_id", "=", invitationId).forUpdate().executeTakeFirst();
  if (row === undefined) throw notFound("No such invitation.", "invitation_not_found");
  return row as unknown as InvitationRow;
}

type Project = (row: InvitationRow) => Promise<ReturnType<typeof invitationView>>;

/** The 409 projection is the view the caller would get on success: driver, owner, or (masked per §76) admin. */
const as = (trx: Trx, viewer: "driver" | "owner", now: Date): Project => (r) => viewOf(trx, r, viewer, now);
const asAdmin = (trx: Trx, who: Admin, now: Date): Project => async (r) => maskInvitationView(await viewOf(trx, r, "admin", now), who);

/**
 * fleetInvitations.privacy (G2-D5.5): the view of the person who asks, for the answer to a refused call: the fleet's
 * owner or the driver. Anybody else gets a plain 403 with nothing of the invitation, open or closed.
 */
async function askerOf(trx: Trx, row: InvitationRow, actorId: string, refusal: { message: string; reason: string }): Promise<"driver" | "owner"> {
  if ((await loadFleet(trx, row.fleet_id)).owner_driver_id === actorId) return "owner";
  if (row.driver_id === actorId) return "driver";
  throw new ApiError("forbidden", refusal.message, { reason: refusal.reason });
}
const NOT_RECEIVER = { message: "This invitation is not yours to answer.", reason: "not_receiver" };
const NOT_SENDER = { message: "Only the side that sent it can cancel it.", reason: "not_sender" };

async function mustBePending(trx: Trx, row: InvitationRow, now: Date, project: Project): Promise<void> {
  if (row.status === "pending" && row.expires_at.getTime() <= now.getTime()) {
    await trx.updateTable("fleet_invitations").set({ status: "expired", decided_at: row.expires_at, decided_by: "system", version: row.version + 1, updated_at: now }).where("invitation_id", "=", row.invitation_id).execute();
    throw new ApiError("invalid_transition", "This invitation has expired.", { reason: "invitation_expired", projection: await project(await load(trx, row.invitation_id)) });
  }
  if (row.status !== "pending") throw new ApiError("invalid_transition", `This invitation is already ${row.status}.`, { reason: "invitation_closed", projection: await project(row) });
}

async function decide(trx: Trx, row: InvitationRow, status: "accepted" | "declined" | "cancelled", by: string, now: Date): Promise<void> {
  await trx.updateTable("fleet_invitations").set({ status, decided_at: now, decided_by: by, version: row.version + 1, updated_at: now }).where("invitation_id", "=", row.invitation_id).execute();
}

/**
 * The driver is in a fleet now (joined it, or started an own one). The driver's requests to other fleets are closed. An
 * invitation another owner sent only lets go of the driver: nothing in the app any more, nobody can accept it, support
 * finds the reason by the number, and for that owner it waits and runs out like every other (a row that disappeared
 * early would tell). So nothing the owner reads changes here, the version neither. A row without a number is closed.
 */
export async function closeOtherInvitations(trx: Trx, driverId: string, fleetId: string, now: Date): Promise<void> {
  await trx.updateTable("fleet_invitations").set({ driver_id: null, decided_by: CLOSED_INSIDE, updated_at: now }).where("driver_id", "=", driverId).where("status", "=", "pending").where("direction", "=", "owner_invite").where("phone", "is not", null).where("fleet_id", "<>", fleetId).execute();
  await trx.updateTable("fleet_invitations").set((eb) => ({ status: "cancelled", decided_at: now, decided_by: "system", updated_at: now, version: eb("version", "+", 1) })).where("driver_id", "=", driverId).where("status", "=", "pending").execute();
}

/** Links the driver to the fleet: the invitation is accepted and closeOtherInvitations does the rest. */
async function link(trx: Trx, deps: InviteDeps, row: InvitationRow, driver: DriverRow, fleet: FleetRow, by: string, now: Date): Promise<void> {
  void deps;
  if (driver.fleet_id !== null) throw new ApiError("conflict", "The driver is already in a fleet.", { reason: "already_in_fleet" });
  if (driver.account_type === "fleet") throw new ApiError("conflict", "A fleet account cannot join another fleet.", { reason: "fleet_account" });
  // BQ-FLEETCUR MF1: the fleet is re-read under FOR UPDATE (every caller already holds it, or takes it here) and that
  // copy is checked: an owner's country change in flight is waited for, never read stale.
  const locked = await loadFleet(trx, fleet.fleet_id, true);
  if (locked.status !== "approved") throw new ApiError("invalid_transition", "The fleet is not approved.", { reason: "fleet_not_approved" });
  // BQ-FLEETCUR: every link (driver/owner/admin accept, either side's auto-accept) checks the country.
  await mustBeFleetCountry(trx, driver.driver_id, locked);
  const active = await trx.selectFrom("trips").select("trip_id").where("driver_id", "=", driver.driver_id).where("status", "in", [...DRIVER_ASSIGNED]).where(NOT_HELD).executeTakeFirst();
  if (active) throw new ApiError("invalid_transition", "The driver is on a trip; try after it.", { reason: "on_trip" });
  await decide(trx, row, "accepted", by, now);
  await closeOtherInvitations(trx, driver.driver_id, fleet.fleet_id, now);
  await trx.updateTable("drivers").set({ fleet_id: fleet.fleet_id, fleet_linked_at: now, version: driver.version + 1, updated_at: now }).where("driver_id", "=", driver.driver_id).execute();
  const owner = await loadDriver(trx, fleet.owner_driver_id);
  await tell(trx, { id: driver.driver_id, lang: language(driver) }, "accepted_title", "accepted_body", () => [fleet.name], { invitationId: row.invitation_id, status: "accepted" }, now, "movera-driver://fleet");
  await tell(trx, { id: owner.driver_id, lang: language(owner) }, "joined_title", "joined_body", (l) => [driverNameIn(l, driver)], { invitationId: row.invitation_id, status: "accepted" }, now, "movera-driver://fleet");
}

/** Who may answer: an owner_invite is answered by the driver, a driver_request by the fleet's owner. */
async function receiver(trx: Trx, row: InvitationRow, actorId: string, asker: "driver" | "owner", now: Date): Promise<{ driver: DriverRow; fleet: FleetRow }> {
  const fleet = await loadFleet(trx, row.fleet_id, true);
  const expected = row.direction === "owner_invite" ? row.driver_id : fleet.owner_driver_id;
  if (expected !== actorId) throw new ApiError("forbidden", NOT_RECEIVER.message, { reason: NOT_RECEIVER.reason, projection: await viewOf(trx, row, asker, now) });
  if (row.driver_id === null) throw new ApiError("invalid_transition", "That number has no account yet.", { reason: "driver_not_signed_up" });
  return { driver: await loadDriver(trx, row.driver_id, true), fleet };
}

export async function acceptInvitation(trx: Trx, deps: InviteDeps, actorId: string, invitationId: string, now: Date) {
  const row = await load(trx, invitationId);
  const asker = await askerOf(trx, row, actorId, NOT_RECEIVER);
  await mustBePending(trx, row, now, as(trx, asker, now));
  const { driver, fleet } = await receiver(trx, row, actorId, asker, now);
  await link(trx, deps, row, driver, fleet, actorId, now);
  return viewOf(trx, await load(trx, invitationId), row.direction === "owner_invite" ? "driver" : "owner", now);
}

export async function declineInvitation(trx: Trx, _deps: InviteDeps, actorId: string, invitationId: string, now: Date) {
  const row = await load(trx, invitationId);
  const asker = await askerOf(trx, row, actorId, NOT_RECEIVER);
  await mustBePending(trx, row, now, as(trx, asker, now));
  const { driver, fleet } = await receiver(trx, row, actorId, asker, now);
  await decide(trx, row, "declined", actorId, now);
  if (row.direction === "driver_request") {
    await tell(trx, { id: driver.driver_id, lang: language(driver) }, "request_declined_title", "declined_body_driver", () => [fleet.name], { invitationId, status: "declined" }, now);
  } else {
    const owner = await loadDriver(trx, fleet.owner_driver_id);
    // v0.18.5 (G2-D5.5): the owner never learns the name of a driver who declined; only the number he invited.
    await tell(trx, { id: owner.driver_id, lang: language(owner) }, "declined_title", row.phone ? "declined_body_owner" : "declined_body_no_number", () => [row.phone ?? ""], { invitationId, status: "declined" }, now);
  }
  return viewOf(trx, await load(trx, invitationId), row.direction === "owner_invite" ? "driver" : "owner", now);
}

/** Only the side that created it: the driver his request, the owner his invite. */
export async function cancelInvitation(trx: Trx, _deps: InviteDeps, actorId: string, invitationId: string, now: Date) {
  const row = await load(trx, invitationId);
  await mustBePending(trx, row, now, as(trx, await askerOf(trx, row, actorId, NOT_SENDER), now));
  const fleet = await loadFleet(trx, row.fleet_id);
  const creator = row.direction === "driver_request" ? row.driver_id : fleet.owner_driver_id;
  if (creator !== actorId) throw new ApiError("forbidden", NOT_SENDER.message, { reason: NOT_SENDER.reason });
  await decide(trx, row, "cancelled", actorId, now);
  if (row.direction === "driver_request") {
    const owner = await loadDriver(trx, fleet.owner_driver_id);
    const driver = await loadDriver(trx, row.driver_id!);
    await tell(trx, { id: owner.driver_id, lang: language(owner) }, "request_cancelled_title", "cancelled_body_owner", (l) => [driverNameIn(l, driver)], { invitationId, status: "cancelled" }, now);
  } else if (row.driver_id) {
    const driver = await loadDriver(trx, row.driver_id);
    await tell(trx, { id: driver.driver_id, lang: language(driver) }, "cancelled_title", "cancelled_body_driver", () => [fleet.name], { invitationId, status: "cancelled" }, now);
  }
  return viewOf(trx, await load(trx, invitationId), row.direction === "driver_request" ? "driver" : "owner", now);
}

/* ---------------------------------------------------------------- admin */

/** POST /admin/fleets/{id}/invitations/{invitationId}/accept|cancel. */
export async function adminDecideInvitation(trx: Trx, deps: InviteDeps, who: Admin, fleetId: string, invitationId: string, action: "accept" | "cancel", now: Date) {
  const fleet = await loadFleet(trx, fleetId, true);
  coversFleet(who, fleet);
  const row = await load(trx, invitationId);
  if (row.fleet_id !== fleetId) throw notFound("No such invitation in this fleet.", "invitation_not_found");
  await mustBePending(trx, row, now, asAdmin(trx, who, now));
  if (action === "accept") {
    if (row.driver_id === null) {
      const why = await whyOf(trx, row, fleet);
      if (why === "fleet_account") throw new ApiError("conflict", "A fleet account cannot join another fleet.", { reason: "fleet_account" });
      if (why === "other_fleet") throw new ApiError("conflict", "The driver is already in a fleet.", { reason: "already_in_fleet" });
      if (why === "other_country") throw new ApiError("conflict", "A driver can join only a fleet of his own country.", { reason: "fleet_other_country" });
      if (why === "joined_other_fleet_since") throw new ApiError("conflict", "This invitation can no longer be accepted: the driver joined another fleet after it was sent. The fleet's owner must invite the driver again.", { reason: "joined_other_fleet_since" });
      // Saved unlinked because the person could not join when it was sent (nobody was told); now nothing is in the way,
      // but the account is not the invitation's. 'No account yet' is said only for a number without one
      // (fleetInvitations.joinedOtherFleetSince.rule). Admins only: the owner's answers stay the same for every number.
      if ((await invitedDriver(trx, row)) !== undefined) throw new ApiError("conflict", "This invitation can no longer be accepted: it was sent when the driver could not join this fleet. The fleet's owner must invite the driver again.", { reason: "invitation_not_linked" });
    }
    if (row.driver_id === null) throw new ApiError("invalid_transition", "That number has no account yet.", { reason: "driver_not_signed_up" });
    await link(trx, deps, row, await loadDriver(trx, row.driver_id, true), fleet, who.subjectId, now);
  } else {
    await decide(trx, row, "cancelled", who.subjectId, now);
    if (row.driver_id) {
      const driver = await loadDriver(trx, row.driver_id);
      const own = row.direction === "driver_request";
      await tell(trx, { id: driver.driver_id, lang: language(driver) }, own ? "request_cancelled_title" : "cancelled_title", own ? "movera_cancelled_own_request" : "cancelled_body_driver", () => [fleet.name], { invitationId, status: "cancelled" }, now);
    }
    const owner = await loadDriver(trx, fleet.owner_driver_id);
    // fleetInvitations.privacy (G2-D5.5): his own invitation shows the owner the number, never the name.
    if (row.direction === "owner_invite") {
      await tell(trx, { id: owner.driver_id, lang: language(owner) }, "cancelled_title", "movera_cancelled_invite", () => [row.phone ?? ""], { invitationId, status: "cancelled" }, now);
    } else {
      const asked = await loadDriver(trx, row.driver_id!);
      await tell(trx, { id: owner.driver_id, lang: language(owner) }, "request_cancelled_title", "movera_cancelled_request", (l) => [fromDriverIn(l, asked)], { invitationId, status: "cancelled" }, now);
    }
  }
  await audit(trx, { adminId: who.subjectId, action: `fleet.invitation.${action}`, targetType: "fleet", targetId: fleetId, zoneId: fleet.zone_id, detail: { invitationId, direction: row.direction, driverId: row.driver_id }, at: now });
  return maskInvitationView(await viewOf(trx, await load(trx, invitationId), "admin", now), who);
}

/** A rejected or blocked fleet keeps no open invitations. */
export async function cancelFleetInvitations(trx: Trx, fleetId: string, by: string, now: Date): Promise<void> {
  await trx.updateTable("fleet_invitations").set({ status: "cancelled", decided_at: now, decided_by: by, updated_at: now }).where("fleet_id", "=", fleetId).where("status", "=", "pending").execute();
}
