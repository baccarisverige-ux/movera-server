import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PHONES } from "../../src/auth/testPhones.js";
import { cacheLiveDocuments } from "../../src/config/service.js";
import { createVoucher } from "../../src/promotions/vouchers.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { call, signIn, testWorld } from "../support/world.js";

/**
 * L-VOUCHER-WRONG-CODES (leading session 03:35 and 03:48, question 26 and 29; contract 0.18.253 to follow): wrong voucher
 * codes are counted per rider; 5 in 15 minutes stop the tries for 15 minutes (429 rate_limited, reason
 * voucher_tries_limit, Retry-After). A right code is not counted. Fails on 89806ff2: wrong codes are never counted.
 */
let database: TestDatabase;
let app: FastifyInstance;
const clock = { now: new Date("2026-12-17T12:00:00Z") };
const MIN = 60_000;

beforeAll(async () => {
  database = await freshDatabase();
  app = await testWorld(database.db as never, database.url, clock);
  await database.db.insertInto("config_live").values({ doc: "country_rules", zone_id: "standard-SE", version: 11, document: JSON.stringify({ country: "SE", promotions: { enabled: true }, moveraCredit: { enabled: true } }), published_at: clock.now, published_by: null } as never).execute();
  cacheLiveDocuments(0);
  await database.db.transaction().execute(async (trx) => {
    for (const code of ["TRY-OK-1", "TRY-OK-2", "TRY-OK-3"]) {
      await createVoucher(trx, { subjectId: "adm_vt", role: "finance", perms: ["finance.edit"] }, {
        code, country: "SE", currency: "SEK", timeZone: "Europe/Stockholm", amountMinor: 500, maxUsesTotal: 100, budgetMinor: 100000,
        startsLocal: "2026-12-01T00:00", endsLocal: "2026-12-31T00:00",
      }, clock.now);
    }
  });
});
afterAll(async () => {
  await app.close();
  await database.drop();
});

// v0.18.343 (promotions.vouchers.moneyRules.riderCountry): the rider was last seen in Stockholm (SE, the codes' country).
const rider = async (i: number) => {
  const { headers } = await signIn(app, TEST_PHONES[i]!, "rider");
  await database.db.updateTable("riders").set({ last_seen_zone_id: "Z001" }).where("phone", "=", TEST_PHONES[i]!).execute();
  return headers;
};
let n = 0;
const redeem = (headers: Record<string, string>, code: string) => call(app, "POST", "/rider/vouchers/redeem", { ...headers, "idempotency-key": `vt-${++n}` }, { code });
const wrong = (headers: Record<string, string>) => redeem(headers, `NOPE-${n + 1}`);

describe("wrong voucher codes: 5 in 15 minutes stop the tries for 15 minutes", () => {
  it("5 wrong codes are answered as before (400 voucher_invalid); every try after them is 429 voucher_tries_limit with Retry-After; a right code then waits too (contract 0.18.253 triesLimit)", async () => {
    const headers = await rider(0);
    for (let i = 0; i < 5; i++) {
      if (i > 0) clock.now = new Date(clock.now.getTime() + MIN);
      const res = await wrong(headers);
      expect([res.statusCode, res.json().reason]).toEqual([400, "voucher_invalid"]);
    }
    const sixth = await wrong(headers);
    expect([sixth.statusCode, sixth.json().reason]).toEqual([429, "voucher_tries_limit"]);
    expect(Number(sixth.headers["retry-after"])).toBe(15 * 60);
    clock.now = new Date(clock.now.getTime() + 10 * MIN);
    const right = await redeem(await rider(0), "TRY-OK-1");
    expect([right.statusCode, right.json().reason]).toEqual([429, "voucher_tries_limit"]);
    expect(Number(right.headers["retry-after"])).toBe(5 * 60);
    clock.now = new Date(clock.now.getTime() + 5 * MIN);
    expect((await redeem(await rider(0), "TRY-OK-1")).statusCode, "the stop is over").toBe(200);
  });

  it("a right code is not counted, and wrong codes spread over more than 15 minutes never stop her; another rider has her own count", async () => {
    let headers = await rider(1);
    for (let i = 0; i < 4; i++) expect((await wrong(headers)).statusCode).toBe(400);
    expect((await redeem(headers, "TRY-OK-2")).statusCode).toBe(200);
    expect((await redeem(headers, "TRY-OK-2")).statusCode, "the same right code again is not wrong").toBe(200);
    clock.now = new Date(clock.now.getTime() + 16 * MIN);
    headers = await rider(1); // the clock ran past the token's life
    for (let i = 0; i < 4; i++) expect((await wrong(headers)).statusCode).toBe(400);
    expect((await wrong(await rider(2))).statusCode, "another rider").toBe(400);
  });

  it("an expired or used-up code is a real code: not counted", async () => {
    const headers = await rider(3);
    await database.db.updateTable("vouchers" as never).set({ status: "ended" } as never).where("code" as never, "=", "TRY-OK-3" as never).execute();
    for (let i = 0; i < 6; i++) expect((await redeem(headers, "TRY-OK-3")).json().reason).toBe("voucher_expired");
  });
});

describe("many wrong codes sent at the same moment (row L-VOUCHER-TRIES-RACE)", () => {
  it("40 wrong codes at once: only 5 are answered 400 voucher_invalid, every other one 429 voucher_tries_limit", async () => {
    const headers = await rider(4);
    const answers = await Promise.all(Array.from({ length: 40 }, () => wrong(headers)));
    const reasons = answers.map((r) => r.json().reason as string);
    expect(reasons.filter((r) => r === "voucher_invalid")).toHaveLength(5);
    expect(reasons.filter((r) => r === "voucher_tries_limit")).toHaveLength(35);
  });
});
