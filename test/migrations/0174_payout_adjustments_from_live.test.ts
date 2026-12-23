import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { splitSql } from "../../src/db/splitSql.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

/**
 * v0.18.225 (DRIVER-WALLET-PAYOUT-DETAILS): migration 0174 on a database at 0172 (card payments). Additive: the new
 * table is empty, old rows keep every value; a lost dispute written before 0174 gets its payout line entry (entry_id) and
 * the payout whose transfer held the kept share (held_payout_id); a further start applies nothing; the file again is a no-op.
 */
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0174_payout_adjustments on a database at 0172", () => {
  it("backfills entry_id / held_payout_id of the lost disputes, changes nothing else, runs again as a no-op", async () => {
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0172-payout-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(017[3-9]|01[8-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    expect((await migrate(database.pool, live)).at(-1)).toBe("0172_card_payments.sql");
    const q = (text: string, values: unknown[] = []) => database.pool.query(text, values);
    const rider = await insertRider(database.db);
    const driver = await insertDriver(database.db);
    const lineTrip = await insertTrip(database.db, rider, { status: "completed", driverId: driver });
    const heldTrip = await insertTrip(database.db, rider, { status: "completed", driverId: driver });
    const at = new Date("2026-12-10T09:00:00Z");
    await q(`INSERT INTO payouts (payout_id, driver_id, currency, amount_minor, lines, trip_count, source, period_start, period_end, created_at)
             VALUES ('pyt_old', $1, 'SEK', 5000, '[]', 1, 'weekly', '2026-11-30T00:00:00Z', '2026-12-07T00:00:00Z', '2026-12-07T01:00:00Z')`, [driver]);
    await q(`INSERT INTO card_transfer_items (payout_id, trip_id, driver_id, currency, amount_minor, held, forfeited_minor, hold_reason, outcome, created_at)
             VALUES ('pyt_old', $1, $2, 'SEK', 3000, true, 3000, 'dispute', 'forfeited', '2026-12-07T02:00:00Z')`, [heldTrip, driver]);
    await q(`INSERT INTO earnings_entries (entry_id, driver_id, trip_id, kind, currency, amount_minor, at) VALUES
             ('ern_other_adj', $1, $2, 'adjustment', 'SEK', -500, '2026-12-09T09:00:00Z'),
             ('ern_line', $1, $2, 'adjustment', 'SEK', -1000, $3)`, [driver, lineTrip, at]);
    await q(`INSERT INTO card_dispute_adjustments (dispute_id, driver_id, trip_id, currency, held_kept_minor, payout_line_minor, reason, created_at) VALUES
             ('dp_line', $1, $2, 'SEK', 0, 1000, 'card_dispute_lost', $4),
             ('dp_held', $1, $3, 'SEK', 3000, 0, 'card_dispute_lost', $4)`, [driver, lineTrip, heldTrip, at]);
    const entriesBefore = (await q(`SELECT * FROM earnings_entries ORDER BY entry_id`)).rows;
    const itemsBefore = (await q(`SELECT * FROM card_transfer_items ORDER BY trip_id`)).rows;

    // 0173_airport_pickups (v0.18.224, contracts main) and 0175_card_review_fixes (v0.18.223 Fable 2 card fixes) follow in the same start.
    // Merge-proof (Fable rehearsal): later branches add 0185+; only this file's range is asserted.
    expect((await migrate(database.pool)).filter((f) => f < "0185")).toEqual(["0173_airport_pickups.sql", "0174_payout_adjustments.sql", "0175_card_review_fixes.sql", "0176_refund_destination_card.sql", "0177_card_transfer_refusals.sql", "0178_card_testing_limits.sql", "0179_bank_change_hold.sql", "0180_phone_change_tries.sql", "0181_admin_totp.sql", "0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql"]);
    const rows = (await q(`SELECT dispute_id, entry_id, held_payout_id FROM card_dispute_adjustments ORDER BY dispute_id`)).rows;
    expect(rows).toEqual([
      { dispute_id: "dp_held", entry_id: null, held_payout_id: "pyt_old" },
      { dispute_id: "dp_line", entry_id: "ern_line", held_payout_id: null },
    ]);
    expect((await q(`SELECT count(*)::int AS n FROM payout_adjustments`)).rows).toEqual([{ n: 0 }]);
    // The columns a later step adds (0230 payee stamp) are not 0174's change: left out of the comparison.
    const without0230 = (rows: Record<string, unknown>[]) => rows.map(({ earned_fleet_id: _e, payee_fleet_id: _f, payee_stamped: _s, own_net_minor: _o, ...rest }) => rest);
    expect(without0230((await q(`SELECT * FROM earnings_entries ORDER BY entry_id`)).rows)).toEqual(without0230(entriesBefore));
    expect((await q(`SELECT * FROM card_transfer_items ORDER BY trip_id`)).rows).toEqual(itemsBefore);
    // The table's own rules hold.
    await expect(q(`INSERT INTO payout_adjustments (adjustment_id, driver_id, type, reason, currency, amount_minor, entry_id, created_at) VALUES ('adj_x', $1, 'bonus', 'ok ok', 'SEK', 0, 'ern_line', now())`, [driver])).rejects.toThrow();
    await expect(q(`INSERT INTO payout_adjustments (adjustment_id, driver_id, type, reason, currency, amount_minor, entry_id, created_at) VALUES ('adj_x', $1, 'tip', 'ok ok', 'SEK', 5, 'ern_line', now())`, [driver])).rejects.toThrow();
    await expect(q(`INSERT INTO payout_adjustments (adjustment_id, driver_id, type, reason, currency, amount_minor, entry_id, created_at) VALUES ('adj_x', $1, 'bonus', 'ok', 'SEK', 5, 'ern_line', now())`, [driver])).rejects.toThrow();

    expect(await migrate(database.pool)).toEqual([]);
    for (const statement of splitSql(readFileSync(join(MIGRATIONS_DIR, "0174_payout_adjustments.sql"), "utf8"))) await q(statement);
    expect((await q(`SELECT dispute_id, entry_id, held_payout_id FROM card_dispute_adjustments ORDER BY dispute_id`)).rows).toEqual(rows);
  });
});
