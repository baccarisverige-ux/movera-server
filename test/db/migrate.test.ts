import { cpSync, mkdtempSync, appendFileSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/db.js";
import { freshDatabase, type TestDatabase } from "../support/db.js";
import { insertDriver, insertRider, insertTrip } from "../support/seed.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function emptyDb(): Promise<TestDatabase> {
  const database = await freshDatabase({ migrated: false });
  cleanups.push(database.drop);
  return database;
}

function copyOfMigrations(): string {
  const dir = mkdtempSync(join(tmpdir(), "movera-migrations-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function tables(database: TestDatabase): Promise<string[]> {
  const result = await database.pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
  return result.rows.map((row) => row.tablename);
}

describe("migrate", () => {
  it("applies every migration once; a second run applies nothing", async () => {
    const database = await emptyDb();
    expect(await migrate(database.pool)).toEqual(["0001_foundation.sql", "0002_auth.sql", "0003_admin.sql", "0004_config.sql", "0005_quotes.sql", "0006_trips.sql", "0007_drivers.sql", "0008_dispatch.sql", "0009_ride.sql", "0010_admin.sql", "0011_onboarding.sql", "0012_invitations.sql", "0013_trip_messages.sql", "0014_zones_stockholm_paris.sql", "0015_stockholm_south.sql", "0016_driver_silent_alert.sql", "0017_paris_ile_de_france.sql", "0018_document_upload_attempts.sql", "0019_telemetry.sql", "0020_earnings_trip_index.sql", "0021_incidents.sql", "0021_price_extras.sql", "0022_settings_flow.sql", "0023_pricing_v071.sql", "0024_surge_samples.sql", "0025_realdata.sql", "0026_content.sql", "0027_kpi_money.sql", "0028_zones.sql", "0029_ride_checks.sql", "0030_chat.sql", "0031_sign_in_waitlist.sql", "0032_error_groups.sql", "0033_onboarding_settings.sql", "0034_complete_previews.sql", "0035_car_base_year.sql", "0036_push_sent.sql", "0037_driver_home.sql", "0038_deep_fixes.sql", "0039_driver_offers.sql", "0040_dispatch_tools.sql", "0041_pickup_waiting.sql", "0042_arrived_waiting.sql", "0043_on_trip.sql", "0044_on_trip_rule16.sql", "0045_finish.sql", "0046_driver_bonus_scope.sql", "0047_kpi_movera_earnings.sql", "0048_live_cleanup.sql", "0049_deep_fix_1.sql", "0050_support_desk.sql", "0051_book_later.sql", "0063_admin_first_name.sql", "0064_book_later_owner_defaults.sql", "0065_reservation_policy.sql", "0066_server_alerts.sql", "0067_admin_live_events.sql", "0068_server_alerts_live_events.sql", "0069_phone_data_to_server.sql", "0070_rider_wallets_per_currency.sql", "0073_alerts_old_list.sql", "0079_rider_moderation.sql", "0080_payout_hold.sql", "0081_payout_mode.sql", "0082_trip_next_after.sql", "0084_offline_after_trip.sql", "0085_trip_calls.sql", "0086_airport_queue.sql", "0087_blocked_pairs.sql", "0088_french_texts.sql", "0089_refresh_lost_answer.sql", "0090_chat_g9_part2.sql", "0091_pool_hot_indexes.sql", "0092_trip_gap_roads.sql", "0093_admin_slow_queries.sql", "0094_offer_push_purge_index.sql", "0095_kpis_trip_indexes.sql", "0096_rider_wallets_balance_nonneg.sql", "0097_chat_auto_translate.sql", "0098_next_trips_off.sql", "0099_email_verified.sql", "0100_email_lower_indexes.sql", "0101_debt_kinds.sql", "0102_wallet_floor.sql", "0103_fees_into_wallet.sql", "0105_incidents_person_indexes.sql", "0107_lost_driver_paid.sql", "0108_earnings_payout_index.sql", "0109_payout_paid_summary.sql", "0110_bonus_campaigns.sql", "0111_incidents_contacts_sms.sql", "0112_support_waiting_since.sql", "0113_alerts_live_solved_recent.sql", "0114_trip_shares.sql", "0115_trip_events_kind_in_code.sql", "0116_realtime_outages.sql", "0117_incident_events_by_incident.sql", "0118_rider_places_preferred_category.sql", "0122_driver_pay_requests.sql", "0123_account_deletion.sql", "0124_stripe_payments.sql", "0126_route_quote_pickup.sql", "0129_incident_pressed_at.sql", "0131_account_deletion_indexes.sql", "0132_earnings_at_index.sql", "0133_pickup_move_300.sql", "0134_driver_profile.sql", "0136_error_groups_kinds.sql", "0137_driver_country.sql", "0138_live_traffic_routes.sql", "0139_signup_v2.sql", "0140_google_road_lines.sql", "0141_driver_preferred_areas.sql", "0144_rider_pin_always.sql", "0145_car_catalogue.sql", "0146_upgrade_while_searching.sql", "0149_account_deletion_history.sql", "0150_app_traces.sql", "0151_trip_route_reroutes.sql", "0152_biometric_devices.sql", "0152_biometric_sessions_index.sql", "0153_sentry.sql", "0154_sentry_test_net_errors.sql", "0155_notification_groups.sql", "0156_notification_groups_backfill.sql", "0157_movera_messages.sql", "0158_session_client.sql", "0159_sentry_test_hits.sql", "0160_trip_guest_name.sql", "0161_driver_location_resent.sql", "0162_movera_credit.sql", "0163_rider_groups.sql", "0166_promotions.sql", "0167_promotions_wiring.sql", "0169_driver_location_silent.sql", "0170_receipt_numbers.sql", "0171_pickup_lock.sql", "0172_card_payments.sql", "0173_airport_pickups.sql", "0174_payout_adjustments.sql", "0175_card_review_fixes.sql", "0176_refund_destination_card.sql", "0177_card_transfer_refusals.sql", "0178_card_testing_limits.sql", "0179_bank_change_hold.sql", "0180_phone_change_tries.sql", "0181_admin_totp.sql", "0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql", "0185_seller_details.sql", "0186_ride_invoices.sql", "0188_app_payment_methods.sql", "0195_business_receipt_email.sql", "0196_rider_payment_defaults.sql", "0198_card_debt_wallet.sql", "0199_wallet_card_debt_paid.sql", "0210_fleet_licence_number.sql", "0211_document_confirmations.sql", "0212_wallet_agreements.sql", "0213_trip_card_shown.sql", "0214_card_debt_written_off.sql", "0215_expired_trips_ended_at.sql", "0216_support_chat.sql", "0217_support_country_team.sql", "0218_ticket_open_critical.sql", "0221_no_hold_charge_from.sql", "0223_card_refund_state.sql", "0225_stripe_payment_reread.sql", "0226_hold_taken_outside.sql", "0227_voucher_code_tries.sql", "0230_payee_stamp.sql", "0231_cleaning_claims.sql", "0232_complete_preview_price_key.sql", "0233_document_file_opened_index.sql", "0242_ride_check_details.sql", "0245_route_quote_line.sql", "0249_driver_bank_details.sql", "0250_old_contact_person.sql", "0251_support_ai_first.sql", "0253_bank_reviews.sql", "0254_app_language.sql", "0255_turn_line.sql", "0256_kpi_card_losses.sql", "0257_payout_settled_debt.sql", "0258_driver_offer_sound.sql", "0260_payout_hold_audit.sql", "0261_driver_location_heard.sql"]);
    expect(await migrate(database.pool)).toEqual([]);
    expect(await tables(database)).toEqual(
      ["account_change_starts", "account_deletion_history", "admin_alert_book", "admin_alert_quiet", "admin_alert_records", "admin_alert_rule_state", "admin_alerts_live", "admin_approval_settings", "admin_audit", "admin_incident_settings", "admin_live_events", "admin_live_pruned", "admin_security_settings", "admin_setup_links", "admin_sign_in_failures", "admin_totp", "admin_totp_pending", "admin_totp_recovery_codes", "admin_trip_notes", "admins", "airport_pickups", "airport_queue_areas", "airport_queue_entries", "app_traces", "approvals", "area_events", "area_seed_runs", "areas", "auth_link_tokens", "auth_provider_links", "auth_sessions", "bank_change_notices", "bank_change_settings", "biometric_devices", "biometric_status", "biometric_token_history", "blocked_pairs", "bonus_campaigns", "bonus_progress", "bonus_rider_days", "bonus_trips_counted", "car_catalogue_seed_runs", "car_makes", "car_models", "card_alerts", "card_attempt_blocks", "card_attempt_failures", "card_dispute_adjustments", "card_disputes", "card_job_failures", "card_limit_settings", "card_ops", "card_transfer_items", "card_transfers", "categories", "cleaning_claim_photos", "cleaning_claims", "complete_previews", "config_drafts", "config_history", "config_live", "content_items", "dispatch_controls", "dispatch_events", "dispatch_presets", "document_confirmations", "document_files", "document_notices", "document_renewals", "document_upload_attempts", "documents", "driver_bank_accounts", "driver_bank_details", "driver_bank_details_history", "driver_bank_holds", "driver_bank_reviews", "driver_cancels", "driver_compliment_counts", "driver_contact_changes", "driver_groups", "driver_locations", "driver_pay_requests", "driver_payout_accounts", "driver_phone_data", "driver_public_profiles", "driver_reviews", "drivers", "earnings_entries", "email_changes", "error_group_devices", "error_groups", "fleet_invitations", "fleet_join_attempts", "fleet_licence_number_history", "fleets", "google_route_calls_daily", "google_routes_budget", "idempotency_keys", "incident_events", "incidents", "invoice_settings", "kept_debts", "kpi_days", "legal_acceptances", "legal_texts", "movera_sends", "notifications", "offer_events", "offers", "otp_sessions", "outbound_notices", "payout_adjustments", "payouts", "promotion_cards", "promotion_designs", "promotion_enrolments", "promotion_holds", "promotion_rider_slots", "promotions", "push_devices", "quotes", "radar_zone_rules", "radar_zone_sends", "radar_zones", "ratings", "realtime_outages", "receipt_sequences", "refresh_tokens", "refunds", "reservation_policy", "review_people", "review_rules", "ride_checks", "ride_credit_notes", "ride_invoices", "rider_business_receipt_email_challenges", "rider_business_receipt_emails", "rider_card_debt_tries", "rider_card_debts", "rider_cards", "rider_favourite_drivers", "rider_fees", "rider_group_members", "rider_group_preview_hits", "rider_group_recount_hits", "rider_group_settings", "rider_group_uses", "rider_groups", "rider_payment_defaults", "rider_phone_data", "rider_places", "rider_places_imported", "rider_stripe_customers", "rider_wallets", "riders", "route_quotes", "schema_migrations", "searches", "seller_details_history", "seller_invoice_sequences", "sentry_settings", "sentry_views", "sign_in_waitlist", "sign_in_waitlist_asks", "sign_up_reminders", "smart_surge_state", "sms_outbox", "stripe_events", "stripe_payments", "support_ai_calls", "support_ai_settings", "support_ai_testers", "support_settings", "support_tickets", "surge_samples", "surge_schedules", "telemetry", "terms_acceptances", "test_phones", "ticket_auto_sent", "ticket_messages", "timers", "trace_settings", "trace_switches", "trip_calls", "trip_card_holds", "trip_events", "trip_gap_roads", "trip_locations", "trip_message_translations", "trip_messages", "trip_seller_snapshots", "trip_shares", "trip_stream_presence", "trips", "vehicles", "voucher_code_tries", "voucher_redemptions", "vouchers", "wallet_agreements", "wallet_entries", "wallet_floors", "zones"],
    );
  });

  it("0095: the KPI trip indexes are built and valid", async () => {
    const database = await freshDatabase();
    cleanups.push(database.drop);
    const indexes = await database.pool.query<{ name: string; valid: boolean }>(
      "SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname IN ('trips_zone_ended', 'trips_zone_created') ORDER BY 1");
    expect(indexes.rows).toEqual([{ name: "trips_zone_created", valid: true }, { name: "trips_zone_ended", valid: true }]);
  });

  it("two servers starting together apply it once (advisory lock)", async () => {
    const database = await emptyDb();
    const other = createPool(database.url, 2);
    cleanups.push(() => other.end());
    const [a, b] = await Promise.all([migrate(database.pool), migrate(other)]);
    expect([...a, ...b].sort()).toEqual(["0001_foundation.sql", "0002_auth.sql", "0003_admin.sql", "0004_config.sql", "0005_quotes.sql", "0006_trips.sql", "0007_drivers.sql", "0008_dispatch.sql", "0009_ride.sql", "0010_admin.sql", "0011_onboarding.sql", "0012_invitations.sql", "0013_trip_messages.sql", "0014_zones_stockholm_paris.sql", "0015_stockholm_south.sql", "0016_driver_silent_alert.sql", "0017_paris_ile_de_france.sql", "0018_document_upload_attempts.sql", "0019_telemetry.sql", "0020_earnings_trip_index.sql", "0021_incidents.sql", "0021_price_extras.sql", "0022_settings_flow.sql", "0023_pricing_v071.sql", "0024_surge_samples.sql", "0025_realdata.sql", "0026_content.sql", "0027_kpi_money.sql", "0028_zones.sql", "0029_ride_checks.sql", "0030_chat.sql", "0031_sign_in_waitlist.sql", "0032_error_groups.sql", "0033_onboarding_settings.sql", "0034_complete_previews.sql", "0035_car_base_year.sql", "0036_push_sent.sql", "0037_driver_home.sql", "0038_deep_fixes.sql", "0039_driver_offers.sql", "0040_dispatch_tools.sql", "0041_pickup_waiting.sql", "0042_arrived_waiting.sql", "0043_on_trip.sql", "0044_on_trip_rule16.sql", "0045_finish.sql", "0046_driver_bonus_scope.sql", "0047_kpi_movera_earnings.sql", "0048_live_cleanup.sql", "0049_deep_fix_1.sql", "0050_support_desk.sql", "0051_book_later.sql", "0063_admin_first_name.sql", "0064_book_later_owner_defaults.sql", "0065_reservation_policy.sql", "0066_server_alerts.sql", "0067_admin_live_events.sql", "0068_server_alerts_live_events.sql", "0069_phone_data_to_server.sql", "0070_rider_wallets_per_currency.sql", "0073_alerts_old_list.sql", "0079_rider_moderation.sql", "0080_payout_hold.sql", "0081_payout_mode.sql", "0082_trip_next_after.sql", "0084_offline_after_trip.sql", "0085_trip_calls.sql", "0086_airport_queue.sql", "0087_blocked_pairs.sql", "0088_french_texts.sql", "0089_refresh_lost_answer.sql", "0090_chat_g9_part2.sql", "0091_pool_hot_indexes.sql", "0092_trip_gap_roads.sql", "0093_admin_slow_queries.sql", "0094_offer_push_purge_index.sql", "0095_kpis_trip_indexes.sql", "0096_rider_wallets_balance_nonneg.sql", "0097_chat_auto_translate.sql", "0098_next_trips_off.sql", "0099_email_verified.sql", "0100_email_lower_indexes.sql", "0101_debt_kinds.sql", "0102_wallet_floor.sql", "0103_fees_into_wallet.sql", "0105_incidents_person_indexes.sql", "0107_lost_driver_paid.sql", "0108_earnings_payout_index.sql", "0109_payout_paid_summary.sql", "0110_bonus_campaigns.sql", "0111_incidents_contacts_sms.sql", "0112_support_waiting_since.sql", "0113_alerts_live_solved_recent.sql", "0114_trip_shares.sql", "0115_trip_events_kind_in_code.sql", "0116_realtime_outages.sql", "0117_incident_events_by_incident.sql", "0118_rider_places_preferred_category.sql", "0122_driver_pay_requests.sql", "0123_account_deletion.sql", "0124_stripe_payments.sql", "0126_route_quote_pickup.sql", "0129_incident_pressed_at.sql", "0131_account_deletion_indexes.sql", "0132_earnings_at_index.sql", "0133_pickup_move_300.sql", "0134_driver_profile.sql", "0136_error_groups_kinds.sql", "0137_driver_country.sql", "0138_live_traffic_routes.sql", "0139_signup_v2.sql", "0140_google_road_lines.sql", "0141_driver_preferred_areas.sql", "0144_rider_pin_always.sql", "0145_car_catalogue.sql", "0146_upgrade_while_searching.sql", "0149_account_deletion_history.sql", "0150_app_traces.sql", "0151_trip_route_reroutes.sql", "0152_biometric_devices.sql", "0152_biometric_sessions_index.sql", "0153_sentry.sql", "0154_sentry_test_net_errors.sql", "0155_notification_groups.sql", "0156_notification_groups_backfill.sql", "0157_movera_messages.sql", "0158_session_client.sql", "0159_sentry_test_hits.sql", "0160_trip_guest_name.sql", "0161_driver_location_resent.sql", "0162_movera_credit.sql", "0163_rider_groups.sql", "0166_promotions.sql", "0167_promotions_wiring.sql", "0169_driver_location_silent.sql", "0170_receipt_numbers.sql", "0171_pickup_lock.sql", "0172_card_payments.sql", "0173_airport_pickups.sql", "0174_payout_adjustments.sql", "0175_card_review_fixes.sql", "0176_refund_destination_card.sql", "0177_card_transfer_refusals.sql", "0178_card_testing_limits.sql", "0179_bank_change_hold.sql", "0180_phone_change_tries.sql", "0181_admin_totp.sql", "0182_second_approval.sql", "0183_admin_audit_append_only.sql", "0184_refund_reason.sql", "0185_seller_details.sql", "0186_ride_invoices.sql", "0188_app_payment_methods.sql", "0195_business_receipt_email.sql", "0196_rider_payment_defaults.sql", "0198_card_debt_wallet.sql", "0199_wallet_card_debt_paid.sql", "0210_fleet_licence_number.sql", "0211_document_confirmations.sql", "0212_wallet_agreements.sql", "0213_trip_card_shown.sql", "0214_card_debt_written_off.sql", "0215_expired_trips_ended_at.sql", "0216_support_chat.sql", "0217_support_country_team.sql", "0218_ticket_open_critical.sql", "0221_no_hold_charge_from.sql", "0223_card_refund_state.sql", "0225_stripe_payment_reread.sql", "0226_hold_taken_outside.sql", "0227_voucher_code_tries.sql", "0230_payee_stamp.sql", "0231_cleaning_claims.sql", "0232_complete_preview_price_key.sql", "0233_document_file_opened_index.sql", "0242_ride_check_details.sql", "0245_route_quote_line.sql", "0249_driver_bank_details.sql", "0250_old_contact_person.sql", "0251_support_ai_first.sql", "0253_bank_reviews.sql", "0254_app_language.sql", "0255_turn_line.sql", "0256_kpi_card_losses.sql", "0257_payout_settled_debt.sql", "0258_driver_offer_sound.sql", "0260_payout_hold_audit.sql", "0261_driver_location_heard.sql"]);
  });

  it("refuses to start when an applied migration was edited", async () => {
    const database = await emptyDb();
    const dir = copyOfMigrations();
    await migrate(database.pool, dir);
    appendFileSync(join(dir, "0001_foundation.sql"), "\n-- edited later\n");
    await expect(migrate(database.pool, dir)).rejects.toThrow(/0001_foundation\.sql changed after it was applied/);
  });

  it("a failing migration leaves nothing half-done", async () => {
    const database = await emptyDb();
    const dir = copyOfMigrations();
    writeFileSync(join(dir, "0099_broken.sql"), "CREATE TABLE half_done (id int);\nSELECT * FROM no_such_table;\n");
    await expect(migrate(database.pool, dir)).rejects.toThrow(/Migration 0099_broken\.sql failed/);
    expect(await tables(database)).not.toContain("half_done");
    const applied = await database.pool.query("SELECT name FROM schema_migrations ORDER BY name");
    expect(applied.rows).toEqual([{ name: "0001_foundation.sql" }, { name: "0002_auth.sql" }, { name: "0003_admin.sql" }, { name: "0004_config.sql" }, { name: "0005_quotes.sql" }, { name: "0006_trips.sql" }, { name: "0007_drivers.sql" }, { name: "0008_dispatch.sql" }, { name: "0009_ride.sql" }, { name: "0010_admin.sql" }, { name: "0011_onboarding.sql" }, { name: "0012_invitations.sql" }, { name: "0013_trip_messages.sql" }, { name: "0014_zones_stockholm_paris.sql" }, { name: "0015_stockholm_south.sql" }, { name: "0016_driver_silent_alert.sql" }, { name: "0017_paris_ile_de_france.sql" }, { name: "0018_document_upload_attempts.sql" }, { name: "0019_telemetry.sql" }, { name: "0020_earnings_trip_index.sql" }, { name: "0021_incidents.sql" }, { name: "0021_price_extras.sql" }, { name: "0022_settings_flow.sql" }, { name: "0023_pricing_v071.sql" }, { name: "0024_surge_samples.sql" }, { name: "0025_realdata.sql" }, { name: "0026_content.sql" }, { name: "0027_kpi_money.sql" }, { name: "0028_zones.sql" }, { name: "0029_ride_checks.sql" }, { name: "0030_chat.sql" }, { name: "0031_sign_in_waitlist.sql" }, { name: "0032_error_groups.sql" }, { name: "0033_onboarding_settings.sql" }, { name: "0034_complete_previews.sql" }, { name: "0035_car_base_year.sql" }, { name: "0036_push_sent.sql" }, { name: "0037_driver_home.sql" }, { name: "0038_deep_fixes.sql" }, { name: "0039_driver_offers.sql" }, { name: "0040_dispatch_tools.sql" }, { name: "0041_pickup_waiting.sql" }, { name: "0042_arrived_waiting.sql" }, { name: "0043_on_trip.sql" }, { name: "0044_on_trip_rule16.sql" }, { name: "0045_finish.sql" }, { name: "0046_driver_bonus_scope.sql" }, { name: "0047_kpi_movera_earnings.sql" }, { name: "0048_live_cleanup.sql" }, { name: "0049_deep_fix_1.sql" }, { name: "0050_support_desk.sql" }, { name: "0051_book_later.sql" }, { name: "0063_admin_first_name.sql" }, { name: "0064_book_later_owner_defaults.sql" }, { name: "0065_reservation_policy.sql" }, { name: "0066_server_alerts.sql" }, { name: "0067_admin_live_events.sql" }, { name: "0068_server_alerts_live_events.sql" }, { name: "0069_phone_data_to_server.sql" }, { name: "0070_rider_wallets_per_currency.sql" }, { name: "0073_alerts_old_list.sql" }, { name: "0079_rider_moderation.sql" }, { name: "0080_payout_hold.sql" }, { name: "0081_payout_mode.sql" }, { name: "0082_trip_next_after.sql" }, { name: "0084_offline_after_trip.sql" }, { name: "0085_trip_calls.sql" }, { name: "0086_airport_queue.sql" }, { name: "0087_blocked_pairs.sql" }, { name: "0088_french_texts.sql" }, { name: "0089_refresh_lost_answer.sql" }, { name: "0090_chat_g9_part2.sql" }, { name: "0091_pool_hot_indexes.sql" }, { name: "0092_trip_gap_roads.sql" }, { name: "0093_admin_slow_queries.sql" }, { name: "0094_offer_push_purge_index.sql" }, { name: "0095_kpis_trip_indexes.sql" }, { name: "0096_rider_wallets_balance_nonneg.sql" }, { name: "0097_chat_auto_translate.sql" }, { name: "0098_next_trips_off.sql" }]);
  });
});

describe("migration 0041 (driver group 5)", () => {
  it("moves the pickup move limit 500 → 200 with version + history, and splits the rider's debt per currency", async () => {
    const database = await emptyDb();
    const dir = copyOfMigrations();
    const file = "0041_pickup_waiting.sql";
    const kept = readFileSync(join(dir, file));
    rmSync(join(dir, file));
    await migrate(database.pool, dir);
    // A 0040-state world: a driver document on 500 (version 3), a draft on 500, and fees owed in two currencies.
    const doc = { version: 3, publishedAt: "2026-10-01T00:00:00.000Z", zoneId: "Z001", booking: { maxStops: 3, maxPickupMoveMeters: 500 } };
    await database.pool.query("INSERT INTO config_live (doc, zone_id, version, document, published_at) VALUES ('driver_app_config', 'Z001', 3, $1, now())", [JSON.stringify(doc)]);
    await database.pool.query("INSERT INTO config_drafts (doc, zone_id, version, document) VALUES ('rider_app_config', 'Z001', 4, $1)", [JSON.stringify({ ...doc, version: 4 })]);
    const riderId = await insertRider(database.db);
    const se = await insertTrip(database.db, riderId, { status: "cancelled_by_rider" });
    const fr = await insertTrip(database.db, riderId, { status: "cancelled_by_rider" });
    await database.pool.query("INSERT INTO rider_fees (trip_id, rider_id, kind, currency, amount_minor, status, created_at) VALUES ($1, $2, 'cancel', 'SEK', 10000, 'owed', '2026-10-01'), ($3, $2, 'cancel', 'EUR', 500, 'owed', '2026-10-02')", [se, riderId, fr]);
    await database.pool.query("UPDATE riders SET outstanding_minor = 10500 WHERE rider_id = $1", [riderId]);
    writeFileSync(join(dir, file), kept);
    // The database clock around the run: the migration stamps publishedAt with its own now(), so it must fall in between (any year).
    const dbNow = async () => (await database.pool.query("SELECT now() AS t")).rows[0].t as Date;
    const before = await dbNow();
    expect(await migrate(database.pool, dir)).toEqual([file]);
    const after = await dbNow();
    const live = (await database.pool.query("SELECT version, document FROM config_live WHERE doc = 'driver_app_config' AND zone_id = 'Z001'")).rows[0];
    expect(live.version).toBe(4);
    expect(live.document.booking.maxPickupMoveMeters).toBe(200);
    expect(live.document.version).toBe(4);
    expect(live.document.publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(live.document.publishedAt).not.toBe(doc.publishedAt);
    const published = Date.parse(live.document.publishedAt);
    expect(published).toBeGreaterThanOrEqual(before.getTime());
    expect(published).toBeLessThanOrEqual(after.getTime());
    const history = (await database.pool.query("SELECT version, document, note FROM config_history WHERE doc = 'driver_app_config' AND zone_id = 'Z001'")).rows;
    expect(history).toHaveLength(1);
    expect(history[0].version).toBe(4);
    expect(history[0].document).toEqual(live.document);
    expect(history[0].note).toMatch(/500 -> 200/);
    const draft = (await database.pool.query("SELECT version, document FROM config_drafts WHERE doc = 'rider_app_config'")).rows[0];
    expect(draft.version).toBe(5);
    expect(draft.document.booking.maxPickupMoveMeters).toBe(200);
    const rider = (await database.pool.query("SELECT outstanding_minor, outstanding_currency, outstanding_source_trip_id FROM riders WHERE rider_id = $1", [riderId])).rows[0];
    expect(rider).toEqual({ outstanding_minor: "10000", outstanding_currency: "SEK", outstanding_source_trip_id: se });
    // Running it again changes nothing more.
    expect(await migrate(database.pool, dir)).toEqual([]);
    expect((await database.pool.query("SELECT version FROM config_live WHERE doc = 'driver_app_config'")).rows[0].version).toBe(4);
  });
});

describe("migration 0133 (free pickup move 300 m, owner 2026-11-23)", () => {
  it("moves the pickup move limit 200 → 300 with version + history; a zone set to another value keeps it", async () => {
    const database = await emptyDb();
    const dir = copyOfMigrations();
    const file = "0133_pickup_move_300.sql";
    const kept = readFileSync(join(dir, file));
    rmSync(join(dir, file));
    await migrate(database.pool, dir);
    // A 0132-state world: a driver document on 200 (version 3), a rider document set to 150 by the admin, a draft on 200.
    const doc = { version: 3, publishedAt: "2026-10-01T00:00:00.000Z", zoneId: "Z001", booking: { maxStops: 3, maxPickupMoveMeters: 200 } };
    await database.pool.query("INSERT INTO config_live (doc, zone_id, version, document, published_at) VALUES ('driver_app_config', 'Z001', 3, $1, now())", [JSON.stringify(doc)]);
    await database.pool.query("INSERT INTO config_live (doc, zone_id, version, document, published_at) VALUES ('rider_app_config', 'Z001', 7, $1, now())", [JSON.stringify({ ...doc, version: 7, booking: { maxStops: 3, maxPickupMoveMeters: 150 } })]);
    await database.pool.query("INSERT INTO config_drafts (doc, zone_id, version, document) VALUES ('rider_app_config', 'Z001', 8, $1)", [JSON.stringify({ ...doc, version: 8 })]);
    writeFileSync(join(dir, file), kept);
    expect(await migrate(database.pool, dir)).toEqual([file]);
    const live = (await database.pool.query("SELECT version, document FROM config_live WHERE doc = 'driver_app_config' AND zone_id = 'Z001'")).rows[0];
    expect(live.version).toBe(4);
    expect(live.document.booking.maxPickupMoveMeters).toBe(300);
    expect(live.document.version).toBe(4);
    const history = (await database.pool.query("SELECT version, document, note FROM config_history WHERE doc = 'driver_app_config' AND zone_id = 'Z001'")).rows;
    expect(history).toHaveLength(1);
    expect(history[0].document).toEqual(live.document);
    expect(history[0].note).toMatch(/200 -> 300/);
    const riderLive = (await database.pool.query("SELECT version, document FROM config_live WHERE doc = 'rider_app_config'")).rows[0];
    expect(riderLive.version).toBe(7);
    expect(riderLive.document.booking.maxPickupMoveMeters).toBe(150);
    const draft = (await database.pool.query("SELECT version, document FROM config_drafts WHERE doc = 'rider_app_config'")).rows[0];
    expect(draft.version).toBe(9);
    expect(draft.document.booking.maxPickupMoveMeters).toBe(300);
    expect(await migrate(database.pool, dir)).toEqual([]);
  });
});

describe("schema rules", () => {
  it("a rider has at most one live trip that is not over", async () => {
    const database = await freshDatabase();
    cleanups.push(database.drop);
    const rider = await insertRider(database.db);
    await insertTrip(database.db, rider, { status: "completed" });
    await insertTrip(database.db, rider, { status: "searching" });
    await insertTrip(database.db, rider, { kind: "scheduled", status: "requested" });
    await expect(insertTrip(database.db, rider, { status: "requested" })).rejects.toThrow(/trips_one_live_per_rider/);
  });

  it("a driver has at most one active trip", async () => {
    const database = await freshDatabase();
    cleanups.push(database.drop);
    const driver = await insertDriver(database.db);
    await insertTrip(database.db, await insertRider(database.db), { status: "in_trip", driverId: driver });
    await expect(
      insertTrip(database.db, await insertRider(database.db), { status: "accepted", driverId: driver }),
    ).rejects.toThrow(/trips_one_active_per_driver/);
  });

  it("statuses outside the contract are refused", async () => {
    const database = await freshDatabase();
    cleanups.push(database.drop);
    await expect(insertTrip(database.db, await insertRider(database.db), { status: "teleporting" })).rejects.toThrow(/check constraint/);
  });
});
