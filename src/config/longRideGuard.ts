import type { ConfigDoc } from "../db/schema.js";
import type { Trx } from "../db/db.js";
import { ApiError } from "../http/errors.js";

/**
 * v0.18.236 (contract.json#longRide.settings; this setting can raise a rider's price): only a super admin changes
 * DriverAppConfig.longRide, on every way it can be written: a save, a publish (also of a super admin's waiting draft),
 * a restore and "use the standard". Another admin's save that sends the stored values, or leaves longRide out, passes.
 * Fails closed: no role = not a super admin. Refused = 403 super_admin_only, nothing saved.
 */
type Doc = Record<string, unknown>;
const KEY = "longRide";

const sorted = (v: unknown): unknown => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).sort().map((k) => [k, sorted((v as Doc)[k])]) : v);
const valueIn = (document: unknown): string | undefined => {
  const v = (document as Doc | null | undefined)?.[KEY];
  return v === undefined ? undefined : JSON.stringify(sorted(v));
};

/** What the scope uses now: its own live document, else its country's standard. */
export async function liveOf(trx: Trx, doc: ConfigDoc, key: string, standard: string): Promise<unknown> {
  const rows = await trx.selectFrom("config_live").select(["zone_id", "document"]).where("doc", "=", doc).where("zone_id", "in", [key, standard]).execute();
  return (rows.find((r) => r.zone_id === key) ?? rows.find((r) => r.zone_id === standard))?.document ?? null;
}

/** 403 super_admin_only when `next` holds another longRide than `now` and the admin is not a super admin. */
export function checkLongRideAdmin(doc: ConfigDoc, now: unknown, next: unknown, role: string | undefined): void {
  if (doc !== "driver_app_config" || role === "super" || valueIn(now) === valueIn(next)) return;
  throw new ApiError("forbidden", "Only a super admin can change the setting for a much longer ride.", { reason: "super_admin_only" });
}

/** A zone's first own document that leaves longRide out takes the standard's, so it never falls back to off unseen. */
export function withStandardLongRide(doc: ConfigDoc, standard: unknown, sent: unknown, removeKeys: readonly string[]): unknown {
  if (doc !== "driver_app_config" || removeKeys.includes(KEY) || !sent || typeof sent !== "object" || KEY in sent) return sent;
  const value = (standard as Doc | null)?.[KEY];
  return value === undefined ? sent : { ...(sent as Doc), [KEY]: value };
}

/** Is mode "on" asked for a whole country? Each zone is switched on by itself; a standard takes off and measure only. */
export const longRideOnInStandard = (doc: ConfigDoc, kind: string, document: unknown): boolean =>
  doc === "driver_app_config" && kind === "standard" && ((document as Doc | null | undefined)?.[KEY] as Doc | undefined)?.["mode"] === "on";
