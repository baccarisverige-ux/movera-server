import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyPersonRules, defaultReviewRules } from "../../src/admin/reviewRules.js";
import type { Principal } from "../../src/auth/guard.js";
import type { Trx } from "../../src/db/db.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { acceptInvitation, adminDecideInvitation, attachInvitesToNewDriver, cancelInvitation, declineInvitation, inviteByPhone, requestJoin } from "../../src/drivers/invitations.js";
import { leaveFleet, ownerRemoveDriver } from "../../src/drivers/onboarding.js";
import { askCountry } from "../../src/drivers/payRequest.js";
import { sweepDocumentExpiry, sweepSignUpReminders } from "../../src/drivers/reminders.js";
import { noticeDocumentReview, noticeVehicleReview } from "../../src/drivers/reviewNotices.js";
import { newId } from "../../src/ids.js";
import { noticeDriverRefund } from "../../src/notifications/refundDriverNotice.js";
import { listNotifications, markNotificationRead } from "../../src/notifications/service.js";
import { externalAccountEvent } from "../../src/payments/bankChange.js";
import { moveraNotice } from "../../src/support/moveraMessage.js";
import { adminDriverPay } from "../../src/trips/finish.js";
import { noticeNotHeading, noticeTakenBack } from "../../src/trips/headingCheck.js";
import { afterRiderCancel } from "../../src/trips/ride/cancel.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * Driver notices in every language (after N4, driver_trip_notice_reader_language.test.ts): a notice written while the
 * driver used French reads in Swedish or English once he changes his language. Each kind is written by the server's own
 * function. The expected words are what the SAME function writes for a twin whose language was that one from the start,
 * so no text is repeated here.
 */
let database: TestDatabase;
const now = new Date("2026-12-01T12:00:00Z"); // the 1st, 13:00 in Stockholm: the pay request's day and hour
const DAY = 86_400_000;
const LANGS = ["sv", "en"] as const;
const admin: Principal = { actor: "admin", subjectId: "adm_words", sessionId: "ses_words", zones: ["*"], role: "super" };
const deps = { sms: {} };
const NAMELESS = { sv: "En förare", fr: "Un chauffeur", en: "A driver" } as const;
const trx = <T>(work: (t: Trx) => Promise<T>) => database.db.transaction().execute(work);

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

const setLanguage = (driverId: string, language: string | null) => database.db.updateTable("drivers").set({ language }).where("driver_id", "=", driverId).execute();
const setDriver = (driverId: string, values: Record<string, unknown>) => database.db.updateTable("drivers").set(values as never).where("driver_id", "=", driverId).execute();
async function driver(language: string, first = "Dana", values: Record<string, unknown> = {}) {
  const id = await insertDriver(database.db);
  await setDriver(id, { language, country: "SE", zone_ids: ["Z001"], first_name: first, last_name: "Test", email: `${id}@example.com`, account_type: "driver", ...values });
  return id;
}
async function trip(driverId: string, values: Record<string, unknown> = {}) {
  const tripId = await insertTrip(database.db, await insertRider(database.db), { driverId, status: "completed" });
  await database.db.updateTable("trips").set({ zone_id: "Z001", ...values } as never).where("trip_id", "=", tripId).execute();
  return (await database.db.selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as TripRow;
}
let fleets = 0;
async function fleet(ownerId: string) {
  const id = newId("flt");
  const code = `MV-T${[...String(++fleets).padStart(4, "0")].map((d) => "ABCDEFGHJK"[Number(d)]).join("")}`;
  await database.db.insertInto("fleets").values({ fleet_id: id, name: "Test Taxi", org_number: `55${String(fleets).padStart(8, "0")}`, country: "SE", city_id: "stockholm_lan", zone_id: "Z001", owner_driver_id: ownerId, status: "approved", code, created_at: now, updated_at: now }).execute();
  await setDriver(ownerId, { account_type: "fleet", fleet_id: id });
  return { id, code };
}
async function invitation(fleetId: string, direction: "driver_request" | "owner_invite", driverId: string | null, phone: string | null = null) {
  const id = newId("inv");
  await database.db.insertInto("fleet_invitations").values({ invitation_id: id, fleet_id: fleetId, direction, driver_id: driverId, phone, expires_at: new Date(now.getTime() + DAY), created_at: now, updated_at: now }).execute();
  return id;
}
async function document(driverId: string, expiresAt: Date) {
  await database.db.insertInto("documents").values({ document_id: newId("doc"), driver_id: driverId, owner_kind: "driver", owner_id: driverId, type: "driving_license", status: "approved", expires_at: expiresAt, updated_at: now } as never).execute();
}
const phoneOf = async (id: string) => (await database.db.selectFrom("drivers").select("phone").where("driver_id", "=", id).executeTakeFirstOrThrow()).phone;

/** Each kind: writes ONE notice to a driver of this language, and says who got it. */
type Write = (language: string) => Promise<string>;
const onTrip = (work: (driverId: string, t: TripRow) => Promise<unknown>, values: Record<string, unknown> = {}): Write => async (language) => {
  const id = await driver(language);
  await work(id, await trip(id, values));
  return id;
};
/** The reader is the invited or asking driver. */
const asDriver = (work: (driverId: string, ownerId: string, f: { id: string; code: string }) => Promise<unknown>): Write => async (language) => {
  const owner = await driver("en", "Olle");
  const f = await fleet(owner);
  const id = await driver(language);
  await work(id, owner, f);
  return id;
};
/** The reader is the fleet's owner. */
const asOwner = (work: (driverId: string, ownerId: string, f: { id: string; code: string }) => Promise<unknown>): Write => async (language) => {
  const owner = await driver(language, "Olle");
  const f = await fleet(owner);
  await work(await driver("en"), owner, f);
  return owner;
};
const direct = (work: (driverId: string) => Promise<unknown>, values: Record<string, unknown> = {}): Write => async (language) => {
  const id = await driver(language, "Dana", values);
  await work(id);
  return id;
};
const car = (driverId: string) => ({ vehicle_id: "veh_words", plate: "ABC 123", fleet_id: null, driver_id: driverId });
const paper = (driverId: string) => ({ document_id: "doc_words", driver_id: driverId, owner_kind: "driver" as const, owner_id: driverId, type: "driving_license" });

const KINDS: Array<[name: string, kind: string, write: Write]> = [
  ["queued next trip cancelled", "next_trip_cancelled", onTrip((_id, t) => trx((x) => afterRiderCancel(x, { ...t, next_after_trip_id: "trp_before" } as TripRow, t, null, now)))],
  ["driver pay changed", "driver_pay_changed", onTrip((_id, t) => trx((x) => adminDriverPay(x, admin, t.trip_id, { expectedVersion: t.version, change: { amountMinor: 5000, currency: "SEK" }, reason: "Long wait" }, now)), { ended_at: now })],
  ["not driving towards the rider", "heading_not_to_rider", onTrip((id, t) => noticeNotHeading(database.db, id, t.trip_id, now))],
  ["trip taken back", "trip_taken_back", onTrip((id, t) => noticeTakenBack(database.db, id, t.trip_id, now))],
  ["refund taken from the driver", "driver_refund_taken", onTrip((id, t) => noticeDriverRefund(database.db, { trip_id: t.trip_id, zone_id: "Z001", driver_id: id }, { amountMinor: 5000, currency: "SEK" }, "rfd_words", "Wrong route", now))],
  ["document expires soon", "document_expiring", direct(async (id) => { await document(id, new Date(now.getTime() + 5 * DAY)); await sweepDocumentExpiry(database.db, now); })],
  ["document has expired", "document_expired", direct(async (id) => { await document(id, new Date(now.getTime() - DAY)); await sweepDocumentExpiry(database.db, now); })],
  ["finish your sign-up", "finish_sign_up", direct(() => sweepSignUpReminders(database.db, now), { account_status: "pending", created_at: new Date(now.getTime() - 5 * DAY) })],
  ["document approved", "document_approved", direct((id) => noticeDocumentReview(database.db, paper(id), "approved", null, now))],
  ["document rejected, with a note", "document_rejected", direct((id) => noticeDocumentReview(database.db, paper(id), "rejected", "Blurry", now))],
  ["car approved", "vehicle_approved", direct((id) => noticeVehicleReview(database.db, car(id), "approved", null, now))],
  ["car rejected, with a note", "vehicle_rejected", direct((id) => noticeVehicleReview(database.db, car(id), "rejected", "Too old", now))],
  ["car blocked, with a note", "vehicle_blocked", direct((id) => noticeVehicleReview(database.db, car(id), "blocked", "No insurance", now))],
  ["review warning", "review_warning", direct((id) => trx((x) => applyPersonRules(x, "driver", id, "SE", { ...defaultReviewRules("SE"), warn: { on: true, below: 4.5 }, review: { on: false, below: 1 }, minReviews: 1 } as never, now)), { rating_sum: 40, rating_count: 10 })],
  ["invited to a fleet", "fleet_invitation", asDriver(async (id, owner) => { const phone = await phoneOf(id); await trx((x) => inviteByPhone(x, deps, owner, { phone: phone! }, now, () => {})); })],
  ["the fleet accepted the driver", "fleet_invitation", asDriver(async (id, owner, f) => { const inv = await invitation(f.id, "driver_request", id); await trx((x) => acceptInvitation(x, deps, owner, inv, now)); })],
  ["the fleet said no", "fleet_invitation", asDriver(async (id, owner, f) => { const inv = await invitation(f.id, "driver_request", id); await trx((x) => declineInvitation(x, deps, owner, inv, now)); })],
  ["the fleet withdrew its invitation", "fleet_invitation", asDriver(async (id, owner, f) => { const inv = await invitation(f.id, "owner_invite", id); await trx((x) => cancelInvitation(x, deps, owner, inv, now)); })],
  ["owner: a driver wants to join", "fleet_invitation", asOwner(async (id, owner, f) => { await trx((x) => requestJoin(x, deps, id, { code: f.code, ownerName: "Olle Test", ownerEmail: `${owner}@example.com` }, now)); })],
  ["owner: a new driver joined", "fleet_invitation", asOwner(async (id, _owner, f) => { const inv = await invitation(f.id, "owner_invite", id); await trx((x) => acceptInvitation(x, deps, id, inv, now)); })],
  ["owner: the driver said no", "fleet_invitation", asOwner(async (id, _owner, f) => { const inv = await invitation(f.id, "owner_invite", id, "+46701234567"); await trx((x) => declineInvitation(x, deps, id, inv, now)); })],
  ["owner: the driver withdrew", "fleet_invitation", asOwner(async (id, _owner, f) => { const inv = await invitation(f.id, "driver_request", id); await trx((x) => cancelInvitation(x, deps, id, inv, now)); })],
  ["Movera withdrew the invitation", "fleet_invitation", asDriver(async (id, _owner, f) => { const inv = await invitation(f.id, "owner_invite", id); await trx((x) => adminDecideInvitation(x, deps, admin as never, f.id, inv, "cancel", now)); })],
  ["owner: Movera withdrew the request", "fleet_invitation", asOwner(async (id, _owner, f) => { const inv = await invitation(f.id, "driver_request", id); await trx((x) => adminDecideInvitation(x, deps, admin as never, f.id, inv, "cancel", now)); })],
  ["removed from the fleet", "fleet_membership", asDriver(async (id, owner, f) => { await setDriver(id, { fleet_id: f.id }); await trx((x) => ownerRemoveDriver(x, owner, id, now)); })],
  ["owner: a driver left", "fleet_membership", asOwner(async (id, _owner, f) => { await setDriver(id, { fleet_id: f.id }); await trx((x) => leaveFleet(x, id, now)); })],
];
/** Written in the money files other builders work in: shown here, changed only when the parent says so. */
const MONEY: typeof KINDS = [
  ["bank changed", "bank_changed", direct(async (id) => {
    await database.db.insertInto("driver_payout_accounts").values({ driver_id: id, account_id: `acct_${id}`, status: "active", created_at: now, updated_at: now } as never).execute();
    await trx((x) => externalAccountEvent(x, { id: `evt_${id}`, type: "account.external_account.created", account: `acct_${id}`, data: { object: { id: `ba_${id}`, object: "bank_account", fingerprint: "fp_words", last4: "2222", bank_name: "SEB", currency: "sek", default_for_currency: true } } }, now));
  })],
  ["pay Movera", "driver_pay_movera", direct(async (id) => {
    await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 1, document: JSON.stringify({ country: "SE", currency: "SEK", driverPayRequest: { enabled: true, dayOfMonth: 1, payLink: null, minAmount: { amountMinor: 1000, currency: "SEK" } } }), published_at: now, published_by: null }).onConflict((oc) => oc.columns(["doc", "zone_id"]).doNothing()).execute();
    await database.db.insertInto("earnings_entries").values({ entry_id: newId("ern"), driver_id: id, trip_id: null, kind: "adjustment" as never, currency: "SEK", amount_minor: -500_000, gross_minor: null, commission_minor: null, cash_minor: null, at: now } as never).execute();
    await askCountry(database.db, "SE", now);
  })],
];

const who = (driverId: string) => ({ audience: "driver" as const, subjectId: driverId });
async function only(driverId: string, kind: string) {
  const rows = (await listNotifications(database.db, who(driverId), { limit: 20 })).items.filter((n) => n.kind === kind);
  expect(rows, `one ${kind} notice`).toHaveLength(1);
  return rows[0]!;
}
const wordsOf = (n: { title: string; body: string }) => ({ title: n.title, body: n.body });

async function followsTheReader(kind: string, write: Write) {
  const id = await write("fr");
  const french = wordsOf(await only(id, kind));
  for (const language of LANGS) {
    const twin = wordsOf(await only(await write(language), kind));
    expect(twin, "the twin's words differ from the French ones").not.toEqual(french);
    await setLanguage(id, language);
    const row = await only(id, kind);
    expect(wordsOf(row)).toEqual(twin);
    expect((row as { data?: Record<string, unknown> }).data ?? {}).not.toHaveProperty("texts");
    expect(wordsOf(await markNotificationRead(database.db, who(id), row.notificationId, now))).toEqual(twin);
  }
  await setLanguage(id, "fr");
  expect(wordsOf(await only(id, kind))).toEqual(french);
}

describe("a driver notice reads in the driver's language of today", () => {
  it.each(KINDS)("%s (%s)", (_name, kind, write) => followsTheReader(kind, write));
});
describe("the same for the two notices in the money files", () => {
  it.each(MONEY)("%s (%s)", (_name, kind, write) => followsTheReader(kind, write));
});

describe("an invitation that waited for the account", () => {
  it("is written in the fleet's country language, and reads in the new driver's own: the same words as an invitation today", async () => {
    const f = await fleet(await driver("en", "Olle"));
    const id = await driver("fr");
    const phone = (await phoneOf(id))!;
    await invitation(f.id, "owner_invite", null, phone);
    await trx((x) => attachInvitesToNewDriver(x, id, phone, now));
    const invitedToday = KINDS.find(([name]) => name === "invited to a fleet")![2];
    for (const language of ["sv", "fr", "en"]) {
      await setLanguage(id, language);
      expect(wordsOf(await only(id, "fleet_invitation"))).toEqual(wordsOf(await only(await invitedToday(language), "fleet_invitation")));
    }
  });
});

describe("the average in a review warning the admin wrote", () => {
  it("is the same number in every language, with that language's decimal sign", async () => {
    const id = await driver("fr", "Dana", { rating_sum: 42, rating_count: 10 });
    const warningText = { sv: "Betyg. Nu {average}.", fr: "Note. Maintenant {average}.", en: "Rating. Now {average}." };
    await trx((x) => applyPersonRules(x, "driver", id, "SE", { ...defaultReviewRules("SE"), warn: { on: true, below: 4.5 }, review: { on: false, below: 1 }, minReviews: 1, warningText } as never, now));
    for (const [language, body] of [["sv", "Betyg. Nu 4,20."], ["fr", "Note. Maintenant 4,20."], ["en", "Rating. Now 4.20."]] as const) {
      await setLanguage(id, language);
      expect((await only(id, "review_warning")).body).toBe(body);
    }
  });
});

describe("a driver without a first name", () => {
  // Never the last name, the e-mail address or the phone number instead.
  const cases: Array<[string, string, (id: string, owner: string, f: { id: string; code: string }) => Promise<unknown>]> = [
    ["wants to join", "fleet_invitation", (id, owner, f) => trx((x) => requestJoin(x, deps, id, { code: f.code, ownerName: "Olle Test", ownerEmail: `${owner}@example.com` }, now))],
    ["joined", "fleet_invitation", async (id, _owner, f) => { const inv = await invitation(f.id, "owner_invite", id); await trx((x) => acceptInvitation(x, deps, id, inv, now)); }],
    ["withdrew", "fleet_invitation", async (id, _owner, f) => { const inv = await invitation(f.id, "driver_request", id); await trx((x) => cancelInvitation(x, deps, id, inv, now)); }],
    ["was withdrawn by Movera", "fleet_invitation", async (id, _owner, f) => { const inv = await invitation(f.id, "driver_request", id); await trx((x) => adminDecideInvitation(x, deps, admin as never, f.id, inv, "cancel", now)); }],
    ["left", "fleet_membership", async (id, _owner, f) => { await setDriver(id, { fleet_id: f.id }); await trx((x) => leaveFleet(x, id, now)); }],
  ];
  it.each(cases)("%s (%s): named in the owner's language", async (_name, kind, work) => {
    const owner = await driver("fr", "Olle");
    const f = await fleet(owner);
    const id = await driver("en", " ", { last_name: "Lastname" });
    await work(id, owner, f);
    for (const language of ["sv", "fr", "en"] as const) {
      await setLanguage(owner, language);
      const { title, body } = await only(owner, kind);
      expect(`${title}\n${body}`).toMatch(new RegExp(NAMELESS[language], "i"));
      expect(`${title}\n${body}`).not.toMatch(/Lastname|@|\+46/);
    }
  });
  it("the text message to the owner names him in the owner's language too", async () => {
    const owner = await driver("sv", "Olle");
    const f = await fleet(owner);
    await cases[0]![2](await driver("en", "", { last_name: "Lastname" }), owner, f);
    const sms = await database.db.selectFrom("sms_outbox").select("text").where("phone", "=", (await phoneOf(owner))!).executeTakeFirstOrThrow();
    expect(sms.text).toContain(NAMELESS.sv);
    expect(sms.text).not.toContain("Lastname");
  });
});

describe("a message from Movera", () => {
  const ticket = (driverId: string) => ({ ticket_id: "tkt_words", driver_id: driverId, zone_id: "Z001", country: "SE" });
  it("without a title: the standard title follows the reader, the text a person wrote stays as written", async () => {
    const id = await driver("fr");
    await moveraNotice(database.db, ticket(id), "Ring oss i dag.", undefined, now);
    expect(await only(id, "movera_message")).toMatchObject({ title: "Message de Movera", body: "Ring oss i dag." });
    await setLanguage(id, "sv");
    expect(await only(id, "movera_message")).toMatchObject({ title: "Meddelande från Movera", body: "Ring oss i dag." });
  });
  it("with a title a person wrote: title and text both stay as written", async () => {
    const id = await driver("fr");
    await moveraNotice(database.db, ticket(id), "Ring oss i dag.", "Viktigt", now);
    await setLanguage(id, "en");
    expect(await only(id, "movera_message")).toMatchObject({ title: "Viktigt", body: "Ring oss i dag." });
  });
});
