/** App telemetry, crash and error reports. */
import type { ColumnType, Generated } from "kysely";
import type { Timestamp, JsonDefault } from "./common.js";

/** contract §11: app logs, analytics and crash reports, scrubbed, kept 30 days (audit Phase 4, P4-5). */
export interface TelemetryTable {
  telemetry_id: Generated<string>;
  kind: "log" | "analytics" | "crash";
  level: string | null;
  event: string | null;
  actor: string | null;
  subject_id: string | null;
  body: JsonDefault;
  at: Timestamp;
  /** contract v0.16.0: the error group of a kept crash or server error. */
  error_id: ColumnType<string | null, string | null | undefined, string | null>;
}

/** contract v0.16.0 §11 (owner 2026-10-29, Crashes & errors): crash and error reports grouped by fingerprint. */
export interface ErrorGroupsTable {
  error_id: string;
  fingerprint: string;
  app: "driver" | "rider" | "server";
  platform: "android" | "ios" | "web" | "server";
  /** v0.18.158 (contract.json#crashCatcher.kinds): dart_error, native_crash, freeze too (migration 0136). */
  kind: "crash" | "error" | "dart_error" | "native_crash" | "freeze";
  message: string;
  top_frame: string | null;
  app_versions: ColumnType<string[], string[] | undefined, string[]>;
  count: ColumnType<number, number | undefined, number>;
  first_seen: Timestamp;
  last_seen: Timestamp;
  status: ColumnType<"open" | "fixed", "open" | "fixed" | undefined, "open" | "fixed">;
  fixed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

/** Distinct devices (hashed) per error group. */
export interface ErrorGroupDevicesTable {
  error_id: string;
  device: string;
  last_seen: Timestamp;
}

/** v0.18.193 (contract.json#diagnosticTrace; migration 0150): an app's diagnostic trace (bug log), scrubbed, at most 30 days. */
export interface AppTracesTable {
  trace_id: Generated<string>;
  app: "driver" | "rider" | "admin";
  actor: "driver" | "rider" | "admin";
  subject_id: string;
  reason: "error" | "suspicious" | "switch";
  /** The crash group of an error trace (same device, within 2 min); null otherwise. */
  error_id: ColumnType<string | null, string | null | undefined, string | null>;
  detail: string | null;
  platform: string | null;
  app_version: string | null;
  event_count: number;
  events: ColumnType<unknown, string, string>;
  received_at: Timestamp;
}

/** v0.18.193: the admin's per-person trace switch (on until `until`). */
export interface TraceSwitchesTable {
  actor: "driver" | "rider" | "admin";
  subject_id: string;
  until: Timestamp;
  set_by: string | null;
  set_at: Timestamp;
}

/** v0.18.193: the trace settings, one row (id 1); no row = the defaults. */
export interface TraceSettingsTable {
  id: number;
  enabled: ColumnType<boolean, boolean | undefined, boolean>;
  driver_on: ColumnType<boolean, boolean | undefined, boolean>;
  rider_on: ColumnType<boolean, boolean | undefined, boolean>;
  admin_on: ColumnType<boolean, boolean | undefined, boolean>;
  keep_days: ColumnType<number, number | undefined, number>;
  every_minutes: ColumnType<number, number | undefined, number>;
  default_hours: ColumnType<number, number | undefined, number>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** v0.18.196 (contract.json#sentry; migration 0153): one switch per app for Sentry + view-log retention; one row (id 1); no row = all off, 90 days. */
export interface SentrySettingsTable {
  id: number;
  rider_on: ColumnType<boolean, boolean | undefined, boolean>;
  driver_on: ColumnType<boolean, boolean | undefined, boolean>;
  admin_on: ColumnType<boolean, boolean | undefined, boolean>;
  keep_days: ColumnType<number, number | undefined, number>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  /** v0.18.201 (contract.json#sentryTest; migration 0154): "Send network errors" per app (default off). */
  rider_net_errors: ColumnType<boolean, boolean | undefined, boolean>;
  driver_net_errors: ColumnType<boolean, boolean | undefined, boolean>;
  admin_net_errors: ColumnType<boolean, boolean | undefined, boolean>;
  /** v0.18.201: the newest one-shot test request per app (16 hex + when; valid 10 minutes). */
  rider_test_id: ColumnType<string | null, string | null | undefined, string | null>;
  rider_test_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  driver_test_id: ColumnType<string | null, string | null | undefined, string | null>;
  driver_test_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  admin_test_id: ColumnType<string | null, string | null | undefined, string | null>;
  admin_test_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** v0.18.203 (contract.json#sentryTest.testCap; migration 0159): hashed keys of the distinct callers that got the current test id (at most 10). */
  rider_test_callers: ColumnType<string[], string[] | undefined, string[]>;
  driver_test_callers: ColumnType<string[], string[] | undefined, string[]>;
  admin_test_callers: ColumnType<string[], string[] | undefined, string[]>;
}

/** v0.18.196: one row per admin view of a Sentry issue (owner 2026-12-02 "every view is logged"). */
export interface SentryViewsTable {
  view_id: Generated<string>;
  admin_id: string;
  admin_role: string;
  app: "rider" | "driver" | "admin";
  issue_id: string;
  persons: ColumnType<unknown, string | undefined, string>;
  revealed: boolean;
  viewed_at: Timestamp;
}
