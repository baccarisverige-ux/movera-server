import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Trx } from "../../src/db/db.js";
import { acceptInvitation, adminDecideInvitation, cancelInvitation, declineInvitation, requestJoin } from "../../src/drivers/invitations.js";
import { sweepDocumentExpiry } from "../../src/drivers/reminders.js";
import { newId } from "../../src/ids.js";
import { externalAccountEvent } from "../../src/payments/bankChange.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver } from "../support/seed.js";

/**
 * The words of the server's own driver notices, as a person reads them (review of the driver notices, 2026-12-22): the
 * French document lines have the form of the approved / rejected lines, the bank notice says whose clock it means, and an
 * owner reads the number of a driver who said no, never the name. That every notice follows the reader's language is
 * driver_notices_reader_language.test.ts.
 */
let database: TestDatabase;
const now = new Date("2026-12-01T12:00:00Z");
const DAY = 86_400_000;
const admin = { actor: "admin", subjectId: "adm_words", sessionId: "ses_words", zones: ["*"], role: "super" } as never;
const LANGS = ["sv", "fr", "en"] as const;
const trx = <T>(work: (t: Trx) => Promise<T>) => database.db.transaction().execute(work);
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.drop();
});

async function driver(language: string, values: Record<string, unknown> = {}) {
  const id = await insertDriver(database.db);
  await database.db.updateTable("drivers").set({ language, country: "SE", zone_ids: ["Z001"], first_name: "Dana", last_name: "Test", email: `${id}@example.com`, account_type: "driver", ...values } as never).where("driver_id", "=", id).execute();
  return id;
}
let fleets = 0;
async function fleet(language: string) {
  const owner = await driver(language, { first_name: "Olle" });
  const id = newId("flt");
  const code = `MV-T${[...String(++fleets).padStart(4, "0")].map((d) => "ABCDEFGHJK"[Number(d)]).join("")}`;
  await database.db.insertInto("fleets").values({ fleet_id: id, name: "Test Taxi", org_number: `55${String(fleets).padStart(8, "0")}`, country: "SE", city_id: "stockholm_lan", zone_id: "Z001", owner_driver_id: owner, status: "approved", code, created_at: now, updated_at: now }).execute();
  await database.db.updateTable("drivers").set({ account_type: "fleet", fleet_id: id }).where("driver_id", "=", owner).execute();
  return { id, owner, code };
}
async function invitation(fleetId: string, direction: "driver_request" | "owner_invite", driverId: string, phone: string | null = null) {
  const id = newId("inv");
  await database.db.insertInto("fleet_invitations").values({ invitation_id: id, fleet_id: fleetId, direction, driver_id: driverId, phone, expires_at: new Date(now.getTime() + DAY), created_at: now, updated_at: now }).execute();
  return id;
}
async function words(driverId: string) {
  const rows = await database.db.selectFrom("notifications").select(["title", "body", "data"]).where("subject_id", "=", driverId).execute();
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe("a document that ends", () => {
  it.each([
    ["sv", 5, "Körkort går ut om 5 dagar", "Ladda upp ett nytt dokument i Movera Driver innan det gamla går ut."],
    ["sv", -1, "Körkort har gått ut", "Ladda upp ett nytt dokument för att kunna köra igen."],
    ["fr", 5, "Permis de conduire : expire dans 5 jours", "Envoyez un nouveau document dans Movera Driver avant l’expiration."],
    ["fr", 1, "Permis de conduire : expire dans 1 jour", "Envoyez un nouveau document dans Movera Driver avant l’expiration."],
    ["fr", -1, "Permis de conduire : expiré", "Envoyez un nouveau document pour pouvoir rouler à nouveau."],
    ["en", 5, "Driving licence expires in 5 days", "Upload a new document in Movera Driver before the old one expires."],
    ["en", -1, "Driving licence has expired", "Upload a new document to drive again."],
  ])("%s, %i days left: %s", async (language, days, title, body) => {
    const id = await driver(language);
    await database.db.insertInto("documents").values({ document_id: newId("doc"), driver_id: id, owner_kind: "driver", owner_id: id, type: "driving_license", status: "approved", expires_at: new Date(now.getTime() + days * DAY), updated_at: now } as never).execute();
    await sweepDocumentExpiry(database.db, now);
    expect(await words(id)).toMatchObject({ title, body });
  });
});

describe("fleet notices", () => {
  it.each([["sv", "Test Taxi har godkänt dig. Välj en bil och gå online."], ["fr", "Test Taxi vous a accepté. Choisissez une voiture et passez en ligne."], ["en", "Test Taxi accepted you. Pick a car and go online."]])("%s: the fleet accepted the driver", async (language, body) => {
    const f = await fleet("en");
    const id = await driver(language);
    const inv = await invitation(f.id, "driver_request", id);
    await trx((x) => acceptInvitation(x, { sms: {} }, f.owner, inv, now));
    expect((await words(id)).body).toBe(body);
  });

  it("fr: the title for a driver who asks to join says what they want to join", async () => {
    const f = await fleet("fr");
    const id = await driver("fr");
    await trx((x) => requestJoin(x, { sms: {} }, id, { code: f.code, ownerName: "Olle Test", ownerEmail: `${f.owner}@example.com` }, now));
    expect(await words(f.owner)).toMatchObject({ title: "Un chauffeur veut rejoindre votre flotte", body: "Dana Test veut rejoindre Test Taxi. Répondez dans Ma flotte." });
  });

  it.each([["sv", "+46701740645 tackade nej till inbjudan."], ["fr", "+46701740645 a refusé l’invitation."], ["en", "+46701740645 declined the invitation."]])("%s: the driver said no, the owner reads the number", async (language, body) => {
    const f = await fleet(language);
    const id = await driver("en");
    const inv = await invitation(f.id, "owner_invite", id, "+46701740645");
    await trx((x) => declineInvitation(x, { sms: {} }, id, inv, now));
    expect((await words(f.owner)).body).toBe(body);
  });

  it.each([
    ["sv", "Den inbjudna föraren tackade nej till inbjudan.", "Movera återkallade inbjudan till den inbjudna föraren."],
    ["fr", "Le chauffeur invité a refusé l’invitation.", "Movera a annulé l’invitation envoyée au chauffeur invité."],
    ["en", "The invited driver declined the invitation.", "Movera withdrew the invitation to the invited driver."],
  ])("%s: an invitation saved without a number: the invited driver, never the name", async (language, declined, withdrawn) => {
    for (const [body, step] of [[declined, "decline"], [withdrawn, "cancel"]] as const) {
      const f = await fleet(language);
      const id = await driver("en");
      const inv = await invitation(f.id, "owner_invite", id);
      await trx((x) => (step === "decline" ? declineInvitation(x, { sms: {} }, id, inv, now) : adminDecideInvitation(x, { sms: {} }, admin, f.id, inv, "cancel", now)));
      const row = await words(f.owner);
      expect(row.body).toBe(body);
      expect(JSON.stringify(row)).not.toContain("Dana");
    }
  });

  it.each([
    ["sv", "Förfrågan avböjd", "Förfrågan återkallad", "Inbjudan avböjd", "Inbjudan återkallad"],
    ["fr", "Demande refusée", "Demande annulée", "Invitation refusée", "Invitation annulée"],
    ["en", "Request declined", "Request withdrawn", "Invitation declined", "Invitation withdrawn"],
  ])("%s: the title says request for a driver's request, and invitation for an invitation", async (language, reqNo, reqBack, invNo, invBack) => {
    const step = async (direction: "driver_request" | "owner_invite", by: "decline" | "cancel" | "movera", reader: "owner" | "driver") => {
      const f = await fleet(language);
      const id = await driver(language);
      const inv = await invitation(f.id, direction, id, direction === "owner_invite" ? "+46701740645" : null);
      const [sender, receiver] = direction === "driver_request" ? [id, f.owner] : [f.owner, id];
      await trx((x) => (by === "decline" ? declineInvitation(x, { sms: {} }, receiver, inv, now) : by === "cancel" ? cancelInvitation(x, { sms: {} }, sender, inv, now) : adminDecideInvitation(x, { sms: {} }, admin, f.id, inv, "cancel", now)));
      return (await words(reader === "owner" ? f.owner : id)).title;
    };
    expect([await step("driver_request", "decline", "driver"), await step("driver_request", "cancel", "owner"), await step("driver_request", "movera", "owner"), await step("driver_request", "movera", "driver")]).toEqual([reqNo, reqBack, reqBack, reqBack]);
    expect([await step("owner_invite", "decline", "owner"), await step("owner_invite", "cancel", "driver"), await step("owner_invite", "movera", "owner"), await step("owner_invite", "movera", "driver")]).toEqual([invNo, invBack, invBack, invBack]);
  });

  it.each([["sv", "Din förfrågan till Test Taxi gäller inte längre."], ["fr", "Votre demande à Test Taxi n’est plus valable."], ["en", "Your request to Test Taxi is withdrawn."]])("%s: Movera withdrew the driver's own request, the driver reads request", async (language, body) => {
    const f = await fleet("en");
    const id = await driver(language);
    const inv = await invitation(f.id, "driver_request", id);
    await trx((x) => adminDecideInvitation(x, { sms: {} }, admin, f.id, inv, "cancel", now));
    expect((await words(id)).body).toBe(body);
  });

  it("fr: a name never follows \"de\"", async () => {
    const f = await fleet("fr");
    const id = await driver("fr", { first_name: "Anna", last_name: "Lind" });
    const asked = await invitation(f.id, "driver_request", id);
    await trx((x) => adminDecideInvitation(x, { sms: {} }, admin, f.id, asked, "cancel", now));
    expect((await words(f.owner)).body).toBe("Movera a annulé la demande envoyée par Anna Lind.");
    const other = await driver("fr");
    const invited = await invitation(f.id, "owner_invite", other, "+46701740645");
    await trx((x) => cancelInvitation(x, { sms: {} }, f.owner, invited, now));
    expect((await words(other)).body).toBe("L’invitation envoyée par Test Taxi n’est plus valable.");
  });

  it.each([["sv", "Movera återkallade förfrågan från en förare."], ["fr", "Movera a annulé la demande envoyée par un chauffeur."], ["en", "Movera withdrew the request from a driver."]])("%s: Movera withdrew the request of a driver without a first name, inside the sentence", async (language, body) => {
    const f = await fleet(language);
    const inv = await invitation(f.id, "driver_request", await driver("en", { first_name: " ", last_name: "Lastname" }));
    await trx((x) => adminDecideInvitation(x, { sms: {} }, admin, f.id, inv, "cancel", now));
    expect((await words(f.owner)).body).toBe(body);
  });
});

describe("the bank notice says whose clock it means", () => {
  const change = async (id: string) => {
    await database.db.insertInto("driver_payout_accounts").values({ driver_id: id, account_id: `acct_${id}`, status: "active", created_at: now, updated_at: now } as never).execute();
    await trx((x) => externalAccountEvent(x, { id: `evt_${id}`, type: "account.external_account.created", account: `acct_${id}`, data: { object: { id: `ba_${id}`, object: "bank_account", fingerprint: `fp_${id}`, last4: "2222", bank_name: "SEB", currency: "sek", default_for_currency: true } } }, now));
  };
  // The pause is 72 hours: until 2026-12-04 12:00 UTC.
  it.each([
    ["SE", ["Z001"], { sv: "pausade till 2026-12-04 kl. 13:00 (svensk tid).", fr: "suspendus jusqu'au 04/12/2026 à 13:00 (heure de Stockholm).", en: "paused until 2026-12-04 at 13:00 (Swedish time)." }],
    ["FR", [], { sv: "pausade till 2026-12-04 kl. 13:00 (fransk tid).", fr: "suspendus jusqu'au 04/12/2026 à 13:00 (heure de Paris).", en: "paused until 2026-12-04 at 13:00 (French time)." }],
    ["TN", [], { sv: "pausade till 2026-12-04 kl. 13:00 (tunisisk tid).", fr: "suspendus jusqu'au 04/12/2026 à 13:00 (heure de Tunis).", en: "paused until 2026-12-04 at 13:00 (Tunisian time)." }],
  ] as const)("a driver in %s: the bell in every language, the SMS and the e-mail in their own", async (country, zones, expected) => {
    for (const language of LANGS) {
      const id = await driver(language, { country, zone_ids: [...zones], email_verified_at: now });
      await change(id);
      const row = await words(id);
      expect(row.body).toContain(expected[language]);
      const texts = (row.data as { texts: { body: Record<string, string> } }).texts.body;
      for (const l of LANGS) expect(texts[l]).toContain(expected[l]);
      const sent = await database.db.selectFrom("bank_change_notices").select(["channel", "text"]).where("driver_id", "=", id).orderBy("channel").execute();
      expect(sent.map((s) => [s.channel, s.text])).toEqual([["email", row.body], ["sms", row.body]]);
    }
  });
});
