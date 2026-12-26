/** Riders. */
import type { ColumnType, Generated } from "kysely";
import type { Timestamp, JsonDefault } from "./common.js";

export interface RidersTable {
  rider_id: string;
  phone: string;
  first_name: Generated<string>;
  email: string | null;
  /** G30 v0.18.76 (migration 0099): when the current e-mail was proven (code or Apple / Google); null = Not verified. */
  email_verified_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  status: Generated<"active" | "suspended">;
  language: string | null;
  /** Migration 0254 (contract.json#noticeLanguage.appLanguage): sv, fr or en as the app last reported it. */
  app_language: ColumnType<string | null, string | null | undefined, string | null>;
  /** Migration 0254: the consent texts of the last card setups (payments/consentShown.ts). */
  card_consent_shown: ColumnType<unknown, string | null | undefined, string | null>;
  /** Migration 0254: the language the wallet agreement was last read in (payments/walletAgreement.ts). */
  wallet_agreement_shown: ColumnType<string | null, string | null | undefined, string | null>;
  outstanding_minor: ColumnType<string, number | string | undefined, number | string>;
  outstanding_source_trip_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** v0.18.7 (Q3): the currency of outstanding_minor (the oldest owed fee's); null when nothing is owed. */
  outstanding_currency: ColumnType<string | null, string | null | undefined, string | null>;
  consents: JsonDefault;
  deletion_requested_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** v0.18.134 (migration 0123, contract.json#accountDeletion): set last by account_erase. */
  erased_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** v0.18.4 (G3-R4): the last map or price call and its zone, for riders online. */
  last_seen_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_seen_zone_id: ColumnType<string | null, string | null | undefined, string | null>;
  rating_sum: Generated<number>;
  rating_count: Generated<number>;
  wallet_minor: ColumnType<string, number | string | undefined, number | string>;
  /** v0.18.39 A2 (G16 Q16-2): Warn → Pause → Ban; paused / banned = status suspended. */
  moderation_level: Generated<"none" | "warning" | "paused" | "banned">;
  moderation_reason: string | null;
  moderation_until: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  moderation_set_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** v0.18.175 (migration 0144, contract.json#pinPerZone.riderChoice): the rider's own "PIN on all my rides". */
  pin_always: Generated<boolean>;
  version: Generated<number>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** v0.18.210 (migration 0163, contract.json#riderGroups): a rider group (no promotion, no dates); built-ins have built_in_key. */
export interface RiderGroupsTable {
  group_id: string;
  name: string;
  country: string | null;
  built_in_key: "new" | "loyal" | "inactive" | null;
  hint: string | null;
  rules: JsonDefault<unknown[]>;
  max_riders: number | null;
  status: Generated<"active" | "archived">;
  members: Generated<number>;
  waiting: Generated<number>;
  last_counted_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  recount_state: Generated<"idle" | "requested" | "running" | "partial">;
  recount_cursor: string | null;
  recount_started_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  recount_riders_read: Generated<number>;
  version: Generated<number>;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  archived_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** v0.18.210: members and the wait list; first_matched_at kept while the rider keeps matching. */
export interface RiderGroupMembersTable { group_id: string; rider_id: string; state: "member" | "waiting"; first_matched_at: Timestamp }
/** v0.18.210: a running recount's matches. */
export interface RiderGroupRecountHitsTable { group_id: string; rider_id: string }
/** v0.18.210: promotions that use a group (written by the promotion job). */
export interface RiderGroupUsesTable { group_id: string; promotion_id: string; promotion_name: string; active: Generated<boolean> }
/** v0.18.210: one row, the nightly recount switch (default off). */
export interface RiderGroupSettingsTable { id: number; nightly_recount_on: Generated<boolean>; recount_hour_local: Generated<number>; run_seconds: Generated<number>; version: Generated<number>; updated_at: Timestamp; updated_by: string | null }
/** v0.18.210: preview limit per admin and minute. */
export interface RiderGroupPreviewHitsTable { admin_id: string; minute: Timestamp; hits: Generated<number> }
