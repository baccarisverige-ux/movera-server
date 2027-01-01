import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { CONTRACTS_DIR } from "../../src/contract/contract.js";
import { readEnv } from "../../src/env.js";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.348 (contract.json#configDocs.liveDocument): GET /admin/config/{doc} also answers the scope's own published
 * document, so the admin page shows and compares with what is live, not with a draft. Over real HTTP routes.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-10-24T10:00:00Z") };
type Doc = Record<string, unknown>;
const sample = (name: string, zoneId: string): Doc => ({ ...(JSON.parse(readFileSync(`${CONTRACTS_DIR}/fixtures/config/${name}.json`, "utf8")) as Doc), zoneId });
let keys = 0;
const send = (method: "GET" | "PUT" | "POST", url: string, headers: Record<string, string>, payload?: unknown) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { ...headers, ...(method === "GET" ? {} : { "content-type": "application/json", "idempotency-key": `live-doc-key-${String(++keys).padStart(8, "0")}` }) }, ...(payload === undefined ? {} : { payload: payload as object }) });

const baseOf = (doc: unknown) => ((doc as { categories: Record<string, { base: { amountMinor: number } }> }).categories["economy"]!).base.amountMinor;
const withBase = (doc: Doc, amountMinor: number): Doc => {
  const next = structuredClone(doc);
  (next["categories"] as Record<string, { base: { amountMinor: number } }>)["economy"]!.base.amountMinor = amountMinor;
  return next;
};
async function save(headers: Record<string, string>, doc: string, scope: { zoneId: string } | { country: string }, document: Doc): Promise<number> {
  const query = "country" in scope ? `country=${scope.country}` : `zoneId=${scope.zoneId}`;
  const now = await send("GET", `/admin/config/${doc}?${query}`, headers);
  const saved = await send("PUT", `/admin/config/${doc}`, headers, { expectedVersion: now.statusCode === 404 ? 1 : now.json().version, ...scope, document });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json()).not.toHaveProperty("liveDocument");
  return saved.json().version as number;
}
async function publish(headers: Record<string, string>, doc: string, scope: { zoneId: string } | { country: string }, document: Doc): Promise<void> {
  const res = await send("POST", `/admin/config/${doc}/publish`, headers, { expectedVersion: await save(headers, doc, scope, document), ...scope });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  database = await freshDatabase();
  app = await buildApp({ env: readEnv({ MOVERA_ENV: "staging", DATABASE_URL: database.url, JWT_SECRET: "live-document-secret".padEnd(48, "z") }), logger: false, db: database.db, clock: () => clock.now });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});
beforeEach(() => {
  clock.now = new Date(clock.now.getTime() + 3600_000);
});

describe("GET /admin/config/{doc}: the live document beside the draft", () => {
  it("nothing live: none; published: the same document; a draft newer than live: both, each as it is", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const doc = withBase(sample("pricing_document", "Z002"), 2900);
    await save(owner.headers, "pricing", { zoneId: "Z002" }, doc);
    const never = (await send("GET", "/admin/config/pricing?zoneId=Z002", owner.headers)).json();
    expect(never).toMatchObject({ liveVersion: 0 });
    expect(never).not.toHaveProperty("liveDocument");

    await publish(owner.headers, "pricing", { zoneId: "Z002" }, doc);
    const live = (await send("GET", "/admin/config/pricing?zoneId=Z002", owner.headers)).json();
    expect(live.liveDocument).toEqual(live.document);

    await save(owner.headers, "pricing", { zoneId: "Z002" }, withBase(doc, 3400));
    const both = (await send("GET", "/admin/config/pricing?zoneId=Z002", owner.headers)).json();
    expect([baseOf(both.document), baseOf(both.liveDocument), both.liveVersion]).toEqual([3400, 2900, live.liveVersion]);
    // Served in the same form as the draft (contract.json#pickupLock.adminRead).
    expect(both.liveDocument.pickupLock).toEqual({ meters: expect.any(Number), source: expect.any(String) });
  });

  it("a country's standard has both too; a zone on it has none of its own, also with a draft of its own", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    const standard = withBase(sample("pricing_document", "standard-SE"), 4500);
    await publish(owner.headers, "pricing", { country: "SE" }, standard);
    await save(owner.headers, "pricing", { country: "SE" }, withBase(standard, 6000));
    const both = (await send("GET", "/admin/config/pricing?country=SE", owner.headers)).json();
    expect([baseOf(both.document), baseOf(both.liveDocument)]).toEqual([6000, 4500]);

    const onIt = (await send("GET", "/admin/config/pricing?zoneId=Z001", owner.headers)).json();
    expect(onIt).toMatchObject({ usesStandard: true });
    expect(onIt).not.toHaveProperty("liveDocument");
    await save(owner.headers, "pricing", { zoneId: "Z001" }, withBase(sample("pricing_document", "Z001"), 7000));
    const drafted = (await send("GET", "/admin/config/pricing?zoneId=Z001", owner.headers)).json();
    expect(drafted).toMatchObject({ usesStandard: true, liveVersion: 0 });
    expect(drafted).not.toHaveProperty("liveDocument");
  });

  it("the rider document's live words are served as the draft's are", async () => {
    const owner = await adminSession(app, database.db, "super", { now: clock.now });
    await publish(owner.headers, "rider_app_config", { zoneId: "Z003" }, sample("rider_app_config", "Z003"));
    const read = (await send("GET", "/admin/config/rider_app_config?zoneId=Z003", owner.headers)).json();
    expect(read.liveDocument).toEqual(read.document);
  });

  it("the same right and the same zones as the draft", async () => {
    const local = await adminSession(app, database.db, "config", { zoneIds: ["Z002"], now: clock.now });
    const other = await send("GET", "/admin/config/pricing?zoneId=Z001", local.headers);
    expect(other.json()).toMatchObject({ code: "forbidden", reason: "zone_out_of_scope" });
    expect(other.body).not.toContain("liveDocument");
    expect((await send("GET", "/admin/config/pricing?zoneId=Z002", local.headers)).json()).toHaveProperty("liveDocument");
  });
});
