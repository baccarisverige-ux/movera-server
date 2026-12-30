/** Support tickets, alerts, reviews and incidents. */
import type { ColumnType, Generated } from "kysely";
import type { Timestamp } from "./common.js";

export interface SupportTicketsTable {
  ticket_id: string;
  opened_by: "rider" | "driver" | "admin";
  /** v0.18.9 owner rule 16: a case opened by an admin that the person sees in their own list. */
  visible_to_person: ColumnType<boolean, boolean | undefined, boolean>;
  /** v0.18.202 (migration 0157, contract.json#driverNoticeGroups.moveraSend): movera = a Movera message to a driver. */
  origin: ColumnType<"person" | "movera", "person" | "movera" | undefined, "person" | "movera">;
  rider_id: string | null;
  driver_id: string | null;
  trip_id: string | null;
  zone_id: string | null;
  category: string;
  subject: string;
  status: ColumnType<"open" | "pending" | "resolved" | "closed", "open" | "pending" | "resolved" | "closed" | undefined, "open" | "pending" | "resolved" | "closed">;
  priority: ColumnType<"low" | "normal" | "high" | "urgent", "low" | "normal" | "high" | "urgent" | undefined, "low" | "normal" | "high" | "urgent">;
  created_at: Timestamp;
  updated_at: Timestamp;
  last_message_at: Timestamp;
  /** v0.18.15 support desk (migration 0049). */
  assigned_admin_id: ColumnType<string | null, string | null | undefined, string | null>;
  solved_by: ColumnType<string | null, string | null | undefined, string | null>;
  solved_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  incident_id: ColumnType<string | null, string | null | undefined, string | null>;
  first_reply_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** Owner 2026-11-03: the ticket's country (zone's, else the person's phone prefix). */
  country: ColumnType<string | null, string | null | undefined, string | null>;
  feedback_text: ColumnType<string | null, string | null | undefined, string | null>;
  feedback_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** v0.18.112 BQ-A04 (migration 0112): open + the first rider / driver message with no support answer after it; else NULL. */
  waiting_since: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** v0.18.231 (migration 0216, contract.json#supportDesk.adminState): when the present staff member got the ticket. */
  taken_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** v0.18.231: the last time it was left: when, why (left | auto | staff_off) and by whom. */
  left_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  left_reason: ColumnType<"left" | "auto" | "staff_off" | null, "left" | "auto" | "staff_off" | null | undefined, "left" | "auto" | "staff_off" | null>;
  left_by: ColumnType<string | null, string | null | undefined, string | null>;
  /** v0.18.231: the staff members who took or answered it, oldest first. */
  worked_by: ColumnType<string[], string[] | undefined, string[]>;
  feedback_stars: ColumnType<number | null, number | null | undefined, number | null>;
  /** v0.18.231 (personUnread): the ticket_messages.n up to which the person has read. */
  person_read_n: ColumnType<string, string | number | undefined, string | number>;
  /** 0.18.323 (migration 0251, supportDesk.aiFirst): NULL = a person has it from the start, as before. */
  ai_state: ColumnType<AiState | null, AiState | null | undefined, AiState | null>;
  /** Since when it is in this state; while `thinking`: since his newest message. */
  ai_since: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** Danger was seen: staff are called although the AI has it. */
  ai_danger: Generated<boolean>;
  handed_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  handed_reason: ColumnType<string | null, string | null | undefined, string | null>;
}
export type AiState = "thinking" | "talking" | "asked" | "offered" | "handed" | "solved";

/** 0.18.323 (migration 0251): one call of the AI, booked before it is made. Never any text. */
export interface SupportAiCallsTable {
  call_id: string;
  ticket_id: string;
  /** ticket_messages.n of the person's message it answers. */
  message_n: ColumnType<string, string | number, never>;
  person: "rider" | "driver";
  person_id: string;
  country: string | null;
  model: string;
  /** The most it can cost until it has ended, then what it cost. */
  cost_microusd: ColumnType<string, string | number, string | number>;
  booked_at: Timestamp;
  started_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  ended_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  result: ColumnType<string | null, string | null | undefined, string | null>;
  input_tokens: ColumnType<number | null, number | null | undefined, number | null>;
  output_tokens: ColumnType<number | null, number | null | undefined, number | null>;
}

/** 0.18.323: who the AI answers also while his country is off. */
export interface SupportAiTestersTable {
  person: "rider" | "driver";
  person_id: string;
  added_by: string;
  added_at: Timestamp;
}

/** 0.18.323: one row, `all`. */
export interface SupportAiSettingsTable {
  id: string;
  rev: Generated<number>;
  doc: ColumnType<unknown, string, string>;
  updated_at: Timestamp;
  updated_by: string | null;
}

/** v0.18.231 (migration 0216): which silence message a ticket has got (autoMessages.several: never one twice). */
export interface TicketAutoSentTable {
  ticket_id: string;
  key: string;
  sent_at: Timestamp;
}

/** v0.18.15 (migration 0049): Admin › Support › Settings per country. */
export interface SupportSettingsTable {
  country: string;
  rev: Generated<number>;
  doc: ColumnType<unknown, string, string>;
  updated_at: Timestamp;
  updated_by: string | null;
}

/** v0.18.15 alerts full flow (migration 0049). */
export interface AdminAlertBookTable {
  country: string;
  rev: Generated<number>;
  settings: ColumnType<unknown, string | undefined, string>;
  rules: ColumnType<unknown, string | undefined, string>;
  mutes: ColumnType<unknown, string | undefined, string>;
  updated_at: Generated<Date>;
}

export interface AdminAlertRecordsTable {
  alert_id: string;
  kind: string;
  level: "critical" | "important" | "info";
  title: string;
  zone_id: string | null;
  since: Timestamp;
  /** v0.18.231 (migration 0217): the country of a ticket alert without a zone. */
  country: ColumnType<string | null, string | null | undefined, string | null>;
  status: "new" | "taken" | "done" | "snoozed";
  owner: string | null;
  snooze_until: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  events: ColumnType<unknown, string, string>;
  updated_at: Timestamp;
}

export interface AdminAlertQuietTable {
  admin_id: string;
  quiet_on: boolean;
  from_hm: string;
  to_hm: string;
  updated_at: Timestamp;
}

/** v0.18.15 (migration 0049): Admin › Incidents › Settings. */
export interface AdminIncidentSettingsTable {
  country: string;
  rev: Generated<number>;
  settings: ColumnType<unknown, string | undefined, string>;
  updated_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  updated_by: string | null;
}

/** v0.18.15 (migration 0049): review rules per country and where each rated person stands. */
export interface ReviewRulesTable {
  country: string;
  doc: ColumnType<unknown, string, string>;
  updated_at: Timestamp;
  updated_by: string | null;
}

export interface ReviewPeopleTable {
  who: "driver" | "rider";
  person_id: string;
  country: string | null;
  level: "warn" | "review";
  average: ColumnType<string, number, number>;
  count: number;
  since: Timestamp;
  queued: ColumnType<boolean, boolean | undefined, boolean>;
}

export interface TicketMessagesTable {
  /** Write order (two messages can share a timestamp). */
  n: Generated<string>;
  message_id: string;
  ticket_id: string;
  sender: "rider" | "driver" | "support";
  admin_id: string | null;
  text: string;
  /** v0.18.231 (migration 0216): an automatic message's `when`; NULL = written by a person. */
  auto: ColumnType<string | null, string | null | undefined, string | null>;
  at: Timestamp;
}

/** contract v0.7.0 §15: SOS and "car lost" incidents (migration 0021). */
export interface IncidentsTable {
  incident_id: string;
  trip_id: string | null;
  kind: string;
  severity: "low" | "medium" | "high" | "critical";
  status: Generated<"open" | "investigating" | "resolved" | "dismissed">;
  version: Generated<number>;
  raised_by: "rider" | "driver" | "system";
  zone_id: string | null;
  rider_id: string | null;
  driver_id: string | null;
  position: ColumnType<unknown, string | null | undefined, string | null>;
  driver_fix: ColumnType<unknown, string | null | undefined, string | null>;
  opened_at: Timestamp;
  updated_at: Timestamp;
  escalated_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  taken_by: ColumnType<string | null, string | null | undefined, string | null>;
  taken_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  resolved_by: ColumnType<string | null, string | null | undefined, string | null>;
  resolved_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  resolution: ColumnType<string | null, string | null | undefined, string | null>;
  /** v0.12.0 §22 (migration 0029): rings the admin alarm and escalates. */
  alarm: Generated<boolean>;
  /** v0.12.0 §22: Incident.rideCheck, kind ride_check only. */
  ride_check: ColumnType<unknown, string | null | undefined, string | null>;
  /** v0.18.101 §92 (migration 0111): Incident.contactsSms, set by the case's first driver SOS. */
  contacts_sms: ColumnType<unknown, string | null | undefined, string | null>;
  /** v0.18.148 (migration 0129, contract.json#sosPressTime.incident): Incident.pressedAt, the `at` of the SOS that opened the case. */
  pressed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

export interface IncidentEventsTable {
  sequence: ColumnType<string, number | string, number | string>;
  event_id: string;
  incident_id: string;
  kind: "incident_opened" | "incident_updated" | "incident_escalated" | "incident_closed";
  zone_id: string | null;
  incident: ColumnType<unknown, string, string>;
  occurred_at: Timestamp;
}

/** v0.18.202 (migration 0157): one bulk Movera message (POST /admin/drivers/messages), sent in batches from `cursor`. */
export interface MoveraSendsTable {
  send_id: string;
  admin_id: string;
  all_drivers: boolean;
  driver_ids: string[] | null;
  zone_ids: string[] | null;
  title: string;
  body: string;
  queued: number;
  sent: ColumnType<number, number | undefined, number>;
  skipped: ColumnType<number, number | undefined, number>;
  cursor: ColumnType<string | null, string | null | undefined, string | null>;
  done: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: Timestamp;
}
