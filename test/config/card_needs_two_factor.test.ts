import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { base32Decode, totpCode, totpStep } from "../../src/admin/totp.js";
import { publishDraft } from "../../src/config/service.js";
import { cardPublishProblem } from "../../src/payments/cardZone.js";
import { Sim, type Admin } from "../e2e/harness.js";

/**
 * P1 step 8 (a) (Fable rulings A1-A6; contract.json#cardPayments.cardNeedsTwoFactor): card payments are published ON for a
 * zone only while "Require two-step sign-in for every admin" is ON (400 card_needs_two_factor), and that switch cannot
 * be turned OFF while any zone or standard has card ON (409 two_factor_needed_for_card). One lock (the settings row)
 * closes the race between the two.
 */
let sim: Sim;
let owner: Admin;
const PASSWORD = "a long e2e test password";
const db = () => sim.database.db;
type Json = Record<string, unknown>;
const later = (s: number) => (sim.clock.now = new Date(sim.clock.now.getTime() + s * 1000));
const codeOf = (secret: string) => totpCode(base32Decode(secret), totpStep(sim.clock.now));
let secret = "";

const required = async (on: boolean) =>
  db().insertInto("admin_security_settings").values({ id: 1, totp_required: on, updated_at: sim.clock.now, updated_by: null }).onConflict((oc) => oc.column("id").doUpdateSet({ totp_required: on })).execute();
const live = async (doc: "rider_app_config" | "driver_app_config", key: string) => (await db().selectFrom("config_live").select(["version", "document"]).where("doc", "=", doc).where("zone_id", "=", key).executeTakeFirst());
const historyCount = async (doc: "rider_app_config" | "driver_app_config", key: string) => Number((await db().selectFrom("config_history").select((eb) => eb.fn.countAll<string>().as("n")).where("doc", "=", doc).where("zone_id", "=", key).executeTakeFirstOrThrow()).n);

/** Saves the draft with cardPayments.on = `on` and publishes it; the raw answers (no throw). */
async function savePublish(doc: "rider_app_config" | "driver_app_config", scope: string, on: boolean) {
  const at = /^[A-Z]{2}$/.test(scope) ? { country: scope } : { zoneId: scope };
  const query = "country" in at ? `country=${at.country}` : `zoneId=${at.zoneId}`;
  const draft = await owner.get(`/admin/config/${doc}?${query}`);
  const document = { ...(draft.body["document"] as Json), cardPayments: { on, holdPercent: 20 } };
  const put = await owner.put(`/admin/config/${doc}`, { expectedVersion: draft.body["version"], ...at, document });
  const published = put.status === 200 ? await owner.post(`/admin/config/${doc}/publish`, { expectedVersion: put.body["version"], ...at }) : put;
  return { put, published };
}
const switchOff = () => {
  later(31);
  return owner.put("/admin/security/two-factor", { required: false, totpCode: codeOf(secret), reason: "test switch off" });
};
async function allCardOff() {
  await required(true);
  for (const row of await db().selectFrom("config_live").select(["doc", "zone_id", "document"]).where("doc", "in", ["rider_app_config", "driver_app_config"]).execute()) {
    if ((row.document as { cardPayments?: { on?: unknown } }).cardPayments?.on === true) {
      const scope = row.zone_id.startsWith("standard-") ? row.zone_id.slice("standard-".length) : row.zone_id;
      const { published } = await savePublish(row.doc as "rider_app_config", scope, false);
      expect(published.status, JSON.stringify(published.body)).toBe(200);
    }
  }
}

beforeAll(async () => {
  sim = await Sim.start();
  owner = await sim.owner();
  const start = await owner.post("/admin/auth/totp/enrol", { password: PASSWORD });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  secret = String(start.body["secret"]);
  expect((await owner.post("/admin/auth/totp/enrol/confirm", { code: codeOf(secret) })).status).toBe(200);
});
afterAll(async () => {
  await sim.stop();
});
beforeEach(async () => {
  await allCardOff();
  await required(false);
});

describe("A: publish needs 2FA required ON", () => {
  it("card ON with 2FA OFF = 400 card_needs_two_factor, nothing live; 2FA ON = 200; card OFF with 2FA OFF = 200", async () => {
    for (const doc of ["rider_app_config", "driver_app_config"] as const) {
      const before = await live(doc, "Z001");
      const n = await historyCount(doc, "Z001");
      const { put, published } = await savePublish(doc, "Z001", true);
      expect(put.status, "a draft save is never blocked").toBe(200);
      expect([published.status, published.body["reason"]], doc).toEqual([400, "card_needs_two_factor"]);
      expect((await live(doc, "Z001"))?.version).toBe(before?.version);
      expect(await historyCount(doc, "Z001")).toBe(n);
      expect((await savePublish(doc, "Z001", false)).published.status).toBe(200);
      await required(true);
      expect((await savePublish(doc, "Z001", true)).published.status).toBe(200);
      await allCardOff();
      await required(false);
    }
  });

  it("a restore of an old version with card ON while 2FA is OFF = 400; the cash-only country still says card_payments_cash_only", async () => {
    await required(true);
    const on = (await savePublish("rider_app_config", "Z001", true)).published;
    expect(on.status).toBe(200);
    expect((await savePublish("rider_app_config", "Z001", false)).published.status).toBe(200);
    await required(false);
    const restored = await owner.post("/admin/config/rider_app_config/restore", { zoneId: "Z001", version: on.body["version"], expectedVersion: (await live("rider_app_config", "Z001"))!.version });
    expect([restored.status, restored.body["reason"]]).toEqual([400, "card_needs_two_factor"]);
    // The cash-only rule is checked first (checkDocument runs on the line before the guard in publishDraft); TN app
    // documents are not seeded here, so the rule itself is checked as in card_payments.test.ts.
    expect(cardPublishProblem({ cardPayments: { on: true } }, "TN")).toBe("card_payments_cash_only");
  });

  it("a pricing publish (derived rewrite of the app documents) is not blocked while a zone has card ON", async () => {
    await required(true);
    expect((await savePublish("rider_app_config", "Z001", true)).published.status).toBe(200);
    await required(false); // straight in the table: the guard of the switch is the route's (tested below)
    await sim.publish(owner, "pricing", "Z001", (d) => d);
  });
});

describe("A1/A3/A6: 2FA cannot be switched OFF while card is ON anywhere", () => {
  it("a zone or a standard with card ON = 409 two_factor_needed_for_card; all OFF = 200", async () => {
    await required(true);
    expect((await savePublish("driver_app_config", "Z001", true)).published.status).toBe(200);
    const refused = await switchOff();
    expect([refused.status, refused.body["reason"]]).toEqual([409, "two_factor_needed_for_card"]);
    expect((await db().selectFrom("admin_security_settings").select("totp_required").where("id", "=", 1).executeTakeFirstOrThrow()).totp_required).toBe(true);
    await allCardOff();
    expect((await savePublish("rider_app_config", "SE", true)).published.status).toBe(200); // the standard (standard-SE)
    expect((await switchOff()).body["reason"]).toBe("two_factor_needed_for_card");
    await allCardOff();
    expect((await switchOff()).status).toBe(200);
  });

  it("A5: a zone going back to a standard with card ON never ends with card ON and 2FA OFF", async () => {
    await required(true);
    expect((await savePublish("rider_app_config", "SE", true)).published.status).toBe(200);
    expect((await savePublish("rider_app_config", "Z001", false)).published.status).toBe(200);
    const draft = await owner.get("/admin/config/rider_app_config?zoneId=Z001");
    expect((await owner.post("/admin/config/rider_app_config/use-standard", { zoneId: "Z001", expectedVersion: draft.body["version"] })).status).toBe(200);
    expect((await switchOff()).body["reason"]).toBe("two_factor_needed_for_card");
  });
});

describe("A2: one lock closes the race between a card publish and the switch", () => {
  async function draftOn(zoneId: string) {
    const draft = await owner.get(`/admin/config/rider_app_config?zoneId=${zoneId}`);
    const put = await owner.put("/admin/config/rider_app_config", { expectedVersion: draft.body["version"], zoneId, document: { ...(draft.body["document"] as Json), cardPayments: { on: true, holdPercent: 20 } } });
    expect(put.status).toBe(200);
    return Number(put.body["version"]);
  }
  it("publish first (open transaction), then the switch OFF waits and answers 409", async () => {
    await required(true);
    const v = await draftOn("Z001");
    let off: ReturnType<typeof switchOff> | undefined;
    await db().transaction().execute(async (trx) => {
      await publishDraft(trx, { doc: "rider_app_config", zoneId: "Z001", expectedVersion: v, publishedBy: owner.id, approvedBy: null }, sim.clock.now);
      off = switchOff();
      await new Promise((r) => setTimeout(r, 400));
    });
    const res = await off!;
    expect([res.status, res.body["reason"]]).toEqual([409, "two_factor_needed_for_card"]);
  });
  it("the switch OFF first (open transaction), then the publish waits and answers 400", async () => {
    await required(true);
    const v = await draftOn("Z001");
    let pub: Promise<{ status: number; body: Json }> | undefined;
    await db().transaction().execute(async (trx) => {
      await trx.updateTable("admin_security_settings").set({ totp_required: false }).where("id", "=", 1).execute();
      pub = owner.post("/admin/config/rider_app_config/publish", { expectedVersion: v, zoneId: "Z001" });
      await new Promise((r) => setTimeout(r, 400));
    });
    const res = await pub!;
    expect([res.status, res.body["reason"]]).toEqual([400, "card_needs_two_factor"]);
  });
});
