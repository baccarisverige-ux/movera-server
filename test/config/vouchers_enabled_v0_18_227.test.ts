import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { Kysely, PostgresDialect } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { cacheLiveDocuments, forgetLiveDocuments, liveDocument } from "../../src/config/service.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import type { Database } from "../../src/db/schema.js";
import { createVoucher } from "../../src/promotions/vouchers.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * Contract v0.18.227 P2b D-V (contract.json#promotions.vouchers.riderConfig; owner 2026-12-17): GET /rider/config
 * serves vouchersEnabled, true exactly when POST /rider/vouchers/redeem would take a valid code of the zone's country
 * (the same promotionsEnabled). Rule 36: fails on 08d23f84 — no vouchersEnabled is served.
 */
let database: TestDatabase;
let app: FastifyInstance;
const sent: { sql: string; parameters: readonly unknown[] }[] = [];
const clock = { now: new Date("2026-12-17T12:00:00Z") };
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Record<string, unknown>;
let switchVersion = 10;

/** CountryRules.promotions.enabled of SE (the country standard of country_rules), as published. */
async function promotions(enabled: boolean): Promise<void> {
  switchVersion += 1;
  await database.db.deleteFrom("config_live").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
  await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: switchVersion, document: JSON.stringify({ country: "SE", promotions: { enabled }, moveraCredit: { enabled: true } }), published_at: clock.now, published_by: null }).execute();
}

beforeAll(async () => {
  database = await freshDatabase();
  // The test app's own Kysely on the test pool, recording every statement it sends (the read count below).
  const traced = new Kysely<Database>({ dialect: new PostgresDialect({ pool: database.pool }), log: (event) => void sent.push({ sql: event.query.sql, parameters: event.query.parameters }) });
  app = await testWorld(traced as never, database.url, clock);
  for (const doc of ["driver_app_config", "rider_app_config"]) {
    await database.db.insertInto("config_live").values({ doc: doc as never, zone_id: "Z001", version: 1, document: JSON.stringify(sample(doc)), published_at: clock.now, published_by: null }).execute();
  }
  await database.db.transaction().execute((trx) =>
    createVoucher(trx, { subjectId: "adm_dv", role: "finance", perms: ["finance.edit"] }, {
      code: "DV-TEST-1", country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", amountMinor: 2500, maxUsesTotal: 100, budgetMinor: 100000,
      startsLocal: "2026-12-01T00:00", endsLocal: "2026-12-31T00:00",
    }, clock.now),
  );
});
afterEach(() => cacheLiveDocuments(0));
afterAll(async () => {
  await app.close();
  await database.drop();
});

// v0.18.343 (promotions.vouchers.moneyRules.riderCountry): the rider was last seen in Stockholm (SE, the code's country).
const rider = async (i = 0) => {
  const { headers } = await signIn(app, TEST_PHONES[i]!, "rider");
  await database.db.updateTable("riders").set({ last_seen_zone_id: "Z001" }).where("phone", "=", TEST_PHONES[i]!).execute();
  return headers;
};
const riderConfig = async (headers: Record<string, string>) => (await call(app, "GET", "/rider/config?zoneId=Z001", headers)).json();

describe("RiderAppConfig.vouchersEnabled (v0.18.227 P2b D-V)", () => {
  it("no country rules / switch off → false; on → true; the driver config has no field", async () => {
    const headers = await rider();
    expect((await riderConfig(headers)).vouchersEnabled).toBe(false);
    await promotions(false);
    expect((await riderConfig(headers)).vouchersEnabled).toBe(false);
    await promotions(true);
    expect((await riderConfig(headers)).vouchersEnabled).toBe(true);
    const driver = (await signIn(app, TEST_PHONES[1]!, "driver")).headers;
    expect((await call(app, "GET", "/driver/config?zoneId=Z001", driver)).json()).not.toHaveProperty("vouchersEnabled");
  });

  it("the same judgement as the redeem route: true → a valid code is credited; false → voucher_invalid", async () => {
    await promotions(false);
    const headers = await rider(2);
    expect((await riderConfig(headers)).vouchersEnabled).toBe(false);
    const off = await call(app, "POST", "/rider/vouchers/redeem", headers, { code: "DV-TEST-1" });
    expect(off.statusCode).toBe(400);
    expect(off.json()).toMatchObject({ code: "invalid_request", reason: "voucher_invalid" });
    await promotions(true);
    expect((await riderConfig(headers)).vouchersEnabled).toBe(true);
    const on = await call(app, "POST", "/rider/vouchers/redeem", headers, { code: "DV-TEST-1" });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json()).toMatchObject({ credited: { amountMinor: 2500, currency: "SEK" }, alreadyRedeemed: false });
  });

  it("when a rider sees the change: the rider document's version does not move (the stream sends nothing); the next GET shows it", async () => {
    await promotions(false);
    const headers = await rider(3);
    expect((await riderConfig(headers)).vouchersEnabled).toBe(false);
    const before = (await liveDocument(database.db, "rider_app_config", "Z001"))!.version;
    await promotions(true);
    // attachConfig (realtime/streams.ts) sends config_published only when this version grows.
    expect((await liveDocument(database.db, "rider_app_config", "Z001"))!.version).toBe(before);
    expect((await riderConfig(headers)).vouchersEnabled).toBe(true);
  });

  it("reads of the country rules (standard-SE) per GET /rider/config: +1 without the live-document cache (2 → 3), +0 with production's (2 → 2: shared with the emergency numbers)", async () => {
    await promotions(true);
    const headers = await rider();
    const countryReads = async () => {
      sent.length = 0;
      await riderConfig(headers);
      return sent.filter((q) => q.sql.includes("config_live") && q.parameters.includes("country_rules") && q.parameters.includes("standard-SE")).length;
    };
    cacheLiveDocuments(0);
    // Measured on 08d23f84 (without the line): 2 uncached, 2 with the production cache (one reader of standard-SE does not
    // go through liveDocument). With the line: one more uncached read; none with the cache (it hits emergencyNumbersFor's).
    expect(await countryReads()).toBe(3);
    cacheLiveDocuments(15_000);
    forgetLiveDocuments();
    expect(await countryReads()).toBe(2);
    expect((await riderConfig(headers)).vouchersEnabled).toBe(true);
  });
;
});
