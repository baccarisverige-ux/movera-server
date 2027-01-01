import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSession } from "../support/admin.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, testWorld } from "../support/world.js";

/**
 * contract.json#legal.publishExpected (v0.18.358, job TEN OF TEN): a terms publish may say which version it was made
 * from. When a colleague published in between, it is refused and nothing of his text is written over.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2027-01-04T09:00:00Z") };

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db, database.url, clock);
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

type Admin = Awaited<ReturnType<typeof adminSession>>;
const words = (text: string) => ({ title: { sv: "T", fr: "T", en: "T" }, text: { sv: text, fr: text, en: text } });
const publish = (admin: Admin, country: string, terms: string, privacy: string, more: Record<string, unknown> = {}) => call(app, "POST", `/admin/legal/${country}/publish`, admin.headers, { terms: words(terms), privacy: words(privacy), ...more });
const read = async (admin: Admin, country: string) => (await call(app, "GET", `/admin/legal/${country}`, admin.headers)).json() as { live: { version: number; terms: { text: { sv: string } }; privacy: { text: { sv: string } } }; history: { version: number }[] };
const audits = async (country: string) => (await database.db.selectFrom("admin_audit").select("target_id").where("action", "=", "legal.publish").where("target_id", "=", `legal-${country}`).execute()).length;

describe("POST /admin/legal/{country}/publish with expectedVersion", () => {
  it("two publishes made from the same version: the first goes live, the second is refused and writes nothing", async () => {
    const [anna, bo] = [await adminSession(app, database.db, "super"), await adminSession(app, database.db, "super")];
    const first = await publish(bo, "SE", "terms", "privacy by Bo", { expectedVersion: 0 });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ version: 1 });

    const second = await publish(anna, "SE", "terms by Anna", "old privacy", { expectedVersion: 0 });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: "version_mismatch", projection: { country: "SE", version: 1, privacy: { text: { sv: "privacy by Bo" } } } });
    const after = await read(anna, "SE");
    expect(after.live).toMatchObject({ version: 1, terms: { text: { sv: "terms" } }, privacy: { text: { sv: "privacy by Bo" } } });
    expect(after.history.map((row) => row.version)).toEqual([1]);
    expect(await audits("SE")).toBe(1);

    // Made again from the newest version, it goes live.
    const again = await publish(anna, "SE", "terms by Anna", "privacy by Bo", { expectedVersion: 1 });
    expect(again.json()).toMatchObject({ version: 2, terms: { text: { sv: "terms by Anna" } }, privacy: { text: { sv: "privacy by Bo" } } });
  });

  it("two admins in the same second: exactly one goes live", async () => {
    const admins = [await adminSession(app, database.db, "super"), await adminSession(app, database.db, "super")];
    const from = (await read(admins[0]!, "SE")).live.version;
    const answers = await Promise.all(admins.map((admin, i) => publish(admin, "SE", `by ${i}`, `by ${i}`, { expectedVersion: from })));
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 409]);
    expect((await read(admins[0]!, "SE")).live.version).toBe(from + 1);
  });

  it("each country has its own versions", async () => {
    const admin = await adminSession(app, database.db, "super");
    expect((await publish(admin, "FR", "fr", "fr", { expectedVersion: 0 })).json()).toMatchObject({ country: "FR", version: 1 });
  });

  it("an expected version above the newest is refused, one that is no version is a bad request", async () => {
    const admin = await adminSession(app, database.db, "super");
    const from = (await read(admin, "SE")).live.version;
    expect((await publish(admin, "SE", "x", "x", { expectedVersion: from + 1 })).statusCode).toBe(409);
    for (const wrong of [-1, 1.5, "1"]) expect((await publish(admin, "SE", "x", "x", { expectedVersion: wrong })).statusCode).toBe(400);
    expect((await read(admin, "SE")).live.version).toBe(from);
  });

  it("guard: without expectedVersion a publish works as before (an older admin page)", async () => {
    const admin = await adminSession(app, database.db, "super");
    const from = (await read(admin, "SE")).live.version;
    expect((await publish(admin, "SE", "old page", "old page")).json()).toMatchObject({ version: from + 1 });
    expect((await publish(admin, "SE", "old page", "old page")).json()).toMatchObject({ version: from + 2 });
  });
});
