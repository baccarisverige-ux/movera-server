import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseDueAccounts } from "../../src/accounts/deletion.js";
import { startEmailChange } from "../../src/auth/accountChange.js";
import { contract } from "../../src/contract/contract.js";
import type { TripRow } from "../../src/db/tripLog.js";
import { pushTripMoment, RIDER_TRIP_PUSH } from "../../src/notifications/tripPush.js";
import { recordCardHold, setCardStripe } from "../../src/payments/rideCard.js";
import { walletTextHash } from "../../src/payments/walletAgreement.js";
import { cardFake } from "../payments/cardFake.js";
import { Sim, type Driver, type Rider } from "../e2e/harness.js";
import { insertTrip } from "../support/seed.js";

/**
 * The texts follow the language the app shows (owner 2026-12-26; contract.json#noticeLanguage): the one the app reports
 * (appLanguage), else the account's, else the country's, else English. An app that reports nothing: as before.
 */
type Lang = "sv" | "fr" | "en";
type T = Record<Lang, string>;
const C = contract as unknown as { cardPayments: { consentTexts: T }; driverOnboarding: { fleetInvitations: { smsText: T } } };
const consent = C.cardPayments.consentTexts;
const MAIL: T = { sv: "Din Movera-kod är", fr: "Votre code Movera est", en: "Your Movera code is" };

const fake = cardFake();
const sms: { phone: string; text: string }[] = [];
const mails: { to: string; text: string }[] = [];
let sim: Sim;
let rider: Rider;
let owner: Driver;
let driver: Driver;
let fleet: string;
let n = 0;
/** What the server keeps for this: emptied before each test. */
let kept: { t: string; c: string }[] = [];
const db = () => sim.database.db;

beforeAll(async () => {
  sim = await Sim.start({
    stripe: fake.api,
    sms: { name: "fake", send: async (m: { phone: string; text: string }) => { sms.push(m); return "ref"; } } as never,
  });
  rider = await sim.rider(0);
  owner = await sim.driver(0, null);
  driver = await sim.driver(1, null);
  fleet = (await owner.get("/driver/fleet")).body["fleet"].name;
  await sim.publish(await sim.owner(), "rider_app_config", "Z001", (doc) => ({ ...doc, paymentMethods: ["cash", "card", "apple_pay"], cardPayments: { on: true, holdPercent: 20 } }));
  kept = (await sql<{ t: string; c: string }>`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_name IN ('riders', 'drivers') AND column_name IN ('app_language', 'card_consent_shown', 'wallet_agreement_shown')`.execute(db())).rows;
});
afterAll(async () => {
  setCardStripe(null);
  await sim.stop();
});
/** Sweden, no chosen language. */
beforeEach(async () => {
  await sim.advance(3 * 3600);
  await db().updateTable("riders").set({ language: null, last_seen_zone_id: "Z001" }).where("rider_id", "=", rider.id).execute();
  await db().updateTable("drivers").set({ language: null, country: "SE", zone_ids: ["Z001"], fleet_id: null }).where("driver_id", "=", driver.id).execute();
  for (const { t, c } of kept) await sql`UPDATE ${sql.table(t)} SET ${sql.ref(c)} = NULL`.execute(db());
  for (const table of ["fleet_invitations", "notifications", "sms_outbox", "wallet_agreements", "rider_cards"] as const) await db().deleteFrom(table).execute();
  sms.length = 0;
  mails.length = 0;
});

const save = async (who: Rider | Driver, side: "rider" | "driver", change: Record<string, unknown>) =>
  who.send("PATCH", `/${side}/profile`, { expectedVersion: (await who.get(`/${side}/profile`)).body["version"], ...change });
const saved = async (who: Rider | Driver, side: "rider" | "driver", change: Record<string, unknown>) => {
  const res = await save(who, side, change);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
/** The app's own small save: only the language it shows. */
const report = async (who: Rider | Driver, side: "rider" | "driver", appLanguage: unknown) => who.send("PATCH", `/${side}/profile`, { appLanguage });
const reported = async (who: Rider | Driver, side: "rider" | "driver", appLanguage: string) => {
  const res = await report(who, side, appLanguage);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const profile = async (who: Rider | Driver, side: "rider" | "driver") => (await who.get(`/${side}/profile`)).body;
const shown = async () => {
  const res = await rider.post("/rider/cards/setup-intent", {});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body["consentText"] as string;
};
const stored = async (setupIntentId?: string) => {
  const pm = `pm_card${++n}__${rider.id}`;
  const res = await rider.post("/rider/cards", { paymentMethodId: pm, consent: true, ...(setupIntentId ? { setupIntentId } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (await db().selectFrom("rider_cards").select("consent_text").where("payment_method_id", "=", pm).executeTakeFirstOrThrow()).consent_text;
};
const notice = async () => {
  const tripId = await insertTrip(db(), rider.id, { status: "accepted" });
  await db().updateTable("trips").set({ zone_id: "Z001" }).where("trip_id", "=", tripId).execute();
  const trip = (await db().selectFrom("trips").selectAll().where("trip_id", "=", tripId).executeTakeFirstOrThrow()) as TripRow;
  await pushTripMoment(db(), trip, "driver_found", sim.clock.now);
  await db().deleteFrom("trips").where("trip_id", "=", tripId).execute();
  return (await db().selectFrom("notifications").select("title").where("subject_id", "=", rider.id).orderBy("created_at", "desc").executeTakeFirstOrThrow()).title;
};
const mail = async () => {
  rider = await sim.rider(0); // A change of e-mail asks for a fresh sign-in.
  const { session_id: sessionId } = await db().selectFrom("auth_sessions").select("session_id").where("subject_id", "=", rider.id).where("revoked_at", "is", null).orderBy("created_at", "desc").executeTakeFirstOrThrow();
  const sender = { name: "fake", send: async (m: { to: string; text: string }) => { mails.push(m); return { accepted: true, status: 200 }; } };
  await startEmailChange(db(), { actor: "rider", subjectId: rider.id, sessionId }, `person${++n}@example.se`, sim.clock.now, { sender });
  return mails.at(-1)!.text;
};
const smsText = async () => {
  const phone = (await db().selectFrom("drivers").select("phone").where("driver_id", "=", driver.id).executeTakeFirstOrThrow()).phone;
  const res = await owner.post("/driver/fleet/invite", { phone });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  for (let i = 0; i < 100 && sms.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  return sms.at(-1)!.text;
};
const inviteText = (lang: Lang) => C.driverOnboarding.fleetInvitations.smsText[lang].replace("{fleet}", fleet);

describe("the app shows French, the country is Sweden", () => {
  it.each([["none chosen", null], ["Swedish chosen", "sv"]])("the consent text for a card, a notice and an e-mail are French (%s)", async (_n, language) => {
    await db().updateTable("riders").set({ language }).where("rider_id", "=", rider.id).execute();
    await reported(rider, "rider", "fr");
    expect([await shown(), await stored(), await notice()]).toEqual([consent.fr, consent.fr, RIDER_TRIP_PUSH.texts.driver_found.title.fr]);
    expect(await mail()).toContain(MAIL.fr);
    expect((await profile(rider, "rider"))["language"] ?? null).toBe(language);
  });
  it.each([["none chosen", null], ["Swedish chosen", "sv"]])("an SMS is French (%s)", async (_n, language) => {
    await db().updateTable("drivers").set({ language }).where("driver_id", "=", driver.id).execute();
    await reported(driver, "driver", "fr");
    expect(await smsText()).toBe(inviteText("fr"));
  });
  it("the list of notices is read in the language the app shows now", async () => {
    await notice();
    // Join with the rider's Notification page (owner 2026-12-25): a ride moment stays out of the rider's list, so this
    // notice is given a kind the list shows ("refund"). What is tested stays: the list reads in the language of the app now.
    await db().updateTable("notifications").set({ kind: "refund" }).where("subject_id", "=", rider.id).execute();
    await reported(rider, "rider", "fr");
    expect((await rider.get("/notifications?limit=1")).body["items"][0].title).toBe(RIDER_TRIP_PUSH.texts.driver_found.title.fr);
  });
});

describe.each(["rider", "driver"] as const)("the report of the %s app", (side) => {
  const who = () => (side === "rider" ? rider : driver);
  it("the answer always has the field; the report needs no version and does not raise it; the last one wins", async () => {
    const before = await profile(who(), side);
    expect(before).toHaveProperty("appLanguage", null);
    expect(await reported(who(), side, "fr")).toMatchObject({ appLanguage: "fr", version: before["version"] });
    expect(await reported(who(), side, "en")).toMatchObject({ appLanguage: "en", version: before["version"] });
    expect(await profile(who(), side)).toEqual({ ...before, appLanguage: "en" });
  });
  it("a language the server does not know is ignored; what is no text is refused", async () => {
    await reported(who(), side, "fr");
    expect(await reported(who(), side, "de")).toMatchObject({ appLanguage: "fr" });
    const res = await report(who(), side, 5);
    expect([res.status, res.body["reason"]]).toEqual([400, "invalid_body"]);
  });
  it("together with another change it goes the usual way: the version is checked and raised", async () => {
    const { version } = await profile(who(), side);
    await saved(who(), side, { language: "sv", appLanguage: "fr" });
    expect(await profile(who(), side)).toMatchObject({ language: "sv", appLanguage: "fr", version: version + 1 });
    const late = await who().send("PATCH", `/${side}/profile`, { expectedVersion: version, language: "en", appLanguage: "en" });
    expect([late.status, (await profile(who(), side))["appLanguage"]]).toEqual([409, "fr"]);
    const none = await who().send("PATCH", `/${side}/profile`, { language: "en", appLanguage: "en" });
    expect([none.status, none.body["reason"]]).toEqual([400, "invalid_body"]);
  });
});

describe("an app that reports nothing: as before", () => {
  it.each([["the country's", null, "sv"], ["the chosen one", "fr", "fr"]] as const)("%s", async (_n, language, want) => {
    await db().updateTable("riders").set({ language }).where("rider_id", "=", rider.id).execute();
    await db().updateTable("drivers").set({ language }).where("driver_id", "=", driver.id).execute();
    await saved(rider, "rider", { consents: { promotions: false } });
    expect([await shown(), await stored(), await notice()]).toEqual([consent[want], consent[want], RIDER_TRIP_PUSH.texts.driver_found.title[want]]);
    expect(await mail()).toContain(MAIL[want]);
    expect(await smsText()).toBe(inviteText(want));
  });
});

describe("an old app picks a language after a new app reported one", () => {
  it.each(["rider", "driver"] as const)("the choice counts again (%s)", async (side) => {
    const who = side === "rider" ? rider : driver;
    await reported(who, side, "fr");
    await saved(who, side, { language: "sv" });
    expect(await profile(who, side)).toMatchObject({ language: "sv", appLanguage: null });
    if (side === "rider") expect([await shown(), await notice()]).toEqual([consent.sv, RIDER_TRIP_PUSH.texts.driver_found.title.sv]);
    else expect(await smsText()).toBe(inviteText("sv"));
  });
  it.each(["rider", "driver"] as const)("a save that sends the same language again, or another field, keeps the report (%s)", async (side) => {
    const who = side === "rider" ? rider : driver;
    await saved(who, side, { language: "sv" });
    await reported(who, side, "fr");
    await saved(who, side, { language: "sv" });
    await saved(who, side, { firstName: "Kim" });
    expect(await profile(who, side)).toMatchObject({ language: "sv", appLanguage: "fr" });
  });
});

describe("the text that is stored is the text that was shown", () => {
  it("a card: the language is changed in between", async () => {
    const first = await shown();
    await saved(rider, "rider", { language: "fr" });
    await reported(rider, "rider", "fr");
    expect([first, await stored()]).toEqual([consent.sv, consent.sv]);
  });
  it("a card: the rider's zone changes country in between", async () => {
    const first = await shown();
    await db().updateTable("riders").set({ last_seen_zone_id: "FR-PC" }).where("rider_id", "=", rider.id).execute();
    expect([first, await stored()]).toEqual([consent.sv, consent.sv]);
  });
  it("a card: two phones in two languages; the save that names its setup stores that setup's text, else the newest", async () => {
    await reported(rider, "rider", "fr");
    const first = (await rider.post("/rider/cards/setup-intent", {})).body;
    await reported(rider, "rider", "en");
    const second = (await rider.post("/rider/cards/setup-intent", {})).body;
    expect([first["consentText"], second["consentText"]]).toEqual([consent.fr, consent.en]);
    expect(first["setupIntentId"]).not.toBe(second["setupIntentId"]);
    expect([await stored(first["setupIntentId"]), await stored(), await stored("seti_unknown")]).toEqual([consent.fr, consent.en, consent.en]);
  });
  it("a card: only the last five setups are kept", async () => {
    await reported(rider, "rider", "fr");
    const first = (await rider.post("/rider/cards/setup-intent", {})).body["setupIntentId"];
    await reported(rider, "rider", "en");
    for (let i = 0; i < 4; i++) {
      await sim.advance(3601);
      await shown();
    }
    expect(await stored(first)).toBe(consent.fr);
    await sim.advance(3601);
    await shown();
    expect(await stored(first)).toBe(consent.en);
  });
  it("a card: nothing kept (shown before the server kept it): the language of now", async () => {
    await saved(rider, "rider", { language: "fr" });
    expect(await stored()).toBe(consent.fr);
  });
  it("Apple Pay: the language is changed between the reading and the booking", async () => {
    const res = await rider.get("/rider/wallet-agreement?method=apple_pay&zoneId=Z001");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await saved(rider, "rider", { language: "fr" });
    const tripId = await insertTrip(db(), rider.id, { status: "accepted" });
    await db().transaction().execute((trx) => recordCardHold(trx, tripId, { intentId: `pi_${tripId}`, paymentMethodId: "pm_apple_pay_1", holdMinor: 100, holdEnd: sim.clock.now, walletAgreement: { riderId: rider.id, wallet: "apple_pay", zoneId: "Z001", at: sim.clock.now } }));
    const row = await db().selectFrom("wallet_agreements").select(["language", "text_hash"]).where("rider_id", "=", rider.id).executeTakeFirstOrThrow();
    await db().deleteFrom("trips").where("trip_id", "=", tripId).execute();
    expect(row).toEqual({ language: "sv", text_hash: walletTextHash("sv", "apple_pay") });
  });
});

describe("what else keeps the language", () => {
  it("staff read it on the rider and on the driver", async () => {
    await reported(rider, "rider", "fr");
    await reported(driver, "driver", "fr");
    const staff = await sim.admin("super");
    for (const [path, id] of [["riders", rider.id], ["drivers", driver.id]] as const) {
      const items = (await staff.get(`/admin/${path}?limit=100`)).body["items"] as Record<string, unknown>[];
      expect(items.find((one) => one[`${path.slice(0, -1)}Id`] === id)).toMatchObject({ appLanguage: "fr" });
    }
    expect((await staff.get(`/admin/drivers/${driver.id}`)).body).toMatchObject({ appLanguage: "fr" });
  });
  /** Last: these two accounts are gone after it. */
  it("the erase of an account empties it, and what was kept of the shown texts", async () => {
    await reported(rider, "rider", "fr");
    await reported(driver, "driver", "fr");
    await shown();
    await rider.get("/rider/wallet-agreement?method=apple_pay&zoneId=Z001");
    const row = async () => [
      ...(await sql`SELECT app_language, card_consent_shown, wallet_agreement_shown FROM riders WHERE rider_id = ${rider.id}`.execute(db())).rows,
      ...(await sql`SELECT app_language FROM drivers WHERE driver_id = ${driver.id}`.execute(db())).rows,
    ];
    expect(JSON.stringify(await row())).not.toContain("null");
    expect((await rider.post("/account/deletion", {})).status).toBe(202);
    expect((await driver.post("/driver/account/deletion", {})).status).toBe(202);
    const document = JSON.stringify({ country: "SE", accountDeletion: { eraseEnabled: true, eraseAfterDays: 30 } });
    await db().updateTable("config_live").set({ document }).where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    expect((await eraseDueAccounts(db(), new Date(sim.clock.now.getTime() + 31 * 86_400_000))).erased).toBe(2);
    expect(await row()).toEqual([{ app_language: null, card_consent_shown: null, wallet_agreement_shown: null }, { app_language: null }]);
  });
});
