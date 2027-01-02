import { Kysely, PostgresDialect, sql, type CompiledQuery, type RawBuilder } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cardJobPaysPayoutSql } from "../../src/config/bankDetailsMode.js";
import { createPool, type Db } from "../../src/db/db.js";
import type { Database } from "../../src/db/schema.js";
import { cardBankStopSql } from "../../src/drivers/bankApproved.js";
import { noBankHoldSql } from "../../src/payments/bankChange.js";
import { companySendStopSql, maybeSentSql, payeeOfPayoutSql } from "../../src/payments/companyStop.js";
import { releaseHeldShares, transferRun } from "../../src/payments/connect.js";
import { setCardStripe } from "../../src/payments/rideCard.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { cardFake } from "./cardFake.js";

/**
 * The card job with many payouts waiting: what it asks the database must stay as cheap with thousands as with ten.
 *
 * Every statement the real job sends is recorded and explained again with the same parameters, on counted tables and the
 * database's own settings. None may be estimated so high that the database compiles it at run time (jit_above_cost): the
 * compiling takes seconds and grows with the number of payouts, and the job then runs into the server's 30-second limit
 * and sends nothing. Judged by the plan, not by the clock, so a busy machine changes nothing.
 */
const fake = cardFake();
const NOW = new Date("2026-10-27T11:20:00Z");
const at = (days: number) => `'${new Date(NOW.getTime() - days * 86_400_000).toISOString()}'::timestamptz`;
let database: TestDatabase;
/** As the server's own pool: no question may run longer than 30 seconds. */
let pool: pg.Pool;
let db: Db;
type Sent = { sql: string; parameters: readonly unknown[] };
let sent: Sent[] = [];

/** Loads rows without the foreign keys: made-up drivers, straight in the tables. */
async function load(...statements: string[]): Promise<void> {
  const c = await database.pool.connect();
  try {
    await c.query("SET session_replication_role = replica");
    for (const s of statements) await c.query(s);
    await c.query("SET session_replication_role = origin");
    await c.query("ANALYZE");
  } finally {
    c.release(true);
  }
}
const TABLES = "drivers, driver_payout_accounts, payouts, earnings_entries, card_transfers, card_transfer_items, card_ops, card_alerts, card_job_failures, driver_bank_holds, driver_bank_details, driver_bank_reviews, documents, document_renewals, fleets, config_live, notifications, trips";
const clear = async () => {
  const c = await database.pool.connect();
  try {
    await c.query("SET session_replication_role = replica");
    await c.query(`TRUNCATE ${TABLES}, admin_audit CASCADE`);
  } finally {
    c.release(true);
  }
};
const zone = (id: string, on: boolean, mode: string) =>
  `INSERT INTO config_live (doc, zone_id, version, document, published_at) VALUES ('driver_app_config', '${id}', 1, '${JSON.stringify({ zoneId: id, bankPayouts: { on }, bankDetails: { mode } })}', ${at(90)})`;
const drivers = (n: number) => [
  `INSERT INTO drivers (driver_id, phone, account_status, online_status, zone_ids, category_ids, country)
     SELECT 'd' || lpad(g::text, 6, '0'), '+4673' || lpad(g::text, 7, '0'), 'active', 'offline', '{Z001}', '{economy}', 'SE' FROM generate_series(1, ${n}) g`,
  `INSERT INTO driver_payout_accounts (driver_id, account_id, status, created_at, updated_at) SELECT driver_id, 'acct_' || driver_id, 'active', ${at(90)}, ${at(90)} FROM drivers`,
  zone("Z001", true, "stripe"),
];
/** One payable payout of a past week for each driver, with its five rides. */
const payouts = (status = "pending") => [
  `INSERT INTO payouts (payout_id, driver_id, zone_id, currency, amount_minor, lines, trip_count, source, status, period_start, period_end, created_at)
     SELECT 'p' || driver_id, driver_id, 'Z001', 'SEK', 5000, '[]', 1, 'weekly', '${status}', ${at(8)}, ${at(1)}, ${at(1)} FROM drivers`,
  `INSERT INTO earnings_entries (entry_id, driver_id, trip_id, kind, currency, amount_minor, gross_minor, commission_minor, cash_minor, at, payout_id)
     SELECT 'e' || driver_id || g, driver_id, 't' || driver_id || g, 'trip', 'SEK', 1000, 1200, 200, 0, ${at(3)}, 'p' || driver_id FROM drivers, generate_series(1, 5) g`,
];
/** Lines of other staff work in the audit, which only grows. */
const auditLines = (n: number) =>
  `INSERT INTO admin_audit (admin_id, action, target_type, target_id, detail, at) SELECT 'adm', 'driver.read', 'driver', 'd' || lpad((g % 400 + 1)::text, 6, '0'), '{}', ${at(1)} - g * interval '1 minute' FROM generate_series(1, ${n}) g`;

type Node = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; Alias?: string; "Total Cost": number; Plans?: Node[] };
const nodes = (n: Node): Node[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
/** The plan of every different statement the job sent, on the database's own settings. */
async function plans(): Promise<Array<{ sql: string; root: Node; compiled: boolean }>> {
  const out = [];
  const seen = new Set<string>();
  for (const q of sent) {
    if (!/^\s*(select|with|update|insert|delete)/i.test(q.sql) || seen.has(q.sql)) continue;
    seen.add(q.sql);
    const r = await database.pool.query<{ "QUERY PLAN": Array<{ Plan: Node; JIT?: unknown }> }>(`EXPLAIN (FORMAT JSON) ${q.sql}`, q.parameters as unknown[]);
    const answer = r.rows[0]!["QUERY PLAN"][0]!;
    out.push({ sql: q.sql, root: answer.Plan, compiled: answer.JIT !== undefined });
  }
  return out;
}
/** The statements the database would compile at run time, or that are estimated at half that border or more. */
async function tooCostly(): Promise<string[]> {
  const border = Number((await database.pool.query<{ jit_above_cost: string }>("SHOW jit_above_cost")).rows[0]!.jit_above_cost);
  expect(border).toBeGreaterThan(0);
  return (await plans()).filter((p) => p.compiled || p.root["Total Cost"] >= border / 2).map((p) => `cost ${Math.round(p.root["Total Cost"])}: ${p.sql.replace(/\s+/g, " ").slice(0, 120)}`);
}
/** The statements that read the audit, and how. */
async function auditReads(): Promise<string[]> {
  return [...new Set((await plans()).flatMap((p) => nodes(p.root).filter((n) => n["Relation Name"] === "admin_audit").map((n) => `${n["Node Type"]} ${n["Index Name"] ?? ""}`)))];
}
/** The job as it is, its failure as text, so that what it asked is still looked at. */
const run = async (limit?: number) => transferRun(db, NOW, limit).catch((e: Error) => e.message);
const transfers = () => fake.ops("transfer");

beforeAll(async () => {
  database = await freshDatabase();
  pool = createPool(database.url, { max: 10, statementTimeoutMs: 30_000 });
  db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }), log: (e) => void sent.push({ sql: e.query.sql, parameters: (e.query as CompiledQuery).parameters }) });
});
afterAll(async () => {
  setCardStripe(null);
  await db.destroy();
  await database.drop();
});
beforeEach(async () => {
  await clear();
  sent = [];
  fake.reset();
  setCardStripe(fake.api);
});

describe("many payouts wait", () => {
  it("300 payable payouts: no question of the run is compiled at run time; 50 are sent", async () => {
    await load(...drivers(300), ...payouts());
    expect(await run()).toBe(50);
    expect(transfers()).toHaveLength(50);
    expect(await tooCostly()).toEqual([]);
  }, 180_000);
  it("2,000 payable payouts, with the server's 30-second limit: 50 are sent, the next run sends the next 50", async () => {
    await load(...drivers(2000), ...payouts());
    expect(await run()).toBe(50);
    expect(await tooCostly()).toEqual([]);
    expect(await run()).toBe(50);
    expect(new Set(transfers().map((t) => t["destination"])).size).toBe(100);
  }, 180_000);
  it("400 payouts and 50,000 audit lines: no question reads the audit from end to end", async () => {
    await load(...drivers(400), ...payouts(), auditLines(50_000));
    expect(await run()).toBe(50);
    expect(await auditReads()).toEqual(["Index Scan admin_audit_payout_hold"]);
    expect(await tooCostly()).toEqual([]);
  }, 180_000);
  it("300 held shares wait: no question of their release is compiled at run time; 50 are sent", async () => {
    await load(...drivers(300), ...payouts("paid"),
      `INSERT INTO card_transfer_items (payout_id, trip_id, driver_id, currency, amount_minor, held, hold_reason, created_at) SELECT 'p' || driver_id, 't' || driver_id || '1', driver_id, 'SEK', 1000, true, 'unsettled', ${at(1)} FROM drivers`);
    expect(await releaseHeldShares(db, fake.card, NOW).catch((e: Error) => e.message)).toBe(50);
    expect(transfers()).toHaveLength(50);
    expect(await tooCostly()).toEqual([]);
  }, 180_000);
});

describe("the one who is paid is worked out once per payout", () => {
  /** How often the plan of `SELECT <rule>` for one payout works out whose payout it is (the company it is paid to). */
  const times = async (rule: RawBuilder<unknown>) => {
    await load(...drivers(20), ...payouts());
    const q = sql`SELECT ${rule} AS x FROM payouts p WHERE p.payout_id = 'pd000001'`.compile(database.db);
    const r = await database.pool.query<{ "QUERY PLAN": Array<{ Plan: Node }> }>(`EXPLAIN (FORMAT JSON) ${q.sql}`, q.parameters as unknown[]);
    return nodes(r.rows[0]!["QUERY PLAN"][0]!.Plan).filter((n) => n.Alias?.replace(/_\d+$/, "") === "pp").length;
  };
  it("the driver or company owner of a payout (payeeOfPayoutSql)", async () => {
    expect(await times(payeeOfPayoutSql(sql.ref("p.payout_id")))).toBe(1);
  });
  it("the bank rule of the card job (cardBankStopSql)", async () => {
    expect(await times(cardBankStopSql(sql.ref("p.payout_id")))).toBe(1);
  });
});

describe("the list stays the same, row for row", () => {
  /** The list as one question with the stop rule asked for every row, as it was before the batches. */
  const asOneQuestion = async () => {
    const stop = (id: string) => sql<boolean>`(${companySendStopSql(sql.ref(id))} OR ${cardBankStopSql(sql.ref(id))} OR NOT ${cardJobPaysPayoutSql(sql.ref(id))})`;
    return database.db
      .selectFrom("driver_payout_accounts as a")
      .innerJoin("payouts as p", "p.driver_id", "a.driver_id")
      .innerJoin("drivers as d", "d.driver_id", "a.driver_id")
      .select(["p.payout_id", "p.driver_id", "p.currency", "p.period_start", stop("p.payout_id").as("stopped")])
      .where("a.status", "=", "active").where("p.status", "=", "pending").where("p.amount_minor", ">", "0").where("d.payout_hold_at", "is", null)
      .where(noBankHoldSql(sql.ref("a.driver_id"), NOW))
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom("card_transfers").select("card_transfers.payout_id").whereRef("card_transfers.payout_id", "=", "p.payout_id"))))
      .where(sql<boolean>`(NOT ${stop("p.payout_id")} OR ${maybeSentSql(sql`'card_payout:' || p.payout_id`)})`)
      .orderBy("p.driver_id").orderBy("p.period_start")
      .execute();
  };
  const ONE = (k: number) => `(substr(driver_id, 2)::int % 20) = ${k}`;
  /** 50 drivers with 4 weeks each; what is special of a driver goes by his number modulo 20. */
  const mixed = [
    ...drivers(50).slice(0, 2),
    zone("Z001", true, "stripe"), zone("Z002", false, "stripe"), zone("Z003", true, "typed"),
    `INSERT INTO payouts (payout_id, driver_id, zone_id, currency, amount_minor, lines, trip_count, source, status, period_start, period_end, created_at)
       SELECT 'p' || driver_id || w, driver_id, 'Z001', CASE WHEN ${ONE(16)} THEN 'EUR' ELSE 'SEK' END, CASE WHEN ${ONE(1)} AND w = 2 THEN -700 ELSE 5000 + w END, '[]', 1, 'weekly',
              CASE WHEN ${ONE(1)} AND w = 3 THEN 'paid' WHEN ${ONE(1)} AND w = 4 THEN 'pending_approval' ELSE 'pending' END,
              ${at(0)} - (w * 7 + substr(driver_id, 2)::int % 3) * interval '1 day', ${at(0)} - (w * 7 - 7 + substr(driver_id, 2)::int % 3) * interval '1 day', ${at(0)} FROM drivers, generate_series(1, 4) w`,
    `INSERT INTO earnings_entries (entry_id, driver_id, trip_id, kind, currency, amount_minor, gross_minor, commission_minor, cash_minor, at, payout_id)
       SELECT 'e' || payout_id, driver_id, 't' || payout_id, 'trip', currency, 5000, 6000, 1000, 0, period_start + interval '1 day', payout_id FROM payouts WHERE amount_minor > 0 AND NOT (${ONE(9)} AND right(payout_id, 1) = '4')`,
    `INSERT INTO fleets (fleet_id, name, org_number, country, city_id, zone_id, owner_driver_id) VALUES ('flt_1', 'One', '1', 'SE', 'sto', 'Z001', 'd000004'), ('flt_2', 'Two', '2', 'SE', 'sto', 'Z001', 'd000005')`,
    `UPDATE driver_payout_accounts SET status = 'pending' WHERE ${ONE(2)}`,
    `UPDATE drivers SET payout_hold_at = ${at(1)} WHERE ${ONE(3)}`,
    // The owners of two companies, members of one (since ever; since two weeks), and the owner whose own bank is not approved.
    `UPDATE drivers SET fleet_id = 'flt_1' WHERE driver_id = 'd000004' OR ${ONE(6)}`,
    `UPDATE drivers SET fleet_id = 'flt_2', fleet_linked_at = ${at(15)} WHERE driver_id = 'd000005' OR ${ONE(7)}`,
    `INSERT INTO driver_bank_details (driver_id, history_id, kind, country, last4, changed_at, key_id, iv, tag, ciphertext, bank_id, saved_at)
       SELECT driver_id, substr(driver_id, 2)::int, 'se', 'SE', '0003', ${at(40)}, 'k', '\\x000000000000000000000000', '\\x00000000000000000000000000000000', '\\x00', 'bnk_' || driver_id, ${at(40)} FROM drivers WHERE driver_id = 'd000005' OR ${ONE(10)} OR ${ONE(11)} OR ${ONE(12)}`,
    `INSERT INTO documents (document_id, driver_id, owner_kind, owner_id, type, status, file_name, uploaded_at) SELECT 'doc_' || driver_id, driver_id, 'driver', driver_id, 'bank_statement', 'approved', 's.png', ${at(39)} FROM drivers WHERE ${ONE(10)} OR ${ONE(11)}`,
    // 10: approved; 11: refused, then approved later; 12: details without a statement.
    `INSERT INTO driver_bank_reviews (driver_id, bank_id, document_id, file_at, decision, decided_by, decided_at, ended_at) SELECT driver_id, 'bnk_' || driver_id, 'doc_' || driver_id, ${at(39)}, 'rejected', 'adm', ${at(38)}, ${at(20)} FROM drivers WHERE ${ONE(11)}`,
    `INSERT INTO driver_bank_reviews (driver_id, bank_id, document_id, file_at, decision, decided_by, decided_at) SELECT driver_id, 'bnk_' || driver_id, 'doc_' || driver_id, ${at(39)}, 'approved', 'adm', ${at(19)} FROM drivers WHERE (${ONE(10)} AND driver_id <> 'd000030') OR ${ONE(11)}`,
    // Left a company: a stay of two weeks (8), one with no known joining and a payout without rides (9).
    `INSERT INTO admin_audit (admin_id, action, target_type, target_id, detail, at) SELECT NULL, 'payout.hold', 'driver', driver_id, jsonb_build_object('fleetId', 'flt_1', 'joinedAt', ${at(23)}), ${at(10)} FROM drivers WHERE ${ONE(8)}`,
    `INSERT INTO admin_audit (admin_id, action, target_type, target_id, detail, at) SELECT NULL, 'payout.hold', 'driver', driver_id, '{"fleetId":"flt_1","joinedAt":null}', ${at(22)} FROM drivers WHERE ${ONE(9)}`,
    `INSERT INTO admin_audit (admin_id, action, target_type, target_id, detail, at) SELECT 'adm', 'payout.hold', 'driver', driver_id, '{"reason":"x"}', ${at(1)} FROM drivers WHERE ${ONE(0)}`,
    `UPDATE payouts SET payee_split = true, payee_fleet_id = CASE WHEN right(payout_id, 1) = '1' THEN 'flt_1' WHEN right(payout_id, 1) = '2' THEN 'flt_2' END WHERE ${ONE(13)}`,
    `UPDATE payouts SET zone_id = CASE WHEN right(payout_id, 1) IN ('1', '2') THEN 'Z002' ELSE 'Z003' END WHERE ${ONE(14)}`,
    `UPDATE payouts SET zone_id = NULL WHERE ${ONE(15)}`,
    `UPDATE drivers SET zone_ids = '{}' WHERE driver_id = 'd000015'`,
    `INSERT INTO card_transfers (payout_id, driver_id, account_id, transfer_id, currency, amount_minor, created_at) SELECT payout_id, driver_id, 'a', 'tr_' || payout_id, currency, amount_minor, ${at(1)} FROM payouts WHERE ${ONE(17)} AND right(payout_id, 1) IN ('1', '2')`,
    `INSERT INTO driver_bank_holds (driver_id, since, until, event_id, currency, new_last4) SELECT driver_id, ${at(1)}, ${at(-2)}, 'evt' || driver_id, 'SEK', '0001' FROM drivers WHERE ${ONE(18)}`,
    // Claimed before, maybe at Stripe: also of payouts that are stopped now (a member, a switch that is off).
    `INSERT INTO card_ops (op_key, kind, ref_id, status, payload, created_at, result) SELECT 'card_payout:' || payout_id, 'transfer', payout_id, 'pending', '{}', ${at(1)}, CASE WHEN right(payout_id, 1) = '2' THEN '{"notSent":true}'::jsonb END FROM payouts WHERE (${ONE(6)} OR ${ONE(14)}) AND right(payout_id, 1) IN ('1', '2')`,
  ];
  it("200 mixed payouts: the run takes the same drivers in the same order, and the same payouts of them", async () => {
    await load(...mixed);
    const before = await asOneQuestion();
    // The mix holds every kind: sent, stopped but looked at, and left out.
    expect([before.length > 80, before.length < 180, before.some((r) => r.stopped), before.some((r) => !r.stopped)]).toEqual([true, true, true, true]);
    const first = new Map<string, number>();
    for (const r of before) first.set(r.driver_id, Math.min(first.get(r.driver_id) ?? Infinity, r.period_start.getTime()));
    const order = [...first].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(([id]) => id);
    // Each driver of the run is asked for once, in the run's order (transferDriver).
    const asked = () => sent.filter((q) => /^select "payout_id", "driver_id", "zone_id"/.test(q.sql)).map((q) => q.parameters.find((p) => /^d\d{6}$/.test(String(p))));
    await run(7);
    expect(asked()).toEqual(order.slice(0, 7));
    const gone = new Set(order.slice(0, 7));
    sent = [];
    const left = (await asOneQuestion()).filter((r) => !gone.has(r.driver_id) || r.stopped);
    await run(1000);
    expect(new Set(asked())).toEqual(new Set(left.map((r) => r.driver_id)));
    // Everything that was not stopped is sent, nothing else is.
    const paid = (await database.db.selectFrom("card_transfers").select("payout_id").where("created_at", "=", NOW).execute()).map((r) => r.payout_id).sort();
    expect(paid).toEqual(before.filter((r) => !r.stopped).map((r) => r.payout_id).sort());
  }, 120_000);
});
