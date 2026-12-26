import { contractJson } from "../contract/contract.js";
import type { Audience } from "./service.js";

/**
 * v0.18.202 (contract.json#driverNoticeGroups; owner 2026-12-04 driver "Meddelanden" tab, Fable decisions): the ONE
 * kind -> group / important table, contracts/fixtures/notice_groups.json, read once when this module loads (a missing or
 * broken table stops the server at start). Exact kind first, then the longest wildcard (kind ending in _*), else no
 * group. Rider notices never get a group.
 */
export type NoticeGroup = "trips" | "money" | "account" | "messages";
type Entry = { kind: string; group: NoticeGroup; important: boolean };
const TABLE = contractJson<{ groups: NoticeGroup[]; kinds: Entry[] }>("fixtures/notice_groups.json");
if (!Array.isArray(TABLE.groups) || !Array.isArray(TABLE.kinds) || TABLE.kinds.length === 0) throw new Error("contracts/fixtures/notice_groups.json: no notice group table");
for (const e of TABLE.kinds) if (!TABLE.groups.includes(e.group) || typeof e.important !== "boolean") throw new Error(`contracts/fixtures/notice_groups.json: bad row ${e.kind}`);

export const NOTICE_GROUPS: readonly NoticeGroup[] = TABLE.groups;
const EXACT = new Map(TABLE.kinds.filter((e) => !e.kind.endsWith("_*")).map((e) => [e.kind, e]));
const WILD = TABLE.kinds.filter((e) => e.kind.endsWith("_*")).map((e) => ({ ...e, prefix: e.kind.slice(0, -1) })).sort((a, b) => b.prefix.length - a.prefix.length);

/**
 * Kinds the driver app hides (driver_account_repository.dart:327-331): the server keeps them out of the driver's list
 * AND counts, so the badge always matches the list. The server writes neither for a driver today.
 */
export const DRIVER_HIDDEN_KINDS: readonly string[] = ["surge_started", "trip_message"];

/**
 * Owner 2026-12-25 (the rider's Notification page): the ride moments, which the ride screen and the push already say. They
 * are written and pushed as before, but stay out of the rider's list AND counts; the rider app hides the same kinds. The
 * last three are push only (bell false) and stand here so the list is complete. Any other kind, also a new one, is shown.
 */
export const RIDER_HIDDEN_KINDS: readonly string[] = [
  "trip_update", "reservation_reminder", "reservation_driver_found", "reservation_no_driver", "reservation_no_driver_found", "trip_message",
  "reservation_rider_blocked", "ride_check", "call_ringing",
];

export function noticeGroupOf(audience: Audience, kind: string): { group: NoticeGroup | null; important: boolean } {
  if (audience !== "driver") return { group: null, important: false };
  const e = EXACT.get(kind) ?? WILD.find((w) => kind.startsWith(w.prefix));
  return e ? { group: e.group, important: e.important } : { group: null, important: false };
}
