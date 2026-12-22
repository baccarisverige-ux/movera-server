import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

/**
 * Contract 0.18.246 (contract.json#chat.awayPush.notBuilt): this server knows CountryRules.chat.awayPush { driver, rider }
 * but has no code for the push yet, so a value that is not off is refused (400 invalid_document) on save and on
 * publish: no switch stands on without doing anything. Off (false) or no awayPush at all is taken as before.
 * THE BUILD OF THE PUSH TAKES THIS FILE OUT, with src/config/awayPushNotBuilt.ts.
 */
let database: TestDatabase | undefined;
let app: FastifyInstance;
let admin: Record<string, string>;
const clock = { now: new Date("2026-12-22T09:00:00Z") };
const SENTENCE = "The chat push for a closed app is not on this server yet";
type Doc = Record<string, unknown>;
const sample = (name: string) => JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8"));
const rules = (chat?: unknown): Doc => {
  const r = sample("rider_app_config"), d = sample("driver_app_config");
  return { version: 1, publishedAt: clock.now.toISOString(), country: "SE", currency: "SEK", tips: r.tips ?? [], raiseSteps: r.raiseSteps ?? [], driverBonus: d.driverBonus ?? {}, ...(chat === undefined ? {} : { chat }) };
};
const draft = async () => {
  const res = await call(app, "GET", "/admin/config/country_rules?country=SE", admin);
  return (res.statusCode === 200 ? res.json() : { version: 0, document: null }) as { version: number; document: Doc | null };
};
/** The version to send: the draft's, else 1 for the first save (as sms_sign_in_setting.test.ts). */
const next = async () => (await draft()).version || 1;
const put = async (document: Doc) => call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: await next(), country: "SE", document });
const publish = async () => call(app, "POST", "/admin/config/country_rules/publish", admin, { country: "SE", expectedVersion: await next() });
const liveChat = async () => ((await database!.db.selectFrom("config_live").select("document").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").executeTakeFirst())?.document as Doc | undefined)?.["chat"];

beforeEach(async () => {
  if (database !== undefined) await app.close().then(() => database!.drop());
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
  admin = (await adminSession(app, database.db, "super", { now: clock.now })).headers;
  for (const doc of ["driver_app_config", "rider_app_config"]) {
    await database.db.insertInto("config_live").values({ doc: doc as never, zone_id: "Z001", version: 1, document: JSON.stringify(sample(doc)), published_at: clock.now, published_by: null }).execute();
  }
});
afterAll(async () => {
  await app.close();
  await database?.drop();
});

describe("chat.awayPush is not built on this server", () => {
  it.each([
    ["driver on", { driver: true, rider: false }],
    ["rider on", { driver: false, rider: true }],
    ["both on", { driver: true, rider: true }],
  ])("%s is refused in one plain sentence on save, and nothing is stored", async (_name, awayPush) => {
    const before = await draft();
    const res = await put(rules({ awayPush }));
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ code: "invalid_request", reason: "invalid_document", message: expect.stringContaining(SENTENCE) });
    expect(await draft()).toEqual(before);
  });

  it.each([["not a yes or no", { driver: "yes" }], ["not an object", true]])("%s: refused by the document check (400 invalid_document), as before", async (_name, awayPush) => {
    const res = await put(rules({ awayPush }));
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ code: "invalid_request", reason: "invalid_document" });
  });

  it("a zone's own rules with it on are refused too", async () => {
    const res = await call(app, "PUT", "/admin/config/country_rules", admin, { expectedVersion: 1, zoneId: "Z001", document: rules({ awayPush: { driver: true } }) });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ reason: "invalid_document", message: expect.stringContaining(SENTENCE) });
  });

  it("a draft that already holds it on is not published", async () => {
    expect((await put(rules())).statusCode).toBe(200);
    const stored = await database!.db.selectFrom("config_drafts").select("document").where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").executeTakeFirstOrThrow();
    await database!.db.updateTable("config_drafts").set({ document: JSON.stringify({ ...(stored.document as Doc), chat: { awayPush: { driver: true, rider: false } } }) }).where("doc", "=", "country_rules").where("zone_id", "=", "standard-SE").execute();
    const res = await publish();
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ reason: "invalid_document", message: expect.stringContaining(SENTENCE) });
    expect(await liveChat()).toBeUndefined();
  });

  it.each([
    ["absent", undefined],
    ["both off", { awayPush: { driver: false, rider: false } }],
    ["one side left out (reads as off)", { awayPush: { driver: false } }],
  ])("awayPush %s: saves and publishes as before", async (_name, chat) => {
    const saved = await put(rules(chat));
    expect(saved.statusCode, saved.body).toBe(200);
    const out = await publish();
    expect(out.statusCode, out.body).toBeLessThan(300);
    expect(await liveChat()).toEqual(chat);
  });
});
