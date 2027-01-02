import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";

/**
 * v0.18.202 (Fable 2026-12-05, before #370 merges): the migrations from the LIVE starting point. Production is at
 * 0154_sentry_test_net_errors (#368, deployed). From a database migrated only up to 0154 (with live-like rows in it),
 * the next start applies exactly 0155-0158 in order, the backfill fills the old rows (old support_reply stays not
 * important), and a further start applies nothing.
 */
const NEW = ["0155_notification_groups.sql", "0156_notification_groups_backfill.sql", "0157_movera_messages.sql", "0158_session_client.sql",
  // v0.18.204 (Sentry fix-forward): 0159 also comes after the live 0154.
  "0159_sentry_test_hits.sql",
  // v0.18.205 (guest booking): 0160 also comes after the live 0154.
  "0160_trip_guest_name.sql",
  // v0.18.218 (old position of a still phone): 0161 also comes after the live 0154.
  "0161_driver_location_resent.sql", "0162_movera_credit.sql",
  // v0.18.210 (rider groups, Lane C job 1): 0163 also comes after the live 0154.
  "0163_rider_groups.sql", "0166_promotions.sql", "0167_promotions_wiring.sql",
  // v0.18.220 (silent while online): 0169 also comes after the live 0154.
  "0169_driver_location_silent.sql", "0170_receipt_numbers.sql", "0171_pickup_lock.sql", "0172_card_payments.sql", "0173_airport_pickups.sql", "0174_payout_adjustments.sql", "0175_card_review_fixes.sql", "0176_refund_destination_card.sql", "0177_card_transfer_refusals.sql", "0178_card_testing_limits.sql", "0179_bank_change_hold.sql", "0180_phone_change_tries.sql", "0181_admin_totp.sql", "0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql", "0185_seller_details.sql", "0186_ride_invoices.sql", "0188_app_payment_methods.sql", "0195_business_receipt_email.sql", "0196_rider_payment_defaults.sql", "0198_card_debt_wallet.sql", "0199_wallet_card_debt_paid.sql", "0210_fleet_licence_number.sql", "0211_document_confirmations.sql", "0212_wallet_agreements.sql", "0213_trip_card_shown.sql", "0214_card_debt_written_off.sql", "0215_expired_trips_ended_at.sql", "0216_support_chat.sql", "0217_support_country_team.sql", "0218_ticket_open_critical.sql", "0221_no_hold_charge_from.sql", "0223_card_refund_state.sql", "0225_stripe_payment_reread.sql", "0226_hold_taken_outside.sql", "0227_voucher_code_tries.sql", "0230_payee_stamp.sql", "0231_cleaning_claims.sql", "0232_complete_preview_price_key.sql", "0233_document_file_opened_index.sql", "0242_ride_check_details.sql", "0245_route_quote_line.sql", "0249_driver_bank_details.sql", "0250_old_contact_person.sql", "0251_support_ai_first.sql", "0253_bank_reviews.sql", "0254_app_language.sql", "0255_turn_line.sql", "0256_kpi_card_losses.sql", "0257_payout_settled_debt.sql", "0258_driver_offer_sound.sql", "0260_payout_hold_audit.sql", "0261_driver_location_heard.sql"];
let database: TestDatabase;
let live: string;
afterAll(async () => {
  await database?.drop();
  if (live) rmSync(live, { recursive: true, force: true });
});

describe("0155-0158 on a database already at 0154 (the live server)", () => {
  it("the migration files after 0154 are exactly these, unique and in order", () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    expect(files.filter((f) => f > "0154_~")).toEqual(NEW);
    expect(files.filter((f) => f.startsWith("0154_"))).toEqual(["0154_sentry_test_net_errors.sql"]);
    for (const n of ["0155", "0156", "0157", "0158"]) expect(files.filter((f) => f.startsWith(`${n}_`))).toHaveLength(1);
  });

  it("step 1: up to 0154 only; live rows written; step 2 applies exactly 0155-0158; step 3 applies nothing", async () => {
    database = await freshDatabase({ migrated: false });
    live = mkdtempSync(join(tmpdir(), "movera-live-0154-"));
    cpSync(MIGRATIONS_DIR, live, { recursive: true, filter: (src) => !/\/(015[5-9]|01[6-9]\d|0[2-9]\d\d)_[^/]*\.sql$/.test(src) });
    const first = await migrate(database.pool, live);
    expect(first.at(-1)).toBe("0154_sentry_test_net_errors.sql");
    expect(first.some((f) => NEW.includes(f))).toBe(false);

    // Live-like rows from before the deploy (the columns of 0154: no group, no important, no origin, no client).
    const q = (sql: string, args: unknown[] = []) => database.pool.query(sql, args);
    await q(`INSERT INTO drivers (driver_id, phone) VALUES ('drv_live1', '+46701740627')`);
    const at = "2026-12-04T10:00:00Z";
    for (const [id, kind] of [["ntf_l1", "support_reply"], ["ntf_l2", "reservation_lost"], ["ntf_l3", "document_approved"], ["ntf_l4", "new_offer"]] as const) {
      await q(`INSERT INTO notifications (notification_id, audience, subject_id, kind, title, body, data, created_at) VALUES ($1, 'driver', 'drv_live1', $2, 't', 'b', '{}', $3)`, [id, kind, at]);
    }
    await q(`INSERT INTO notifications (notification_id, audience, subject_id, kind, title, body, data, created_at) VALUES ('ntf_r1', 'rider', 'rdr_x', 'support_reply', 't', 'b', '{}', $1)`, [at]);

    const second = await migrate(database.pool);
    expect(second).toEqual(NEW);
    const rows = (await q(`SELECT notification_id, notice_group, important FROM notifications ORDER BY notification_id`)).rows;
    expect(rows).toEqual([
      { notification_id: "ntf_l1", notice_group: "messages", important: false },
      { notification_id: "ntf_l2", notice_group: "trips", important: true },
      { notification_id: "ntf_l3", notice_group: "account", important: false },
      { notification_id: "ntf_l4", notice_group: null, important: false },
      { notification_id: "ntf_r1", notice_group: null, important: false },
    ]);
    const cols = (await q(`SELECT table_name, column_name FROM information_schema.columns WHERE (table_name = 'support_tickets' AND column_name = 'origin') OR (table_name = 'auth_sessions' AND column_name = 'client') ORDER BY table_name`)).rows;
    expect(cols).toEqual([{ table_name: "auth_sessions", column_name: "client" }, { table_name: "support_tickets", column_name: "origin" }]);
    expect((await q(`SELECT count(*)::int AS n FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'notifications_unread_group' AND i.indisvalid`)).rows[0].n).toBe(1);

    expect(await migrate(database.pool)).toEqual([]);
  });
});
